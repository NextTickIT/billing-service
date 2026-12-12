import {
  type CreatePayment,
  type Payment,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Option } from 'effect';
import { describe, expect, it } from 'vitest';

import type {
  AdvanceAnchor,
  ExtendPayment,
  ExtensionInput,
  PaymentRepo,
  ResumeFacts,
} from '@/modules/payment/data-access.js';
import { advanceLocked, createOrExtend } from '@/modules/payment/domain.js';

/*
 * A new checkout from someone whose subscription ran out unpaid (OPERATOR 2026-12-11).
 * P = the previous paid-until, 2026-12-07T00:00Z. Grace is 7 days and past due 7 more, so
 * a checkout paid before P + 14 days (2026-12-21T00:00Z) extends from P with no drift,
 * after an explicit cancel too (the cancel counts as withdrawn). At or after it
 * (quarantine), when the period that ended at P was refunded, when P was only a card
 * check's promise (no money ever taken), or with no earlier subscription, the period
 * counts from the payment moment. The same 14 days and refund rule hold on a payment
 * still live when the checkout lands, and on a renewal or arrears charge credited to it.
 * Every order that moves an end is recorded with the end it moved from, so a refund can
 * take back exactly what it bought.
 */

const at = (iso: string) => new Date(iso);
const previousEnd = at('2026-12-07T00:00:00.000Z');

const makePayment = (overrides: Partial<Payment> = {}): Payment => ({
  id: 'sub_old',
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P28D',
  status: PaymentStatus.RenewalFailed,
  recurring: true,
  currentPeriodStart: at('2026-11-09T00:00:00.000Z'),
  currentPeriodEnd: previousEnd,
  nextPaymentDate: at('2026-12-14T00:00:00.000Z'),
  recurringTokenRef: 'tok',
  firstFailureAt: previousEnd,
  retryAttempt: 4,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: at('2026-11-09T00:00:00.000Z'),
  updatedAt: at('2026-12-14T00:00:00.000Z'),
  ...overrides,
});

const makeCheckout = (paidAt: string) => ({
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P28D',
  recurring: true,
  recurringTokenRef: 'tok_new',
  paidAt: at(paidAt),
});

const noFacts: ResumeFacts = { refunded: false, unpaidCardCheck: false };

/** `history` is what the user holds, newest first, `live` the payment the checkout finds
 * still live (none by default); `facts` answers `resumeFacts` per payment id. */
const repoWith = (
  history: readonly Payment[],
  facts: Readonly<Record<string, ResumeFacts>> = {},
  live: Payment | null = null,
) => {
  const inserted: CreatePayment[] = [];
  const extended: ExtendPayment[] = [];
  const advanced: AdvanceAnchor[] = [];
  const extensions: (ExtensionInput & { readonly id: string })[] = [];
  const found = () => Effect.succeed(Option.fromNullable(live));
  const repo = {
    transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
    findActiveRecurringByExternalUser: found,
    lockPayer: () => Effect.void,
    lockById: found,
    findByExternalUser: () => Effect.succeed(history),
    recordExtension: (id: string, ext: ExtensionInput) =>
      Effect.sync(() => {
        extensions.push({ id, ...ext });
      }),
    advanceAfterSuccess: (_id: string, anchor: AdvanceAnchor) =>
      Effect.sync(() => {
        advanced.push(anchor);
      }),
    resumeFacts: (id: string) => Effect.succeed(facts[id] ?? noFacts),
    insert: (input: CreatePayment) =>
      Effect.sync(() => {
        inserted.push(input);
        return { ...input, id: 'sub_new', cancelRequestedAt: null };
      }),
    extend: (_id: string, input: ExtendPayment) =>
      Effect.sync(() => {
        extended.push(input);
      }),
    markFirstMoney: () => Effect.void,
  } as unknown as PaymentRepo;
  return { repo, inserted, extended, advanced, extensions };
};

