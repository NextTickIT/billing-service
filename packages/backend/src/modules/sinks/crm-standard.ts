import {
  CurrencySchema,
  type EventName,
  Metadata,
  type StoredEvent,
} from '@billing-service/shared';
import { Either, ParseResult, Schema } from 'effect';

/**
 * The CRM's standard event names (guildmaster `packages/contract/src/crmEvents.ts`,
 * `STANDARD_EVENT_CATALOG`, catalog v3) that billing posts. The CRM owns these shapes and
 * checks them strictly at its door; billing sends exactly them instead of its own event
 * names, so the CRM stores one shape per fact and never maps old kinds at read time.
 *
 * The stored domain event keeps billing's own name and camelCase payload: the SendPulse
 * flow map, the receipt e-mail and the operator console key on those. Like the snake_case
 * dialect, the CRM's vocabulary is applied at the CRM's delivery boundary and nowhere
 * upstream.
 */
export type CrmStandardName =
  | 'payment_succeeded'
  | 'payment_failed'
  | 'payment_refunded'
  | 'subscription_deferred'
  | 'renewal_cancelled'
  | 'subscription_reactivated'
  | 'payment_action_required'
  | 'card_checked'
  | 'card_check_declined'
  | 'card_check_unclear'
  | 'card_check_unrefunded';

export interface CrmStandardEvent {
  readonly name: CrmStandardName;
  /** snake_case already; a key whose value is `undefined` is absent on the wire. Keys the
   * catalog does not name (`source`, `cycles`, …) ride along: the CRM keeps the payload
   * whole, and its catalog lets extra keys pass. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/*
 * What each builder reads from a STORED payload. A field the catalog requires is required
 * here; every other field is optional. An event stored before billing added a field (e.g.
 * `nextAmount`, `revision`, the retry's money) must still go out: the outbox redelivers old
 * rows, and the current domain variant would refuse them.
 */
const Text = Schema.String;
const opt = <S extends Schema.Schema.Any>(schema: S) => Schema.optional(schema);
const optNullText = opt(Schema.NullOr(Text));

const succeededFields = {
  amount: Schema.Int,
  currency: CurrencySchema,
  method: opt(Schema.Int),
  source: opt(Text),
  chargeKind: opt(Text),
  nextPaymentDate: optNullText,
  nextAmount: opt(Schema.NullOr(Schema.Int)),
  cycles: opt(Schema.Int),
  periodStart: optNullText,
  periodEnd: optNullText,
  recurring: opt(Schema.Boolean),
  metadata: opt(Schema.NullOr(Metadata)),
  checkoutSessionId: opt(Text),
  cardCheckFirstCharge: opt(Schema.Boolean),
  creditsPeriod: opt(Schema.Boolean),
  cancelled: opt(Schema.Boolean),
};

/** A subscription's payment names its period; a single purchase need not. */
const SubscriptionPayment = Schema.Struct({
  ...succeededFields,
  period: Text,
});
const SinglePurchase = Schema.Struct({ ...succeededFields, period: opt(Text) });

const PAYMENT_KIND = {
  initial_payment_succeeded: 'initial',
  recurring_payment_succeeded: 'recurring',
  one_time_purchase_succeeded: 'one_time',
} as const;

/** `transaction_id` is the success event's own id: the id a refund names as its
 * `originalEventId`, and the one the CRM's backfill gives an old success's copy, so one
 * payment is one `payments` row whichever shape reported it. */
const paymentSucceeded = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof SinglePurchase>,
): CrmStandardEvent => ({
  name: 'payment_succeeded',
  payload: {
    transaction_id: event.id,
    payment_kind: PAYMENT_KIND[event.name as keyof typeof PAYMENT_KIND],
    subscription_id: event.aggregateId,
    checkout_session_id: p.checkoutSessionId,
    charge_origin: p.chargeKind,
    amount_minor: p.amount,
    currency: p.currency,
    credits_period: p.creditsPeriod,
    period: p.period,
    // The catalog's instants are present or absent, never null.
    period_start: p.periodStart ?? undefined,
    period_end: p.periodEnd ?? undefined,
    next_payment_date: p.nextPaymentDate ?? undefined,
    method: p.method,
    recurring: p.recurring,
    correlation_id: event.correlationId,
    next_amount_minor: p.nextAmount,
    card_check_first_charge: p.cardCheckFirstCharge,
    // True when billing kept a pending cancel: the payment lapses at `period_end`.
    cancelled: p.cancelled,
    metadata: p.metadata,
    source: p.source,
    cycles: p.cycles,
  },
});

const CheckoutFailed = Schema.Struct({
  amount: opt(Schema.Int),
  currency: opt(CurrencySchema),
  method: opt(Schema.Int),
  reason: opt(Text),
  source: opt(Text),
  cycles: opt(Schema.Int),
});

/**
 * A declined checkout. `initial_payment_failed` is the first charge. A declined
 * prolongation (`recurring_payment_failed`) has no stage: the catalog's `renewal` says the
 * subscription ends, and this one is untouched, its link still payable.
 */
