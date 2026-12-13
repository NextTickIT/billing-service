import { it } from '@effect/vitest';
import { SqlError } from '@effect/sql';
import {
  type DomainEvent,
  type Payment,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Fiber, Logger, Option, TestClock } from 'effect';
import { describe, expect } from 'vitest';

import type { Charge, LedgerApproval } from '@/modules/charge/contracts.js';
import type {
  AdvanceAnchor,
  RetryState,
  PaymentRepo,
} from '@/modules/payment/data-access.js';
import { isLive } from '@/modules/payment/domain.js';
import type { W4pChargeResponse } from '@/modules/wayforpay/contracts.js';
import {
  ForeignManualCheckout,
  makeSchedulerState,
  DAY_MS,
  scheduleTick,
  type SchedulerConfig,
  type SchedulerDeps,
  type SchedulerState,
} from '@/modules/billing/scheduler.js';

interface LapseCalls {
  lapsed: Payment[];
}

const config: SchedulerConfig = {
  intervalSeconds: 60,
  batchSize: 10,
  upcomingChargeNoticeDays: [],
  payNowClaimGraceSeconds: 3600,
};

/** "Now" for every tick: after every fixture's due date, so `findDue`'s rows are due, and
 * on the base row's last retry day (its end + 7 d), before quarantine (docs/35). */
const NOW = new Date('2026-02-08T00:00:00Z');

const baseSub: Payment = {
  id: 'sub-1',
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P1M',
  status: PaymentStatus.Active,
  recurring: true,
  currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
  currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
  nextPaymentDate: new Date('2026-02-01T00:00:00Z'),
  recurringTokenRef: 'tok',
  firstFailureAt: null,
  retryAttempt: 0,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const APPROVED: W4pChargeResponse = {
  transactionStatus: 'Approved',
  createdDate: '1700000000',
};

const die = () => Effect.die('unused');

const sqlError = () => new SqlError.SqlError({ message: 'connection reset' });

/** Records manual-checkout requests and returns a fixed link (keeps makeDeps small). The
 * returned URL/window are illustrative only — the scheduler doesn't assert them (production
 * derives the window from the retry ladder ~7d; the base URL from config). */
const manualCheckoutStub =
  (calls: { manualCheckout: { sub: Payment; now: Date }[] }) =>
  (sub: Payment, now: Date) =>
    Effect.sync(() => {
      calls.manualCheckout.push({ sub, now });
      return {
        checkoutUrl: `https://bill.example/checkout/chk_${sub.id}`,
        windowExpiresAt: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
        cycleOptions: [1],
      };
    });

interface RepoCalls {
  advanced: { id: string; anchor: AdvanceAnchor } | null;
  advances: { id: string; anchor: AdvanceAnchor }[];
  retry: { id: string; state: RetryState } | null;
  renewalFailed: boolean;
  deferred: { id: string; nextPaymentDate: Date }[];
}

/** `deferCharge` mirroring the SQL: only an Active, ladder-free row moves, and only its
 * next date. */
const deferChargeFake =
  (rows: Map<string, Payment>, calls: RepoCalls): PaymentRepo['deferCharge'] =>
  (id, nextPaymentDate) =>
    Effect.sync(() => {
      calls.deferred.push({ id, nextPaymentDate });
      const row = rows.get(id);
      if (row?.status === PaymentStatus.Active && row.retryAttempt === 0) {
        rows.set(id, { ...row, nextPaymentDate });
      }
    });

/**
 * The PaymentRepo mock over a mutable row table: `findDue` hands back the snapshot rows,
 * `lockById` reads the CURRENT row (so a test can move it between phases, as a concurrent
 * prolongation would), and the writes the scheduler drives update the row and record into
 * `calls`. Everything else `die`s (unused on the charge path).
 */
const makeSubsMock = (
  rows: Map<string, Payment>,
  due: readonly Payment[],
  calls: RepoCalls,
): PaymentRepo => ({
  findDue: () => Effect.succeed(due),
  findUpcomingForNotice: () => Effect.succeed([]),
  lockPayer: () => Effect.void,
  lockById: (id) => Effect.sync(() => Option.fromNullable(rows.get(id))),
  advanceAfterSuccess: (id, anchor) =>
    Effect.sync(() => {
      calls.advanced = { id, anchor };
      calls.advances.push({ id, anchor });
      const row = rows.get(id);
      if (row !== undefined) {
        rows.set(id, {
          ...row,
          ...anchor,
          status: PaymentStatus.Active,
          retryAttempt: 0,
          firstFailureAt: null,
        });
      }
    }),
  recordRetry: (id, state) =>
    Effect.sync(() => {
      calls.retry = { id, state };
    }),
  markRenewalFailed: () =>
    Effect.sync(() => {
      calls.renewalFailed = true;
    }),
  findActiveRecurringByExternalUser: die,
  transaction: (effect) => effect,
  findById: die,
  insert: die,
  extend: die,
  findByExternalUser: die,
  recordExtension: () => Effect.void,
  resumeFacts: () =>
    Effect.succeed({ refunded: false, unpaidCardCheck: false }),
  findByContactName: die,
  listAll: die,
  requestCancel: die,
  clearCancelRequest: die,
  markCancelledLapsed: die,
  cancelUpstream: die,
  defer: die,
  deferCharge: deferChargeFake(rows, calls),
  markFirstMoney: () => Effect.void,
  updateToken: die,
  setMethod: die,
  clearToken: die,
  setEmail: () => Effect.succeed(0),
  renameExternalUser: die,
});

interface LedgerCalls {
  advanced: { id: string; anchor: AdvanceAnchor } | null;
  advances: { id: string; anchor: AdvanceAnchor }[];
  claims: Map<string, LedgerApproval>;
}

/** Undo what a failed tx 2 wrote: the rows and the advances it recorded. */
const rollback = (
  rows: Map<string, Payment>,
  snapshot: Map<string, Payment>,
  calls: LedgerCalls,
  advanceCount: number,
) => {
  rows.clear();
  snapshot.forEach((row, id) => rows.set(id, row));
  calls.advances.length = advanceCount;
  calls.advanced = calls.advances.at(-1) ?? null;
};

/**
 * The idempotency ledger, faked with a real transaction's semantics: a claimed key
 * replays its stored result without running; a failed run rolls back the rows and the
 * advance it recorded, and leaves no claim.
 */
const fakeLedger =
  (
    rows: Map<string, Payment>,
    calls: LedgerCalls,
  ): SchedulerDeps['claimAdvance'] =>
  (orderReference) =>
  (effect) =>
    Effect.suspend(() => {
      const prior = calls.claims.get(orderReference);
      if (prior !== undefined) {
        return Effect.succeed(prior);
      }
      const snapshot = new Map(rows);
      const advanceCount = calls.advances.length;
      return effect.pipe(
        Effect.tap((result) => {
          calls.claims.set(orderReference, result);
        }),
        Effect.tapError(() =>
          Effect.sync(() => {
            rollback(rows, snapshot, calls, advanceCount);
          }),
        ),
      );
    });

/** A prolongation landing: the row is paid through `end`. */
const prolongTo = (rows: Map<string, Payment>, sub: Payment, end: string) =>
  rows.set(sub.id, {
    ...sub,
    currentPeriodEnd: new Date(end),
    nextPaymentDate: new Date(end),
  });

interface DepsOptions {
  readonly response?: W4pChargeResponse;
  readonly upstreamCancelled?: boolean;
  /** Runs inside the charge HTTP call, before it answers: the phase-2 window in which a
   * prolongation can commit while the scheduler holds no lock. */
  readonly duringCharge?: (rows: Map<string, Payment>) => void;
  /** Runs inside the `upstreamCancelled` call (a SendPulse round trip with no lock held):
   * the window in which a pay-now settlement can commit before the locked decision. */
  readonly duringUpstreamCheck?: (rows: Map<string, Payment>) => void;
  /** The near-due guard's claim lookup; recorded into `calls.claimLookups`. */
  readonly recentProlongClaim?: SchedulerDeps['recentProlongClaim'];
  /** How many ingest calls fail with a SqlError before one succeeds. */
  readonly ingestFailures?: number;
  /** Extra due rows beside `sub`. */
  readonly others?: readonly Payment[];
}

const upstreamFake =
  (
    rows: Map<string, Payment>,
    options: DepsOptions,
  ): SchedulerDeps['upstreamCancelled'] =>
  () =>
    Effect.sync(() => {
      options.duringUpstreamCheck?.(rows);
      return options.upstreamCancelled ?? false;
    });

/** The recording `recentProlongClaim`: logs each lookup, answers from the option (None
 * by default). */
const recordingClaim =
  (
    lookups: { id: string; since: Date }[],
    options: DepsOptions,
  ): SchedulerDeps['recentProlongClaim'] =>
  (payment, since) =>
    Effect.suspend(() => {
      lookups.push({ id: payment.id, since });
      return options.recentProlongClaim === undefined
        ? Effect.succeed(Option.none())
        : options.recentProlongClaim(payment, since);
    });

const makeCalls = () => ({
  advanced: null as { id: string; anchor: AdvanceAnchor } | null,
  advances: [] as { id: string; anchor: AdvanceAnchor }[],
  retry: null as { id: string; state: RetryState } | null,
  renewalFailed: false,
  deferred: [] as { id: string; nextPaymentDate: Date }[],
  claimLookups: [] as { id: string; since: Date }[],
  ingested: [] as Charge[],
  ingestAttempts: 0,
  published: [] as DomainEvent[],
  manualCheckout: [] as { sub: Payment; now: Date }[],
  charged: [] as { orderReference: string; amount: number }[],
  cancelledUpstream: [] as Payment[],
  claims: new Map<string, LedgerApproval>(),
});

const makeDeps = (sub: Payment, options: DepsOptions = {}) => {
  const lapseCalls: LapseCalls = { lapsed: [] };
  const due = [sub, ...(options.others ?? [])];
  const rows = new Map(due.map((row) => [row.id, row]));
  const calls = makeCalls();
  let failuresLeft = options.ingestFailures ?? 0;
  const subs = makeSubsMock(rows, due, calls);
  const deps: SchedulerDeps = {
    subs,
    client: {
      charge: (request) =>
        Effect.sync(() => {
          calls.charged.push({
            orderReference: request.orderReference,
            amount: request.amount,
          });
          options.duringCharge?.(rows);
          return options.response ?? APPROVED;
        }),
    },
    ingest: (event) =>
      Effect.suspend(() => {
        calls.ingestAttempts += 1;
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          return Effect.fail(sqlError());
        }
        calls.ingested.push(event);
        return Effect.void;
      }),
    publish: (event) =>
      Effect.sync(() => {
        calls.published.push(event);
      }),
    lapse: (payment) =>
      Effect.sync(() => {
        lapseCalls.lapsed.push(payment);
      }),
    upstreamCancelled: upstreamFake(rows, options),
    cancelUpstream: (payment) =>
      Effect.sync(() => void calls.cancelledUpstream.push(payment)),
    createManualCheckout: manualCheckoutStub(calls),
    claimAdvance: fakeLedger(rows, calls),
    mintPayNow: () => Effect.die('unused'),
    recentProlongClaim: recordingClaim(calls.claimLookups, options),
  };
  return { deps, calls, lapseCalls, rows };
};