const refundedFacts = { sub_old: { refunded: true, unpaidCardCheck: false } };

const cancelled = (overrides: Partial<Payment> = {}) =>
  makePayment({
    status: PaymentStatus.Cancelled,
    cancelRequestedAt: at('2026-12-01T00:00:00.000Z'),
    ...overrides,
  });

const lapseCases: {
  role: string;
  history: Payment[];
  facts?: Record<string, ResumeFacts>;
  paidAt: string;
  expectedStart: string;
  expectedEnd: string;
}[] = [
  {
    role: 'in grace extends from the old paid-until',
    history: [makePayment()],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'in past due extends from the old paid-until (the 17 Dec example)',
    history: [makePayment()],
    paidAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'just before quarantine extends from the old paid-until',
    history: [makePayment()],
    paidAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'exactly when quarantine starts counts from the payment',
    history: [makePayment()],
    paidAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'long into quarantine counts from the payment',
    history: [makePayment()],
    paidAt: '2027-02-01T00:00:00.000Z',
    expectedStart: '2027-02-01T00:00:00.000Z',
    expectedEnd: '2027-03-01T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel extends from the old paid-until, as if withdrawn',
    history: [cancelled()],
    paidAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel, just before quarantine, extends from the old paid-until',
    history: [cancelled()],
    paidAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel, exactly when quarantine starts, counts from the payment',
    history: [cancelled()],
    paidAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'after a failed renewal that also carries a cancel request extends from the old paid-until',
    history: [
      makePayment({ cancelRequestedAt: at('2026-12-09T00:00:00.000Z') }),
    ],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'whose last period was refunded counts from the payment',
    history: [makePayment()],
    facts: refundedFacts,
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'whose cancelled last period was refunded counts from the payment',
    history: [cancelled()],
    facts: refundedFacts,
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'whose card check never took money counts from the payment',
    history: [makePayment({ firstFailureAt: null })],
    facts: { sub_old: { refunded: false, unpaidCardCheck: true } },
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'whose newer row was closed early (a campaign row cancelled for an offer) extends from the real paid-until',
    history: [
      cancelled({
        id: 'sub_campaign',
        currentPeriodEnd: at('2026-11-01T00:00:00.000Z'),
      }),
      makePayment(),
    ],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'whose newer row closed early within its own window still extends from the later real paid-until',
    history: [
      cancelled({
        id: 'sub_campaign',
        currentPeriodEnd: at('2026-12-01T00:00:00.000Z'),
      }),
      makePayment(),
    ],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'whose newer unpaid card check ends on the same day as the paid cancelled row extends from the paid row',
    history: [
      makePayment({ id: 'sub_card_check', firstFailureAt: null }),
      cancelled(),
    ],
    facts: { sub_card_check: { refunded: false, unpaidCardCheck: true } },
    paidAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'with only a one-time payment before counts from the payment',
    history: [makePayment({ recurring: false })],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'with a one-time payment newer than the failed subscription extends from the subscription',
    history: [makePayment({ id: 'one_time', recurring: false }), makePayment()],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'from a first-time payer counts from the payment',
    history: [],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
];

describe('a checkout after an unpaid lapse', () => {
  it.each(lapseCases)(
    '$role',
    ({ history, facts, paidAt, expectedStart, expectedEnd }) => {
      const { repo, inserted } = repoWith(history, facts);

      const result = Effect.runSync(createOrExtend(repo)(makeCheckout(paidAt)));

      expect(result.created).toBe(true);
      expect(result.periodStart).toEqual(at(expectedStart));
      expect(result.periodEnd).toEqual(at(expectedEnd));
      expect(result.nextPaymentDate).toEqual(at(expectedEnd));
      expect(inserted[0]?.currentPeriodStart).toEqual(at(expectedStart));
      expect(inserted[0]?.currentPeriodEnd).toEqual(at(expectedEnd));
      expect(inserted[0]?.nextPaymentDate).toEqual(at(expectedEnd));
    },
  );

  it('several cycles in past due run from the old paid-until as one duration', () => {
    const { repo } = repoWith([makePayment({ period: 'P1M' })]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        period: 'P1M',
        cycles: 3,
      }),
    );

    expect(result.periodEnd).toEqual(at('2027-03-07T00:00:00.000Z'));
  });

  it('a promo bonus in past due lands after the period that runs from the old paid-until', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        promoBonus: 'P7D',
      }),
    );

    expect(result.periodEnd).toEqual(at('2027-01-11T00:00:00.000Z'));
  });

  it('a resumed checkout starts at the legacy paid-until when it is later than the old paid-until, even if already past', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        startsAt: at('2026-12-10T00:00:00.000Z'),
      }),
    );

    expect(result.periodStart).toEqual(at('2026-12-10T00:00:00.000Z'));
    expect(result.periodEnd).toEqual(at('2027-01-07T00:00:00.000Z'));
  });

  it('a one-time checkout in past due still counts from the payment', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        recurring: false,
      }),
    );

    expect(result.periodStart).toEqual(at('2026-12-17T09:00:00.000Z'));
  });
});

