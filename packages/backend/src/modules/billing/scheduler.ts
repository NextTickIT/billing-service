import { SqlClient, type SqlError } from '@effect/sql';
import {
  type DomainEvent,
  type Payment,
  PaymentStatus,
} from '@billing-service/shared';
import { Cause, Clock, Data, Duration, Effect, Option, Schedule } from 'effect';

import {
  readIdempotentResponse,
  withIdempotencyKey,
} from '@/infra/db/idempotency.js';
import { reviveReceipts } from '@/infra/queue/store.js';

import {
  type ApprovalLookup,
  type Charge,
  LedgerApproval,
  type ScheduledApproval,
} from '@/modules/charge/contracts.js';
import type { PaymentRepo } from '@/modules/payment/data-access.js';
import { creditScheduledCharge, isLive } from '@/modules/payment/domain.js';
import { planRetry } from '@/modules/payment/retry.js';
import { PAYMENT_ORDER_PREFIX } from '@/modules/payment/matcher.js';
import type { WayForPayClient } from '@/modules/wayforpay/client.js';
import type { W4pChargeResponse } from '@/modules/wayforpay/contracts.js';
import {
  chargeDeferred,
  chargeIncomingEvent,
  settlementOf,
  withSettlement,
  chargeRetryFailed,
  type ManualCheckout,
  type PayNowLink,
  paymentManualRequired,
  upcomingCharge,
  renewalFailed,
} from '@/modules/billing/events.js';
import { productNameFor } from '@/modules/wayforpay/product.js';

/**
 * The recurring billing scheduler (docs/00 §5.3, FR-004/005/006). Each tick finds
 * due payments and charges the stored token. Success advances the next charge
 * from the period ANCHOR (`currentPeriodEnd`), never the retry date — this is the
 * drift fix (AC-8). Failure walks the fixed 0/1/3/5/7 retry ladder.
 */
export interface SchedulerDeps {
  readonly subs: PaymentRepo;
  readonly client: Pick<WayForPayClient, 'charge'>;
  readonly ingest: (event: Charge) => Effect.Effect<void, SqlError.SqlError>;
  readonly publish: (
    event: DomainEvent,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly lapse: (sub: Payment) => Effect.Effect<void, SqlError.SqlError>;
  /** Best-effort check that the contact cancelled/quarantined on the SendPulse side
   * (by contact tag). Fail-open: the boot wires any SendPulse error to `false` so a
   * SendPulse outage never stalls real renewals (docs/23). */
  readonly upstreamCancelled: (sub: Payment) => Effect.Effect<boolean>;
  /** Cancel locally because the contact cancelled upstream: flip to cancelled +
   * record payment_cancelled. No charge, no retry ladder. */
  readonly cancelUpstream: (
    sub: Payment,
    now: Date,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** Mint OUR internal checkout session for a token-less (crypto) renewal and return its
   * link + live window, so the manual-pay prompt can point the user at it (docs/28). Fails
   * with `ForeignManualCheckout` when the cycle's key is held by a session that is not
   * this sub's: the prompt is withheld, but the ladder still advances. */
  readonly createManualCheckout: (
    sub: Payment,
    now: Date,
  ) => Effect.Effect<ManualCheckout, SqlError.SqlError | ForeignManualCheckout>;
  /** Mint (or find) the pay-now link for a sub's upcoming charge: a prolong session at the
   * sub's terms. Idempotent per (sub, due date), so the 3-day and 1-day notices carry the
   * same link. `NO_PAY_NOW` for a rail that cannot take a payment now; an error skips this
   * notice until the next tick. */
  readonly mintPayNow: (
    sub: Payment,
  ) => Effect.Effect<PayNowLink, SqlError.SqlError>;
  /** The latest prolong session for this sub that the buyer claimed (pressed Pay) at or
   * after `since` and that is still Pending. The near-due guard defers on Some; the
   * session id and claim time go into `charge_deferred`. A plain read, no lock. */
  readonly recentProlongClaim: (
    sub: Payment,
    since: Date,
  ) => Effect.Effect<
    Option.Option<{ readonly sessionId: string; readonly claimedAt: Date }>,
    SqlError.SqlError
  >;
  /** Run the post-charge write as ONE transaction under the persistent per-attempt claim
   * `scheduler.advance:{orderReference}` (the idempotency ledger): the first run commits
   * the claim with its result, a later run for the same attempt replays it untouched. */
  readonly claimAdvance: (
    orderReference: string,
  ) => <E>(
    effect: Effect.Effect<ScheduledApproval, E>,
  ) => Effect.Effect<LedgerApproval, E | SqlError.SqlError>;
}

/** The production `claimAdvance`: the idempotency ledger under scope `scheduler.advance`,
 * whose own transaction is tx 2 (`advanceLocked` and the ingest enqueue nest in it). */
const SCHEDULER_ADVANCE = 'scheduler.advance';

export const ledgerClaimAdvance =
  (sql: SqlClient.SqlClient): SchedulerDeps['claimAdvance'] =>
  (orderReference) =>
  (effect) =>
    withIdempotencyKey(
      SCHEDULER_ADVANCE,
      orderReference,
      LedgerApproval,
    )(
      // A receipt copy of this order that took the queue key first is waiting for this
      // very commit: make it due in the same transaction.
      Effect.tap(effect, () => reviveReceipts(sql)(orderReference)),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));

/**
 * The approval the scheduler recorded for `orderReference`, once its transaction has
 * committed (the ledger row is written in it). None while it has not: a charge copy that
 * waits on it is retried rather than settled without it.
 */
export const ledgerApproval =
  (sql: SqlClient.SqlClient): ApprovalLookup =>
  (orderReference) =>
    readIdempotentResponse(
      SCHEDULER_ADVANCE,
      orderReference,
      LedgerApproval,
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));

