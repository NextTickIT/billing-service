import type { SqlClient } from '@effect/sql';
import type { SqlError } from '@effect/sql';
import {
  type CheckoutSession,
  CheckoutSessionStatus,
  parseCheckoutRef,
  PaymentMethod,
  PaymentStatus,
} from '@billing-service/shared';
import { Clock, Effect, Option } from 'effect';

import type {
  CardCheckSettle,
  CardCheckStep,
  Charge,
} from '@/modules/charge/contracts.js';
import {
  cardChangeFailed,
  cardChangeSucceeded,
} from '@/modules/charge/domain.js';
import {
  cardCheckEvidence,
  isProviderRefund,
  observeRefund,
  oweRefund,
  refundTaskOf,
} from '@/modules/checkout/card-check.js';
import {
  lockSessionById,
  makeCheckoutRepo,
} from '@/modules/checkout/data-access.js';
import { isVerifyChargeChange } from '@/modules/checkout/domain.js';
import { makePaymentRepo } from '@/modules/payment/data-access.js';

/**
 * Settlement of an up-to-date subscription's card change (docs/36). Its charge is a small
 * verify billing refunds, never subscription money, so the ordinary card-change path must
 * not see it: that would record a payment and quarantine the refund. This step owns every
 * charge of such a session; it attaches the new card, moves no dates, and owes the refund
 * of any approved charge whatever the outcome.
 */

/** Why a change failed although the provider took (and billing returned) the charge. */
const UNPROVEN_CARD = 'card not saved by the provider';
const SUBSCRIPTION_CANCELLED = 'subscription cancelled';

interface ChangeCharge {
  readonly sql: SqlClient.SqlClient;
  readonly event: Charge;
  readonly session: CheckoutSession;
  readonly paymentId: string;
  readonly settle: CardCheckSettle;
}

/** The verify-charge change session a charge names, locked; None for any other charge. */
const ownedChange = (
  sql: SqlClient.SqlClient,
  ref: string,
): Effect.Effect<Option.Option<CheckoutSession>, SqlError.SqlError> =>
  Effect.gen(function* () {
    const parsed = parseCheckoutRef(ref);
    if (parsed === null) return Option.none();
    // Unlocked first, so an ordinary session's charge takes no new lock.
    const found = yield* makeCheckoutRepo(sql).findById(parsed.sessionId);
    return Option.exists(found, isVerifyChargeChange)
      ? yield* lockSessionById(sql)(parsed.sessionId)
      : Option.none();
  });

const changedOf = ({ session, paymentId }: ChangeCharge) => ({
  externalUserId: session.externalUserId,
  subscriptionId: paymentId,
  method: PaymentMethod.Card,
});

const attachCard = (ctx: ChangeCharge, token: string) =>
  Effect.gen(function* () {
    const payments = makePaymentRepo(ctx.sql);
    // Read under the payment's lock: it may have been cancelled while the payer paid.
    const live = Option.exists(
      yield* payments.lockById(ctx.paymentId),
      (payment) => payment.status !== PaymentStatus.Cancelled,
    );
    if (!live) {
      return yield* ctx.settle.publish(
        cardChangeFailed(ctx.event, changedOf(ctx), SUBSCRIPTION_CANCELLED),
      );
    }
    yield* makeCheckoutRepo(ctx.sql).completeIfOpen(ctx.session.id);
    yield* payments.updateToken(ctx.paymentId, token);
    yield* payments.setMethod(ctx.paymentId, PaymentMethod.Card);
    yield* ctx.settle.publish(cardChangeSucceeded(ctx.event, changedOf(ctx)));
  });

const isOpen = (session: CheckoutSession): boolean =>
  session.status === CheckoutSessionStatus.Created ||
  session.status === CheckoutSessionStatus.Pending;

const logIgnored = ({ event, session }: ChangeCharge) =>
  Effect.logInfo('CARD_CHANGE_VERIFY_IGNORED').pipe(
    Effect.annotateLogs({
      idemKey: event.idemKey,
      sessionId: session.id,
      sessionStatus: session.status,
    }),
  );

const settleChange = (ctx: ChangeCharge) =>
  Effect.gen(function* () {
    const { sql, event, session, settle } = ctx;
    const evidence = cardCheckEvidence(event, {
      method: 'charge_refund',
      amountMinor: session.amount,
    });
    if (evidence.moneyTaken) {
      yield* oweRefund(sql, refundTaskOf(event, session, session.amount));
    }
    if (!isOpen(session)) {
      return yield* logIgnored(ctx);
    }
    if (evidence.verified && evidence.token !== null) {
      return yield* attachCard(ctx, evidence.token);
    }
    if (evidence.declined) {
      return yield* settle.publish(cardChangeFailed(event, changedOf(ctx)));
    }
    // The poller's journal copy never carries a token and may land first: only the
    // provider's own callback can say that the card was charged but not saved.
    if (evidence.moneyTaken && event.source === 'wayforpay_callback') {
      return yield* settle.publish(
        cardChangeFailed(event, changedOf(ctx), UNPROVEN_CARD),
      );
    }
    yield* logIgnored(ctx);
  });

/** The dispatch step for the pipeline, built on `sql` at the runtime root. */
export const makeCardChangeStep =
  (sql: SqlClient.SqlClient): CardCheckStep =>
  (event, settle) =>
    Effect.gen(function* () {
      const session = Option.getOrNull(
        yield* ownedChange(sql, event.externalRef),
      );
      if (session?.paymentId == null) return false;
      if (isProviderRefund(event)) {
        const nowMillis = yield* Clock.currentTimeMillis;
        yield* observeRefund(sql, event, session, nowMillis);
      } else {
        const { paymentId } = session;
        yield* settleChange({ sql, event, session, paymentId, settle });
      }
      yield* settle.markMatched;
      return true;
    });
