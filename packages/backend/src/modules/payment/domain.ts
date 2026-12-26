import type { SqlError } from '@effect/sql';
import {
  type ApplyOfferAccepted,
  type CheckoutRenewal,
  type FirstCharge,
  MAX_CHECKOUT_HORIZON_DAYS,
  type Metadata,
  type Payment,
  PaymentMethod,
  PaymentStatus,
  RENEWAL_GRACE_DAYS,
  RENEWAL_PAST_DUE_DAYS,
  scalePeriod,
} from '@billing-service/shared';
import { Clock, Effect, Option } from 'effect';

import type { DeferRefusal } from '@/infra/http/errors.js';
import type {
  AdvanceAnchor,
  CampaignPayment,
  DeferTarget,
  PaymentRepo,
} from '@/modules/payment/data-access.js';
import { addDays, addPeriod, samePeriod } from '@/modules/payment/period.js';

/**
 * The billing terms a successful charge establishes for a user (FR-003). A recurring
 * charge either creates the user's payment or extends the existing one (at most one
 * active recurring payment per user). A one-time charge (`recurring: false`) is always
 * a fresh record — never extended, never capped — so a user may hold any number of
 * them alongside a recurring payment. The next charge is the payment date plus period.
 */
export interface ApplyPaymentParams {
  readonly externalUserId: string;
  readonly amount: number;
  readonly currency: number;
  readonly method: number;
  readonly period: string;
  readonly recurring: boolean;
  readonly recurringTokenRef: string | null;
  readonly paidAt: Date;
  /**
   * A one-time bonus period (ISO-8601 duration) granted on top of the paid period, or
   * null. Only a checkout that carried a promo sets it; a recurring renewal never does,
   * so the bonus lands exactly once — on the charge that earned it.
   */
  readonly promoBonus?: string | null;
  /**
   * The terms the scheduler charges from now on, when they differ from this first charge
   * (`amount`/`period`). Stored on the row in their place; the first charge itself is
   * kept in the charge fixation.
   */
  readonly renewal?: CheckoutRenewal | null;
  /** The charge's source; picks the token and method a prolongation keeps (`tokenRule`). */
  readonly source?: string;
  /**
   * How many `period`s this one charge pays for (a multi-cycle manual renewal); 1 when
   * absent. Only the anchors move further, by `period` × cycles as one duration — the
   * same `scalePeriod` the events report, so the access a sink grants ends on the date
   * billing does. `amount`/`period` stay one cycle's terms, so the row keeps renewing
   * at them.
   */
  readonly cycles?: number;
  /**
   * Opaque caller declaration. ABSENT (or null) means leave the stored value alone — only
   * a checkout that actually supplied one re-stamps the payment. See `Metadata`.
   */
  readonly metadata?: Record<string, unknown> | null | undefined;
  /**
   * The checkout's `startsAt`, the payer's legacy paid-until. A subscription this charge
   * CREATES begins there if later than `paidAt`; null, absent or earlier anchors at
   * `paidAt`. Exception: a charge that resumes a lapsed row (`lateCheckoutAnchor`) begins
   * at the later of that row's old end and `startsAt`, past or future. A charge that
   * stacks onto a live row ignores it: stacking already starts from the row's own end.
   */
  readonly startsAt?: Date | null | undefined;
  /**
   * `card_check`: a verified card, no money. The payment is created Active with its first
   * charge due at `startsAt` and no paid window before it; it never stacks onto a live one.
   * Absent means `now`.
   */
  readonly firstCharge?: FirstCharge;
  /**
   * The provider order whose money this charge is. When it credits the payment a period,
   * the payment's first such order is recorded (`markFirstMoney`). Absent for a charge that
   * moved no money (a card check).
   */
  readonly moneyRef?: string;
}

export interface ApplyPaymentResult {
  readonly subscriptionId: string;
  /** true when a new payment was created (drives `payment_created`). */
  readonly created: boolean;
  /** true when the charge stacked onto the user's live recurring payment. */
  readonly prolonged: boolean;
  /** Set on a prolongation that cleared a pending cancel. */
  readonly reactivated?: boolean;
  /**
   * Set when nothing was written because an intro-priced charge met a live payment (Q8):
   * stacking would credit the intro period at the intro price on top of the paid time.
   * `subscriptionId` is that live payment; the caller refuses the settlement.
   */
  readonly introOnLive?: boolean;
  /**
   * Set when nothing was written because a card check met a live payment: a verify that
   * bought nothing must never stack time onto a paid subscription. `subscriptionId` is
   * that live payment.
   */
  readonly cardCheckOnLive?: boolean;
  /** The next scheduled charge date established by this charge (the paid-through anchor).
   * Carried out so the succeeded event can report it. */
  readonly nextPaymentDate: Date;
  /** The window this charge bought (promo bonus already folded into the end). */
  readonly periodStart: Date;
  readonly periodEnd: Date;
  /** What the payment carries after this charge — supplied value, else the stored one. */
  readonly metadata: Record<string, unknown> | null;
  /** What the next renewal will autocharge (`autochargeAmount`). */
  readonly nextAmount: number | null;
}

/**
 * The amount the next renewal takes by itself: the row's stored terms while a reusable
 * token is on file. Without one (crypto, or a one-time payment) the next renewal is a
 * manual prompt whose page may offer several cycle counts, so no amount is promised.
 */