describe('a card check after an unpaid lapse', () => {
  it('counts from the verify even when the session carried no start date', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        firstCharge: 'card_check',
      }),
    );

    expect(result.periodStart).toEqual(at('2026-12-17T09:00:00.000Z'));
  });
});

/*
 * `startsAt` is the payer's legacy paid-until: the CRM's WayForPay migration sets it (the
 * only caller that sets one). Before P + 14 d a resumed checkout starts at the later of P
 * and `startsAt`, past or future (paid time is never cut). At or after, nothing is
 * resumed: a future `startsAt` beats the payment, a past one is ignored.
 */
const plannedStartCases: {
  role: string;
  history: Payment[];
  facts?: Record<string, ResumeFacts>;
  paidAt: string;
  startsAt: string;
  expectedStart: string;
  expectedEnd: string;
}[] = [
  {
    role: 'before quarantine, planned later than the old paid-until, starts at the planned start',
    history: [makePayment()],
    paidAt: '2026-12-17T09:00:00.000Z',
    startsAt: '2026-12-25T00:00:00.000Z',
    expectedStart: '2026-12-25T00:00:00.000Z',
    expectedEnd: '2027-01-22T00:00:00.000Z',
  },
  {
    role: 'before quarantine, planned earlier than the old paid-until, resumes the old paid-until',
    history: [cancelled({ currentPeriodEnd: at('2026-12-20T00:00:00.000Z') })],
    paidAt: '2026-12-10T12:00:00.000Z',
    startsAt: '2026-12-15T00:00:00.000Z',
    expectedStart: '2026-12-20T00:00:00.000Z',
    expectedEnd: '2027-01-17T00:00:00.000Z',
  },
  {
    role: 'whose unpaid card check ties with the paid cancelled row, planned later, starts at the planned start',
    history: [
      makePayment({ id: 'sub_card_check', firstFailureAt: null }),
      cancelled(),
    ],
    facts: { sub_card_check: { refunded: false, unpaidCardCheck: true } },
    paidAt: '2026-12-17T09:00:00.000Z',
    startsAt: '2026-12-25T00:00:00.000Z',
    expectedStart: '2026-12-25T00:00:00.000Z',
    expectedEnd: '2027-01-22T00:00:00.000Z',
  },
  {
    role: 'before quarantine, a legacy paid-until equal to the payment moment and later than the old paid-until starts there',
    history: [makePayment()],
    paidAt: '2026-12-17T09:00:00.000Z',
    startsAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-17T09:00:00.000Z',
    expectedEnd: '2027-01-14T09:00:00.000Z',
  },
  {
    role: 'exactly when quarantine starts a start date already past is ignored: counts from the payment',
    history: [makePayment()],
    paidAt: '2026-12-21T00:00:00.000Z',
    startsAt: '2026-12-15T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'exactly when quarantine starts a future start date stands',
    history: [makePayment()],
    paidAt: '2026-12-21T00:00:00.000Z',
    startsAt: '2026-12-25T00:00:00.000Z',
    expectedStart: '2026-12-25T00:00:00.000Z',
    expectedEnd: '2027-01-22T00:00:00.000Z',
  },
];

