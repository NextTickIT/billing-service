import { SqlClient } from '@effect/sql';
import type { SqlError } from '@effect/sql';
import {
  type CardChangeFailedEvent,
  type CardChangeSucceededEvent,
  type ChargeKind,
  type DomainEvent,
  type InitialPaymentFailedEvent,
  type InitialPaymentSucceededEvent,
  type OneTimePurchaseSucceededEvent,
  type PaymentCreatedEvent,
  type PaymentRefundedEvent,
  type RecurringPaymentFailedEvent,
  type RecurringPaymentSucceededEvent,
  scalePeriod,
  type SubscriptionMigratedEvent,
  type UnknownPaymentQuarantinedEvent,
} from '@billing-service/shared';
import { Context, Effect, Layer, Option, Schema } from 'effect';

import { Queue } from '@/infra/queue/service.js';
import type { EnqueueInput, EnqueueResult } from '@/infra/queue/store.js';
import {
  Charge,
  type Match,
  type MatchKind,
  type RefusedCharge,
  type SettledCharge,
  ReceiptUndecodable,
  type SettlementPending,
  settlementAnomaly,
  PAYMENT_EVENT_RECEIVED,
  PAYMENT_REBIND,
  type CardCheckStep,
  type ChargeApplier,
  type ChargeMatcher,
  type Prolongation,
  RebindPayload,
} from '@/modules/charge/contracts.js';
import {
  makeChargeRepo,
  type ChargeRepo,
  type QuarantinedRefund,
  type RevertedPeriod,
  type SettledOriginal,
} from '@/modules/charge/data-access.js';
import { Outbox } from '@/modules/outbox/domain.js';
import { paymentReactivated } from '@/modules/payment/cancel.js';
import { refundRevert } from '@/modules/payment/domain.js';
import { PAYMENT_ORDER_PREFIX } from '@/modules/payment/matcher.js';
import { WFP_REGULAR_MARKER } from '@/modules/wayforpay/contracts.js';

/**
 * Charge pipeline (FR-007). A source `ingest`s a normalized charge onto the queue;
 * the `payment_event_received` handler runs it through: upsert (idempotent on the
 * source key) -> match -> record payment + emit, or quarantine + emit (FR-009).
 * Every write is idempotent and every emitted event has a deterministic id, so a
 * handler retry never doubles a payment or an outgoing event (AC2).
 */

/** Deterministic event id from the source key, so replays dedupe in the outbox. */
const eventId = (idemKey: string, suffix: string): string =>
  `evt_${idemKey}:${suffix}`;

/** The time a charge bought: the match's period, or for a multi-cycle purchase that
 * period × `cycles`, reported with the cycle count. */
const purchased = (match: Match) =>
  match.cycles == null
    ? { period: match.period }
    : { period: scalePeriod(match.period, match.cycles), cycles: match.cycles };

/**
 * What started a matched charge (`ChargeKind`). The match kind is that origin: it is fixed
 * by which record the charge's orderReference resolves to — an order the scheduler minted
 * (`sub_<paymentId>_…`, the recurring matcher, `payment/matcher.ts`) or a checkout session
 * (the checkout and card-change matchers, `checkout/domain.ts`). The scheduler's own call,
 * the WayForPay callback and the poller all carry the same orderReference, so a scheduled
 * renewal is `scheduled` whichever of them settles it, and a manual-renewal link — a
 * checkout session — is `checkout` although it renews.
 */
export const chargeKindOf = (kind: MatchKind): ChargeKind =>
  kind === 'recurring' ? 'scheduled' : 'checkout';

/**
 * The origin of a charge an operator binds by hand. It matched nothing, so there is no
 * match kind; its orderReference is the only record left. One billing minted for a renewal
 * (`sub_…`) or a WayForPay-managed regular payment of the migration tail (`…_WFPREG-…`,
 * docs/15) was started by a schedule; anything else came through a checkout.
 */
export const boundChargeKind = (externalRef: string): ChargeKind =>
  externalRef.startsWith(PAYMENT_ORDER_PREFIX) ||
  externalRef.includes(WFP_REGULAR_MARKER)
    ? 'scheduled'
    : 'checkout';

/** The checkout session that settled a charge, when one did (a checkout or card-change
 * match); nothing for a scheduled renewal. */
const settlingSession = (match: Match) =>
  match.checkoutSessionId === undefined
    ? {}
    : { checkoutSessionId: match.checkoutSessionId };

/** The method and period a charge was taken at: what its source recorded, else the
 * match's. */
const termsCharged = (match: Match, prolongation: Prolongation) =>
  prolongation.charged === undefined
    ? { method: match.method, ...purchased(match) }
    : {
        method: prolongation.charged.method,
        period: prolongation.charged.period,
      };

/** Shared success payload for the initial/recurring variants (docs/07). `nextPaymentDate`
 * is the next scheduled charge (null for a one-time purchase) and `nextAmount` what it
 * autocharges (null when it will not); `periodStart`/`periodEnd`
 * are the window the money actually bought, which is NOT always `period` from the start —
 * a promo bonus pushes the end further, and a buyer choosing a different duration at pay
 * time would too. All serialized ISO-8601 to match the payload-date convention
 * (`payment_deferred.newPeriodEnd`, `charge_retry_failed.nextRetryDate`). */