export const autochargeAmount = (
  row: Pick<Payment, 'amount' | 'recurringTokenRef'>,
): number | null => (row.recurringTokenRef === null ? null : row.amount);

/** The period a successful charge pays for; the next charge anchors on its end. */
interface PeriodAnchors {
  readonly currentPeriodStart: Date;
  readonly currentPeriodEnd: Date;
  readonly nextPaymentDate: Date;
}

/** The whole duration a charge pays for: its period × cycles, as one duration. */
const paidLength = (params: ApplyPaymentParams): string =>
  scalePeriod(params.period, params.cycles ?? 1);

/**
 * Where a paid period starts (`startsAt` is the payer's legacy paid-until; OPERATOR
 * 2026-12-11, M5). Resumed (`lateCheckoutAnchor` found an old end P): the later of P and
 * `startsAt`, past or future, so paid time is never cut. Not resumed: a future `startsAt`
 * beats the payment; one already past (a late settlement) is ignored and the period
 * starts at the payment.
 */
const periodStart = (
  params: ApplyPaymentParams,
  resumeFrom: Date | null,
): Date => {
  const startsAt = params.startsAt ?? null;
  if (resumeFrom !== null) {
    // Resumed: `startsAt` is the payer's legacy paid-until, past or future; the later of
    // it and the old end wins, so paid time is never cut (OPERATOR 2026-12-11, M5).
    return startsAt !== null && startsAt.getTime() > resumeFrom.getTime()
      ? startsAt
      : resumeFrom;
  }
  return startsAt !== null && startsAt.getTime() > params.paidAt.getTime()
    ? startsAt
    : params.paidAt;
};

export const periodAnchors = (
  params: ApplyPaymentParams,
  resumeFrom: Date | null = null,
): PeriodAnchors => {
  // A card check bought no period: the payer is paid elsewhere until `startsAt`, where the
  // first charge falls. The "period" between is only the verify instant to that date.
  if (params.firstCharge === 'card_check' && params.startsAt != null) {
    return {
      currentPeriodStart: params.paidAt,
      currentPeriodEnd: params.startsAt,
      nextPaymentDate: params.startsAt,
    };
  }
  const start = periodStart(params, resumeFrom);
  const paidThrough = addPeriod(start, paidLength(params));
  // A promo grants free time ON TOP of the paid period, once: it pushes the paid-through
  // anchor further, and the next charge date derives from that anchor — so the bonus
  // shifts both together and drift stays impossible (CLAUDE.md §6). Applied only here, on
  // the charge that carried the promo; a later renewal has no `promoBonus` and resumes
  // the normal cadence.
  const currentPeriodEnd =
    params.promoBonus != null && params.promoBonus.length > 0
      ? addPeriod(paidThrough, params.promoBonus)
      : paidThrough;
  return {
    currentPeriodStart: start,
    currentPeriodEnd,
    nextPaymentDate: currentPeriodEnd,
  };
};

const LATE_CHECKOUT_WINDOW_MS =
  (RENEWAL_GRACE_DAYS + RENEWAL_PAST_DUE_DAYS) * 24 * 60 * 60 * 1000;

/** Whether `paidAt` lands before `end` plus grace and past due (quarantine not begun). */
const beforeQuarantine = (end: Date, paidAt: Date): boolean =>
  paidAt.getTime() < end.getTime() + LATE_CHECKOUT_WINDOW_MS;

/**
 * The payer's recurring rows holding the real paid-until: the latest end, not the newest
 * row, so a row created later and closed early (a campaign purchase cancelled for an
 * offer) never shadows it. Several when ends tie (newest first); empty when none.
 */
const latestEnding = (payments: readonly Payment[]): readonly Payment[] => {
  const recurring = payments.filter((p) => p.recurring);
  const end = Math.max(...recurring.map((p) => p.currentPeriodEnd.getTime()));
  return recurring.filter((p) => p.currentPeriodEnd.getTime() === end);
};

/**
 * Whether a new recurring checkout may resume `row` (OPERATOR 2026-12-11): it is over —
 * its renewal failed unpaid, or it was cancelled (paying again counts as withdrawing the
 * cancel) — and the payment lands before its end plus grace and past due (quarantine not
 * begun).
 */
const resumable = (row: Payment, paidAt: Date): boolean =>
  (row.status === PaymentStatus.RenewalFailed ||
    row.status === PaymentStatus.Cancelled) &&
  beforeQuarantine(row.currentPeriodEnd, paidAt);

/**
 * Where a new recurring checkout starts: the old end of the row holding the real
 * paid-until, when that row is resumable, so a late payer keeps the cadence the CRM
 * counts (paid 17 Dec on a 7 Dec end → next charge 4 Jan, not 14 Jan). Null (from the
 * payment) when there is none, when the period that ended there was refunded (refunded
 * time never resumes), or when that end was only a card check's promise — the payer was
 * paid elsewhere, billing never took their money. On a tied end a row that took money
 * outranks an unpaid card check, so the promise never hides the paid row.
 */
