import {
  CardCheckAnomalyEvent,
  CardCheckFailedEvent,
  CardCheckRefundFailedEvent,
  ChargeRetryFailedEvent,
  type DomainEvent,
  type EventName,
  InitialPaymentFailedEvent,
  InitialPaymentSucceededEvent,
  OneTimePurchaseSucceededEvent,
  PaymentCancelledEvent,
  PaymentDeferredEvent,
  PaymentManualRequiredEvent,
  PaymentReactivatedEvent,
  PaymentRefundedEvent,
  RecurringPaymentFailedEvent,
  RecurringPaymentSucceededEvent,
  RenewalFailedEvent,
  SubscriptionCardCheckedEvent,
} from '@billing-service/shared';
import { Schema } from 'effect';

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
  /** snake_case already; a key whose value is `undefined` is absent on the wire. */
  readonly payload: Readonly<Record<string, unknown>>;
}

type Of<N extends EventName> = Extract<DomainEvent, { readonly name: N }>;

type Succeeded = Of<
  | 'initial_payment_succeeded'
  | 'recurring_payment_succeeded'
  | 'one_time_purchase_succeeded'
>;

const PAYMENT_KIND = {
  initial_payment_succeeded: 'initial',
  recurring_payment_succeeded: 'recurring',
  one_time_purchase_succeeded: 'one_time',
} as const;

/** `transaction_id` is the success event's own id: the id a refund names as its
 * `originalEventId`, and the one the CRM's backfill gives an old success's copy, so one
 * payment is one `payments` row whichever shape reported it. */
const paymentSucceeded = (event: Succeeded): CrmStandardEvent => {
  const p = event.payload;
  return {
    name: 'payment_succeeded',
    payload: {
      transaction_id: event.id,
      payment_kind: PAYMENT_KIND[event.name],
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
      metadata: p.metadata,
    },
  };
};

/**
 * A declined checkout. `initial_payment_failed` is the first charge. A declined
 * prolongation (`recurring_payment_failed`) has no stage: the catalog's `renewal` says the
 * subscription ends, and this one is untouched, its link still payable.
 */
const checkoutFailed = (
  event: Of<'initial_payment_failed' | 'recurring_payment_failed'>,
): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: event.payload.reason,
    amount_minor: event.payload.amount,
    currency: event.payload.currency,
    method: event.payload.method,
    failure_stage:
      event.name === 'initial_payment_failed' ? 'initial' : undefined,
  },
});

const retryFailed = (event: Of<'charge_retry_failed'>): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: event.payload.reason,
    amount_minor: event.payload.amount,
    currency: event.payload.currency,
    method: event.payload.method,
    attempt: event.payload.attempt,
    next_retry_date: event.payload.nextRetryDate,
    failure_stage: 'retry',
  },
});

/** The ladder ran out, or a soft cancel reached its due date (`reason: 'cancelled'`). */
const renewalFailed = (event: Of<'renewal_failed'>): CrmStandardEvent => ({
  name: 'payment_failed',
  payload: {
    transaction_id: event.id,
    subscription_id: event.aggregateId,
    reason: event.payload.reason,
    failure_stage: 'renewal',
  },
});

/**
 * Until the CRM checks `payment_refunded` against its catalog, its door judges the name by
 * its registry entry, which requires `amount`, `source`, `order_reference` and
 * `original_event_id`; a refund the registry rejects is refused outright. So those ride
 * along as extra keys, which the catalog lets pass.
 */
const paymentRefunded = (event: Of<'payment_refunded'>): CrmStandardEvent => ({
  name: 'payment_refunded',
  payload: {
    transaction_id: event.id,
    original_transaction_id: event.payload.originalEventId,
    amount_minor: event.payload.amount,
    currency: event.payload.currency,
    reason: event.payload.reason,
    source: event.payload.source,
    amount: event.payload.amount,
    order_reference: event.payload.orderReference,
    original_event_id: event.payload.originalEventId,
  },
});

const subscriptionDeferred = (
  event: Of<'payment_deferred'>,
): CrmStandardEvent => ({
  name: 'subscription_deferred',
  payload: {
    subscription_id: event.aggregateId,
    new_period_end: event.payload.newPeriodEnd,
    days: event.payload.days,
    reason: event.payload.reason,
    revision: event.payload.revision,
  },
});

const renewalCancelled = (
  event: Of<'payment_cancelled'>,
): CrmStandardEvent => ({
  name: 'renewal_cancelled',
  payload: { subscription_id: event.aggregateId, reason: event.payload.reason },
});

const subscriptionReactivated = (
  event: Of<'payment_reactivated'>,
): CrmStandardEvent => ({
  name: 'subscription_reactivated',
  payload: { subscription_id: event.aggregateId },
});