/** One tick at `at` (default NOW). Forked, and the test clock run forward, so the bounded
 * tx 2 retry's backoff elapses instead of hanging the test. */
const tick = (
  deps: SchedulerDeps,
  state: SchedulerState = makeSchedulerState(),
  at: Date = NOW,
  cfg: SchedulerConfig = config,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at.getTime());
    const fiber = yield* Effect.fork(scheduleTick(deps, cfg, state));
    yield* TestClock.adjust('1 minute');
    return yield* Fiber.join(fiber);
  });

const textOf = (message: unknown): string =>
  Array.isArray(message) ? message.join(' ') : String(message);

/** Run `effect` with every log message captured into `logs`. */
const capturingLogs = <A, E>(
  logs: string[],
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, E> => {
  const logger = Logger.make(({ message }) => {
    logs.push(textOf(message));
  });
  return effect.pipe(
    Effect.provide(Logger.replace(Logger.defaultLogger, logger)),
  );
};

const countOf = (logs: readonly string[], text: string): number =>
  logs.filter((line) => line.includes(text)).length;

it.effect(
  'a contact cancelled upstream is cancelled locally and never charged',
  () =>
    Effect.gen(function* () {
      const { deps, calls, lapseCalls } = makeDeps(baseSub, {
        upstreamCancelled: true,
      });

      yield* tick(deps);

      expect(calls.cancelledUpstream.map((s) => s.id)).toEqual(['sub-1']);
      expect(calls.charged).toHaveLength(0);
      expect(calls.advanced).toBeNull();
      expect(calls.retry).toBeNull();
      expect(calls.renewalFailed).toBe(false);
      expect(lapseCalls.lapsed).toHaveLength(0);
    }),
);

it.effect(
  'an approved charge advances the subscription and records the payment',
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub);

      yield* tick(deps);

      expect(calls.advanced?.id).toBe('sub-1');
      expect(
        calls.advanced?.anchor.nextPaymentDate.toISOString().slice(0, 10),
      ).toBe('2026-03-01');
      expect(calls.ingested).toHaveLength(1);
      expect(calls.published).toHaveLength(0);
      expect([...calls.claims.keys()]).toEqual([
        `sub_sub-1_${baseSub.nextPaymentDate.getTime().toString()}`,
      ]);
    }),
);