const lateCheckoutAnchor = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
): Effect.Effect<Date | null, SqlError.SqlError> =>
  repo.findByExternalUser(params.externalUserId).pipe(
    Effect.flatMap((history) =>
      Effect.forEach(latestEnding(history), (row) =>
        repo.resumeFacts(row.id).pipe(
          Effect.map((facts) => ({
            row,
            paid: !facts.unpaidCardCheck,
            refunded: facts.refunded,
          })),
        ),
      ),
    ),
    Effect.map((tied) => {
      const holder = tied.find((t) => t.paid) ?? tied[0];
      return holder !== undefined &&
        holder.paid &&
        !holder.refunded &&
        resumable(holder.row, params.paidAt)
        ? holder.row.currentPeriodEnd
        : null;
    }),
  );

/**
 * The anchors of money credited onto an existing row (a checkout onto a live row, a
 * renewal, an arrears card change): stacked onto its end, unless the money lands once
 * quarantine has begun or a refund took back the time ending there — then, as on a lapsed
 * row, `length` counts from the payment (no promo: a live contact never stacks free
 * time). `length` is the whole credited duration (cycles already applied).
 */
export const creditAnchors = (
  row: Pick<Payment, 'currentPeriodStart' | 'currentPeriodEnd'>,
  refunded: boolean,
  length: string,
  at: Date,
): AdvanceAnchor => {
  if (refunded || !beforeQuarantine(row.currentPeriodEnd, at)) {
    const end = addPeriod(at, length);
    return {
      currentPeriodStart: at,
      currentPeriodEnd: end,
      nextPaymentDate: end,
    };
  }
  return stackAnchors(row, length, at);
};

/** `creditAnchors` for a row, with the refund fact read under the caller's lock. */
const creditOnto = (
  repo: PaymentRepo,
  row: Payment,
  length: string,
  at: Date,
): Effect.Effect<Credited, SqlError.SqlError> =>
  repo.resumeFacts(row.id).pipe(
    Effect.map((facts) => ({
      anchors: creditAnchors(row, facts.refunded, length, at),
      endBefore: facts.refunded ? null : row.currentPeriodEnd,
    })),
  );

/** A credit onto an existing row: its anchors, and the end recorded before its order —
 * null when a refund had taken back the time ending there, so a refund of this order
 * never gives that time back. */
interface Credited {
  readonly anchors: AdvanceAnchor;
  readonly endBefore: Date | null;
}

/**
 * Record that the order behind `params` bought the end `ends.endAfter` (docs/35). A card
 * check bought nothing, and a charge with no order reference cannot be refunded by one.
 */
const recordCredit = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
  id: string,
  ends: { readonly endBefore: Date | null; readonly endAfter: Date },
): Effect.Effect<void, SqlError.SqlError> =>
  params.moneyRef === undefined || params.firstCharge === 'card_check'
    ? Effect.void
    : repo.recordExtension(id, { orderRef: params.moneyRef, ...ends });

/** What a refund does to the payment it reverses (`refundRevert`). `legacy`: an order
 * from before extensions were recorded bought the current end — the dates stay (what it
 * bought is unknown), the period is marked refunded and the payment cancelled at `at`;
 * `live` says whether the payment still renewed, since only then is the result reported
 * (a long-expired payment's refund changes nothing for the CRM).
 * `restore`: back to the end before the refunded extension plus any days deferred since,
 * that extension's predecessor current again, and cancelled at `at` as an explicit
 * cancel is (a refund means a cancel). `lapse`: nothing paid remains, the payment ends
 * now. */
export type RefundRevert =
  | { readonly kind: 'none' }
  | { readonly kind: 'legacy'; readonly at: Date; readonly live: boolean }
  | {
      readonly kind: 'restore';
      readonly end: Date;
      readonly currentExtensionId: string | null;
      readonly at: Date;
    }
  | { readonly kind: 'lapse'; readonly at: Date };

/** The refunded order's extension and the payment's current one, read under the
 * payment's row lock (`ChargeRepo.lockRefundTarget`). */
export interface RefundTarget {
  /** The extension that bought the payment's current end; null when none recorded. */
  readonly currentExtensionId: string | null;
  /** The refunded order's extension on this payment; null when it recorded none. */
  readonly extensionId: string | null;
  /** The end before the refunded extension; null when it created the payment, or when
   * it was credited onto time a refund had already taken back. */
  readonly endBefore: Date | null;
  /** The end the refunded extension bought; null when it recorded none. */
  readonly endAfter: Date | null;
  /** The payment's current end: `endAfter` plus any days deferred since. */
  readonly currentEnd: Date;
  /** The extension current before the refunded one. */
  readonly previousExtensionId: string | null;
  /** No extension recorded since, and the refunded success is the payment's latest one
   * that reported a window: a pre-extension order bought the current end. */
  readonly legacyCurrent: boolean;
  /** The payment still renews (Active or PastDue) at the refund. */
  readonly live: boolean;
}

/**
 * A refund takes back the extension its money bought (OPERATOR 2026-12-11), decided by
 * identity, never by comparing dates: only when the refunded order's extension is the one
 * that bought the current end. A refund means a cancel (OPERATOR 2026-12-11): the payment
 * returns to the end it had before it — plus the days a deferral granted since, which the
 * refunded money did not buy — and is cancelled from the refund moment, as an explicit
 * cancel is: access until that end, never charged again unless a later payment withdraws
 * the cancel. When nothing paid preceded the order (it created the payment), the
 * deferred days alone run from the refund moment. When that end is not after the refund,
 * nothing remains and the payment lapses at the refund. A refund of
 * any other extension — an older one, or one a newer payment stacked on — changes
 * nothing: only the extension that bought the current end rolls back (lead decision,
 * Track B r1).
 */