/** The manual-renewal key of this cycle is held by a session that does not renew this
 * sub, so its link must not be sent to the contact (the minter has already alerted). */
export class ForeignManualCheckout extends Data.TaggedError(
  'ForeignManualCheckout',
)<{
  readonly paymentId: string;
  readonly idempotencyKey: string;
}> {}

export interface SchedulerConfig {
  readonly intervalSeconds: number;
  readonly batchSize: number;
  /** Days before a charge to announce it; empty disables the notice sweep. */
  readonly upcomingChargeNoticeDays: readonly number[];
  /** Seconds a due charge waits for a prolong session the payer just claimed; 0 = off. */
  readonly payNowClaimGraceSeconds: number;
}

export const DAY_MS = 86_400_000;

/** Deterministic per attempt: the timestamp changes only when the schedule moves. */
const orderReferenceFor = (sub: Payment): string =>
  `${PAYMENT_ORDER_PREFIX}${sub.id}_${sub.nextPaymentDate.getTime().toString()}`;

/**
 * Bounded retry of the post-charge write (tx 2). The money is already taken, and the next
 * tick would re-charge the same `orderReference` because `nextPaymentDate` has not moved —
 * so a transient DB fault gets a few quick retries before we give up and alert.
 */
const SETTLE_RETRY = Schedule.exponential(Duration.millis(200)).pipe(
  Schedule.intersect(Schedule.recurs(3)),
);

/**
 * Per-process scheduler state. `unrecorded` holds subs whose Approved charge could not be
 * recorded even after the bounded retry: they are skipped until a restart, so the same
 * `orderReference` is never re-charged every tick while OPERATOR reconciles by hand.
 * Deliberately in memory (one worker): a restart retries once and re-alerts.
 */
export interface SchedulerState {
  readonly unrecorded: Set<string>;
}

export const makeSchedulerState = (): SchedulerState => ({
  unrecorded: new Set(),
});