const succeededPayload = (
  event: Charge,
  match: Match,
  prolongation: Prolongation,
) => ({
  amount: event.amount,
  currency: event.currency,
  ...termsCharged(match, prolongation),
  source: event.source,
  chargeKind: chargeKindOf(match.kind),
  nextPaymentDate: prolongation.nextPaymentDate?.toISOString() ?? null,
  nextAmount: prolongation.nextAmount,
  periodStart: prolongation.periodStart?.toISOString() ?? null,
  periodEnd: prolongation.periodEnd?.toISOString() ?? null,
  recurring: match.recurring ?? true,
  metadata: prolongation.metadata,
  creditsPeriod: prolongation.creditsPeriod,
  ...settlingSession(match),
  ...(prolongation.cardCheckFirstCharge === true
    ? { cardCheckFirstCharge: true as const }
    : {}),
  ...(prolongation.cancelled === true ? { cancelled: true as const } : {}),
});

/** initial_payment_succeeded — a first checkout payment (match kind 'checkout'). */
export const initialPaymentSucceeded = (
  event: Charge,
  match: Match,
  subscriptionId: string,
  prolongation: Prolongation,
): InitialPaymentSucceededEvent => ({
  id: eventId(event.idemKey, 'succeeded'),
  name: 'initial_payment_succeeded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: subscriptionId,
  payload: succeededPayload(event, match, prolongation),
});

/** recurring_payment_succeeded — a renewal charge (match kind 'recurring'). */
export const recurringPaymentSucceeded = (
  event: Charge,
  match: Match,
  subscriptionId: string,
  prolongation: Prolongation,
): RecurringPaymentSucceededEvent => ({
  id: eventId(event.idemKey, 'succeeded'),
  name: 'recurring_payment_succeeded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: subscriptionId,
  payload: succeededPayload(event, match, prolongation),
});

/** one_time_purchase_succeeded — a checkout the caller marked non-recurring (a single
 * buy that is never renewed). Same facts as the other success variants. */
export const oneTimePurchaseSucceeded = (
  event: Charge,
  match: Match,
  subscriptionId: string,
  prolongation: Prolongation,
): OneTimePurchaseSucceededEvent => ({
  id: eventId(event.idemKey, 'succeeded'),
  name: 'one_time_purchase_succeeded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: subscriptionId,
  // A one-time purchase never renews, so it has no next charge date — but it DID buy a
  // window, and that window is the whole of what the buyer got.
  payload: succeededPayload(event, match, {
    ...prolongation,
    nextPaymentDate: null,
    nextAmount: null,
  }),
});

/**
 * subscription_migrated — a checkout created with `reportAs: "renewal"` (origin
 * `migration`) settled, whether it created the payment or stacked onto one. Published
 * beside that charge's success event with the same payload and its own id. Only a
 * checkout match carries an origin, so a scheduler renewal never produces it.
 */
export const subscriptionMigrated = (
  event: Charge,
  match: Match,
  applied: SettledCharge,
): SubscriptionMigratedEvent | null =>
  match.kind === 'checkout' && match.origin === 'migration'
    ? {
        id: eventId(event.idemKey, 'migrated'),
        name: 'subscription_migrated',
        occurredAt: event.occurredAt,
        correlationId: event.idemKey,
        externalUserId: match.externalUserId,
        aggregateId: applied.subscriptionId,
        payload: succeededPayload(event, match, applied),
      }
    : null;

/** A checkout that reports as a renewal even when it creates the row: a manual renewal
 * (AC 25), or a caller link flagged `reportAs: "renewal"` (legacy migration). */
const reportsAsRenewal = (match: Match): boolean =>
  match.origin === 'manual_renewal' || match.origin === 'migration';

/**
 * Pick the success variant: a recurring renewal (non-checkout match) → recurring; a
 * checkout the caller opted out of recurrence (`match.recurring === false`) → one-time
 * purchase; a checkout that prolonged a live sub, or one that reports as a renewal
 * (`reportsAsRenewal`: a manual renewal even when paid after its sub died, AC 25, or a
 * migration link) → recurring; any other checkout → the initial (subscription) success.
 */
const paymentSucceeded = (
  event: Charge,
  match: Match,
  applied: SettledCharge,
):
  | InitialPaymentSucceededEvent
  | RecurringPaymentSucceededEvent
  | OneTimePurchaseSucceededEvent => {
  const { subscriptionId } = applied;
  if (
    match.kind !== 'checkout' ||
    (match.recurring !== false &&
      (applied.prolonged || reportsAsRenewal(match)))
  ) {
    return recurringPaymentSucceeded(event, match, subscriptionId, applied);
  }
  return match.recurring === false
    ? oneTimePurchaseSucceeded(event, match, subscriptionId, applied)
    : initialPaymentSucceeded(event, match, subscriptionId, applied);
};