export const refundRevert = (
  target: RefundTarget,
  refundAt: Date,
): RefundRevert => {
  if (target.extensionId === null) {
    return target.legacyCurrent
      ? { kind: 'legacy', at: refundAt, live: target.live }
      : { kind: 'none' };
  }
  if (target.extensionId !== target.currentExtensionId) {
    return { kind: 'none' };
  }
  // A payment that no longer renews keeps its dates and is only marked refunded, as a
  // legacy refund of one is: nothing is reported (lead decision 4, Track B r2).
  if (!target.live) {
    return { kind: 'legacy', at: refundAt, live: false };
  }
  const end = restoredEnd(target, refundAt);
  return end !== null && end.getTime() > refundAt.getTime()
    ? {
        kind: 'restore',
        end,
        currentExtensionId: target.previousExtensionId,
        at: refundAt,
      }
    : { kind: 'lapse', at: refundAt };
};

/** The end before the refunded extension, moved by the days deferred since it (the
 * current end past the end it bought). When nothing paid preceded it (`endBefore` null),
 * the deferred days run from the refund moment: they survive the refund (OPERATOR rule 3,
 * lead decision Track B r1). Null when the extension recorded no end. */
const restoredEnd = (target: RefundTarget, refundAt: Date): Date | null =>
  target.endAfter === null
    ? null
    : new Date(
        (target.endBefore ?? refundAt).getTime() +
          target.currentEnd.getTime() -
          target.endAfter.getTime(),
      );

/** Insert a fresh Payment. A one-time payment stores no reusable token (it is never
 * charged again) and is `recurring: false`, so the scheduler — which only selects
 * `recurring = true` rows — never renews it. (Token-less RECURRING payments ARE now
 * picked up: they get a manual-pay prompt instead of an autocharge, docs/28.) */
const insertNew =
  (repo: PaymentRepo) =>
  (
    params: ApplyPaymentParams,
    anchors: PeriodAnchors,
  ): Effect.Effect<ApplyPaymentResult, SqlError.SqlError> =>
    repo
      .insert({
        externalUserId: params.externalUserId,
        // The scheduler charges the renewal terms; the first charge only set the anchors.
        amount: params.renewal?.amount ?? params.amount,
        currency: params.currency,
        method: params.method,
        period: params.renewal?.period ?? params.period,
        status: PaymentStatus.Active,
        recurring: params.recurring,
        ...anchors,
        recurringTokenRef: params.recurring ? params.recurringTokenRef : null,
        firstFailureAt: null,
        retryAttempt: 0,
        metadata: params.metadata ?? null,
        firstCharge: params.firstCharge ?? 'now',
      })
      .pipe(
        Effect.map((created) => ({
          subscriptionId: created.id,
          created: true,
          prolonged: false,
          nextPaymentDate: anchors.nextPaymentDate,
          periodStart: anchors.currentPeriodStart,
          periodEnd: anchors.currentPeriodEnd,
          metadata: created.metadata,
          nextAmount: autochargeAmount(created),
        })),
      );

/**
 * The anchors of a period stacked onto a live row: the new end is the old end plus
 * `period`, never `paidAt` plus it, so paid time is never lost. A row still inside its
 * period keeps its start; a row already past its end (PastDue) starts the new period at
 * the old end. No promo: a live contact never stacks free time. Compared by `getTime()`,
 * so equal-valued distinct Dates count as equal. `cycles` stacks `period` × cycles as one
 * duration (see `ApplyPaymentParams.cycles`).
 */
export const stackAnchors = (
  row: Pick<Payment, 'currentPeriodStart' | 'currentPeriodEnd'>,
  period: string,
  paidAt: Date,
  cycles = 1,
): AdvanceAnchor => {
  const end = addPeriod(row.currentPeriodEnd, scalePeriod(period, cycles));
  return {
    currentPeriodStart:
      row.currentPeriodEnd.getTime() <= paidAt.getTime()
        ? row.currentPeriodEnd
        : row.currentPeriodStart,
    currentPeriodEnd: end,
    nextPaymentDate: end,
  };
};

/**
 * The token and method a prolongation leaves on the row, keyed on the charge SOURCE like
 * the card-change applier: WhitePay (crypto) never yields a reusable token, so the row
 * goes manual crypto; a card charge stores the new token when the callback returned one
 * and otherwise keeps the stored one (an Approved WayForPay charge can omit it, docs/14).
 */
export const tokenRule = (
  source: string | undefined,
  newToken: string | null,
  locked: Pick<Payment, 'recurringTokenRef'>,
): { readonly recurringTokenRef: string | null; readonly method: number } =>
  source === 'whitepay_callback'
    ? { recurringTokenRef: null, method: PaymentMethod.Crypto }
    : {
        recurringTokenRef: newToken ?? locked.recurringTokenRef,
        method: PaymentMethod.Card,
      };