describe('a checkout carrying a start date after an unpaid lapse', () => {
  it.each(plannedStartCases)(
    '$role',
    ({ history, facts, paidAt, startsAt, expectedStart, expectedEnd }) => {
      const { repo } = repoWith(history, facts);

      const result = Effect.runSync(
        createOrExtend(repo)({
          ...makeCheckout(paidAt),
          startsAt: at(startsAt),
        }),
      );

      expect(result.periodStart).toEqual(at(expectedStart));
      expect(result.periodEnd).toEqual(at(expectedEnd));
    },
  );
});

const liveRow = makePayment({
  id: 'sub_live',
  status: PaymentStatus.Active,
  nextPaymentDate: previousEnd,
  firstFailureAt: null,
  retryAttempt: 0,
});

const liveCases: {
  role: string;
  live: Payment;
  facts?: Record<string, ResumeFacts>;
  paidAt: string;
  expectedStart: string;
  expectedEnd: string;
}[] = [
  {
    role: 'paid early stacks onto the old paid-until',
    live: liveRow,
    paidAt: '2026-12-01T00:00:00.000Z',
    expectedStart: '2026-11-09T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'paid just before quarantine stacks onto the old paid-until',
    live: makePayment({ ...liveRow, status: PaymentStatus.PastDue }),
    paidAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'paid exactly when quarantine starts counts from the payment',
    live: liveRow,
    paidAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'whose current period was refunded counts from the payment',
    live: liveRow,
    facts: { sub_live: { refunded: true, unpaidCardCheck: false } },
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
];

describe('a checkout onto a payment that is still live', () => {
  it.each(liveCases)(
    '$role',
    ({ live, facts, paidAt, expectedStart, expectedEnd }) => {
      const { repo, extended } = repoWith([live], facts, live);

      const result = Effect.runSync(createOrExtend(repo)(makeCheckout(paidAt)));

      expect(result.prolonged).toBe(true);
      expect(result.periodStart).toEqual(at(expectedStart));
      expect(result.periodEnd).toEqual(at(expectedEnd));
      expect(result.nextPaymentDate).toEqual(at(expectedEnd));
      expect(extended[0]?.currentPeriodStart).toEqual(at(expectedStart));
      expect(extended[0]?.currentPeriodEnd).toEqual(at(expectedEnd));
      expect(extended[0]?.nextPaymentDate).toEqual(at(expectedEnd));
    },
  );
});

describe('the order behind each end is recorded', () => {
  it('a new payment records its order with no end before it', () => {
    const { repo, extensions } = repoWith([]);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-10T12:00:00.000Z'),
        moneyRef: 'ord_new',
      }),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_new',
        orderRef: 'ord_new',
        endBefore: null,
        endAfter: at('2027-01-07T12:00:00.000Z'),
      },
    ]);
  });

  it('a checkout stacked on a live payment records the end it moved from', () => {
    const { repo, extensions } = repoWith([liveRow], {}, liveRow);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-01T00:00:00.000Z'),
        moneyRef: 'ord_stack',
      }),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_live',
        orderRef: 'ord_stack',
        endBefore: previousEnd,
        endAfter: at('2027-01-04T00:00:00.000Z'),
      },
    ]);
  });

  it('a card check records no order: it bought no time', () => {
    const { repo, extensions } = repoWith([]);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-10T12:00:00.000Z'),
        moneyRef: 'ord_check',
        firstCharge: 'card_check',
        startsAt: at('2026-12-20T00:00:00.000Z'),
      }),
    );

    expect(extensions).toEqual([]);
  });

  it('a charge without an order reference records nothing', () => {
    const { repo, extensions } = repoWith([]);

    Effect.runSync(
      createOrExtend(repo)(makeCheckout('2026-12-10T12:00:00.000Z')),
    );

    expect(extensions).toEqual([]);
  });
});