/** The provider decline reason for a failed charge (raw payload; string or code). */
const declineReason = (payload: Record<string, unknown>): string => {
  const value = payload['reason'] ?? payload['reasonCode'];
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' ? String(value) : 'declined';
};

/** initial_payment_failed — a declined first checkout for a known session (FR-003). */
export const initialPaymentFailed = (
  event: Charge,
  match: Match,
): InitialPaymentFailedEvent => ({
  id: eventId(event.idemKey, 'failed'),
  name: 'initial_payment_failed',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: match.subscriptionId ?? event.externalRef,
  payload: {
    amount: event.amount,
    currency: event.currency,
    method: match.method,
    ...purchased(match),
    reason: declineReason(event.payload),
    source: event.source,
  },
});

/**
 * recurring_payment_failed — a declined prolongation: a recurring checkout whose contact
 * holds a live sub (`prolongOf`), or any manual renewal (AC 25). Nothing was written, so
 * the session stays payable. The aggregate is the live sub, else the sub the session
 * renews, else (no attribution) the session, like `initial_payment_failed`.
 */
export const recurringPaymentFailed = (
  event: Charge,
  match: Match,
): RecurringPaymentFailedEvent => ({
  id: eventId(event.idemKey, 'failed'),
  name: 'recurring_payment_failed',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: match.prolongOf ?? match.renewalOf ?? event.externalRef,
  payload: {
    amount: event.amount,
    currency: event.currency,
    method: match.method,
    ...purchased(match),
    reason: declineReason(event.payload),
    source: event.source,
  },
});

/** payment_created envelope for a brand-new gateway payment (docs/07). */
export const paymentCreated = (
  event: Charge,
  match: Match,
  subscriptionId: string,
): PaymentCreatedEvent => ({
  id: eventId(event.idemKey, 'subscription'),
  name: 'payment_created',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: subscriptionId,
  payload: {
    amount: event.amount,
    currency: event.currency,
    method: match.method,
    ...purchased(match),
    renewal: match.renewal ?? null,
    // The declaration the caller attached to the checkout that created this payment, so a
    // consumer learns what was bought at the moment the payment is born rather than
    // having to wait for — and join against — the succeeded event.
    metadata: match.metadata ?? null,
  },
});

/** unknown_payment_quarantined envelope — externalUserId is null by definition. */
export const quarantined = (
  event: Charge,
  quarantineId: string,
  incomingEventId: string,
): UnknownPaymentQuarantinedEvent => ({
  id: eventId(event.idemKey, 'quarantined'),
  name: 'unknown_payment_quarantined',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: null,
  aggregateId: quarantineId,
  payload: {
    quarantineId,
    incomingEventId,
    source: event.source,
    externalRef: event.externalRef,
    amount: event.amount,
    currency: event.currency,
  },
});

/**
 * Success envelope for an operator-bound quarantine (FR-009). A bind reconciles a
 * previously-unknown (usually legacy/migration-tail) payment to a user, so it maps
 * to `recurring_payment_succeeded` — never the "welcome" initial flow. Without a real
 * subscription yet, the aggregate id falls back to the incoming event.
 */
export const boundPaymentSucceeded = (
  event: Charge,
  bind: RebindPayload,
): RecurringPaymentSucceededEvent => ({
  id: eventId(event.idemKey, 'succeeded'),
  name: 'recurring_payment_succeeded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: bind.externalUserId,
  aggregateId: bind.subscriptionId ?? `bound:${bind.incomingEventId}`,
  payload: {
    amount: event.amount,
    currency: event.currency,
    method: bind.method,
    period: bind.period,
    source: event.source,
    chargeKind: boundChargeKind(event.externalRef),
    // A bind reconciles a legacy/unknown payment: no scheduled charge, no known window,
    // and no checkout ever declared an intent for it.
    nextPaymentDate: null,
    nextAmount: null,
    periodStart: null,
    periodEnd: null,
    recurring: true,
    metadata: null,
    // A bound charge is a real subscription payment (usually the legacy tail's renewal);
    // its window lives where it was billed, not on a billing payment.
    creditsPeriod: true,
  },
});

/** The payment a card change acts on, as its events name it. */
type ChangedPayment = Pick<
  Match,
  'externalUserId' | 'subscriptionId' | 'method'
>;

/** card_change_succeeded — a card change tokenized/collected the new card (docs/23). */
export const cardChangeSucceeded = (
  event: Charge,
  match: ChangedPayment,
): CardChangeSucceededEvent => ({
  id: eventId(event.idemKey, 'card_change'),
  name: 'card_change_succeeded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: match.subscriptionId ?? event.externalRef,
  payload: { method: match.method },
});

/** card_change_failed — the provider declined/errored a card change (docs/23). */
export const cardChangeFailed = (
  event: Charge,
  match: ChangedPayment,
  reason: string = declineReason(event.payload),
): CardChangeFailedEvent => ({
  id: eventId(event.idemKey, 'card_change_failed'),
  name: 'card_change_failed',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: match.externalUserId,
  aggregateId: match.subscriptionId ?? event.externalRef,
  payload: { reason },
});