/** A payment that still renews: Active, or PastDue inside its retry window. */
export const isLive = (payment: Pick<Payment, 'status'>): boolean =>
  payment.status === PaymentStatus.Active ||
  payment.status === PaymentStatus.PastDue;

/** The contact's live (Active/PastDue) recurring payment, if any. */
export type FindActiveRecurring =
  PaymentRepo['findActiveRecurringByExternalUser'];

/** An intro offer: the first charge differs from the terms it renews on (Q8). */
export const isIntroPriced = (terms: {
  readonly amount: number;
  readonly period: string;
  readonly renewal?: CheckoutRenewal | null;
}): boolean =>
  terms.renewal != null &&
  (terms.renewal.amount !== terms.amount ||
    !samePeriod(terms.renewal.period, terms.period));

/** The result of stacking a charge onto a live row (`stacked` is what `extend` wrote). */
const prolongedResult = (
  row: Payment,
  stacked: AdvanceAnchor,
  supplied: ApplyPaymentParams['metadata'],
  terms: Pick<Payment, 'amount' | 'recurringTokenRef'>,
): ApplyPaymentResult => ({
  subscriptionId: row.id,
  created: false,
  prolonged: true,
  reactivated: row.cancelRequestedAt !== null,
  nextPaymentDate: stacked.nextPaymentDate,
  periodStart: stacked.currentPeriodStart,
  periodEnd: stacked.currentPeriodEnd,
  // Mirrors what `extend`'s COALESCE just wrote: the supplied declaration, or the stored
  // one when this charge supplied none.
  metadata: supplied ?? row.metadata,
  nextAmount: autochargeAmount(terms),
});

/** A charge that must never stack onto a live sub: an intro price (Q8) or a card check
 * (it bought no time). */
const mustNotStack = (params: ApplyPaymentParams): boolean =>
  isIntroPriced(params) || params.firstCharge === 'card_check';

/** Nothing written: the charge met the live `row` it must not stack onto. */
const refusedOnLive = (
  row: Payment,
  params: ApplyPaymentParams,
): ApplyPaymentResult => ({
  subscriptionId: row.id,
  created: false,
  prolonged: false,
  ...(params.firstCharge === 'card_check'
    ? { cardCheckOnLive: true }
    : { introOnLive: true }),
  nextPaymentDate: row.nextPaymentDate,
  periodStart: row.currentPeriodStart,
  periodEnd: row.currentPeriodEnd,
  metadata: row.metadata,
  nextAmount: autochargeAmount(row),
});

/**
 * Apply a successful checkout charge. A one-time charge always inserts. A recurring one
 * stacks onto the user's live (Active/PastDue) recurring payment, re-read under a row
 * lock so a concurrent writer's time is never lost; with no live payment (none, or it
 * died meanwhile) it inserts a fresh, auto-charging one anchored at `paidAt`. An
 * intro-priced charge never stacks: it writes nothing and reports `introOnLive`. Must run in
 * the caller's transaction (the settlement), which holds the lock to commit.
 */
export const createOrExtend =
  (repo: PaymentRepo) =>
  (
    params: ApplyPaymentParams,
  ): Effect.Effect<ApplyPaymentResult, SqlError.SqlError> =>
    // One writer per payer chooses its recurring payment (`lockPayer`): an approved
    // scheduled charge reviving a closed row cannot race this into two Active rows.
    repo.lockPayer(params.externalUserId).pipe(
      Effect.andThen(applyOnce(repo, params)),
      Effect.tap((result) => recordFirstMoney(repo, params, result)),
    );

/**
 * A charge that wrote a period records the payment's first money in the same
 * transaction. A refusal wrote nothing, and a card check (refused or not) moved no money.
 */
const recordFirstMoney = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
  result: ApplyPaymentResult,
): Effect.Effect<void, SqlError.SqlError> =>
  params.moneyRef === undefined ||
  params.firstCharge === 'card_check' ||
  result.introOnLive === true
    ? Effect.void
    : repo.markFirstMoney(result.subscriptionId, params.moneyRef);

const applyOnce = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
): Effect.Effect<ApplyPaymentResult, SqlError.SqlError> =>
  Effect.gen(function* () {
    const anchors = periodAnchors(params);
    // A one-time payment never extends and never collapses into the user's recurring
    // payment — always a new record, with no per-user cap.
    if (!params.recurring) {
      return yield* insertCredited(repo, params, anchors, null);
    }
    const existing = yield* repo.findActiveRecurringByExternalUser(
      params.externalUserId,
    );
    const locked = Option.isSome(existing)
      ? yield* repo.lockById(existing.value.id)
      : Option.none<Payment>();
    if (Option.isSome(locked) && isLive(locked.value)) {
      const row = locked.value;
      // `/pay` refuses an intro link on a live sub, but links claimed before the sub
      // existed still settle here: re-check under the lock, write nothing. A card check
      // on a live sub is refused the same way.
      if (mustNotStack(params)) {
        return refusedOnLive(row, params);
      }
      // The promo is dropped here: a live contact paying a promo link stacks the paid
      // period only, never free time.
      const { anchors: stacked, endBefore } = yield* creditOnto(
        repo,
        row,
        paidLength(params),
        params.paidAt,
      );
      const terms = {
        amount: params.renewal?.amount ?? params.amount,
        ...tokenRule(params.source, params.recurringTokenRef, row),
      };
      yield* repo.extend(row.id, {
        ...terms,
        currency: params.currency,
        period: params.renewal?.period ?? params.period,
        ...stacked,
        metadata: params.metadata,
      });
      yield* recordCredit(repo, params, row.id, {
        endBefore,
        endAfter: stacked.currentPeriodEnd,
      });
      return prolongedResult(row, stacked, params.metadata, terms);
    }
    return yield* insertRecurring(repo, params, anchors);
  });

