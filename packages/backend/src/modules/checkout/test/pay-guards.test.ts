import {
  CheckoutSessionKind,
  CheckoutSessionStatus,
  type CheckoutSession,
  type NewCheckoutSession,
  type Payment,
  PaymentMethod,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Either, Option } from 'effect';
import { describe, expect, test } from 'vitest';

import {
  claimPayableSession,
  resolvePayableSessionId,
  resolveProlongable,
} from '@/modules/checkout/routes.js';
import type { CheckoutRepo } from '@/modules/checkout/data-access.js';

/**
 * The `/pay` refusals (method lock AC 23, Q8 intro offers) and `/prolong`'s sub
 * resolution, at the unit level. Every refusal must happen before any write: these fakes
 * record releases, re-issues and claims so a test can assert nothing moved.
 */

const NOW = 1_790_000_000_000;
const HOUR = 60 * 60 * 1000;
const TTL_SECONDS = 86_400;

const die = () => Effect.die('unexpected repo call');

const session = (over: Partial<CheckoutSession> = {}): CheckoutSession => ({
  id: 'chk_old',
  externalUserId: 'sp:1',
  amount: 5000,
  currency: 1,
  period: 'P4W',
  method: PaymentMethod.Card,
  status: CheckoutSessionStatus.Created,
  kind: CheckoutSessionKind.Checkout,
  recurring: true,
  paymentId: null,
  successUrl: null,
  failureUrl: null,
  promo: null,
  renewal: null,
  origin: 'prolong',
  renewalOf: 'pay_live',
  startsAt: null,
  payableUntil: null,
  lockMethod: false,
  options: null,
  idempotencyKey: null,
  email: '',
  metadata: null,
  expiresAt: new Date(NOW + HOUR),
  createdAt: new Date(NOW - HOUR),
  ...over,
});

const sub = (over: Partial<Payment> = {}): Payment => ({
  id: 'pay_live',
  externalUserId: 'sp:1',
  amount: 5000,
  currency: 1,
  method: PaymentMethod.Card,
  period: 'P4W',
  status: PaymentStatus.Active,
  recurring: true,
  currentPeriodStart: new Date(NOW - 10 * 24 * HOUR),
  currentPeriodEnd: new Date(NOW + 18 * 24 * HOUR),
  nextPaymentDate: new Date(NOW + 18 * 24 * HOUR),
  recurringTokenRef: 'tok',
  firstFailureAt: null,
  retryAttempt: 0,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: new Date(NOW - 40 * 24 * HOUR),
  updatedAt: new Date(NOW - 40 * 24 * HOUR),
  ...over,
});

interface Writes {
  released: string[];
  reissued: NewCheckoutSession[];
  claimed: { id: string; method: number }[];
}

/** A repo over a session table; `claimOk` lets a test make the SQL claim refuse. */
const repoWith = (
  rows: CheckoutSession[],
  claimOk: (id: string, method: number) => boolean = () => true,
): { repo: CheckoutRepo; writes: Writes } => {
  const writes: Writes = { released: [], reissued: [], claimed: [] };
  const byId = (id: string) =>
    Option.fromNullable(rows.find((row) => row.id === id));
  const repo = {
    findById: (id: string) => Effect.sync(() => byId(id)),
    reissueLapsed: (input: NewCheckoutSession) =>
      Effect.sync(() => {
        writes.reissued.push(input);
        return input.id;
      }),
    claimAsApplied: () => Effect.die('unused'),
    releasePending: (id: string) =>
      Effect.sync(() => {
        writes.released.push(id);
      }),
    claimForPayment: (id: string, method: number) =>
      Effect.sync(() => {
        const ok = claimOk(id, method);
        if (ok) writes.claimed.push({ id, method });
        return ok;
      }),
    everSentToProvider: die,
    findByIdempotencyKey: die,
    insert: die,
    completeIfOpen: die,
    renameOpenSessionsExternalUser: die,
  } as unknown as CheckoutRepo;
  return { repo, writes };
};