/** The provider's refund reason (raw payload; string or code), when it gave one. */
const refundReason = (payload: Record<string, unknown>) => {
  // An empty string is no reason at either level, so `reason: ''` falls to `reasonCode`.
  for (const value of [payload['reason'], payload['reasonCode']]) {
    if (typeof value === 'string' && value !== '') {
      return { reason: value };
    }
    if (typeof value === 'number') {
      return { reason: String(value) };
    }
  }
  return {};
};

/** The refund event id: keyed on the order, not the charge, so the callback copy and the
 * poller copy of one refund are one event (docs/34 D4). */
export const refundEventId = (orderReference: string): string =>
  `evt_refund:${orderReference}`;

/** The original a refund can be reported against: one fixed to a gateway payment. */
export type RefundableOriginal = SettledOriginal & {
  readonly paymentId: string;
};

/**
 * payment_refunded — the provider returned money for a settled order (docs/34). The user
 * and the payment are the reversed charge's fixation. The event itself changes nothing;
 * `revertRefundedPeriod` takes the time back before it is published (docs/35), and
 * `reverted` is the payment as that left it — `periodEnd` and `cancelled` — so the CRM
 * reads billing's dates instead of mirroring the extensions. None when the refund moved
 * nothing: both keys are then absent. `amount` is the magnitude the provider reported on
 * the refund row.
 */
export const paymentRefunded = (
  event: Charge,
  original: RefundableOriginal,
  reverted: Option.Option<RevertedPeriod> = Option.none(),
): PaymentRefundedEvent => ({
  id: refundEventId(event.externalRef),
  name: 'payment_refunded',
  occurredAt: event.occurredAt,
  correlationId: event.idemKey,
  externalUserId: original.externalUserId,
  aggregateId: original.paymentId,
  payload: {
    amount: Math.abs(event.amount),
    currency: event.currency,
    source: event.source,
    orderReference: event.externalRef,
    originalEventId: eventId(original.idemKey, 'succeeded'),
    ...refundReason(event.payload),
    ...Option.match(reverted, {
      onNone: () => ({}),
      onSome: (r) => ({
        periodEnd: r.periodEnd.toISOString(),
        cancelled: r.cancelled,
      }),
    }),
  },
});

interface IngestDeps {
  readonly enqueue: (
    input: EnqueueInput,
  ) => Effect.Effect<EnqueueResult, SqlError.SqlError>;
}

/** Entry point for any source: enqueue the normalized charge (idempotent by key). */
export const ingest =
  (deps: IngestDeps) =>
  (event: Charge): Effect.Effect<void, SqlError.SqlError> =>
    deps
      .enqueue({
        messageType: PAYMENT_EVENT_RECEIVED,
        idemKey: event.idemKey,
        payload: event,
      })
      .pipe(Effect.asVoid);