it.effect(
  'an approved charge is ingested with what the advance credited: window, next date, metadata',
  () =>
    Effect.gen(function* () {
      const sub: Payment = { ...baseSub, metadata: { planCode: 'half_year' } };
      const { deps, calls } = makeDeps(sub);

      yield* tick(deps);

      // Paid on 2026-03-01 for the month that began when the last one ended (2026-02-01).
      expect(calls.ingested[0]?.settlement).toEqual({
        // The terms it was charged on: the due row's period and method.
        period: 'P1M',
        method: 0,
        periodStart: new Date('2026-02-01T00:00:00Z'),
        periodEnd: new Date('2026-03-01T00:00:00Z'),
        nextPaymentDate: new Date('2026-03-01T00:00:00Z'),
        metadata: { planCode: 'half_year' },
        // The card stays on file, so the next renewal autocharges the row's price again.
        nextAmount: 30000,
        // Credited to the payment it charged.
        paymentId: 'sub-1',
        // Approved when the tick charged (the provider answered at once).
        approvedAt: NOW,
      });
    }),
);

/** When the provider approved a charge it took a while to answer: after the tick began. */
const APPROVED_LATER = new Date('2026-02-08T00:07:00Z');

it.effect(
  "an approved charge is stamped with the provider's approval, not the tick's start",
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub);
      const slow: SchedulerDeps = {
        ...deps,
        client: {
          charge: (request) =>
            TestClock.setTime(APPROVED_LATER.getTime()).pipe(
              Effect.andThen(deps.client.charge(request)),
            ),
        },
      };

      yield* tick(slow);

      expect(calls.ingested[0]?.occurredAt).toEqual(APPROVED_LATER);
      expect(calls.ingested[0]?.settlement?.approvedAt).toEqual(APPROVED_LATER);
    }),
);

/** When the credit got each of its locks, in order, after the provider approved: each
 * waited on another writer holding it. */
const PAYER_LOCKED = new Date('2026-02-08T00:07:00Z');
const CHARGED_LOCKED = new Date('2026-02-08T00:08:00Z');
const REPLACEMENT_LOCKED = new Date('2026-02-08T00:09:00Z');

/** The payer's live payment bought after a cancel closed the charged one mid-charge. */
const replacement: Payment = { ...baseSub, id: 'sub-2' };

it.effect(
  "an approved charge is stamped once its credit holds every lock: the payer's, the charged row's and the replacement's",
  () =>
    Effect.gen(function* () {
      let approved = false;
      const { deps, calls, rows } = makeDeps(baseSub, {
        duringCharge: (r) => {
          approved = true;
          r.set('sub-1', {
            ...baseSub,
            status: PaymentStatus.Cancelled,
            cancelRequestedAt: NOW,
          });
          r.set('sub-2', replacement);
        },
      });
      const lockedAt: Record<string, Date> = {
        'sub-1': CHARGED_LOCKED,
        'sub-2': REPLACEMENT_LOCKED,
      };
      const waiting: SchedulerDeps = {
        ...deps,
        subs: {
          ...deps.subs,
          lockPayer: () =>
            approved ? TestClock.setTime(PAYER_LOCKED.getTime()) : Effect.void,
          lockById: (id) =>
            (approved && lockedAt[id] !== undefined
              ? TestClock.setTime(lockedAt[id].getTime())
              : Effect.void
            ).pipe(Effect.andThen(deps.subs.lockById(id))),
          findActiveRecurringByExternalUser: () =>
            Effect.sync(() => Option.fromNullable(rows.get('sub-2'))),
        },
      };

      yield* tick(waiting);

      expect(calls.ingested[0]?.settlement?.paymentId).toBe('sub-2');
      expect(calls.ingested[0]?.occurredAt).toEqual(REPLACEMENT_LOCKED);
      expect(calls.ingested[0]?.settlement?.approvedAt).toEqual(
        REPLACEMENT_LOCKED,
      );
    }),
);

it.effect(
  'an approved charge whose row vanished before the advance is ingested with no snapshot',
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub, {
        duringCharge: (rows) => {
          rows.delete('sub-1');
        },
      });

      yield* tick(deps);

      expect(calls.ingested).toHaveLength(1);
      expect(calls.ingested[0]).not.toHaveProperty('settlement');
    }),
);

it.effect(
  'AC 4: stored renewal terms 5000/P4W charge 5000 and advance by P4W',
  () =>
    Effect.gen(function* () {
      const sub: Payment = { ...baseSub, amount: 5000, period: 'P4W' };
      const { deps, calls } = makeDeps(sub);

      yield* tick(deps);

      expect(calls.charged.map((c) => c.amount)).toEqual([5000]);
      // 2026-02-01 + 28 days.
      expect(calls.advanced?.anchor.currentPeriodEnd.toISOString()).toBe(
        '2026-03-01T00:00:00.000Z',
      );
    }),
);

it.effect(
  'a declined charge schedules the first retry (charge_retry_failed)',
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub, {
        response: {
          transactionStatus: 'Declined',
          reason: 'Insufficient funds',
        },
      });

      yield* tick(deps);

      expect(calls.retry?.state.retryAttempt).toBe(1);
      expect(calls.published[0]?.name).toBe('charge_retry_failed');
      expect(calls.ingested).toHaveLength(0);
    }),
);

it.effect('a declined charge on the final attempt emits renewal_failed', () =>
  Effect.gen(function* () {
    const sub: Payment = {
      ...baseSub,
      status: PaymentStatus.PastDue,
      retryAttempt: 4,
      firstFailureAt: new Date('2026-02-01T00:00:00Z'),
    };
    const { deps, calls } = makeDeps(sub, {
      response: { transactionStatus: 'Declined', reason: 'gone' },
    });

    yield* tick(deps);

    expect(calls.renewalFailed).toBe(true);
    expect(calls.published[0]?.name).toBe('renewal_failed');
  }),
);

