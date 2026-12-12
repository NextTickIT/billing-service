import type { SqlError } from '@effect/sql';
import {
  ChargeStatus,
  CHARGE_STATUSES,
  type CheckoutOrigin,
  type CheckoutRenewal,
  type DomainEvent,
  PAYMENT_EVENT_RECEIVED,
  PAYMENT_REBIND,
} from '@billing-service/shared';
import { Data, Effect, type Option, Schema } from 'effect';

/**
 * Charge-pipeline contracts (FR-007). Every source normalizes its event into a
 * `Charge` and hands it to the pipeline; the pipeline is the single place that
 * matches, records, quarantines, and emits — sources carry no domain logic ([15]
 * D4). The public charge status vocabulary and the queue message types live in
 * shared; they are re-exported here for the pipeline's callers.
 */
export {
  ChargeStatus,
  CHARGE_STATUSES,
  PAYMENT_EVENT_RECEIVED,
  PAYMENT_REBIND,
};

/**
 * Operator bind decision (FR-009): reprocess a quarantined event AS IF matched to
 * the given user (and optionally a subscription). Carried on a `payment_rebind`
 * message so the worker records the payment and emits the outgoing event, exactly
 * like a normal match — the operator's action just supplies the match.
 */
export const RebindPayload = Schema.Struct({
  incomingEventId: Schema.String,
  quarantineId: Schema.String,
  externalUserId: Schema.String,
  subscriptionId: Schema.NullOr(Schema.String),
  period: Schema.String,
  method: Schema.Int,
});

export type RebindPayload = Schema.Schema.Type<typeof RebindPayload>;

/**
 * What a source already credited when it settled the charge before handing it over: the
 * period and method it charged, the window, the next charge date and the declaration the
 * payment carried at that moment.
 * Only the scheduler settles first (it advances the payment, then ingests its own charge),
 * and the message can wait in the queue while the row moves on — a defer, an operator
 * edit, the next renewal. The success event reports this snapshot, not the row as it is
 * when the message is processed.
 */