/** What one tick's per-sub work shares. */
interface TickContext {
  readonly deps: SchedulerDeps;
  readonly state: SchedulerState;
  readonly now: Date;
  readonly payNowClaimGraceSeconds: number;
}

/**
 * Run a decline-path write under the row lock, but only while the row is still the one we
 * charged: live, and due on the same instant. A prolongation (or defer) that committed
 * after the charge moved `nextPaymentDate`, so the stale decline is skipped together with
 * its event — the payment is paid up and owes nothing.
 */
const whileUnmoved = (
  deps: SchedulerDeps,
  charged: Payment,
  write: (locked: Payment) => Effect.Effect<void, SqlError.SqlError>,
) =>
  deps.subs.transaction(
    Effect.gen(function* () {
      const locked = yield* deps.subs.lockById(charged.id);
      if (
        Option.isNone(locked) ||
        !isLive(locked.value) ||
        locked.value.nextPaymentDate.getTime() !==
          charged.nextPaymentDate.getTime()
      ) {
        yield* Effect.logInfo(
          'scheduler: outcome skipped, payment moved since the charge',
        ).pipe(Effect.annotateLogs('paymentId', charged.id));
        return;
      }
      yield* write(locked.value);
    }),
  );

const onFailure = (
  deps: SchedulerDeps,
  sub: Payment,
  reason: string,
  now: Date,
) =>
  whileUnmoved(deps, sub, (locked) =>
    Effect.gen(function* () {
      const firstFailureAt = locked.firstFailureAt ?? now;
      const plan = planRetry(locked.retryAttempt, firstFailureAt);
      if (plan.final || plan.nextPaymentDate === null) {
        yield* deps.subs.markRenewalFailed(locked.id);
        yield* deps.publish(renewalFailed(locked, reason, now));
        return;
      }
      yield* deps.subs.recordRetry(locked.id, {
        firstFailureAt,
        retryAttempt: plan.attempt,
        nextPaymentDate: plan.nextPaymentDate,
      });
      yield* deps.publish(
        chargeRetryFailed(
          locked,
          {
            attempt: plan.attempt,
            nextRetryDate: plan.nextPaymentDate,
            reason,
          },
          now,
        ),
      );
    }),
  );

/**
 * A token-less (crypto) renewal came due (docs/28): we cannot autocharge, so we prompt the
 * user to pay again at OUR internal checkout. The attempt rides the SAME retry ladder as a
 * card failure — re-prompting on each scheduled date — and the exhausted ladder lapses to
 * `renewal_failed`. Paying the session extends the payment (and a card pay captures a token,
 * graduating it back to autocharge next cycle). We check the ladder BEFORE prompting so the
 * giving-up tick emits only `renewal_failed`, never a fresh prompt.
 */
const promptManual = (deps: SchedulerDeps, sub: Payment, now: Date) =>
  Effect.gen(function* () {
    const firstFailureAt = sub.firstFailureAt ?? now;
    const plan = planRetry(sub.retryAttempt, firstFailureAt);
    if (plan.final || plan.nextPaymentDate === null) {
      yield* whileUnmoved(deps, sub, (locked) =>
        deps.subs
          .markRenewalFailed(locked.id)
          .pipe(
            Effect.andThen(
              deps.publish(
                renewalFailed(locked, 'manual payment not completed', now),
              ),
            ),
          ),
      );
      return;
    }
    // Still within the ladder: mint our checkout link (DB only, outside the lock) and
    // prompt. Publish BEFORE recordRetry so the event carries this attempt's due date
    // (recordRetry moves it). A link we must not send withholds only the prompt: the
    // ladder still advances, so the sub reaches `renewal_failed` instead of stalling.
    const checkout = yield* deps
      .createManualCheckout(sub, now)
      .pipe(
        Effect.catchTag('ForeignManualCheckout', () => Effect.succeed(null)),
      );
    // Non-null here (the final case returned above) and the date recordRetry is about to
    // write, so the prompt names the same next date the ladder will actually use.
    const nextPaymentDate = plan.nextPaymentDate;
    const ladder = { attempt: plan.attempt, nextRetryDate: nextPaymentDate };
    yield* whileUnmoved(deps, sub, (locked) =>
      (checkout === null
        ? Effect.void
        : deps.publish(paymentManualRequired(locked, checkout, now, ladder))
      ).pipe(
        Effect.andThen(
          deps.subs.recordRetry(locked.id, {
            firstFailureAt,
            retryAttempt: plan.attempt,
            nextPaymentDate,
          }),
        ),
      ),
    );
  });