/**
 * AC-8: a retry-success must advance from the period ANCHOR (`currentPeriodEnd`),
 * not from `nextPaymentDate` (the retry date). The payment was due 2026-02-01
 * (anchor). After a failure + 7-day retry at 2026-02-08, success must still yield
 * nextPaymentDate = 2026-03-01 (anchor + period), not 2026-03-08 (retry + period).
 */
it.effect(
  'AC-8: retry-success advances from the anchor, not the retry date',
  () =>
    Effect.gen(function* () {
      const sub: Payment = {
        ...baseSub,
        status: PaymentStatus.PastDue,
        // anchor stays at 2026-02-01 (currentPeriodEnd)
        currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
        // retry scheduled for 7 days later
        nextPaymentDate: new Date('2026-02-08T00:00:00Z'),
        firstFailureAt: new Date('2026-02-01T00:00:00Z'),
        retryAttempt: 4,
      };
      const { deps, calls } = makeDeps(sub);

      yield* tick(deps);

      // Must advance from anchor (2026-02-01) → 2026-03-01, NOT from retry date
      expect(
        calls.advanced?.anchor.nextPaymentDate.toISOString().slice(0, 10),
      ).toBe('2026-03-01');
      expect(
        calls.advanced?.anchor.currentPeriodStart.toISOString().slice(0, 10),
      ).toBe('2026-02-01');
      expect(
        calls.advanced?.anchor.currentPeriodEnd.toISOString().slice(0, 10),
      ).toBe('2026-03-01');
    }),
);

/**
 * F-D: a fresh checkout sets currentPeriodStart=paidAt, currentPeriodEnd=nextPaymentDate.
 */
it.effect(
  'AC-8 fresh-checkout: new payment has non-null anchors from paidAt',
  () =>
    Effect.gen(function* () {
      const sub: Payment = {
        ...baseSub,
        currentPeriodStart: new Date('2026-01-15T00:00:00Z'),
        currentPeriodEnd: new Date('2026-02-15T00:00:00Z'),
        nextPaymentDate: new Date('2026-02-15T00:00:00Z'),
      };
      const { deps, calls } = makeDeps(sub);

      yield* tick(deps, makeSchedulerState(), new Date('2026-02-16T00:00:00Z'));

      // Advances from the anchor (2026-02-15) → 2026-03-15
      expect(
        calls.advanced?.anchor.nextPaymentDate.toISOString().slice(0, 10),
      ).toBe('2026-03-15');
    }),
);

it.effect('a cancel-pending payment lapses instead of being charged', () =>
  Effect.gen(function* () {
    const sub: Payment = {
      ...baseSub,
      cancelRequestedAt: new Date('2026-01-20T00:00:00Z'),
      metadata: null,
    };
    const { deps, calls, lapseCalls } = makeDeps(sub);

    yield* tick(deps);

    expect(lapseCalls.lapsed).toHaveLength(1);
    expect(lapseCalls.lapsed[0]?.id).toBe('sub-1');
    // No charge was attempted and no payment was advanced or published
    expect(calls.charged).toHaveLength(0);
    expect(calls.advanced).toBeNull();
    expect(calls.ingested).toHaveLength(0);
    expect(calls.published).toHaveLength(0);
  }),
);

it.effect('a normal due payment is charged (lapse branch not taken)', () =>
  Effect.gen(function* () {
    // baseSub has cancelRequestedAt: null — normal path
    const { deps, calls, lapseCalls } = makeDeps(baseSub);

    yield* tick(deps);

    expect(lapseCalls.lapsed).toHaveLength(0);
    expect(calls.advanced?.id).toBe('sub-1');
    expect(calls.ingested).toHaveLength(1);
  }),
);

it.effect(
  'a token-less (crypto) due payment prompts manual pay instead of charging',
  () =>
    Effect.gen(function* () {
      const sub: Payment = { ...baseSub, recurringTokenRef: null };
      const { deps, calls } = makeDeps(sub);
      // A token-less payment must NEVER hit the gateway charge.
      const guarded: SchedulerDeps = {
        ...deps,
        client: {
          charge: () =>
            Effect.die('charge must not run for a token-less payment'),
        },
      };

      yield* tick(guarded);

      // Our internal checkout link was minted and a manual-pay prompt was emitted.
      expect(calls.manualCheckout).toHaveLength(1);
      expect(calls.published).toHaveLength(1);
      expect(calls.published[0]?.name).toBe('payment_manual_required');
      expect(
        (calls.published[0]?.payload as { checkoutUrl?: unknown }).checkoutUrl,
      ).toContain('/checkout/');
      // It rides the SAME retry ladder — first prompt schedules the next attempt, and
      // the event says which prompt this is, so a flow can word the last one
      // differently from the first. Matches the number recordRetry stores.
      expect(
        (calls.published[0]?.payload as { attempt?: unknown }).attempt,
      ).toBe(1);
      expect(calls.retry?.state.retryAttempt).toBe(1);
      // And when the next reminder comes: the very date recordRetry just wrote.
      expect(
        (calls.published[0]?.payload as { nextRetryDate?: unknown })
          .nextRetryDate,
      ).toBe(calls.retry?.state.nextPaymentDate.toISOString());
      // No autocharge / advance happened.
      expect(calls.ingested).toHaveLength(0);
      expect(calls.advanced).toBeNull();
    }),
);

it.effect(
  'a token-less payment past the last attempt emits renewal_failed (no prompt)',
  () =>
    Effect.gen(function* () {
      const sub: Payment = {
        ...baseSub,
        recurringTokenRef: null,
        status: PaymentStatus.PastDue,
        retryAttempt: 4,
        firstFailureAt: new Date('2026-02-01T00:00:00Z'),
      };
      const { deps, calls } = makeDeps(sub);

      yield* tick(deps);

      expect(calls.renewalFailed).toBe(true);
      expect(calls.published[0]?.name).toBe('renewal_failed');
      // The giving-up tick must not mint a link or prompt again.
      expect(calls.manualCheckout).toHaveLength(0);
    }),
);

it.effect(
  'a manual prompt is not recorded when a prolongation moved the row meanwhile',
  () =>
    Effect.gen(function* () {
      const sub: Payment = { ...baseSub, recurringTokenRef: null };
      const { deps, calls, rows } = makeDeps(sub);
      const moving: SchedulerDeps = {
        ...deps,
        // The link mint is the phase-2 window for a token-less renewal.
        createManualCheckout: (s, now) =>
          deps.createManualCheckout(s, now).pipe(
            Effect.tap(() => {
              prolongTo(rows, sub, '2026-03-01T00:00:00Z');
            }),
          ),
      };

      yield* tick(moving);

      expect(calls.manualCheckout).toHaveLength(1);
      expect(calls.published).toHaveLength(0);
      expect(calls.retry).toBeNull();
    }),
);