describe('a fresh payment records the end before its order', () => {
  it("a checkout that resumes a lapsed payment records that payment's end as the end before it", () => {
    const { repo, extensions } = repoWith([cancelled()]);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        moneyRef: 'ord_resume',
      }),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_new',
        orderRef: 'ord_resume',
        endBefore: previousEnd,
        endAfter: at('2027-01-04T00:00:00.000Z'),
      },
    ]);
  });

  it('a one-time checkout records its order with no end before it', () => {
    const { repo, extensions } = repoWith([makePayment()]);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        recurring: false,
        moneyRef: 'ord_once',
      }),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_new',
        orderRef: 'ord_once',
        endBefore: null,
        endAfter: at('2027-01-14T09:00:00.000Z'),
      },
    ]);
  });
});

const advanceCases: {
  role: string;
  facts?: Record<string, ResumeFacts>;
  creditedAt: string;
  expectedStart: string;
  expectedEnd: string;
}[] = [
  {
    role: 'just before quarantine stacks onto the old paid-until',
    creditedAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'exactly when quarantine starts counts from the charge (the 21 Dec example)',
    creditedAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'whose current period was refunded counts from the charge',
    facts: { sub_live: { refunded: true, unpaidCardCheck: false } },
    creditedAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
];

describe('a renewal or arrears charge credited to a payment', () => {
  it.each(advanceCases)(
    '$role',
    ({ facts, creditedAt, expectedStart, expectedEnd }) => {
      const owing = makePayment({ ...liveRow, status: PaymentStatus.PastDue });
      const { repo, advanced } = repoWith([owing], facts, owing);

      Effect.runSync(
        advanceLocked(repo, 'ord_renew')(
          'sub_live',
          'P28D',
          at(creditedAt),
          () => true,
        ),
      );

      expect(advanced).toEqual([
        {
          currentPeriodStart: at(expectedStart),
          currentPeriodEnd: at(expectedEnd),
          nextPaymentDate: at(expectedEnd),
        },
      ]);
    },
  );

  it('records its order with the end it moved from', () => {
    const { repo, extensions } = repoWith([liveRow], {}, liveRow);

    Effect.runSync(
      advanceLocked(repo, 'ord_renew')(
        'sub_live',
        'P28D',
        at('2026-12-07T00:00:00.000Z'),
        () => true,
      ),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_live',
        orderRef: 'ord_renew',
        endBefore: previousEnd,
        endAfter: at('2027-01-04T00:00:00.000Z'),
      },
    ]);
  });
});

const refundedLive = { sub_live: { refunded: true, unpaidCardCheck: false } };

describe('a credit onto time a refund took back', () => {
  it('a renewal records no end before its order, so its refund never gives that time back', () => {
    const { repo, extensions } = repoWith([liveRow], refundedLive, liveRow);

    Effect.runSync(
      advanceLocked(repo, 'ord_renew')(
        'sub_live',
        'P28D',
        at('2026-12-10T12:00:00.000Z'),
        () => true,
      ),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_live',
        orderRef: 'ord_renew',
        endBefore: null,
        endAfter: at('2027-01-07T12:00:00.000Z'),
      },
    ]);
  });

  it('a checkout onto the live payment records no end before its order', () => {
    const { repo, extensions } = repoWith([liveRow], refundedLive, liveRow);

    Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-10T12:00:00.000Z'),
        moneyRef: 'ord_after_refund',
      }),
    );

    expect(extensions).toEqual([
      {
        id: 'sub_live',
        orderRef: 'ord_after_refund',
        endBefore: null,
        endAfter: at('2027-01-07T12:00:00.000Z'),
      },
    ]);
  });
});