const live = (payment: Payment | null) => () =>
  Effect.succeed(Option.fromNullable(payment));

const resolve = (repo: CheckoutRepo, found: Payment | null, method: number) =>
  Effect.runSync(
    resolvePayableSessionId(
      { sessions: repo, findActiveRecurring: live(found) },
      'chk_old',
      { method },
      NOW,
      TTL_SECONDS,
    ).pipe(Effect.either),
  );

const claim = (
  repo: CheckoutRepo,
  found: Payment | null,
  id: string,
  method: number,
) =>
  Effect.runSync(
    claimPayableSession(
      { sessions: repo, findActiveRecurring: live(found) },
      id,
      { method },
      NOW,
    ).pipe(Effect.either),
  );

const leftTag = (result: Either.Either<unknown, { _tag: string }>) =>
  Either.isLeft(result) ? result.left._tag : null;

describe('T31: the prolong method lock at /pay', () => {
  test('a Card prolong link paid with Crypto → MethodLocked(Card), nothing written', () => {
    const { repo, writes } = repoWith([session()]);
    const result = resolve(repo, sub(), PaymentMethod.Crypto);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'MethodLocked',
      method: PaymentMethod.Card,
    });
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('a Pending prolong link paid with the wrong method is NOT released', () => {
    const { repo, writes } = repoWith([
      session({ status: CheckoutSessionStatus.Pending }),
    ]);
    const result = resolve(repo, sub(), PaymentMethod.Crypto);

    expect(leftTag(result)).toBe('MethodLocked');
    expect(writes.released).toEqual([]);
  });

  test('the locked method passes and a Pending link is released as before', () => {
    const { repo, writes } = repoWith([
      session({ status: CheckoutSessionStatus.Pending }),
    ]);
    const result = resolve(repo, sub(), PaymentMethod.Card);

    expect(result).toEqual(Either.right('chk_old'));
    expect(writes.released).toEqual(['chk_old']);
  });
});

describe("T31: a lapsed prolong link re-mints locked to the sub's current method", () => {
  test('an expired Card prolong whose sub is now Crypto: Card → MethodLocked(Crypto), no replacement', () => {
    const { repo, writes } = repoWith([
      session({ expiresAt: new Date(NOW - HOUR) }),
    ]);
    const result = resolve(
      repo,
      sub({ method: PaymentMethod.Crypto, recurringTokenRef: null }),
      PaymentMethod.Card,
    );

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'MethodLocked',
      method: PaymentMethod.Crypto,
    });
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('…and the second press with Crypto mints a Crypto-locked replacement', () => {
    const { repo, writes } = repoWith([
      session({ expiresAt: new Date(NOW - HOUR) }),
    ]);
    const result = resolve(
      repo,
      sub({ method: PaymentMethod.Crypto, recurringTokenRef: null }),
      PaymentMethod.Crypto,
    );

    expect(Either.isRight(result)).toBe(true);
    expect(writes.reissued).toHaveLength(1);
    expect(writes.reissued[0]).toMatchObject({
      origin: 'prolong',
      method: PaymentMethod.Crypto,
      renewalOf: 'pay_live',
      options: null,
    });
  });

  test('the mirror: an expired Crypto prolong whose sub is now Card', () => {
    const { repo, writes } = repoWith([
      session({
        method: PaymentMethod.Crypto,
        expiresAt: new Date(NOW - HOUR),
      }),
    ]);
    const result = resolve(repo, sub(), PaymentMethod.Crypto);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'MethodLocked',
      method: PaymentMethod.Card,
    });
    expect(writes.reissued).toEqual([]);
  });

  test('a manual_renewal link is not locked: a crypto prompt may be paid by card', () => {
    const { repo } = repoWith([
      session({ origin: 'manual_renewal', method: PaymentMethod.Crypto }),
    ]);
    const result = resolve(
      repo,
      sub({ method: PaymentMethod.Crypto, recurringTokenRef: null }),
      PaymentMethod.Card,
    );

    expect(result).toEqual(Either.right('chk_old'));
  });
});