/** A recurring charge with no live row to stack onto: a fresh row, resuming a lapsed
 * subscription's cadence when `lateCheckoutAnchor` says so. A card check bought no
 * period, so it never resumes. */
/** A fresh row, recording the order that bought its end from `endBefore` (null: nothing
 * paid before it on this payment; a resumed lapse's end, so a refund with that end still
 * ahead restores it, as the CRM restores the contact's previous end). */
const insertCredited = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
  anchors: PeriodAnchors,
  endBefore: Date | null,
): Effect.Effect<ApplyPaymentResult, SqlError.SqlError> =>
  insertNew(repo)(params, anchors).pipe(
    Effect.tap((result) =>
      recordCredit(repo, params, result.subscriptionId, {
        endBefore,
        endAfter: result.periodEnd,
      }),
    ),
  );

const insertRecurring = (
  repo: PaymentRepo,
  params: ApplyPaymentParams,
  anchors: PeriodAnchors,
): Effect.Effect<ApplyPaymentResult, SqlError.SqlError> =>
  params.firstCharge === 'card_check'
    ? insertNew(repo)(params, anchors)
    : lateCheckoutAnchor(repo, params).pipe(
        Effect.flatMap((resumeFrom) => {
          const anchors = periodAnchors(params, resumeFrom);
          return insertCredited(
            repo,
            params,
            anchors,
            paidBefore(params, resumeFrom, anchors.currentPeriodStart),
          );
        }),
      );

/**
 * The end a fresh recurring row's order is recorded as bought from (`endBefore`): the
 * paid time its period starts after. Resumed, that is the period start, the later of the
 * old end P and `startsAt` (the legacy paid-until); not resumed, a future `startsAt` the
 * period starts at; else nothing (null). So a refund of a WFP-migration pay-now restores
 * max(P, `startsAt`), the same rule the start follows (lead decision, Track B r1).
 */
const paidBefore = (
  params: ApplyPaymentParams,
  resumeFrom: Date | null,
  start: Date,
): Date | null =>
  resumeFrom !== null || start.getTime() > params.paidAt.getTime()
    ? start
    : null;

/** What an advance credited: the anchors it wrote, plus the declaration the row carries
 * and what its next renewal autocharges (an advance rewrites neither), so a succeeded
 * event can report the window it bought. */
export interface AdvancedPeriod extends AdvanceAnchor {
  readonly metadata: Record<string, unknown> | null;
  readonly nextAmount: number | null;
  /** The payment the period was credited to. */
  readonly paymentId: string;
  /** A pending cancel was kept (`keepCancel`): the payment lapses at the credited end. */
  readonly cancelled: boolean;
}

/**
 * Credit `period` to a payment from its locked anchor (a renewal or an arrears card
 * change). Locks the row, skips unless `guard` accepts it, then advances by
 * `creditAnchors` (stacked, or from `at` once quarantine has begun or the period was
 * refunded), which also resets dunning and sets Active. Runs in the caller's
 * transaction when there is one (as a savepoint), else in its own. Returns what it
 * credited, or None when the row is gone or the guard refused. The first such credit of
 * a payment records `moneyRef` as its first money, unless `ownMoney` is false: money
 * charged on another payment is never this one's first (an unpaid card-check payment would
 * then pass as paid, and its first charge would never be reported).
 */
export const advanceLocked =
  (repo: PaymentRepo, moneyRef: string, keepCancel = false, ownMoney = true) =>
  (
    id: string,
    period: string,
    at: Date,
    guard: (locked: Payment) => boolean,
  ): Effect.Effect<Option.Option<AdvancedPeriod>, SqlError.SqlError> =>
    repo.transaction(
      Effect.gen(function* () {
        const locked = yield* repo.lockById(id);
        if (Option.isNone(locked) || !guard(locked.value)) {
          return Option.none();
        }
        const credited = yield* creditOnto(repo, locked.value, period, at);
        const anchors = credited.anchors;
        yield* repo.advanceAfterSuccess(id, anchors, keepCancel);
        yield* repo.recordExtension(id, {
          orderRef: moneyRef,
          endBefore: credited.endBefore,
          endAfter: anchors.currentPeriodEnd,
        });
        // Every advance credits a period for money taken under `moneyRef`.
        if (ownMoney) {
          yield* repo.markFirstMoney(id, moneyRef);
        }
        return Option.some({
          ...anchors,
          metadata: locked.value.metadata,
          nextAmount: autochargeAmount(locked.value),
          paymentId: id,
          cancelled: keepCancel && locked.value.cancelRequestedAt !== null,
        });
      }),
    );

/** Closed by a cancel: a refund's lapse, or an explicit cancel that lapsed. */
const closedByCancel = (row: Payment): boolean =>
  row.status === PaymentStatus.Cancelled && row.cancelRequestedAt !== null;