interface HandleDeps {
  readonly repo: ChargeRepo;
  readonly matcher: ChargeMatcher;
  readonly applier: ChargeApplier;
  readonly publish: (
    event: DomainEvent,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** The card-check dispatch; the worker always wires it. Without it a card-check
   * callback matches nothing (the checkout matcher refuses those sessions) and is
   * quarantined, never settled as paid. */
  readonly cardCheck?: CardCheckStep;
}

/** Quarantine an unmatched charge (FR-009): the operator binds or refunds it. */
const quarantine = (deps: HandleDeps, event: Charge, incomingId: string) =>
  Effect.gen(function* () {
    const quarantineId = yield* deps.repo.upsertQuarantine(incomingId);
    yield* deps.repo.setMatchResult(incomingId, 'quarantined');
    yield* deps.publish(quarantined(event, quarantineId, incomingId));
  });

/** A charge a matcher claimed and found nothing to do for: closed as matched, logged. */
const consumeIgnored = (
  deps: HandleDeps,
  event: Charge,
  incomingId: string,
  reason: string,
) =>
  Effect.logInfo(`CHARGE_IGNORED ${reason}`).pipe(
    Effect.annotateLogs({
      idemKey: event.idemKey,
      externalRef: event.externalRef,
      status: event.status,
    }),
    Effect.andThen(deps.repo.setMatchResult(incomingId, 'matched')),
  );

/** Why each refusal is a refund candidate, as the watchdog's marker line reads it. */
const REFUSAL_REASON: Record<RefusedCharge['refused'], string> = {
  already_applied: 'charge: session already settled',
  intro_on_live: 'checkout: intro-priced payment on a live subscription',
  closed_session: 'checkout: paid a closed session',
};

/** The applier refused the charge and wrote nothing: quarantine it, loudly. */
const quarantineRefused = (
  deps: HandleDeps,
  event: Charge,
  incomingId: string,
  refusal: RefusedCharge,
) =>
  Effect.gen(function* () {
    yield* settlementAnomaly(REFUSAL_REASON[refusal.refused], event);
    yield* quarantine(deps, event, incomingId);
  });

/** Record a matched, succeeded charge: apply, fix the payment, emit created?/succeeded. */
const recordMatchedSuccess = (
  deps: HandleDeps,
  event: Charge,
  match: Match,
  incomingId: string,
) =>
  Effect.gen(function* () {
    const applied = yield* deps.applier(event, match);
    if ('refused' in applied) {
      return yield* quarantineRefused(deps, event, incomingId, applied);
    }
    const first = yield* deps.repo.isFirstMoneyCharge(
      applied.subscriptionId,
      event.externalRef,
    );
    yield* deps.repo.insertPayment({
      incomingEventId: incomingId,
      paymentId: applied.subscriptionId,
      externalUserId: match.externalUserId,
      amount: event.amount,
      currency: event.currency,
      source: event.source,
      occurredAt: event.occurredAt,
    });
    if (applied.created) {
      yield* deps.publish(paymentCreated(event, match, applied.subscriptionId));
    }
    if (applied.reactivated === true) {
      // A paid prolongation un-cancels (AC 19): the same event an operator un-cancel
      // emits, its id keyed on the charge time so a retry dedupes.
      yield* deps.publish(
        paymentReactivated(
          {
            paymentId: applied.subscriptionId,
            externalUserId: match.externalUserId,
            at: event.occurredAt.getTime(),
          },
          event.occurredAt,
        ),
      );
    }
    yield* deps.publish(
      paymentSucceeded(
        // A scheduled charge's success happened when the provider approved it, which
        // its receipt's own time (the charge's start) does not say.
        applied.approvedAt === undefined
          ? event
          : { ...event, occurredAt: applied.approvedAt },
        match,
        {
          ...applied,
          ...(first ? { cardCheckFirstCharge: true } : {}),
        },
      ),
    );
    const migrated = subscriptionMigrated(event, match, applied);
    if (migrated !== null) {
      yield* deps.publish(migrated);
    }
    yield* deps.repo.setMatchResult(incomingId, 'matched');
  });

/**
 * One success per scheduled order. The scheduler's own copy of an Approved CHARGE and the
 * WayForPay callback for it carry different keys (`w4p:…|CHARGE|…` vs `w4pcb:…`), so both
 * land as `charges` rows and both match the same `sub_…` order. Settling each would record
 * two fixations and publish two `recurring_payment_succeeded` with different ids — two
 * payments in every sink for one charge. A recurring order is charged at most once (its
 * reference carries the due date, and a success moves the due date), so the second copy to
 * arrive is closed as matched with nothing written, and logged. Checkout sessions already
 * settle once (`claimForPayment`).
 */
const recordSuccessOnce = (
  deps: HandleDeps,
  event: Charge,
  match: Match,
  incomingId: string,
) =>
  Effect.gen(function* () {
    if (
      match.kind === 'recurring' &&
      (yield* deps.repo.orderSettledByAnotherCopy(
        event.externalRef,
        incomingId,
      ))
    ) {
      yield* Effect.logInfo(
        'DUPLICATE_CHARGE_COPY order already settled by another copy; nothing written',
      ).pipe(
        Effect.annotateLogs({
          idemKey: event.idemKey,
          externalRef: event.externalRef,
          source: event.source,
        }),
      );
      yield* deps.repo.setMatchResult(incomingId, 'matched');
      return;
    }
    yield* recordMatchedSuccess(deps, event, match, incomingId);
  });

/**
 * A card-change callback (docs/23). The applier has updated the stored token (and,
 * for an arrears change, advanced the existing payment — never create-or-extend, so the
 * one-active-payment invariant holds). A charge that moved money records the fixation
 * and emits `recurring_payment_succeeded` like any renewal; every success emits
 * `card_change_succeeded`. A decline emits `card_change_failed` and leaves the payment
 * untouched.
 */
const recordCardChange = (
  deps: HandleDeps,
  event: Charge,
  match: Match,
  incomingId: string,
) =>
  Effect.gen(function* () {
    if (event.status !== 'succeeded') {
      yield* deps.publish(cardChangeFailed(event, match));
      yield* deps.repo.setMatchResult(incomingId, 'matched');
      return;
    }
    const applied = yield* deps.applier(event, match);
    if ('refused' in applied) {
      return yield* quarantineRefused(deps, event, incomingId, applied);
    }
    if (match.amountCharged === true) {
      // Only an arrears change credits a period and so can be a card check's first money.
      const first = yield* deps.repo.isFirstMoneyCharge(
        applied.subscriptionId,
        event.externalRef,
      );
      yield* deps.repo.insertPayment({
        incomingEventId: incomingId,
        paymentId: applied.subscriptionId,
        externalUserId: match.externalUserId,
        amount: event.amount,
        currency: event.currency,
        source: event.source,
        occurredAt: event.occurredAt,
      });
      yield* deps.publish(
        recurringPaymentSucceeded(event, match, applied.subscriptionId, {
          ...applied,
          ...(first ? { cardCheckFirstCharge: true } : {}),
        }),
      );
    }
    yield* deps.publish(cardChangeSucceeded(event, match));
    yield* deps.repo.setMatchResult(incomingId, 'matched');
  });

/**
 * Take back what the refunded order bought (`refundRevert`, OPERATOR 2026-12-11), under
 * the payment's row lock, before the refund is published: the payment returns to the end
 * before that order's extension, or lapses at the refund. Decided by which extension is
 * current, so a refund of an older order, or one a newer payment stacked on, changes
 * nothing. Returns the payment as the revert left it; None when nothing moved.
 */
const revertRefundedPeriod = (
  deps: HandleDeps,
  refund: Charge,
  original: RefundableOriginal,
): Effect.Effect<Option.Option<RevertedPeriod>, SqlError.SqlError> =>
  deps.repo
    .lockRefundTarget(
      original.paymentId,
      refund.externalRef,
      eventId(original.idemKey, 'succeeded'),
    )
    .pipe(
      Effect.flatMap((found) => {
        const revert = Option.match(found, {
          onNone: () => ({ kind: 'none' }) as const,
          onSome: (target) => refundRevert(target, refund.occurredAt),
        });
        return revert.kind === 'none'
          ? Effect.succeed(Option.none())
          : deps.repo.applyRefundRevert(original.paymentId, revert).pipe(
              Effect.tap(() =>
                Effect.logInfo(`REFUND_REVERT ${revert.kind}`).pipe(
                  Effect.annotateLogs('paymentId', original.paymentId),
                ),
              ),
              // A legacy refund of a payment that no longer renews reports nothing: the
              // CRM keeps the contact's dates (no cleared paid-until, no fresh quarantine).
              Effect.map((reverted) =>
                revert.kind === 'legacy' && !revert.live
                  ? Option.none()
                  : Option.some(reverted),
              ),
            );
      }),
    );

/**
 * A refund (docs/34). No matcher accepts one: it is reported against the order's settled,
 * fixed success, read under the order lock. Its quarantine row, if an earlier run left
 * one, is closed. A refund with no such original, or whose original was bound without a
 * payment (D11), is quarantined as any unknown charge. The payment loses the time the
 * refunded money bought (`revertRefundedPeriod`).
 */
const recordRefund = (
  deps: HandleDeps,
  event: Charge,
  incomingId: string,
  admit: (original: RefundableOriginal) => boolean = () => true,
) =>
  Effect.gen(function* () {
    const found = yield* deps.repo.findSettledOriginal(event.externalRef);
    const original = Option.getOrNull(found);
    if (original?.paymentId == null) {
      yield* quarantine(deps, event, incomingId);
      return 'unresolved' as const;
    }
    const refundable = { ...original, paymentId: original.paymentId };
    if (!admit(refundable)) {
      return 'skipped' as const;
    }
    // Read under the order lock `findSettledOriginal` took, so a concurrent copy of the
    // same refund cannot publish between this read and the publish below.
    const stored = yield* deps.repo.eventStored(
      refundEventId(event.externalRef),
    );
    // A copy of a refund already reported takes nothing back a second time: the
    // payment may have been paid again since.
    const reverted = stored
      ? Option.none()
      : yield* revertRefundedPeriod(deps, event, refundable);
    yield* deps.publish(paymentRefunded(event, refundable, reverted));
    yield* deps.repo.resolveQuarantineByRefund(incomingId);
    yield* deps.repo.setMatchResult(incomingId, 'matched');
    return stored ? ('duplicate' as const) : ('emitted' as const);
  });

/** Hand the charge to the card-check dispatch; true when it owned (and settled) it. */
const settledAsCardCheck = (
  deps: HandleDeps,
  event: Charge,
  incomingId: string,
): Effect.Effect<boolean, SqlError.SqlError> =>
  deps.cardCheck === undefined
    ? Effect.succeed(false)
    : deps.cardCheck(event, {
        publish: deps.publish,
        markMatched: deps.repo.setMatchResult(incomingId, 'matched'),
      });

/**
 * The steps ahead of the matchers; true when one of them settled the charge. A card-check
 * session's charges are its dispatch's alone, refunds included: no other path may settle a
 * verify (it moved no money) or report on it. A refund is matched to no payment (docs/34).
 */
const settledBeforeMatch = (
  deps: HandleDeps,
  event: Charge,
  incomingId: string,
): Effect.Effect<boolean, SqlError.SqlError> =>
  Effect.gen(function* () {
    if (yield* settledAsCardCheck(deps, event, incomingId)) {
      return true;
    }
    if (event.status === 'refunded') {
      yield* recordRefund(deps, event, incomingId);
      return true;
    }
    return false;
  });

/**
 * Settle one incoming charge, atomically: everything after the raw upsert runs in ONE
 * transaction (claim, subscription write, fixation, events, match result), with the
 * outbox publish and the queue enqueue as savepoints on the same client. Its first
 * statement locks the charge's `matchResult`; a charge already `'matched'` (a queue
 * retry or reaper requeue of a settled attempt) does nothing, and a concurrent attempt
 * waits here for the first to commit. `'matched'` is the LAST write of every settled
 * path, so it is never seen without the rest. A `'quarantined'` charge re-runs; its
 * writes are idempotent.
 */
const process = (deps: HandleDeps, event: Charge) =>
  Effect.gen(function* () {
    // Outside the transaction, so the raw receipt survives a failed settlement.
    const incomingId = yield* deps.repo.upsertIncomingCharge(event);
    yield* deps.repo.transaction(
      Effect.gen(function* () {
        if ((yield* deps.repo.lockMatchResult(incomingId)) === 'matched') {
          return;
        }
        if (yield* settledBeforeMatch(deps, event, incomingId)) {
          return;
        }
        const match = yield* deps.matcher(event);
        if (!match.matched) {
          return yield* 'ignored' in match
            ? consumeIgnored(deps, event, incomingId, match.ignored)
            : quarantine(deps, event, incomingId);
        }
        if (match.kind === 'card_change') {
          return yield* recordCardChange(deps, event, match, incomingId);
        }
        if (event.status !== 'succeeded') {
          // Matched a known checkout session but the charge did not succeed. No retry
          // ladder — the customer re-initiates checkout; the session stays open for
          // another attempt. Recurring failures never reach the pipeline (the scheduler
          // emits them), so a matched non-success is a checkout one: a failed
          // prolongation when the contact holds a live sub or the checkout reports as a
          // renewal (`reportsAsRenewal`: manual renewal, AC 25, or a migration link), else
          // a declined first payment (FR-003).
          yield* deps.publish(
            match.prolongOf != null || reportsAsRenewal(match)
              ? recurringPaymentFailed(event, match)
              : initialPaymentFailed(event, match),
          );
          yield* deps.repo.setMatchResult(incomingId, 'matched');
          return;
        }
        yield* recordSuccessOnce(deps, event, match, incomingId);
      }),
    );
  });

/** The `payment_event_received` handler: decode the queue payload, then process. */
export const handleChargeEvent =
  (deps: HandleDeps) =>
  (
    payload: unknown,
  ): Effect.Effect<
    void,
    SqlError.SqlError | SettlementPending | ReceiptUndecodable
  > =>
    Schema.decodeUnknown(Charge)(payload).pipe(
      Effect.catchTag('ParseError', (error) =>
        Effect.fail(
          new ReceiptUndecodable({
            message: `invalid ${PAYMENT_EVENT_RECEIVED} payload: ${error.message}`,
          }),
        ),
      ),
      Effect.flatMap((event) => process(deps, event)),
    );

/** Whether a quarantined charge may be bound as money received: only a success. A refund
 * is money returned, a decline money never taken, an order in flight (`pending`) is
 * settled by its own final callback, and an `unknown` status (e.g. a 3-D Secure wait,
 * `WaitingOtpConfirm`) is no proof of money; the operator page shows neither status nor
 * raw to judge it by. */
export const isBindable = (status: Charge['status']): boolean =>
  status === 'succeeded';

const UNBINDABLE: Partial<Record<Charge['status'], string>> = {
  refunded: 'a refund',
  failed: 'a decline',
  pending: 'still in flight',
  unknown: 'of an unknown status',
};

/**
 * Reprocess an operator-bound quarantine (FR-009). The operator binds a SPECIFIC
 * incoming charge by id: one user may have several quarantined events at once (e.g.
 * two failed attempts and one success), so a human — not a heuristic — chooses which
 * to bind. Load that event, record the payment against the operator-supplied user,
 * resolve the quarantine, and emit payment_succeeded (the matched path, match supplied
 * by hand). Idempotent (payment ON CONFLICT, deterministic event id) so replays are
 * safe.
 */
const rebind =
  (deps: HandleDeps) =>
  (bind: RebindPayload): Effect.Effect<void, SqlError.SqlError> =>
    Effect.gen(function* () {
      const found = yield* deps.repo.getIncomingChargeById(
        bind.incomingEventId,
      );
      if (Option.isNone(found)) {
        return; // incoming charge vanished — nothing to reprocess
      }
      const event = found.value;
      if (!isBindable(event.status)) {
        // A bind settles a payment: on a refund it would report money returned as money
        // received, on a decline money never taken. A bind queued before the refund was
        // attributed lands here too.
        return yield* Effect.logWarning(
          `REBIND_REFUSED the charge is ${UNBINDABLE[event.status] ?? event.status}; nothing written`,
        ).pipe(
          Effect.annotateLogs({
            incomingEventId: bind.incomingEventId,
            externalRef: event.externalRef,
          }),
        );
      }
      yield* deps.repo.insertPayment({
        incomingEventId: bind.incomingEventId,
        paymentId: bind.subscriptionId,
        externalUserId: bind.externalUserId,
        amount: event.amount,
        currency: event.currency,
        source: event.source,
        occurredAt: event.occurredAt,
      });
      yield* deps.repo.setMatchResult(bind.incomingEventId, 'matched');
      yield* deps.repo.resolveQuarantine(
        bind.incomingEventId,
        bind.subscriptionId,
      );
      yield* deps.publish(boundPaymentSucceeded(event, bind));
    });

/** The `payment_rebind` handler: decode the operator's bind payload, then rebind. */
export const rebindFromPayload =
  (deps: HandleDeps) =>
  (payload: unknown): Effect.Effect<void, SqlError.SqlError> =>
    Schema.decodeUnknown(RebindPayload)(payload).pipe(
      Effect.flatMap((bind) => rebind(deps)(bind)),
      Effect.catchTag('ParseError', (error) =>
        Effect.die(`invalid ${PAYMENT_REBIND} payload: ${error.message}`),
      ),
    );

/** A buyer id billing serves: a bot user (24 hex) or a calibration-site user (UUID). */
const BUYER_ID = [
  /^[0-9a-f]{24}$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
];

export const isBuyerId = (externalUserId: string): boolean =>
  BUYER_ID.some((pattern) => pattern.test(externalUserId));

export type RefundBackfillOutcome =
  'unresolved' | 'skipped' | 'emitted' | 'duplicate' | 'failed';

export type RefundBackfillReport = Record<
  'selected' | RefundBackfillOutcome,
  number
>;

/**
 * One quarantined refund through the same settlement as the pipeline, in one transaction,
 * reporting what it did. A charge another worker settled meanwhile is already matched: its
 * event was published by that worker, so it counts as a duplicate. An original that belongs
 * to no buyer id is left alone, after the D11 check, so a smoke test without a fixed
 * payment still counts as unresolved.
 */
const reprocessRefund = (deps: HandleDeps, row: QuarantinedRefund) =>
  deps.repo
    .transaction(
      Effect.gen(function* () {
        if ((yield* deps.repo.lockMatchResult(row.id)) === 'matched') {
          return 'duplicate' as const;
        }
        return yield* recordRefund(deps, row.charge, row.id, (original) =>
          isBuyerId(original.externalUserId),
        );
      }),
    )
    .pipe(
      Effect.catchAllCause((cause) =>
        Effect.logError('REFUND_BACKFILL_FAILED').pipe(
          Effect.annotateLogs({ chargeId: row.id, cause: String(cause) }),
          Effect.as('failed' as const),
        ),
      ),
      Effect.tap((outcome) =>
        Effect.logInfo(`REFUND_BACKFILL ${outcome}`).pipe(
          Effect.annotateLogs({
            chargeId: row.id,
            externalRef: row.charge.externalRef,
          }),
        ),
      ),
    );

const tally = (
  outcomes: readonly RefundBackfillOutcome[],
): RefundBackfillReport => {
  const report: RefundBackfillReport = {
    selected: outcomes.length,
    unresolved: 0,
    skipped: 0,
    emitted: 0,
    duplicate: 0,
    failed: 0,
  };
  for (const outcome of outcomes) {
    report[outcome] += 1;
  }
  return report;
};

/**
 * `charges:reprocess-refunded` (docs/34 D8): run every quarantined refund through the
 * pipeline again, for refunds that arrived before the pipeline knew them. A refund whose
 * original belongs to no buyer id (a smoke test) is left alone. A second run selects
 * nothing the first one resolved, so it emits nothing.
 */
export const reprocessRefunded = (
  deps: HandleDeps,
): Effect.Effect<RefundBackfillReport, SqlError.SqlError> =>
  deps.repo.listQuarantinedRefunds().pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) => reprocessRefund(deps, row)),
    ),
    Effect.map(tally),
  );

