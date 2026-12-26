import { ApplyOfferAccepted } from '@billing-service/shared';
import { Schema } from 'effect';

export {
  PAYMENT_CANCEL,
  PAYMENT_REACTIVATE,
  PAYMENT_DEFER,
  PAYMENT_METHOD_CHANGE,
  PAYMENT_LAPSE,
} from '@billing-service/shared';

/**
 * Payment lifecycle notify contracts (docs/23). A lifecycle route (cancel,
 * reactivate, defer, and the scheduler's due-date lapse) persists state and
 * enqueues one of these messages; the matching worker handler turns it into the
 * outgoing domain event (the outbox lives only in the worker runtime). The
 * message types live in shared.
 */

export const CancelNotify = Schema.Struct({
  subscriptionId: Schema.String,
  externalUserId: Schema.String,
  reason: Schema.String,
  /**
   * When THIS cancellation was stamped, ISO-8601. The occurrence discriminator: the
   * queue idemKey and the event id both derive from it, so a cancel → reactivate →
   * cancel yields distinct keys while a redelivery of one cancellation does not.
   * Declared here because `Schema.Struct` drops undeclared keys silently — an
   * unadded field would vanish between enqueue and handler with no error.
   *
   * Optional for ONE release: a message enqueued by the previous image has no such
   * field, and a required one would fail `decodeUnknown`, die, retry five times and
   * dead-letter — destroying a real cancellation at deploy, which is the exact loss
   * this work exists to stop. Empty means "legacy", and the event id falls back to the
   * old constant form so it still dedupes against anything already emitted. Make it
   * required again once no old-shape messages can remain.
   */
  cancelRequestedAt: Schema.optionalWith(Schema.String, { default: () => '' }),
});

export type CancelNotify = Schema.Schema.Type<typeof CancelNotify>;

/** payment_reactivate payload: the payment reactivated inside the grace window. */
export const ReactivateNotify = Schema.Struct({
  paymentId: Schema.String,
  externalUserId: Schema.String,
  at: Schema.Number,
});

export type ReactivateNotify = Schema.Schema.Type<typeof ReactivateNotify>;

/** payment_defer payload: the new paid-through date + the granted day count, the defer
 * revision the date-moving UPDATE set, and `reason` for a handover, campaign or bonus defer.
 * `revision` is 0 on a message enqueued before it existed. */
export const DeferNotify = Schema.Struct({
  paymentId: Schema.String,
  externalUserId: Schema.String,
  newPeriodEnd: Schema.String,
  days: Schema.Int,
  at: Schema.Number,
  reason: Schema.optional(Schema.Literal('handover', 'campaign', 'bonus')),
  revision: Schema.optionalWith(Schema.Int, { default: () => 0 }),
});

export type DeferNotify = Schema.Schema.Type<typeof DeferNotify>;

/** payment_method_change payload: the no-payment flip recorded the new method. */
export const MethodChangeNotify = Schema.Struct({
  paymentId: Schema.String,
  externalUserId: Schema.String,
  method: Schema.Int,
  at: Schema.Number,
});

export type MethodChangeNotify = Schema.Schema.Type<typeof MethodChangeNotify>;

/** payment_lapse payload: a cancel-pending payment reached its due date. `dueAt` (epoch
 * ms) is the due date it was enqueued for; absent on messages from before it existed. */
export const LapseNotify = Schema.Struct({
  paymentId: Schema.String,
  externalUserId: Schema.String,
  dueAt: Schema.optional(Schema.Number),
  /**
   * The `cancelRequestedAt` this lapse belongs to, ISO-8601 — NOT the tick's clock.
   * `dueAt` says WHICH due date is lapsing (a defer makes an older lapse stale); this says
   * WHICH cancellation: a reactivation between enqueue and handler followed by a fresh
   * cancel in the same period keeps `dueAt` but must not reuse the spent key. It also
   * keys the event, so a second cancellation's lapse is reported as its own.
   *
   * Optional for one release, same reason as `CancelNotify` — see there.
   */
  cancelRequestedAt: Schema.optionalWith(Schema.String, { default: () => '' }),
});

export type LapseNotify = Schema.Schema.Type<typeof LapseNotify>;

/** POST /api/payment/:id/cancel body: an optional operator reason. */
export const CancelRequest = Schema.Struct({
  reason: Schema.optional(Schema.String),
});

export type CancelRequest = Schema.Schema.Type<typeof CancelRequest>;

/** `payments."campaignApplied"`: who a campaign one-time payment was applied to, under
 * which buyer id, and the answer that apply gave (replayed on a repeat). */
export const CampaignApplied = Schema.Struct({
  buyerId: Schema.String,
  externalUserId: Schema.String,
  ...ApplyOfferAccepted.fields,
});

export type CampaignApplied = Schema.Schema.Type<typeof CampaignApplied>;