/**
 * Credit our approved scheduled charge of `charged` (lead decisions, Track B r1/r2). The
 * money was taken, so its period is always credited, and any cancel there is kept (the
 * scheduler only charges a row with no cancel, so a cancel now came while the charge was
 * at the provider). A row a cancel or a refund closed meanwhile is revived for the paid
 * period and lapses at its end; but when the payer holds another live recurring payment
 * (paid for after the close), that one is extended by the period instead, so there are
 * never two active periods. Under the payer's lock (`lockPayer`), before any row lock, so
 * no checkout chooses a payment meanwhile. Runs in the caller's transaction when there is
 * one. `at`, the moment the credit counts from and the success is stamped with, is read
 * once every lock is held (the payer's, the charged row's, a replacement's): a refund or
 * a checkout that committed while the credit waited comes before it (Track B r2–r4). `credited` is None only when the row is gone or ended
 * otherwise (a renewal failure).
 */
export const creditScheduledCharge =
  (repo: PaymentRepo, moneyRef: string) =>
  (
    charged: Payment,
  ): Effect.Effect<
    {
      readonly credited: Option.Option<AdvancedPeriod>;
      readonly at: Date;
    },
    SqlError.SqlError
  > =>
    repo.transaction(
      Effect.gen(function* () {
        yield* repo.lockPayer(charged.externalUserId);
        const locked = yield* repo.lockById(charged.id);
        const target =
          Option.isNone(locked) ||
          !(isLive(locked.value) || closedByCancel(locked.value))
            ? null
            : isLive(locked.value)
              ? locked.value.id
              : yield* liveReplacement(repo, locked.value);
        // Read once every lock is held, the replacement's included.
        const at = new Date(yield* Clock.currentTimeMillis);
        if (target === null) {
          return { credited: Option.none(), at };
        }
        const credited = yield* advanceLocked(
          repo,
          moneyRef,
          true,
          target === charged.id,
        )(target, charged.period, at, () => true);
        return { credited, at };
      }),
    );

/**
 * The payer's other live recurring payment for a charge whose own row `closed`: found,
 * then locked and checked live again, since a refund or a lapse may close it before its
 * lock (refunds take no payer lock). One that closed is never found again, so the search
 * ends; with none left, the charged row itself (never money without a period).
 */
const liveReplacement = (
  repo: PaymentRepo,
  closed: Payment,
): Effect.Effect<string, SqlError.SqlError> =>
  repo.findActiveRecurringByExternalUser(closed.externalUserId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(closed.id),
        onSome: (candidate) =>
          repo
            .lockById(candidate.id)
            .pipe(
              Effect.flatMap((relocked) =>
                Option.exists(relocked, isLive)
                  ? Effect.succeed(candidate.id)
                  : liveReplacement(repo, closed),
              ),
            ),
      }),
    ),
  );

/**
 * Deferral (docs/23): grant N free days by pushing the paid-through anchor. The
 * next charge date is re-derived FROM the new anchor (`currentPeriodEnd`), never
 * hand-set — so drift stays structurally impossible (CLAUDE.md §6).
 * Test oracle only: the defer route now uses the relative SQL `defer` (RETURNING the new end).
 */
export const computeDeferral = (
  payment: Payment,
  days: number,
): { newPeriodEnd: Date; newNextPaymentDate: Date } => {
  const newPeriodEnd = addDays(payment.currentPeriodEnd, days);
  return { newPeriodEnd, newNextPaymentDate: newPeriodEnd };
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** The furthest one handover defer may move a first charge past its current date. */
export const HANDOVER_MAX_STEP_DAYS = 30;

/** What a handover defer does to its target (`handoverDecision`). */
export type HandoverDecision =
  | {
      readonly kind: 'refuse';
      readonly code: DeferRefusal;
      readonly reason: string;
      readonly paymentStatus?: number;
    }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'defer' };

const refuse = (
  code: DeferRefusal,
  reason: string,
): Extract<HandoverDecision, { readonly kind: 'refuse' }> => ({
  kind: 'refuse',
  code,
  reason,
});

/**
 * The handover defer's rule, read under the payment's lock. It may only move the first
 * charge of a card-check payment that has taken no money, forward, by at most
 * HANDOVER_MAX_STEP_DAYS and no further than the checkout horizon from now. So the shared
 * service token can neither grant free time on an ordinary payment nor pull a charge
 * earlier. A target not after the current date writes nothing (`unchanged`).
 */
export const handoverDecision = (
  target: DeferTarget,
  deferTo: Date,
  nowMillis: number,
): HandoverDecision => {
  if (target.status !== PaymentStatus.Active) {
    return {
      ...refuse('not_active', 'only an active payment can be deferred'),
      paymentStatus: target.status,
    };
  }
  if (target.firstCharge !== 'card_check') {
    return refuse('not_card_check', 'not a card-check payment');
  }
  if (target.charged) {
    return refuse('charged', 'the payment has already taken money');
  }
  const current = target.nextPaymentDate.getTime();
  // Due now: the scheduler may be charging it this very moment (it charges a due row
  // with no lock held across the provider call), so nothing may move it.
  if (current <= nowMillis) {
    return refuse('charge_in_flight', 'the first charge is due');
  }
  const to = deferTo.getTime();
  if (to <= current) {
    return { kind: 'unchanged' };
  }
  if (
    to > current + HANDOVER_MAX_STEP_DAYS * DAY_MS ||
    to > nowMillis + MAX_CHECKOUT_HORIZON_DAYS * DAY_MS
  ) {
    return refuse('out_of_bounds', 'deferTo is beyond the allowed bounds');
  }
  return { kind: 'defer' };
};