/**
 * Record an Approved charge (tx 2), `now` being the moment the provider approved it
 * (`chargeCard`): advance from the locked anchor and feed the success
 * back through the pipeline, committed together under the `scheduler.advance` claim on
 * this `orderReference` — a duplicate Approved for the same attempt replays instead of
 * advancing twice, and a crash can never credit the period without its money event.
 * A prolongation that committed after the charge is stacked on, never overwritten.
 */
const recordApproved = (
  { deps, state, now: approvedAt }: TickContext,
  sub: Payment,
  orderReference: string,
  response: W4pChargeResponse,
) =>
  deps
    .claimAdvance(orderReference)(
      Effect.gen(function* () {
        // Our own auto-charge only starts on a row with no cancel, so any cancel here
        // arrived while it was in flight: it stays (the client's last act was cancelling).
        // A row a refund or cancel closed meanwhile is still credited (never money without
        // a period), or the payer's newer live payment is (`creditScheduledCharge`).
        const advanced = yield* creditScheduledCharge(
          deps.subs,
          orderReference,
        )(sub, approvedAt);
        const settlement = settlementOf(advanced, sub, approvedAt);
        yield* deps.ingest(
          withSettlement(
            chargeIncomingEvent(sub, orderReference, response, approvedAt),
            advanced,
            sub,
            approvedAt,
          ),
        );
        // The ledger keeps what was credited, for a copy of this charge that the queue
        // takes instead of the one just enqueued (they share its key).
        return { settlement };
      }),
    )
    .pipe(
      // Typed failures here are SqlErrors only; a defect is not retried and goes
      // straight to the alert below.
      Effect.retry(SETTLE_RETRY),
      Effect.asVoid,
      Effect.catchAllCause((cause) =>
        Effect.logError(
          'SETTLEMENT_ANOMALY scheduler: approved charge not recorded',
        ).pipe(
          Effect.annotateLogs({
            paymentId: sub.id,
            orderReference,
            cause: Cause.pretty(cause),
          }),
          Effect.andThen(
            Effect.sync(() => {
              state.unrecorded.add(sub.id);
            }),
          ),
        ),
      ),
    );

/** Charge the stored card token (no lock or transaction held across the HTTP call) and
 * settle the outcome: approve → advance from the anchor + feed the success back through
 * the pipeline; decline → the retry ladder. */
const chargeCard = (ctx: TickContext, sub: Payment) =>
  Effect.gen(function* () {
    const { deps, now } = ctx;
    const orderReference = orderReferenceFor(sub);
    const response = yield* deps.client.charge({
      orderReference,
      amount: sub.amount,
      currency: sub.currency,
      recToken: sub.recurringTokenRef ?? '',
      orderDate: Math.floor(now.getTime() / 1000),
      productName: productNameFor(sub),
    });
    if (response.transactionStatus === 'Approved') {
      // The approval moment, read after the provider answered, not the tick's: a refund
      // or a checkout that landed while the charge was in flight comes before this
      // success in every consumer's order (lead decision, Track B r2).
      const approvedAt = new Date(yield* Clock.currentTimeMillis);
      return yield* recordApproved(
        { ...ctx, now: approvedAt },
        sub,
        orderReference,
        response,
      );
    }
    yield* onFailure(deps, sub, response.reason ?? 'charge declined', now);
  });