// ── T19: lock scope, attempt claims and the decline guard ───────────────────────────

it.effect(
  'the pre-charge lock finds the payment no longer due: no charge at all',
  () =>
    Effect.gen(function* () {
      const { deps, calls, rows } = makeDeps(baseSub);
      // A prolongation committed after findDue's snapshot: the locked row is paid ahead.
      rows.set(baseSub.id, {
        ...baseSub,
        currentPeriodEnd: new Date('2026-04-01T00:00:00Z'),
        nextPaymentDate: new Date('2026-04-01T00:00:00Z'),
      });

      yield* tick(deps);

      expect(calls.charged).toHaveLength(0);
      expect(calls.advanced).toBeNull();
      expect(calls.retry).toBeNull();
    }),
);

it.effect(
  'the pre-charge lock sees a changed cancel state: no charge, no lapse',
  () =>
    Effect.gen(function* () {
      const { deps, calls, lapseCalls, rows } = makeDeps(baseSub);
      rows.set(baseSub.id, {
        ...baseSub,
        cancelRequestedAt: new Date('2026-02-20T00:00:00Z'),
      });

      yield* tick(deps);

      expect(calls.charged).toHaveLength(0);
      expect(lapseCalls.lapsed).toHaveLength(0);
    }),
);

it.effect(
  'the charge uses the locked terms and token, not the findDue snapshot',
  () =>
    Effect.gen(function* () {
      const { deps, calls, rows } = makeDeps(baseSub);
      // Same due date, but a prolongation adopted new terms after the snapshot.
      rows.set(baseSub.id, { ...baseSub, amount: 5000, period: 'P4W' });

      yield* tick(deps);

      expect(calls.charged.map((c) => c.amount)).toEqual([5000]);
      expect(calls.advanced?.anchor.currentPeriodEnd.toISOString()).toBe(
        '2026-03-01T00:00:00.000Z',
      );
    }),
);

it.effect(
  'two Approved results for the same orderReference advance once (ledger replay)',
  () =>
    Effect.gen(function* () {
      const { deps, calls, rows } = makeDeps(baseSub);

      yield* tick(deps);
      // A duplicate attempt from the same snapshot: the row is put back as it was, so
      // the second tick charges the SAME orderReference again.
      rows.set(baseSub.id, baseSub);
      yield* tick(deps);

      expect(calls.charged.map((c) => c.orderReference)).toEqual([
        calls.charged[0]?.orderReference,
        calls.charged[0]?.orderReference,
      ]);
      expect(calls.advances).toHaveLength(1);
      expect(calls.ingested).toHaveLength(1);
    }),
);

it.effect('two different orderReferences advance twice', () =>
  Effect.gen(function* () {
    const { deps, calls } = makeDeps(baseSub);

    yield* tick(deps);
    // The next cycle: the row now falls due on 2026-03-01, a new orderReference.
    yield* tick(deps, makeSchedulerState(), new Date('2026-03-02T00:00:00Z'));

    expect(new Set(calls.charged.map((c) => c.orderReference)).size).toBe(2);
    expect(calls.advances).toHaveLength(2);
    expect(calls.advances[1]?.anchor.currentPeriodEnd.toISOString()).toBe(
      '2026-04-01T00:00:00.000Z',
    );
  }),
);

it.effect(
  'a prolongation committed during the charge is stacked on, not overwritten',
  () =>
    Effect.gen(function* () {
      const prolongedEnd = new Date('2026-03-01T00:00:00Z');
      const { deps, calls } = makeDeps(baseSub, {
        duringCharge: (rows) =>
          rows.set(baseSub.id, {
            ...baseSub,
            currentPeriodEnd: prolongedEnd,
            nextPaymentDate: prolongedEnd,
          }),
      });

      yield* tick(deps);

      // tx 2 re-reads under the lock: the charged P1M lands on top of the prolonged end.
      expect(calls.advanced?.anchor.currentPeriodEnd.toISOString()).toBe(
        '2026-04-01T00:00:00.000Z',
      );
      expect(calls.ingested).toHaveLength(1);
    }),
);

it.effect(
  'a decline is recorded when the locked due date is equal-valued (a distinct Date)',
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub, {
        response: { transactionStatus: 'Declined', reason: 'no funds' },
        duringCharge: (rows) =>
          rows.set(baseSub.id, {
            ...baseSub,
            nextPaymentDate: new Date(baseSub.nextPaymentDate.getTime()),
            currentPeriodEnd: new Date(baseSub.currentPeriodEnd.getTime()),
          }),
      });

      yield* tick(deps);

      expect(calls.retry?.state.retryAttempt).toBe(1);
      expect(calls.published.map((e) => e.name)).toEqual([
        'charge_retry_failed',
      ]);
    }),
);

it.effect(
  'a decline is skipped, event and all, when a prolongation moved the row meanwhile',
  () =>
    Effect.gen(function* () {
      const { deps, calls } = makeDeps(baseSub, {
        response: { transactionStatus: 'Declined', reason: 'no funds' },
        duringCharge: (rows) =>
          rows.set(baseSub.id, {
            ...baseSub,
            currentPeriodEnd: new Date('2026-03-01T00:00:00Z'),
            nextPaymentDate: new Date('2026-03-01T00:00:00Z'),
          }),
      });

      yield* tick(deps);

      expect(calls.retry).toBeNull();
      expect(calls.renewalFailed).toBe(false);
      expect(calls.published).toHaveLength(0);
    }),
);

// ── X12 / N5: tx 2 retry, the anomaly alert and the in-process skip set ─────────────

it.effect(
  'X12: a failed ingest in tx 2 rolls back and the bounded retry records it once',
  () =>
    Effect.gen(function* () {
      const logs: string[] = [];
      const { deps, calls } = makeDeps(baseSub, { ingestFailures: 1 });

      yield* capturingLogs(logs, tick(deps));

      expect(calls.ingestAttempts).toBe(2);
      expect(calls.advances).toHaveLength(1);
      expect(calls.ingested).toHaveLength(1);
      expect(calls.claims.size).toBe(1);
      expect(countOf(logs, 'SETTLEMENT_ANOMALY')).toBe(0);
    }),
);