const checkoutFailed = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof CheckoutFailed>,
): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: p.reason,
    amount_minor: p.amount,
    currency: p.currency,
    method: p.method,
    failure_stage:
      event.name === 'initial_payment_failed' ? 'initial' : undefined,
    source: p.source,
    cycles: p.cycles,
  },
});

const RetryFailed = Schema.Struct({
  attempt: opt(Schema.Int),
  nextRetryDate: opt(Text),
  reason: opt(Text),
  amount: opt(Schema.Int),
  currency: opt(CurrencySchema),
  method: opt(Schema.Int),
});

const retryFailed = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof RetryFailed>,
): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: p.reason,
    amount_minor: p.amount,
    currency: p.currency,
    method: p.method,
    attempt: p.attempt,
    next_retry_date: p.nextRetryDate,
    failure_stage: 'retry',
  },
});

const WithReason = Schema.Struct({ reason: opt(Text) });

/** The ladder ran out, or a soft cancel reached its due date (`reason: 'cancelled'`). */
const renewalFailed = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof WithReason>,
): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: p.reason,
    failure_stage: 'renewal',
  },
});

const Refunded = Schema.Struct({
  amount: Schema.Int,
  currency: CurrencySchema,
  originalEventId: Text,
  source: opt(Text),
  orderReference: opt(Text),
  reason: opt(Text),
  periodEnd: opt(Text),
  cancelled: opt(Schema.Boolean),
});

/**
 * Until the CRM checks `payment_refunded` against its catalog, its door judges the name by
 * its registry entry, which requires `amount`, `source`, `order_reference` and
 * `original_event_id`; a refund the registry rejects is refused outright. So those ride
 * along as extra keys, which the catalog lets pass. `subscription_id` is the payment;
 * `period_end` and `cancelled` are that payment as the refund left it (docs/35), absent
 * when the refund moved nothing and on refunds stored before billing reported them.
 */
const paymentRefunded = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof Refunded>,
): CrmStandardEvent => ({
  name: 'payment_refunded',
  payload: {
    transaction_id: event.id,
    original_transaction_id: p.originalEventId,
    amount_minor: p.amount,
    currency: p.currency,
    reason: p.reason,
    source: p.source,
    amount: p.amount,
    order_reference: p.orderReference,
    original_event_id: p.originalEventId,
    subscription_id: event.aggregateId,
    period_end: p.periodEnd,
    cancelled: p.cancelled,
  },
});

const Deferred = Schema.Struct({
  newPeriodEnd: Text,
  days: Schema.Int,
  reason: opt(Text),
  revision: opt(Schema.Int),
});

const subscriptionDeferred = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof Deferred>,
): CrmStandardEvent => ({
  name: 'subscription_deferred',
  payload: {
    subscription_id: event.aggregateId,
    new_period_end: p.newPeriodEnd,
    days: p.days,
    reason: p.reason,
    revision: p.revision,
  },
});

const renewalCancelled = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof WithReason>,
): CrmStandardEvent => ({
  name: 'renewal_cancelled',
  payload: { subscription_id: event.aggregateId, reason: p.reason },
});

const subscriptionReactivated = (event: StoredEvent): CrmStandardEvent => ({
  name: 'subscription_reactivated',
  payload: { subscription_id: event.aggregateId },
});

const ManualRequired = Schema.Struct({
  paymentId: Text,
  amount: Schema.Int,
  currency: CurrencySchema,
  method: Schema.Int,
  checkoutUrl: Text,
  dueDate: Text,
  windowExpiresAt: Text,
  attempt: opt(Schema.Int),
  nextRetryDate: opt(Text),
  cycleOptions: opt(Schema.Array(Schema.Int)),
});

const paymentActionRequired = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof ManualRequired>,
): CrmStandardEvent => ({
  name: 'payment_action_required',
  payload: {
    subscription_id: event.aggregateId,
    payment_id: p.paymentId,
    amount_minor: p.amount,
    currency: p.currency,
    method: p.method,
    checkout_url: p.checkoutUrl,
    due_date: p.dueDate,
    window_expires_at: p.windowExpiresAt,
    attempt: p.attempt,
    next_retry_date: p.nextRetryDate,
    cycle_options: p.cycleOptions,
  },
});

const CardCheckSubject = {
  checkoutSessionId: Text,
  metadata: opt(Schema.NullOr(Metadata)),
};

const CardChecked = Schema.Struct({
  ...CardCheckSubject,
  currency: CurrencySchema,
  nextAmount: Schema.Int,
  nextPaymentDate: Text,
  period: opt(Text),
  source: opt(Text),
  cardCheckMethod: opt(Text),
});

const cardChecked = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof CardChecked>,
): CrmStandardEvent => ({
  name: 'card_checked',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: p.checkoutSessionId,
    currency: p.currency,
    next_amount_minor: p.nextAmount,
    next_payment_date: p.nextPaymentDate,
    period: p.period,
    metadata: p.metadata,
    source: p.source,
    card_check_method: p.cardCheckMethod,
  },
});