/**
 * tx 1: re-read the `findDue` snapshot under the row lock and commit straight away. The
 * row is still ours to act on only if it is live, still due, and its cancel state has not
 * changed; a prolongation that landed since the snapshot moved `nextPaymentDate` out.
 * The branches below use this locked read, never the snapshot: a prolongation may have
 * adopted new terms or a new token.
 */
const recheckDue = (deps: SchedulerDeps, snapshot: Payment, now: Date) =>
  deps.subs
    .transaction(deps.subs.lockById(snapshot.id))
    .pipe(
      Effect.map(
        Option.filter(
          (locked) =>
            isLive(locked) &&
            locked.nextPaymentDate.getTime() <= now.getTime() &&
            (locked.cancelRequestedAt?.getTime() ?? null) ===
              (snapshot.cancelRequestedAt?.getTime() ?? null),
        ),
      ),
    );

/** The locked row to act on, or None (logged) when this sub is skipped this tick. */
const actionable = (ctx: TickContext, snapshot: Payment) =>
  Effect.gen(function* () {
    if (ctx.state.unrecorded.has(snapshot.id)) {
      yield* Effect.logWarning(
        'scheduler: skipped, unrecorded approved charge pending',
      ).pipe(Effect.annotateLogs('paymentId', snapshot.id));
      return Option.none<Payment>();
    }
    const recheck = yield* recheckDue(ctx.deps, snapshot, ctx.now);
    if (Option.isNone(recheck)) {
      yield* Effect.logInfo('scheduler: skipped, no longer due').pipe(
        Effect.annotateLogs('paymentId', snapshot.id),
      );
    }
    return recheck;
  });

/** What the locked due decision tells `chargeOne` to do with this sub. */
type DueAction =
  | { readonly _tag: 'moved' }
  | { readonly _tag: 'deferred' }
  | { readonly _tag: 'proceed'; readonly sub: Payment };

/** The locked row is no longer the due row this tick read: gone, not live, paid ahead,
 * moved since the read, or its cancel state changed. */
const hasMoved = (
  locked: Option.Option<Payment>,
  read: Payment,
  now: Date,
): boolean =>
  Option.match(locked, {
    onNone: () => true,
    onSome: (row) =>
      !isLive(row) ||
      row.nextPaymentDate.getTime() > now.getTime() ||
      row.nextPaymentDate.getTime() !== read.nextPaymentDate.getTime() ||
      (row.cancelRequestedAt?.getTime() ?? null) !==
        (read.cancelRequestedAt?.getTime() ?? null),
  });

/** The guard can defer only an Active, ladder-free sub that is on time
 * (`nextPaymentDate <= currentPeriodEnd`; after a deferral it is past the anchor, so a
 * deferred sub never defers twice), and only while the grace is on. */
const guardEligible = (row: Payment, graceSeconds: number): boolean =>
  graceSeconds > 0 &&
  row.status === PaymentStatus.Active &&
  row.retryAttempt === 0 &&
  row.nextPaymentDate.getTime() <= row.currentPeriodEnd.getTime();

/** Defer `row` by 24 h from this tick and write its `charge_deferred`, in the caller's
 * transaction. */
const deferDue = (
  { deps, now, payNowClaimGraceSeconds }: TickContext,
  row: Payment,
  claim: { readonly sessionId: string; readonly claimedAt: Date },
) =>
  Effect.gen(function* () {
    const deferredUntil = new Date(now.getTime() + DAY_MS);
    yield* deps.subs.deferCharge(row.id, deferredUntil);
    yield* deps.publish(
      chargeDeferred(
        row,
        {
          dueDate: row.nextPaymentDate,
          deferredUntil,
          graceSeconds: payNowClaimGraceSeconds,
          sessionId: claim.sessionId,
          claimedAt: claim.claimedAt,
        },
        now,
      ),
    );
  });