it.effect(
  'N5: retries exhausted → SETTLEMENT_ANOMALY, no advance, and the sub is never re-charged until restart',
  () =>
    Effect.gen(function* () {
      const logs: string[] = [];
      const other: Payment = {
        ...baseSub,
        id: 'sub-2',
        externalUserId: 'sp:2',
      };
      const { deps, calls } = makeDeps(baseSub, {
        ingestFailures: 1000,
        others: [other],
      });
      const state = makeSchedulerState();

      yield* capturingLogs(logs, tick(deps, state));

      // One try plus three retries for each due sub, all rolled back.
      expect([
        calls.ingestAttempts,
        calls.advances.length,
        calls.claims.size,
      ]).toEqual([8, 0, 0]);
      expect(
        countOf(
          logs,
          'SETTLEMENT_ANOMALY scheduler: approved charge not recorded',
        ),
      ).toBe(2);
      expect(state.unrecorded).toEqual(new Set(['sub-1', 'sub-2']));
      expect(calls.charged).toHaveLength(2);

      // The next tick in the same process charges neither again.
      yield* capturingLogs(logs, tick(deps, state));
      expect(calls.charged).toHaveLength(2);
      expect(
        countOf(logs, 'scheduler: skipped, unrecorded approved charge pending'),
      ).toBe(2);

      // A restart starts with an empty set: one retry, which alerts again if it fails.
      yield* capturingLogs(logs, tick(deps, makeSchedulerState()));
      expect(calls.charged).toHaveLength(4);
    }),
);

it.effect(
  'N5: the skip set holds only the failed sub; others still charge',
  () =>
    Effect.gen(function* () {
      const other: Payment = {
        ...baseSub,
        id: 'sub-2',
        externalUserId: 'sp:2',
      };
      const { deps, calls } = makeDeps(baseSub, { others: [other] });
      const state = makeSchedulerState();
      state.unrecorded.add('sub-1');

      yield* tick(deps, state);

      expect(calls.charged.map((c) => c.orderReference)).toEqual([
        `sub_sub-2_${baseSub.nextPaymentDate.getTime().toString()}`,
      ]);
      expect(calls.advances.map((a) => a.id)).toEqual(['sub-2']);
    }),
);

it.effect(
  'a manual link that must not be sent withholds the prompt but still advances the ladder',
  () =>
    Effect.gen(function* () {
      const sub: Payment = { ...baseSub, recurringTokenRef: null };
      const { deps, calls } = makeDeps(sub);
      const foreign: SchedulerDeps = {
        ...deps,
        createManualCheckout: (s) =>
          Effect.fail(
            new ForeignManualCheckout({
              paymentId: s.id,
              idempotencyKey: 'manual:sub-1:0',
            }),
          ),
      };

      yield* tick(foreign);

      expect(calls.published).toHaveLength(0);
      expect(calls.retry?.state.retryAttempt).toBe(1);
    }),
);

it.effect('a later manual prompt carries its own attempt number', () =>
  Effect.gen(function* () {
    // Second time around the ladder: the customer ignored prompt 1. Without the attempt
    // number every prompt is byte-identical to the flow, so it cannot escalate and the
    // customer sees the same message again with no sign the window is closing.
    const sub: Payment = {
      ...baseSub,
      recurringTokenRef: null,
      retryAttempt: 1,
      firstFailureAt: new Date('2026-01-01T00:00:00Z'),
    };
    const { deps, calls } = makeDeps(sub);

    yield* tick(deps);

    expect(calls.published[0]?.name).toBe('payment_manual_required');
    expect((calls.published[0]?.payload as { attempt?: unknown }).attempt).toBe(
      2,
    );
    expect(calls.retry?.state.retryAttempt).toBe(2);
    // Day 3 of the 0/1/3/5/7 ladder, anchored on the first failure.
    expect(
      (calls.published[0]?.payload as { nextRetryDate?: unknown })
        .nextRetryDate,
    ).toBe('2026-01-04T00:00:00.000Z');
  }),
);
// ---- near-due pay-now guard (B9) ----

/** The due date: on time, so `nextPaymentDate === currentPeriodEnd`. */
const DUE = baseSub.nextPaymentDate;
/** The deciding tick, five minutes after the due date. */
const T = new Date(DUE.getTime() + 5 * 60_000);
const DEFERRED_UNTIL = new Date(T.getTime() + DAY_MS);
/** The first tick after the deferral elapsed. */
const NEXT_DAY = new Date(DEFERRED_UNTIL.getTime() + 60_000);
/** The end a settled pay-now checkout stacks to: one period on the anchor. */
const SETTLED_END = new Date('2026-03-01T00:00:00Z');
const minutesBefore = (at: Date, n: number) =>
  new Date(at.getTime() - n * 60_000);
const cryptoSub: Payment = { ...baseSub, method: 1, recurringTokenRef: null };

interface Claim {
  at: Date | null;
}

/** A prolong session the buyer claimed at `claim.at` (never, when null). Mirrors the SQL:
 * Some only while the claim is at or after `since`, i.e. within the grace. */
const claimFake =
  (claim: Claim): SchedulerDeps['recentProlongClaim'] =>
  (_sub, since) =>
    Effect.sync(() =>
      claim.at !== null && claim.at.getTime() >= since.getTime()
        ? Option.some({ sessionId: 'chk_paynow', claimedAt: claim.at })
        : Option.none(),
    );

/** `findDue` over the CURRENT rows, as the SQL reads them: live and due by `now`. */
const liveDue = (
  deps: SchedulerDeps,
  rows: Map<string, Payment>,
): SchedulerDeps => ({
  ...deps,
  subs: {
    ...deps.subs,
    findDue: (now) =>
      Effect.sync(() =>
        [...rows.values()].filter(
          (row) =>
            isLive(row) && row.nextPaymentDate.getTime() <= now.getTime(),
        ),
      ),
  },
});

/** A guard fixture: `sub` with a claim at `claimedAt`, and `findDue` over the live rows. */
const guardFixture = (
  sub: Payment,
  claimedAt: Date | null,
  options: DepsOptions = {},
) => {
  const claim: Claim = { at: claimedAt };
  const made = makeDeps(sub, {
    ...options,
    recentProlongClaim: claimFake(claim),
  });
  return { ...made, claim, deps: liveDue(made.deps, made.rows) };
};