/*
 * The card-check outcomes are filed under the session: no subscription exists for them,
 * and `aggregateId` is the session (the same value the CRM's backfill gives old rows).
 */
const CardCheckFailed = Schema.Struct({
  ...CardCheckSubject,
  reason: Text,
  cardCheckMethod: opt(Text),
});

const cardCheckDeclined = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof CardCheckFailed>,
): CrmStandardEvent => ({
  name: 'card_check_declined',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: p.checkoutSessionId,
    reason: p.reason,
    metadata: p.metadata,
    card_check_method: p.cardCheckMethod,
  },
});

const CardCheckAnomaly = Schema.Struct({
  ...CardCheckSubject,
  status: optNullText,
  reasonCode: opt(Schema.Unknown),
  tokenPresent: opt(Schema.Boolean),
});

const cardCheckUnclear = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof CardCheckAnomaly>,
): CrmStandardEvent => ({
  name: 'card_check_unclear',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: p.checkoutSessionId,
    status: p.status,
    reason_code: p.reasonCode,
    token_present: p.tokenPresent,
    metadata: p.metadata,
  },
});

const CardCheckRefundFailed = Schema.Struct({
  ...CardCheckSubject,
  orderReference: Text,
  amount: Schema.Int,
  currency: CurrencySchema,
  reasonCode: opt(Schema.Unknown),
  outcomeUncertain: opt(Schema.Boolean),
});

const cardCheckUnrefunded = (
  event: StoredEvent,
  p: Schema.Schema.Type<typeof CardCheckRefundFailed>,
): CrmStandardEvent => ({
  name: 'card_check_unrefunded',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: p.checkoutSessionId,
    order_reference: p.orderReference,
    amount_minor: p.amount,
    currency: p.currency,
    reason_code: p.reasonCode,
    outcome_uncertain: p.outcomeUncertain,
    metadata: p.metadata,
  },
});

/** Where a stored payload misses what a builder needs: the failing paths only, never the
 * values (a payload can carry a contact's metadata). */
const pathsOf = (error: ParseResult.ParseError): string =>
  ParseResult.ArrayFormatter.formatErrorSync(error)
    .map((issue) => `${issue.path.join('.') || '(payload)'} (${issue._tag})`)
    .join(', ');

type Build = (event: StoredEvent) => Either.Either<CrmStandardEvent, string>;

const reading =
  <A, I>(
    payload: Schema.Schema<A, I>,
    build: (event: StoredEvent, read: A) => CrmStandardEvent,
  ): Build =>
  (event) =>
    Either.match(Schema.decodeUnknownEither(payload)(event.payload), {
      onLeft: (error) => Either.left(pathsOf(error)),
      onRight: (read) => Either.right(build(event, read)),
    });

/**
 * Billing's events the CRM receives under a standard name, each with the reader of that
 * name's payload. An event kind absent here has no standard name yet and goes to the CRM
 * as billing's own kind.
 */
const STANDARD_SOURCES = {
  initial_payment_succeeded: reading(SubscriptionPayment, paymentSucceeded),
  recurring_payment_succeeded: reading(SubscriptionPayment, paymentSucceeded),
  one_time_purchase_succeeded: reading(SinglePurchase, paymentSucceeded),
  initial_payment_failed: reading(CheckoutFailed, checkoutFailed),
  recurring_payment_failed: reading(CheckoutFailed, checkoutFailed),
  charge_retry_failed: reading(RetryFailed, retryFailed),
  renewal_failed: reading(WithReason, renewalFailed),
  payment_refunded: reading(Refunded, paymentRefunded),
  payment_deferred: reading(Deferred, subscriptionDeferred),
  payment_cancelled: reading(WithReason, renewalCancelled),
  payment_reactivated: (event) => Either.right(subscriptionReactivated(event)),
  payment_manual_required: reading(ManualRequired, paymentActionRequired),
  subscription_card_checked: reading(CardChecked, cardChecked),
  card_check_failed: reading(CardCheckFailed, cardCheckDeclined),
  card_check_anomaly: reading(CardCheckAnomaly, cardCheckUnclear),
  card_check_refund_failed: reading(CardCheckRefundFailed, cardCheckUnrefunded),
} as const satisfies Partial<Readonly<Record<EventName, Build>>>;

export type StandardSourceName = keyof typeof STANDARD_SOURCES;

export const isStandardSource = <E extends { readonly name: EventName }>(
  event: E,
): event is E & { readonly name: StandardSourceName } =>
  Object.hasOwn(STANDARD_SOURCES, event.name);

/**
 * The standard event the CRM receives for a stored billing event that has one, or the
 * paths of its payload that miss what the standard name requires.
 */
export const crmStandardEvent = (
  event: StoredEvent & { readonly name: StandardSourceName },
): Either.Either<CrmStandardEvent, string> =>
  STANDARD_SOURCES[event.name](event);