/**
 * The near-due pay-now guard (B9) and the last due re-check, as ONE transaction on the
 * row lock. It runs after the `upstreamCancelled` call, so a pay-now settlement that
 * committed during that SendPulse call is seen here before any charge: the row has moved
 * (`'moved'`), and a Pending-only claim lookup would no longer find the session anyway.
 * Otherwise, an eligible sub whose prolong session the buyer claimed within the grace is
 * deferred by 24 h from this tick, once, with its internal `charge_deferred` written in
 * the same transaction (the outbox insert, as `whileUnmoved` does). The claim lookup is a
 * plain SELECT, so this holds only the payment lock (settlement takes checkout then
 * payment: no deadlock). The caller charges or prompts only from the row this returns.
 * Residual: a settlement that commits after this transaction and before the provider
 * answers stacks a second period through `advanceLocked` (double-paid, double-credited,
 * no time lost); a decline or a prompt in that gap is skipped by `whileUnmoved`.
 */
const decideDueAction = (
  ctx: TickContext,
  read: Payment,
): Effect.Effect<DueAction, SqlError.SqlError> => {
  const { deps, now } = ctx;
  const grace = ctx.payNowClaimGraceSeconds;
  return deps.subs.transaction(
    Effect.gen(function* () {
      const locked = yield* deps.subs.lockById(read.id);
      if (Option.isNone(locked) || hasMoved(locked, read, now)) {
        return { _tag: 'moved' } as const;
      }
      const fresh = locked.value;
      const claim = guardEligible(fresh, grace)
        ? yield* deps.recentProlongClaim(
            fresh,
            new Date(now.getTime() - grace * 1000),
          )
        : Option.none();
      if (Option.isSome(claim)) {
        yield* deferDue(ctx, fresh, claim.value);
        return { _tag: 'deferred' } as const;
      }
      return { _tag: 'proceed', sub: fresh } as const;
    }),
  );
};

/** After the upstream check: decide under the lock, then charge or prompt from the row
 * the decision read (never the earlier read), or do nothing when it moved or deferred. */
const actOnDue = (ctx: TickContext, read: Payment) =>
  Effect.gen(function* () {
    const decision = yield* decideDueAction(ctx, read);
    if (decision._tag === 'moved') {
      yield* Effect.logInfo('scheduler: skipped, payment moved').pipe(
        Effect.annotateLogs('paymentId', read.id),
      );
      return;
    }
    if (decision._tag === 'deferred') {
      return;
    }
    const live = decision.sub;
    if (live.recurringTokenRef === null) {
      // No reusable token (WhitePay crypto): can't autocharge — prompt the user to pay
      // again at our internal checkout (docs/28) instead.
      return yield* promptManual(ctx.deps, live, ctx.now);
    }
    yield* chargeCard(ctx, live);
  });

const chargeOne = (ctx: TickContext, snapshot: Payment) =>
  Effect.gen(function* () {
    const { deps, now } = ctx;
    const recheck = yield* actionable(ctx, snapshot);
    if (Option.isNone(recheck)) {
      return;
    }
    const sub = recheck.value;
    if (sub.cancelRequestedAt !== null) {
      // A soft-cancelled payment lapses at the due date instead of charging —
      // no charge, no retry ladder (docs/23). The lapse is enqueued (not published
      // inline) so the worker-owned outbox emits the terminal event durably.
      yield* deps.lapse(sub);
      return;
    }
    if (yield* deps.upstreamCancelled(sub)) {
      // The contact cancelled/quarantined on the SendPulse side — cancel on our
      // side and never attempt the charge (docs/23). Applies to card AND crypto
      // renewals (checked before the token branch below).
      yield* deps.cancelUpstream(sub, now);
      return;
    }
    yield* actOnDue(ctx, sub);
  });