/** The pay-now checkout settles: one period stacked, the session no longer Pending. */
const settle = (rows: Map<string, Payment>, sub: Payment, claim: Claim) => {
  rows.set(sub.id, {
    ...sub,
    currentPeriodEnd: SETTLED_END,
    nextPaymentDate: SETTLED_END,
    retryAttempt: 0,
  });
  claim.at = null;
};

const deferrals = (published: readonly DomainEvent[]) =>
  published.filter((event) => event.name === 'charge_deferred');

const guardDefersCard = () =>
  Effect.gen(function* () {
    const { deps, calls, rows, claim } = guardFixture(
      baseSub,
      minutesBefore(T, 30),
    );

    yield* tick(deps, makeSchedulerState(), T);

    expect(calls.charged).toHaveLength(0);
    expect(calls.deferred).toEqual([
      { id: 'sub-1', nextPaymentDate: DEFERRED_UNTIL },
    ]);
    expect(calls.claimLookups).toEqual([
      { id: 'sub-1', since: minutesBefore(T, 60) },
    ]);
    expect(calls.published.map((event) => event.name)).toEqual([
      'charge_deferred',
    ]);
    expect(calls.published[0]?.payload).toEqual({
      paymentId: 'sub-1',
      method: 0,
      dueDate: DUE.toISOString(),
      deferredUntil: DEFERRED_UNTIL.toISOString(),
      graceSeconds: 3600,
      sessionId: 'chk_paynow',
      claimedAt: claim.at?.toISOString(),
    });
    expect(calls.ingested).toHaveLength(0);
    expect(calls.retry).toBeNull();
    expect(rows.get('sub-1')?.currentPeriodEnd).toEqual(DUE);
  });

/** One tick at T with the claim at `claimedAt`: the sub is charged, never deferred. */
const chargedOnTime = (
  sub: Payment,
  claimedAt: Date | null,
  lookups: number,
  cfg: SchedulerConfig = config,
) =>
  Effect.gen(function* () {
    const { deps, calls } = guardFixture(sub, claimedAt);

    yield* tick(deps, makeSchedulerState(), T, cfg);

    expect(calls.claimLookups).toHaveLength(lookups);
    expect(calls.charged).toHaveLength(1);
    expect(calls.deferred).toHaveLength(0);
    expect(deferrals(calls.published)).toHaveLength(0);
  });

const guardDeferredDayCharges = () =>
  Effect.gen(function* () {
    const { deps, calls, rows, claim } = guardFixture(
      baseSub,
      minutesBefore(T, 30),
    );
    yield* tick(deps, makeSchedulerState(), T);
    expect(rows.get('sub-1')?.nextPaymentDate).toEqual(DEFERRED_UNTIL);

    // A fresh press again: the guard must stay out (next > end after the push).
    claim.at = minutesBefore(DEFERRED_UNTIL, 10);
    yield* tick(deps, makeSchedulerState(), NEXT_DAY);

    expect(calls.claimLookups).toHaveLength(1);
    expect(calls.charged).toEqual([
      {
        orderReference: `sub_sub-1_${DEFERRED_UNTIL.getTime().toString()}`,
        amount: 30000,
      },
    ]);
    expect(deferrals(calls.published)).toHaveLength(1);
    // The success stacks on the anchor, so the cadence stays on the due date.
    expect(calls.advanced?.anchor.nextPaymentDate).toEqual(SETTLED_END);
  });

const guardDefersCrypto = () =>
  Effect.gen(function* () {
    const { deps, calls } = guardFixture(cryptoSub, minutesBefore(T, 30));

    yield* tick(deps, makeSchedulerState(), T);

    expect(calls.manualCheckout).toHaveLength(0);
    expect(calls.deferred).toEqual([
      { id: 'sub-1', nextPaymentDate: DEFERRED_UNTIL },
    ]);
    expect(calls.published.map((event) => event.name)).toEqual([
      'charge_deferred',
    ]);

    yield* tick(deps, makeSchedulerState(), NEXT_DAY);

    expect(calls.manualCheckout).toHaveLength(1);
    expect(calls.published.map((event) => event.name)).toEqual([
      'charge_deferred',
      'payment_manual_required',
    ]);
    expect(calls.charged).toHaveLength(0);
  });

/** Nothing happened: no charge, prompt, deferral or event, and one 'payment moved' line. */
const expectMovedNoop = (
  calls: ReturnType<typeof makeCalls>,
  logs: readonly string[],
) => {
  // The discriminating assertion: the pre-guard path charged the stale earlier read.
  expect(calls.charged).toHaveLength(0);
  expect(calls.manualCheckout).toHaveLength(0);
  expect(calls.deferred).toHaveLength(0);
  expect(calls.published).toHaveLength(0);
  expect(calls.ingested).toHaveLength(0);
  expect(countOf(logs, 'scheduler: skipped, payment moved')).toBe(1);
};

const settledDuringUpstreamCheck = () =>
  Effect.gen(function* () {
    const claim: Claim = { at: minutesBefore(T, 30) };
    const { deps, calls } = makeDeps(baseSub, {
      recentProlongClaim: claimFake(claim),
      duringUpstreamCheck: (rows) => {
        settle(rows, baseSub, claim);
      },
    });
    const logs: string[] = [];

    yield* capturingLogs(logs, tick(deps, makeSchedulerState(), T));

    expectMovedNoop(calls, logs);
  });

/** `lockById` that settles the row on its `nth` call (1 = recheckDue, 2 = the decision). */
const settlingAtLock = (
  made: ReturnType<typeof guardFixture>,
  nth: number,
): SchedulerDeps => {
  let locks = 0;
  const { lockById } = made.deps.subs;
  return {
    ...made.deps,
    subs: {
      ...made.deps.subs,
      lockPayer: () => Effect.void,
      lockById: (id) =>
        Effect.suspend(() => {
          locks += 1;
          if (locks === nth) settle(made.rows, baseSub, made.claim);
          return lockById(id);
        }),
    },
  };
};

const settledAtDecisionLock = () =>
  Effect.gen(function* () {
    const made = guardFixture(baseSub, minutesBefore(T, 30));
    const logs: string[] = [];

    yield* capturingLogs(
      logs,
      tick(settlingAtLock(made, 2), makeSchedulerState(), T),
    );

    expectMovedNoop(made.calls, logs);
  });

/** (a), then the claimed checkout settles at D+2h; the next day nothing happens, even
 * when the stale deferred snapshot is forced into the tick. */