export interface ChargePipelineService {
  readonly ingest: (event: Charge) => Effect.Effect<void, SqlError.SqlError>;
  readonly handleFromPayload: (
    payload: unknown,
  ) => Effect.Effect<
    void,
    SqlError.SqlError | SettlementPending | ReceiptUndecodable
  >;
  readonly rebindFromPayload: (
    payload: unknown,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly reprocessRefunded: () => Effect.Effect<
    RefundBackfillReport,
    SqlError.SqlError
  >;
}

export class ChargePipeline extends Context.Tag('PaymentPipeline')<
  ChargePipeline,
  ChargePipelineService
>() {}

/**
 * The pipeline as a layer, given how to build its matcher and applier from `sql`.
 * The matcher/applier are plain functions the pipeline calls — they are composed in
 * the composition root (runtime) and passed in, not resolved as separate services,
 * so the pipeline needs no context beyond its real resources (Sql, Outbox, Queue).
 */
export const makeChargePipelineLayer = (
  makeMatcher: (sql: SqlClient.SqlClient) => ChargeMatcher,
  makeApplier: (sql: SqlClient.SqlClient) => ChargeApplier,
  makeCardCheck: (sql: SqlClient.SqlClient) => CardCheckStep,
) =>
  Layer.effect(
    ChargePipeline,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* Outbox;
      const queue = yield* Queue;
      const repo = makeChargeRepo(sql);
      const handleDeps = {
        repo,
        matcher: makeMatcher(sql),
        applier: makeApplier(sql),
        publish: outbox.publish,
        cardCheck: makeCardCheck(sql),
      };
      return {
        ingest: ingest({ enqueue: queue.enqueue }),
        handleFromPayload: handleChargeEvent(handleDeps),
        rebindFromPayload: rebindFromPayload(handleDeps),
        reprocessRefunded: () => reprocessRefunded(handleDeps),
      };
    }),
  );