const paymentActionRequired = (
  event: Of<'payment_manual_required'>,
): CrmStandardEvent => ({
  name: 'payment_action_required',
  payload: {
    subscription_id: event.aggregateId,
    payment_id: event.payload.paymentId,
    amount_minor: event.payload.amount,
    currency: event.payload.currency,
    method: event.payload.method,
    checkout_url: event.payload.checkoutUrl,
    due_date: event.payload.dueDate,
    window_expires_at: event.payload.windowExpiresAt,
  },
});

const cardChecked = (
  event: Of<'subscription_card_checked'>,
): CrmStandardEvent => ({
  name: 'card_checked',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: event.payload.checkoutSessionId,
    currency: event.payload.currency,
    next_amount_minor: event.payload.nextAmount,
    next_payment_date: event.payload.nextPaymentDate ?? undefined,
    period: event.payload.period,
    metadata: event.payload.metadata,
  },
});

/*
 * The card-check outcomes are filed under the session: no subscription exists for them,
 * and `aggregateId` is the session (the same value the CRM's backfill gives old rows).
 */
const cardCheckDeclined = (
  event: Of<'card_check_failed'>,
): CrmStandardEvent => ({
  name: 'card_check_declined',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: event.payload.checkoutSessionId,
    reason: event.payload.reason,
    metadata: event.payload.metadata,
  },
});

const cardCheckUnclear = (
  event: Of<'card_check_anomaly'>,
): CrmStandardEvent => ({
  name: 'card_check_unclear',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: event.payload.checkoutSessionId,
    status: event.payload.status,
    reason_code: event.payload.reasonCode,
    token_present: event.payload.tokenPresent,
    metadata: event.payload.metadata,
  },
});

const cardCheckUnrefunded = (
  event: Of<'card_check_refund_failed'>,
): CrmStandardEvent => ({
  name: 'card_check_unrefunded',
  payload: {
    subscription_id: event.aggregateId,
    checkout_session_id: event.payload.checkoutSessionId,
    order_reference: event.payload.orderReference,
    amount_minor: event.payload.amount,
    currency: event.payload.currency,
    reason_code: event.payload.reasonCode,
    outcome_uncertain: event.payload.outcomeUncertain,
    metadata: event.payload.metadata,
  },
});

/**
 * Billing's events the CRM receives under a standard name, each with the builder of that
 * name's payload. An event kind absent here has no standard name yet and goes to the CRM
 * as billing's own kind.
 */
const STANDARD_BUILDERS = {
  initial_payment_succeeded: paymentSucceeded,
  recurring_payment_succeeded: paymentSucceeded,
  one_time_purchase_succeeded: paymentSucceeded,
  initial_payment_failed: checkoutFailed,
  recurring_payment_failed: checkoutFailed,
  charge_retry_failed: retryFailed,
  renewal_failed: renewalFailed,
  payment_refunded: paymentRefunded,
  payment_deferred: subscriptionDeferred,
  payment_cancelled: renewalCancelled,
  payment_reactivated: subscriptionReactivated,
  payment_manual_required: paymentActionRequired,
  subscription_card_checked: cardChecked,
  card_check_failed: cardCheckDeclined,
  card_check_anomaly: cardCheckUnclear,
  card_check_refund_failed: cardCheckUnrefunded,
} as const satisfies {
  readonly [N in EventName]?: (event: Of<N>) => CrmStandardEvent;
};

export type StandardSourceName = keyof typeof STANDARD_BUILDERS;

export const isStandardSource = <E extends { readonly name: EventName }>(
  event: E,
): event is E & { readonly name: StandardSourceName } =>
  Object.hasOwn(STANDARD_BUILDERS, event.name);

/** The domain variants that have a standard name: what a stored one is checked against. */
export const StandardSourceEvent = Schema.Union(
  InitialPaymentSucceededEvent,
  RecurringPaymentSucceededEvent,
  OneTimePurchaseSucceededEvent,
  InitialPaymentFailedEvent,
  RecurringPaymentFailedEvent,
  ChargeRetryFailedEvent,
  RenewalFailedEvent,
  PaymentRefundedEvent,
  PaymentDeferredEvent,
  PaymentCancelledEvent,
  PaymentReactivatedEvent,
  PaymentManualRequiredEvent,
  SubscriptionCardCheckedEvent,
  CardCheckFailedEvent,
  CardCheckAnomalyEvent,
  CardCheckRefundFailedEvent,
);

export type StandardSourceEvent = Schema.Schema.Type<
  typeof StandardSourceEvent
>;

/** The standard event the CRM receives for a billing event that has one. */
export const crmStandardEvent = (
  event: StandardSourceEvent,
): CrmStandardEvent =>
  // The record pairs each name with the builder of exactly that variant; TypeScript cannot
  // correlate the two through the union, so the lookup is widened here, once.
  (STANDARD_BUILDERS[event.name] as (e: typeof event) => CrmStandardEvent)(
    event,
  );