/** One sub's notice: mint its pay-now link, then publish. Any failure is logged and
 * swallowed, so a bad row costs only its own notice (the next tick retries it). */
const noticeOne = (
  deps: SchedulerDeps,
  sub: Payment,
  days: number,
  now: Date,
) =>
  deps.mintPayNow(sub).pipe(
    Effect.flatMap((link) =>
      deps.publish(upcomingCharge(sub, days, now, link)),
    ),
    Effect.catchAllCause((cause) =>
      Effect.logError('scheduler: notice failed').pipe(
        Effect.annotateLogs({
          paymentId: sub.id,
          noticeDays: days,
          cause: Cause.pretty(cause),
        }),
      ),
    ),
  );

/**
 * Send advance notices for charges coming up on each configured offset.
 *
 * Runs on the same tick as the charge sweep. It never charges and never moves a date, so
 * a failure here can only cost a notice, never money. It does write one thing: each notice
 * mints (or finds) the sub's pay-now link, which inserts a checkout session. That insert is
 * idempotent per (sub, due date), so re-runs and the second offset reuse the same session.
 * Exactly-once comes from the event id, which pins (payment, due date, offset) — the
 * outbox's `ON CONFLICT (id) DO NOTHING` absorbs every re-run, so a 5-minute tick does
 * not mean a notice every 5 minutes.
 */
const noticeSweep = (deps: SchedulerDeps, config: SchedulerConfig, now: Date) =>
  Effect.forEach(
    config.upcomingChargeNoticeDays,
    (days) =>
      Effect.gen(function* () {
        const upcoming = yield* deps.subs.findUpcomingForNotice(
          days,
          config.batchSize,
        );
        // Isolate each notice: one bad row must not cost the rest their warning.
        yield* Effect.forEach(
          upcoming,
          (sub) => noticeOne(deps, sub, days, now),
          { discard: true },
        );
      }),
    { discard: true },
  );

export const scheduleTick = (
  deps: SchedulerDeps,
  config: SchedulerConfig,
  state: SchedulerState = makeSchedulerState(),
): Effect.Effect<number, SqlError.SqlError> =>
  Effect.gen(function* () {
    const now = new Date(yield* Clock.currentTimeMillis);
    const due = yield* deps.subs.findDue(now, config.batchSize);
    // Isolate each payment: one failed charge must not abort the batch.
    yield* Effect.forEach(
      due,
      (sub) =>
        chargeOne(
          {
            deps,
            state,
            now,
            payNowClaimGraceSeconds: config.payNowClaimGraceSeconds,
          },
          sub,
        ).pipe(
          Effect.catchAllCause((cause) =>
            Effect.logError('scheduler: charge failed').pipe(
              Effect.annotateLogs({
                paymentId: sub.id,
                cause: Cause.pretty(cause),
              }),
            ),
          ),
        ),
      { discard: true },
    );
    // After charging: a payment charged on this very tick has had its next date moved
    // forward, so it cannot also be announced as "coming up" in the same pass.
    yield* noticeSweep(deps, config, now).pipe(
      Effect.catchAllCause((cause) =>
        Effect.logError('scheduler: notice sweep failed').pipe(
          Effect.annotateLogs('cause', Cause.pretty(cause)),
        ),
      ),
    );
    return due.length;
  });

export const runScheduler = (
  deps: SchedulerDeps,
  config: SchedulerConfig,
): Effect.Effect<never> =>
  Effect.suspend(() => {
    // One state per scheduler fiber: it lives exactly as long as the process.
    const state = makeSchedulerState();
    return scheduleTick(deps, config, state).pipe(
      Effect.catchAllCause((cause) =>
        Effect.logError('scheduler tick failed').pipe(
          Effect.annotateLogs('cause', Cause.pretty(cause)),
        ),
      ),
      Effect.andThen(Effect.sleep(Duration.seconds(config.intervalSeconds))),
      Effect.forever,
    );
  });