/**
 * An operator defer of a card-check payment whose first charge is due and has taken no
 * money: refused, since the scheduler may be charging it right now, and a date moved
 * under that charge would also open the handover defer (which reads the due date) while
 * the charge is still in flight. Every other payment defers as before.
 */
export const operatorDeferBlocked = (
  target: DeferTarget,
  nowMillis: number,
): boolean =>
  target.firstCharge === 'card_check' &&
  !target.charged &&
  target.nextPaymentDate.getTime() <= nowMillis;

/** The most days one bonus defer may add. */
const MAX_BONUS_DAYS = 30;

export const isBonusDays = (days: number): boolean =>
  days >= 1 && days <= MAX_BONUS_DAYS;

/** What a bonus defer decides on, read under the payment's row lock. */
export type BonusTarget = Pick<
  Payment,
  'status' | 'cancelRequestedAt' | 'nextPaymentDate'
>;

export type BonusDecision = Exclude<
  HandoverDecision,
  { readonly kind: 'unchanged' }
>;

/**
 * The bonus defer's rule: free days go only to a payment that is Active, keeps renewing
 * and has no charge due. A due charge is refused on EVERY payment, not only a card check:
 * the scheduler may be charging it right now with no lock held, and that charge's credit
 * and the bonus would race. Only that refusal passes with time, so the lasting ones are
 * checked first.
 */
export const bonusDecision = (
  target: BonusTarget,
  nowMillis: number,
): BonusDecision => {
  if (target.status !== PaymentStatus.Active) {
    return {
      ...refuse('not_active', 'only an active payment can be deferred'),
      paymentStatus: target.status,
    };
  }
  if (target.cancelRequestedAt !== null) {
    return refuse('cancelling', 'the payment has a cancel requested');
  }
  return target.nextPaymentDate.getTime() <= nowMillis
    ? refuse('charge_in_flight', 'the next charge is due')
    : { kind: 'defer' };
};

/** The whole days a handover defer moved the date, for display only. */
export const wholeDaysBetween = (from: Date, to: Date): number =>
  Math.floor((to.getTime() - from.getTime()) / DAY_MS);

/** The most days one campaign purchase may add (the longest offer is 364). */
const MAX_CAMPAIGN_DAYS = 400;

/**
 * The days a campaign purchase adds: its `extend_days` metadata, a whole number of days
 * given as a number or a digit string (metadata is the caller's opaque JSON). Null when
 * absent, malformed, or outside 1..400.
 */
export const campaignDays = (metadata: Metadata | null): number | null => {
  const raw = metadata?.['extend_days'];
  const days = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  return typeof days === 'number' &&
    Number.isInteger(days) &&
    days >= 1 &&
    days <= MAX_CAMPAIGN_DAYS
    ? days
    : null;
};

export type CampaignDecision =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'applied_elsewhere' }
  | { readonly kind: 'not_recurring' }
  | { readonly kind: 'invalid_days' }
  | { readonly kind: 'replay'; readonly answer: ApplyOfferAccepted }
  | {
      readonly kind: 'apply';
      readonly pending: readonly CampaignPayment[];
      readonly days: number;
    };

/** The applied answer without the marker's own bookkeeping. */
const answerOf = (
  applied: NonNullable<CampaignPayment['applied']>,
): ApplyOfferAccepted => ({
  result: applied.result,
  paymentId: applied.paymentId,
  periodEnd: applied.periodEnd,
  nextPaymentDate: applied.nextPaymentDate,
  nextPaymentDate_formatted: applied.nextPaymentDate_formatted,
});

/**
 * What apply-offer does with a buyer's campaign payments (oldest first) for `contact`.
 * One applied to another contact refuses the whole call. Unapplied ones must be recurring
 * subscriptions (the CRM issues no other kind; this is the backstop) and are applied
 * together, their days summed. When every one is already applied to `contact`, the latest
 * apply's answer is replayed.
 */
export const campaignDecision = (
  rows: readonly CampaignPayment[],
  contact: string,
): CampaignDecision => {
  if (
    rows.some((r) => r.applied !== null && r.applied.externalUserId !== contact)
  ) {
    return { kind: 'applied_elsewhere' };
  }
  const pending = rows.filter((r) => r.applied === null);
  if (pending.length === 0) {
    const latest = rows.at(-1)?.applied;
    return latest == null
      ? { kind: 'not_found' }
      : { kind: 'replay', answer: answerOf(latest) };
  }
  if (pending.some((r) => !r.recurring)) {
    return { kind: 'not_recurring' };
  }
  const days = pending.map((r) => campaignDays(r.metadata));
  return days.every((d) => d !== null)
    ? { kind: 'apply', pending, days: days.reduce((a, b) => a + b, 0) }
    : { kind: 'invalid_days' };
};