export const Settlement = Schema.Struct({
  period: Schema.String,
  method: Schema.Int,
  periodStart: Schema.Date,
  periodEnd: Schema.Date,
  nextPaymentDate: Schema.Date,
  metadata: Schema.NullOr(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
  // Optional: a message queued before the field existed decodes without it.
  nextAmount: Schema.optional(Schema.NullOr(Schema.Int)),
  // The payment the period was credited to: always set by `settlementOf`, and differs from
  // the charged payment when the payer's newer live payment took the credit
  // (`creditScheduledCharge`). Absent on a message queued before the field existed: the
  // charged payment.
  paymentId: Schema.optional(Schema.String),
  // True when the credit kept a pending cancel (`payment_succeeded.cancelled`).
  cancelled: Schema.optional(Schema.Boolean),
  // When the provider approved the charge: the success is stamped with it, whichever copy
  // of the charge settles (a receipt's own time is the charge's start). Absent on a
  // message queued before the field existed.
  approvedAt: Schema.optional(Schema.Date),
});

export type Settlement = Schema.Schema.Type<typeof Settlement>;

/**
 * What the scheduler's approval transaction recorded for one order, in the
 * `scheduler.advance` ledger: the period it credited, or null when it credited none (the
 * row was no longer live). It commits with the advance and the receipt it enqueues, so a
 * copy of the same charge that arrives without a snapshot (the poller's, whose queue key
 * the scheduler shares) reports exactly what the approval credited. A ledger row written
 * before this shape existed holds a bare boolean.
 */
export const ScheduledApproval = Schema.Struct({
  settlement: Schema.NullOr(Settlement),
});

export type ScheduledApproval = Schema.Schema.Type<typeof ScheduledApproval>;

export const LedgerApproval = Schema.Union(Schema.Boolean, ScheduledApproval);

export type LedgerApproval = Schema.Schema.Type<typeof LedgerApproval>;

/** The scheduler's recorded approval of a scheduled order, if it has committed. */
export type ApprovalLookup = (
  orderReference: string,
) => Effect.Effect<Option.Option<LedgerApproval>, SqlError.SqlError>;

/**
 * A scheduled charge whose approval has not committed yet: its receipt (a copy that
 * carries no snapshot) is not settled now but retried by the queue until the approval's
 * evidence exists — settling it earlier would report a period the approval has not
 * credited, and lose the first-charge marker.
 */
export class SettlementPending extends Data.TaggedError('SettlementPending')<{
  readonly orderReference: string;
}> {
  /** A wait, not a fault: the queue retries it without spending its failure budget
   * (`isWaitingFailure`), and the approval's commit revives it (`reviveReceipts`). */
  readonly waiting = true;
}

/**
 * A receipt whose payload is not a charge: no retry can change that, so it dead-letters on
 * its first attempt (`permanent`) and is never revived (`code`, recorded on the attempt,
 * is what `reviveReceipts` and the receipt sweep recognise).
 */
export class ReceiptUndecodable extends Data.TaggedError('ReceiptUndecodable')<{
  readonly message: string;
}> {
  readonly permanent = true;
  readonly code = 'receipt_undecodable';
}

/**
 * A normalized incoming charge. `idemKey` is the source's dedup key (e.g.
 * `w4p:{orderReference}|{type}|{createdDate}`); `externalRef` is what matching
 * keys on (the provider orderReference). This shape is also the `payment_event_
 * received` message payload, decoded by the handler. `settlement` is set only by a
 * source that settled first (see `Settlement`); a message without it — every other
 * source, and one enqueued before the field existed — falls back to the payment row.
 */
export const Charge = Schema.Struct({
  source: Schema.String,
  idemKey: Schema.String,
  externalRef: Schema.String,
  externalUserId: Schema.NullOr(Schema.String),
  amount: Schema.Int,
  currency: Schema.Int,
  status: ChargeStatus,
  occurredAt: Schema.Date,
  payload: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  settlement: Schema.optional(Settlement),
});

export type Charge = Schema.Schema.Type<typeof Charge>;

/**
 * The log line the watchdog alerts on (`SETTLEMENT_ANOMALY`): a charge that took money
 * but could not settle, a refund candidate. One shape for every call site; `idemKey` is
 * the charge's identity (the `charges` row is unique on it).
 */
export const settlementAnomaly = (reason: string, event: Charge) =>
  Effect.logError(`SETTLEMENT_ANOMALY ${reason}`).pipe(
    Effect.annotateLogs({
      idemKey: event.idemKey,
      externalRef: event.externalRef,
      source: event.source,
    }),
  );

/** How a matched charge relates to a gateway payment: a first checkout payment
 * (create-or-extend), a charge against one that already exists (M6), or a
 * SendPulse-initiated card change that re-tokenizes an existing payment (docs/23). */
export type MatchKind = 'checkout' | 'recurring' | 'card_change';

/**
 * The result of matching an incoming charge to a gateway payment. A match carries
 * what the outgoing events need (docs/07) that the event itself doesn't (period,
 * method). `subscriptionId` is null for a checkout first payment — the payment is
 * created while applying it; for `card_change` it is the target payment id. `recurring`
 * is only consumed on the `checkout` create path (false → a one-time payment); it
 * defaults to true when absent, since a `recurring`/`card_change` match acts on an
 * already-recurring payment. `promoBonus` is a one-time bonus period (ISO-8601 duration) a
 * `checkout` session may carry: applied once on the create path to push the paid-through
 * anchor further; absent on `recurring`/`card_change` (a renewal never re-earns it). No
 * match → quarantine.
 */
export type MatchResult =
  | {
      readonly matched: true;
      readonly kind: MatchKind;
      readonly subscriptionId: string | null;
      readonly externalUserId: string;
      readonly period: string;
      readonly method: number;
      /** `card_change` only: the charge moved money (> 0), so it is fixed and reported as
       * `recurring_payment_succeeded`. A 0-amount verify moved none. */
      readonly amountCharged?: boolean;
      /** `card_change` only: the session was minted to collect arrears, so it credits its
       * own period. Decided at mint time (`origin`), never inferred at settlement. */
      readonly arrears?: boolean;
      readonly recurring?: boolean;
      readonly promoBonus?: string | null;
      /** The checkout session's renewal terms, when they differ from the first charge. */
      readonly renewal?: CheckoutRenewal | null;
      /** Who minted the session; null on sessions from before the column existed. Selects
       * the event name for a manual renewal (AC 25), never the row the applier writes. */
      readonly origin?: CheckoutOrigin | null;
      /** The subscription a `prolong`/`manual_renewal` session renews (the session column).
       * Attribution only: the decline `aggregateId` after that sub has died. */
      readonly renewalOf?: string | null;
      /** A declined recurring checkout whose contact holds a live sub: that sub's id. An
       * unlocked read that only selects the decline event's name and aggregate. */
      readonly prolongOf?: string | null;
      /** The session's own price, the terms a checkout stores (never the callback's). */
      readonly amount?: number;
      readonly currency?: number;
      /** A multi-cycle manual renewal: how many `period`s at `amount` the charge bought.
       * Null or absent for any other charge. */
      readonly cycles?: number | null;
      /** Opaque caller declaration to stamp on the payment and echo on its events. A
       * `checkout` match carries the session's; a `recurring` match carries the payment's
       * own (the last one declared), so a renewal reports intent rather than dropping it. */
      readonly metadata?: Record<string, unknown> | null | undefined;
      /** A `checkout` match only: the session's `startsAt`, where a subscription this
       * charge creates begins. Null or absent anchors at the payment. */
      readonly startsAt?: Date | null;
      /** `checkout` / `card_change` only: the session that settles this charge, reported
       * on the success events. */
      readonly checkoutSessionId?: string;
    }
  | { readonly matched: false }
  /** Ours, and nothing to do: the receipt is consumed with no write, no event and no
   * quarantine (a decline for a session already closed unpaid). `ignored` is the log
   * line's reason. */
  | { readonly matched: false; readonly ignored: string };

export type Match = Extract<MatchResult, { readonly matched: true }>;

/**
 * A matcher resolves an incoming charge to a subscription match, or to no match
 * (→ quarantine). It is a plain function the pipeline calls; the concrete matchers
 * (checkout session, recurring charge) are composed in the composition root, so a
 * new one plugs in without touching the pipeline (AC8).
 */
export type ChargeMatcher = (
  event: Charge,
) => Effect.Effect<MatchResult, SqlError.SqlError>;

/** Try each matcher in order; the first match, or the first matcher that claims the
 * charge as ignored, wins (checkout, then recurring). */
export const makeCompositeMatcher =
  (matchers: readonly ChargeMatcher[]): ChargeMatcher =>
  (event) =>
    Effect.gen(function* () {
      for (const matcher of matchers) {
        const result = yield* matcher(event);
        if (result.matched || 'ignored' in result) {
          return result;
        }
      }
      return { matched: false };
    });

/** The subscription a matched charge resolved to, and whether it was just born. */
export interface SettledCharge {
  readonly subscriptionId: string;
  readonly created: boolean;
  /** The charge stacked onto the contact's live recurring sub (a prolongation). */
  readonly prolonged: boolean;
  /** The prolongation cleared a pending cancel (→ `payment_reactivated`). */
  readonly reactivated?: boolean;
  /** The payment's next scheduled charge date after applying this charge, or null when
   * there is none (a one-time purchase, or a reconciliation with no known schedule). */
  readonly nextPaymentDate: Date | null;
  /** The window this charge actually bought — what the succeeded event reports as the
   * prolongation. Null where the applier establishes no window (a card-change verify). */
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  /** The declaration the payment carries AFTER this charge: the one just supplied, or the
   * stored one a renewal left standing. Null when none was ever declared. */
  readonly metadata: Record<
    string,
    unknown
  > | null; /** What the next renewal autocharges after this charge; null when it will not autocharge
   * (no token: crypto or one-time) or there is no next charge. */
  readonly nextAmount: number | null;
  /** See `Prolongation.charged`. */
  readonly charged?: ChargedTerms;
  /** See `Prolongation.creditsPeriod`. */
  readonly creditsPeriod: boolean;
  /** See `Prolongation.cancelled`. */
  readonly cancelled?: boolean;
  /** When the provider approved a scheduled charge (`Settlement.approvedAt`): the moment
   * its success is stamped with. */
  readonly approvedAt?: Date;
}

/**
 * What a succeeded-payment event reports beyond the charge itself: the schedule and the
 * window the money bought, plus the caller's declaration. Grouped so adding a fact to the
 * success contract touches one type rather than four builder signatures.
 */
export interface Prolongation {
  readonly nextPaymentDate: Date | null;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  readonly metadata: Record<string, unknown> | null;
  readonly nextAmount: number | null;
  /** This charge is the first money of a payment a card check created. */
  readonly cardCheckFirstCharge?: boolean;
  /** The charge credited or extended a subscription period. False when money moved but
   * bought no time (a card change that only re-tokenized, a scheduled charge whose row was
   * no longer live): consumers must not read such a success as a renewal. */
  readonly creditsPeriod: boolean;
  /** The period and method this charge was taken at, when the source recorded them (a
   * scheduled charge's approval); the success reports them over the match's. */
  readonly charged?: ChargedTerms;
  /** The credit kept a pending cancel: the payment lapses at `periodEnd` (a scheduled
   * charge approved after the client cancelled or a refund closed the payment). */
  readonly cancelled?: boolean;
}

/** The terms a scheduled charge was taken at, as its approval recorded them. */
export interface ChargedTerms {
  readonly period: string;
  readonly method: number;
}

/**
 * A matched charge the applier refused to settle, having written nothing: the pipeline
 * quarantines it as a refund candidate and logs `SETTLEMENT_ANOMALY`.
 * - `already_applied`: a different charge already settled this session.
 * - `intro_on_live`: an intro-priced checkout paid while the contact holds a live sub
 *   (Q8, enforced again at settlement); `subscriptionId` is that live sub.
 * - `closed_session`: the session was closed unpaid after the charge was matched.
 */
export interface RefusedCharge {
  readonly refused: 'already_applied' | 'intro_on_live' | 'closed_session';
  readonly subscriptionId: string | null;
}

export type AppliedCharge = SettledCharge | RefusedCharge;

/**
 * An applier is the domain follow-up for a matched charge (FR-003): create or
 * extend the subscription and store the token. A plain function the pipeline calls
 * after a match; a `recurring` match already has its subscription, so its applier
 * just reports it. Kept out of the pipeline so the pipeline stays generic (AC8).
 */
export type ChargeApplier = (
  event: Charge,
  match: Match,
) => Effect.Effect<AppliedCharge, SqlError.SqlError | SettlementPending>;

/** What the card-check dispatch may do to the charge it owns: publish its events, and
 * close the charge as matched (always its last write). */
export interface CardCheckSettle {
  readonly publish: (
    event: DomainEvent,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly markMatched: Effect.Effect<void, SqlError.SqlError>;
}

/**
 * The card-check dispatch, run inside the settlement transaction ahead of the refund
 * branch and the matchers. It owns every charge whose reference names a card-check
 * session: it settles it and returns true. Any other charge it leaves alone (false), and
 * the pipeline goes on as before. A plain function composed at the runtime root, like the
 * matcher and applier.
 */
export type CardCheckStep = (
  event: Charge,
  settle: CardCheckSettle,
) => Effect.Effect<boolean, SqlError.SqlError>;