const settledInsideDeferral = (sub: Payment) =>
  Effect.gen(function* () {
    const made = guardFixture(sub, minutesBefore(T, 30));
    const { calls, rows } = made;
    yield* tick(made.deps, makeSchedulerState(), T);
    const stale = rows.get(sub.id) ?? sub;
    expect(stale.nextPaymentDate).toEqual(DEFERRED_UNTIL);
    settle(rows, sub, made.claim);

    yield* tick(made.deps, makeSchedulerState(), NEXT_DAY);
    const forced: SchedulerDeps = {
      ...made.deps,
      subs: { ...made.deps.subs, findDue: () => Effect.succeed([stale]) },
    };
    const logs: string[] = [];
    yield* capturingLogs(logs, tick(forced, makeSchedulerState(), NEXT_DAY));

    expect(calls.charged).toHaveLength(0);
    expect(calls.manualCheckout).toHaveLength(0);
    expect(calls.published.map((event) => event.name)).toEqual([
      'charge_deferred',
    ]);
    expect(rows.get(sub.id)?.nextPaymentDate).toEqual(SETTLED_END);
    expect(countOf(logs, 'scheduler: skipped, no longer due')).toBe(1);
  });

describe('near-due pay-now guard', () => {
  it.effect(
    '(a) a claim 30 min old defers a card charge by 24 h, quietly, once',
    guardDefersCard,
  );
  it.effect('(b) a claim 90 min old is outside the grace: charged', () =>
    chargedOnTime(baseSub, minutesBefore(T, 90), 1),
  );
  it.effect('(c) a never-claimed (Created-only) session: charged', () =>
    chargedOnTime(baseSub, null, 1),
  );
  it.effect('(d) a retry-ladder sub is charged even with a fresh claim', () =>
    chargedOnTime(
      { ...baseSub, retryAttempt: 1, firstFailureAt: DUE },
      minutesBefore(T, 5),
      0,
    ),
  );
  it.effect(
    '(e) the deferred tick a day later charges exactly once and does not defer again',
    guardDeferredDayCharges,
  );
  it.effect(
    '(f) crypto with a fresh claim: no prompt, deferred; prompted once a day later',
    guardDefersCrypto,
  );
  it.effect('(g) grace 0 turns the guard off: charged, no lookup', () =>
    chargedOnTime(baseSub, minutesBefore(T, 5), 0, {
      ...config,
      payNowClaimGraceSeconds: 0,
    }),
  );
  it.effect(
    '(h) a settlement during the upstream check is seen by the locked decision',
    settledDuringUpstreamCheck,
  );
  it.effect(
    '(h) a settlement landing at the decision lock returns the moved row',
    settledAtDecisionLock,
  );
  it.effect('(i) a settlement inside the deferral window: card', () =>
    settledInsideDeferral(baseSub),
  );
  it.effect('(i) a settlement inside the deferral window: crypto', () =>
    settledInsideDeferral(cryptoSub),
  );
});

// ---- AC 7: the notice tick, then the due tick ----

const NOTICE_DAY = new Date(DUE.getTime() - DAY_MS);
const DUE_TICK = new Date(DUE.getTime() + 60_000);
const noticeConfig: SchedulerConfig = {
  ...config,
  upcomingChargeNoticeDays: [1],
};

/** Notices the sub on the first sweep only; `findDue` hands back `sub` once due (the
 * snapshot, so a moved row reaches `recheckDue`); `mintPayNow` is recorded. */
const twoTickDeps = (sub: Payment) => {
  const made = makeDeps(sub);
  const minted: Payment[] = [];
  let noticed = false;
  const deps: SchedulerDeps = {
    ...made.deps,
    subs: {
      ...made.deps.subs,
      findDue: (now) =>
        Effect.succeed(
          now.getTime() >= sub.nextPaymentDate.getTime() ? [sub] : [],
        ),
      findUpcomingForNotice: () =>
        Effect.sync(() => {
          const upcoming = noticed ? [] : [sub];
          noticed = true;
          return upcoming;
        }),
    },
    mintPayNow: (payment) =>
      Effect.sync(() => {
        minted.push(payment);
        return { checkoutUrl: 'https://bill.example/c/pn', cycleOptions: [1] };
      }),
  };
  return { ...made, deps, minted };
};

const noticeThenCharge = () =>
  Effect.gen(function* () {
    const { deps, calls, minted } = twoTickDeps(baseSub);

    yield* tick(deps, makeSchedulerState(), NOTICE_DAY, noticeConfig);
    expect(minted.map((payment) => payment.id)).toEqual(['sub-1']);
    expect(calls.charged).toHaveLength(0);

    yield* tick(deps, makeSchedulerState(), DUE_TICK, noticeConfig);
    expect(calls.charged).toEqual([
      {
        orderReference: `sub_sub-1_${DUE.getTime().toString()}`,
        amount: 30000,
      },
    ]);
    expect(minted).toHaveLength(1);
  });

const noticeThenPrompt = () =>
  Effect.gen(function* () {
    const { deps, calls, minted } = twoTickDeps(cryptoSub);

    yield* tick(deps, makeSchedulerState(), NOTICE_DAY, noticeConfig);
    yield* tick(deps, makeSchedulerState(), DUE_TICK, noticeConfig);

    expect(minted).toHaveLength(1);
    expect(calls.manualCheckout).toHaveLength(1);
    expect(calls.published.map((event) => event.name)).toEqual([
      'upcoming_charge',
      'payment_manual_required',
    ]);
    expect(calls.charged).toHaveLength(0);
  });

const noticeThenMoved = (sub: Payment) =>
  Effect.gen(function* () {
    const { deps, calls, rows } = twoTickDeps(sub);
    yield* tick(deps, makeSchedulerState(), NOTICE_DAY, noticeConfig);
    prolongTo(rows, sub, '2026-03-01T00:00:00Z');
    const logs: string[] = [];

    yield* capturingLogs(
      logs,
      tick(deps, makeSchedulerState(), DUE_TICK, noticeConfig),
    );

    expect(calls.charged).toHaveLength(0);
    expect(calls.manualCheckout).toHaveLength(0);
    expect(countOf(logs, 'scheduler: skipped, no longer due')).toBe(1);
  });

describe('AC 7: the notice tick, then the due tick', () => {
  it.effect(
    'card: the notice mints the link, the due tick charges once',
    noticeThenCharge,
  );
  it.effect('crypto token-less: the due tick prompts once', noticeThenPrompt);
  it.effect('a card row moved before the due tick: no charge', () =>
    noticeThenMoved(baseSub),
  );
  it.effect('a crypto row moved before the due tick: no manual prompt', () =>
    noticeThenMoved(cryptoSub),
  );
});