describe('T31: the method lock at claim time', () => {
  test('claim re-checks the lock on the row it claims', () => {
    const { repo, writes } = repoWith([session()]);
    const result = claim(repo, sub(), 'chk_old', PaymentMethod.Crypto);

    expect(leftTag(result)).toBe('MethodLocked');
    expect(writes.claimed).toEqual([]);
  });

  test('claim backstop: the SQL predicate refuses after the method changed → MethodLocked, not Conflict', () => {
    const rows = [session()];
    // The row's method flips between the pre-check and the UPDATE (the SQL lock fires).
    const { repo } = repoWith(rows, () => {
      rows[0] = session({ method: PaymentMethod.Crypto });
      return false;
    });
    const result = claim(repo, sub(), 'chk_old', PaymentMethod.Card);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'MethodLocked',
      method: PaymentMethod.Crypto,
    });
  });

  test('a lost claim race on an unlocked session is still the old 409', () => {
    const { repo } = repoWith([session({ origin: null })], () => false);
    const result = claim(repo, sub(), 'chk_old', PaymentMethod.Card);

    expect(leftTag(result)).toBe('Conflict');
  });
});

describe('T35: Q8 — an intro offer is refused while a live sub exists', () => {
  const intro = (over: Partial<CheckoutSession> = {}) =>
    session({
      origin: null,
      renewalOf: null,
      options: null,
      amount: 100,
      period: 'P1W',
      renewal: { amount: 5000, period: 'P4W' },
      ...over,
    });

  test.each([
    ['Active', PaymentStatus.Active],
    ['PastDue', PaymentStatus.PastDue],
  ])('%s sub → AlreadySubscribed, session untouched', (_label, status) => {
    const { repo, writes } = repoWith([
      intro({ status: CheckoutSessionStatus.Pending }),
    ]);
    const result = resolve(repo, sub({ status }), PaymentMethod.Card);

    expect(leftTag(result)).toBe('AlreadySubscribed');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('no live sub → payable', () => {
    const { repo } = repoWith([intro()]);
    expect(resolve(repo, null, PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
  });

  test('a renewal equal to the first charge, or none, is not an intro: it stacks', () => {
    const same = repoWith([
      intro({ amount: 5000, period: 'P4W', id: 'chk_old' }),
    ]);
    expect(resolve(same.repo, sub(), PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
    const none = repoWith([intro({ renewal: null })]);
    expect(resolve(none.repo, sub(), PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
  });

  test('a lapsed intro link with a PastDue sub → 409, no re-mint', () => {
    const { repo, writes } = repoWith([
      intro({ expiresAt: new Date(NOW - HOUR) }),
    ]);
    const result = resolve(
      repo,
      sub({ status: PaymentStatus.PastDue }),
      PaymentMethod.Card,
    );

    expect(leftTag(result)).toBe('AlreadySubscribed');
    expect(writes.reissued).toEqual([]);
  });

  test('claim re-checks Q8: a sub that went live after the preflight → 409', () => {
    const { repo, writes } = repoWith([intro()]);
    const result = claim(repo, sub(), 'chk_old', PaymentMethod.Card);

    expect(leftTag(result)).toBe('AlreadySubscribed');
    expect(writes.claimed).toEqual([]);
  });
});

describe('T6: resolveProlongable', () => {
  const run = (found: Payment | null) =>
    Effect.runSync(resolveProlongable(live(found), 'sp:1').pipe(Effect.either));

  test.each([
    ['Active', PaymentStatus.Active],
    ['PastDue', PaymentStatus.PastDue],
  ])('%s → the sub', (_label, status) => {
    const result = run(sub({ status }));
    expect(Either.isRight(result) && result.right.id).toBe('pay_live');
  });

  test.each([
    ['none', null],
    ['RenewalFailed', sub({ status: PaymentStatus.RenewalFailed })],
    ['Cancelled', sub({ status: PaymentStatus.Cancelled })],
    ['one-time', sub({ recurring: false })],
  ])('%s → 404 NotFound', (_label, found) => {
    expect(leftTag(run(found))).toBe('NotFound');
  });
});

describe('C2: a still-live renewal link that names another sub is re-minted', () => {
  test.each([['prolong'], ['manual_renewal']] as const)(
    'a %s link for sub A, paid while B is the live sub → re-minted at B',
    (origin) => {
      const { repo, writes } = repoWith([
        session({ origin, renewalOf: 'pay_A', amount: 900, period: 'P1W' }),
      ]);
      const result = resolve(repo, sub(), PaymentMethod.Card);

      expect(Either.isRight(result)).toBe(true);
      expect(writes.reissued).toHaveLength(1);
      expect(writes.reissued[0]).toMatchObject({
        origin,
        renewalOf: 'pay_live',
        options: null,
        amount: 5000,
        period: 'P4W',
        method: PaymentMethod.Card,
      });
    },
  );

  test('a link for the live sub itself is paid as-is', () => {
    const { repo, writes } = repoWith([session()]);
    expect(resolve(repo, sub(), PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
    expect(writes.reissued).toEqual([]);
  });

  test('a stale link already handed to the provider (Pending) is refused, not re-minted', () => {
    const { repo, writes } = repoWith([
      session({ renewalOf: 'pay_A', status: CheckoutSessionStatus.Pending }),
    ]);
    const result = resolve(repo, sub(), PaymentMethod.Card);

    expect(leftTag(result)).toBe('Conflict');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });
});

describe('C2: the prolong lock follows the live sub when its method changed', () => {
  const nowCrypto = () =>
    sub({ method: PaymentMethod.Crypto, recurringTokenRef: null });

  test('a still-live Card prolong, sub now Crypto: Card → MethodLocked(Crypto), nothing written', () => {
    const { repo, writes } = repoWith([session()]);
    const result = resolve(repo, nowCrypto(), PaymentMethod.Card);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'MethodLocked',
      method: PaymentMethod.Crypto,
    });
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('…and Crypto mints a Crypto-locked replacement for the same sub', () => {
    const { repo, writes } = repoWith([session()]);
    const result = resolve(repo, nowCrypto(), PaymentMethod.Crypto);

    expect(Either.isRight(result)).toBe(true);
    expect(writes.reissued[0]).toMatchObject({
      origin: 'prolong',
      method: PaymentMethod.Crypto,
      renewalOf: 'pay_live',
      options: null,
    });
  });

  test('a manual_renewal link is not method-locked, so a method change alone is not stale', () => {
    const { repo, writes } = repoWith([
      session({ origin: 'manual_renewal', method: PaymentMethod.Card }),
    ]);
    expect(resolve(repo, nowCrypto(), PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
    expect(writes.reissued).toEqual([]);
  });
});

describe('C3: intro pricing compares periods by value', () => {
  test("renewal 'P28D' over a 'P4W' first charge is not an intro: payable on a live sub", () => {
    const { repo } = repoWith([
      session({
        origin: null,
        renewalOf: null,
        options: null,
        renewal: { amount: 5000, period: 'P28D' },
      }),
    ]);
    expect(resolve(repo, sub(), PaymentMethod.Card)).toEqual(
      Either.right('chk_old'),
    );
  });
});

const resolvePick = (
  repo: CheckoutRepo,
  found: Payment | null,
  option: number,
  method: PaymentMethod = PaymentMethod.Card,
) =>
  Effect.runSync(
    resolvePayableSessionId(
      { sessions: repo, findActiveRecurring: live(found) },
      'chk_old',
      { method, option },
      NOW,
      TTL_SECONDS,
    ).pipe(Effect.either),
  );

const claimPick = (
  repo: CheckoutRepo,
  found: Payment | null,
  option: number,
  method: PaymentMethod = PaymentMethod.Card,
) =>
  Effect.runSync(
    claimPayableSession(
      { sessions: repo, findActiveRecurring: live(found) },
      'chk_old',
      { method, option },
      NOW,
    ).pipe(Effect.either),
  );

const standard = { amount: 5000, period: 'P4W' };
const introTerms = {
  amount: 100,
  period: 'P1W',
  renewal: { amount: 5000, period: 'P4W' },
};

describe('Q8 runs on the picked option, at preflight and at claim', () => {
  test('an intro default does not block a live subscriber picking the standard option', () => {
    const { repo } = repoWith([
      session({
        origin: null,
        renewalOf: null,
        ...introTerms,
        options: [introTerms, standard],
      }),
    ]);
    expect(resolvePick(repo, sub(), 1)).toEqual(Either.right('chk_old'));
    expect(Either.isRight(claimPick(repo, sub(), 1))).toBe(true);
  });

  test('a standard default does not let a live subscriber pick the intro option', () => {
    const { repo, writes } = repoWith([
      session({
        origin: null,
        renewalOf: null,
        options: [standard, introTerms],
      }),
    ]);
    expect(leftTag(resolvePick(repo, sub(), 1))).toBe('AlreadySubscribed');
    expect(leftTag(claimPick(repo, sub(), 1))).toBe('AlreadySubscribed');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('a migration link does not let a live subscriber pick the intro option', () => {
    const { repo, writes } = repoWith([
      session({
        origin: 'migration',
        renewalOf: null,
        options: [standard, introTerms],
      }),
    ]);
    expect(leftTag(resolvePick(repo, sub(), 1))).toBe('AlreadySubscribed');
    expect(leftTag(claimPick(repo, sub(), 1))).toBe('AlreadySubscribed');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('an option the session does not offer → 422, nothing written', () => {
    const { repo, writes } = repoWith([
      session({ origin: null, renewalOf: null, options: [standard] }),
    ]);
    expect(leftTag(resolvePick(repo, sub(), 3))).toBe('UnprocessableEntity');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });
});

describe('a re-mint never swaps the picked option', () => {
  const lapsed = new Date(NOW - HOUR);
  const twelveWeeks = { amount: 13000, period: 'P12W' };

  test('a caller option dropped by a re-mint at the PastDue sub’s terms → OptionUnavailable, nothing written', () => {
    const { repo, writes } = repoWith([
      session({
        origin: null,
        renewalOf: null,
        expiresAt: lapsed,
        options: [standard, twelveWeeks],
      }),
    ]);
    // Picked in crypto, so the refusal is the dropped option, not the card rule.
    const result = resolvePick(
      repo,
      sub({ status: PaymentStatus.PastDue }),
      1,
      PaymentMethod.Crypto,
    );
    expect(leftTag(result)).toBe('OptionUnavailable');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('the default pick on the same re-mint, at unchanged terms, still pays', () => {
    const { repo, writes } = repoWith([
      session({
        origin: null,
        renewalOf: null,
        expiresAt: lapsed,
        options: [standard, twelveWeeks],
      }),
    ]);
    const result = resolvePick(repo, sub({ status: PaymentStatus.PastDue }), 0);
    expect(Either.isRight(result)).toBe(true);
    expect(writes.reissued).toHaveLength(1);
  });
});

describe('a re-mint never swaps the picked cycles', () => {
  const lapsed = new Date(NOW - HOUR);
  const manual = (over: Partial<CheckoutSession> = {}) =>
    session({
      origin: 'manual_renewal',
      expiresAt: lapsed,
      options: [{ cycles: 1 }, { cycles: 3 }],
      ...over,
    });

  test('a cycle option re-priced by the re-mint → OptionUnavailable', () => {
    const { repo, writes } = repoWith([manual()]);
    expect(
      leftTag(
        resolvePick(repo, sub({ amount: 6000 }), 1, PaymentMethod.Crypto),
      ),
    ).toBe('OptionUnavailable');
    expect(writes.reissued).toEqual([]);
  });

  test('a cycle option re-minted in another currency → OptionUnavailable, nothing written', () => {
    const { repo, writes } = repoWith([manual()]);
    // The stored link is in currency 1; the live sub now bills in 0 at the same amount.
    expect(
      leftTag(resolvePick(repo, sub({ currency: 0 }), 1, PaymentMethod.Crypto)),
    ).toBe('OptionUnavailable');
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('a cycle option the re-mint keeps at the same total still pays', () => {
    const { repo, writes } = repoWith([manual()]);
    expect(
      Either.isRight(resolvePick(repo, sub(), 1, PaymentMethod.Crypto)),
    ).toBe(true);
    expect(writes.reissued[0]?.options).toEqual([{ cycles: 1 }, { cycles: 3 }]);
  });
});

// OPERATOR decision 2026-12-16: a card pays one cycle at a time; several cycles are
// crypto-only, also on a link minted before the rule with 1/3/6 for a card sub.
describe('several cycles are crypto-only', () => {
  const offering = () =>
    session({
      origin: 'manual_renewal',
      options: [{ cycles: 1 }, { cycles: 3 }, { cycles: 6 }],
    });
  const THREE_CYCLES = 1;
  const ONE_CYCLE = 0;

  test('card picking three cycles at the preflight → OptionUnavailable, nothing written', () => {
    const { repo, writes } = repoWith([offering()]);

    const result = resolvePick(repo, sub(), THREE_CYCLES, PaymentMethod.Card);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'OptionUnavailable',
      option: THREE_CYCLES,
    });
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('card picking three cycles at the claim → OptionUnavailable, not claimed', () => {
    const { repo, writes } = repoWith([offering()]);

    const result = claimPick(repo, sub(), THREE_CYCLES, PaymentMethod.Card);

    expect(leftTag(result)).toBe('OptionUnavailable');
    expect(writes.claimed).toEqual([]);
  });

  test('card picking the single cycle on the same link is claimed', () => {
    const { repo, writes } = repoWith([offering()]);

    const result = claimPick(repo, sub(), ONE_CYCLE, PaymentMethod.Card);

    expect(Either.isRight(result)).toBe(true);
    expect(writes.claimed).toEqual([
      { id: 'chk_old', method: PaymentMethod.Card },
    ]);
  });

  test('crypto picking three cycles is claimed', () => {
    const { repo, writes } = repoWith([offering()]);

    const result = claimPick(repo, sub(), THREE_CYCLES, PaymentMethod.Crypto);

    expect(Either.isRight(result)).toBe(true);
    expect(writes.claimed).toEqual([
      { id: 'chk_old', method: PaymentMethod.Crypto },
    ]);
  });
});

// The SendPulse renewal block sends caller options P4W / P12W / P24W; P12W and P24W are
// several cycles too, so they are crypto-only like a renewal's `cycles`.
describe('caller options of several cycles are crypto-only', () => {
  const callerSession = () =>
    session({
      origin: null,
      renewalOf: null,
      options: [
        standard,
        { amount: 15000, period: 'P12W' },
        { amount: 9000, period: 'P1M' },
      ],
    });
  const P12W_OPTION = 1;
  const P1M_OPTION = 2;

  test('card picking P12W → OptionUnavailable, nothing written', () => {
    const { repo, writes } = repoWith([callerSession()]);

    const result = resolvePick(repo, null, P12W_OPTION, PaymentMethod.Card);

    expect(Either.isLeft(result) && result.left).toMatchObject({
      _tag: 'OptionUnavailable',
      option: P12W_OPTION,
    });
    expect(writes).toEqual({ released: [], reissued: [], claimed: [] });
  });

  test('crypto picking P12W is claimed', () => {
    const { repo, writes } = repoWith([callerSession()]);

    const result = claimPick(repo, null, P12W_OPTION, PaymentMethod.Crypto);

    expect(Either.isRight(result)).toBe(true);
    expect(writes.claimed).toEqual([
      { id: 'chk_old', method: PaymentMethod.Crypto },
    ]);
  });

  test('card picking a period that is not whole 4-week cycles (P1M) is claimed', () => {
    const { repo, writes } = repoWith([callerSession()]);

    const result = claimPick(repo, null, P1M_OPTION, PaymentMethod.Card);

    expect(Either.isRight(result)).toBe(true);
    expect(writes.claimed).toHaveLength(1);
  });
});
