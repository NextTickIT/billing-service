import { randomUUID } from 'node:crypto';

import { SqlClient, type SqlError } from '@effect/sql';
import {
  CardChangeRequest,
  cardCheckMethodOf,
  checkoutRef,
  CheckoutSessionClosed,
  type CheckoutOrigin,
  type CheckoutSession,
  CheckoutSessionKind,
  CheckoutSessionPublic,
  CheckoutSessionStatus,
  CreateCheckoutSession,
  Currency,
  echoedCardCheckMethod,
  firstChargeOf,
  MethodChangeRequest,
  MethodChangeResult,
  type NewCheckoutSession,
  ONE_TIME_PERIOD,
  type Payment,
  PayInstruction,
  PAYMENT_METHOD_CHANGE,
  PaymentMethod,
  PaymentStatus,
  ProlongRequest,
  SelectMethod,
  SessionCreated,
} from '@billing-service/shared';
import { Clock, Effect, Either, Option, Redacted, Schema } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { assertBffSecret } from '@/infra/http/bff-secret.js';
import { extractBearer } from '@/infra/http/bearer.js';
import {
  AlreadySubscribed,
  CardCheckDisabled,
  ChangeUnavailable,
  CheckoutClosed,
  Conflict,
  MethodLocked,
  NotFound,
  OptionUnavailable,
  Unauthorized,
  UnprocessableEntity,
} from '@/infra/http/errors.js';
import {
  assertIdempotencyKey,
  idempotencyKeyOf,
} from '@/infra/http/idempotency-key.js';
import { makeRoute } from '@/infra/http/route.js';
import { enqueue } from '@/infra/queue/store.js';
import { PAYMENT_EVENT_RECEIVED } from '@/modules/charge/contracts.js';
import { serviceActor } from '@/modules/auth/service-actor.js';
import {
  type CheckoutRepo,
  closeOpenCardCheck,
  completedWithoutProvider,
  findSwitchRenewal,
  makeCheckoutRepo,
} from '@/modules/checkout/data-access.js';
import {
  brokenScheduleRule,
  changeablePayment,
  checkoutPath,
  cycleOptions,
  cyclesPayableBy,
  defaultOptionIndex,
  isPageFlip,
  isRetryable,
  isSwitchShaped,
  isVerifyChargeChange,
  type MethodChangePlan,
  type PickedOption,
  pickCycles,
  pickOption,
  planMethodChange,
  prolongSession,
  renewalCycles,
  publicOptions,
  redirectHostAllowed,
  samePick,
  subscriptionTermsSession,
  verifyChargeMinor,
} from '@/modules/checkout/domain.js';
import type { MethodChangeNotify } from '@/modules/payment/contracts.js';
import { makePaymentRepo } from '@/modules/payment/data-access.js';
import {
  type FindActiveRecurring,
  isIntroPriced,
  isLive,
} from '@/modules/payment/domain.js';
import { isValidPeriod } from '@/modules/payment/period.js';
import {
  ackResponse,
  type CallbackPayload,
  normalizeCallback,
  verifyCallback,
} from '@/modules/wayforpay/callback.js';
import {
  buildPurchase,
  buildVerify,
  buildVerifyCharge,
} from '@/modules/wayforpay/purchase.js';
import {
  normalizeWebhook,
  verifyWebhook,
} from '@/modules/whitepay/callback.js';
import { WhitePay } from '@/modules/whitepay/client.js';
import {
  CryptoPaymentUnavailable,
  type WhitePayError,
} from '@/modules/whitepay/errors.js';

const route = makeRoute((app: FastifyInstance) => app.runtime);

const readId = (request: FastifyRequest): string =>
  (request.params as { readonly id: string }).id;

/** Refuse a checkout whose post-payment redirect points off the allowed hosts (docs/30). */
const assertRedirectAllowed = (
  allowedHosts: readonly string[],
  url: string | undefined,
): Effect.Effect<void, UnprocessableEntity> =>
  url === undefined || redirectHostAllowed(allowedHosts, url)
    ? Effect.void
    : Effect.fail(
        new UnprocessableEntity({
          reason: `redirect host not allowed: ${url}`,
        }),
      );

/** Both post-payment redirects on a create request must point at an allowed host. */
const assertRedirects = (
  input: CreateCheckoutSession,
  request: FastifyRequest,
): Effect.Effect<void, UnprocessableEntity> =>
  Effect.gen(function* () {
    const hosts = request.server.appConfig.redirectAllowedHosts;
    yield* assertRedirectAllowed(hosts, input.successUrl);
    yield* assertRedirectAllowed(hosts, input.failureUrl);
  });

/** A promo's bonus must be a period in our format (an ISO-8601 duration). Reject a
 * malformed one at creation with a 422 rather than let it throw when the charge applies
 * it in the worker (where it would fail the attempt instead of the caller's request).
 * Every option's promo is held to the same rule. */
const assertPromo = (input: CreateCheckoutSession) => {
  const promo = [
    input.promo,
    ...(input.options ?? []).map((o) => o.promo),
  ].find((p) => p !== undefined && !isValidPeriod(p.additionalFreePeriod));
  if (promo !== undefined) {
    return Effect.fail(
      new UnprocessableEntity({
        reason: `unsupported promo period '${promo.additionalFreePeriod}'`,
      }),
    );
  }
  return Effect.void;
};

/** `startsAt` and `payableUntil` hold to their clock-dependent bounds (422 otherwise). */
const assertSchedule = (
  input: CreateCheckoutSession,
  nowMillis: number,
): Effect.Effect<void, UnprocessableEntity> => {
  const broken = brokenScheduleRule(input, nowMillis);
  return broken === undefined
    ? Effect.void
    : Effect.fail(new UnprocessableEntity({ reason: broken }));
};

/** A card check is admitted only while billing's env allows it (422 otherwise), and a
 * `charge_refund` one only while its own flag is on too; the env gates admission, never a
 * session already issued. */
const assertCardCheckAdmitted = (
  input: CreateCheckoutSession,
  request: FastifyRequest,
): Effect.Effect<void, CardCheckDisabled> => {
  if (input.firstCharge !== 'card_check') return Effect.void;
  const config = request.server.appConfig.wayforpay;
  if (!config.cardCheckEnabled) {
    return Effect.fail(
      new CardCheckDisabled({ externalUserId: input.externalUserId }),
    );
  }
  return input.cardCheckMethod === 'charge_refund' &&
    !config.cardCheckChargeRefundEnabled
    ? Effect.fail(
        new CardCheckDisabled({
          externalUserId: input.externalUserId,
          method: 'charge_refund',
        }),
      )
    : Effect.void;
};

const sameInstant = (a: Date | null, b: Date | null): boolean =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** The SessionCreated response for a session id + expiry. */
const created = (
  id: string,
  expiresAt: Date,
  baseUrl: string,
): SessionCreated => ({
  sessionId: id,
  checkoutUrl: checkoutPath(baseUrl, id),
  expiresAt,
});

/**
 * Insert the session, or replay the existing one when its Idempotency-Key already maps to
 * a session (a retry, or a concurrent create that lost the ON CONFLICT race). The unique
 * index makes this atomic — concurrent creates with one key collapse to a single row and
 * every caller gets the same sessionId/checkoutUrl/expiresAt, so one intent never mints
 * two provider flows. A key-less create (null) always inserts.
 */
export const insertOrReplay = (
  repo: CheckoutRepo,
  input: NewCheckoutSession,
  baseUrl: string,
) =>
  Effect.gen(function* () {
    const inserted = yield* repo.insert(input);
    const key = input.idempotencyKey;
    if (inserted || key === null) {
      return created(input.id, input.expiresAt, baseUrl);
    }
    const replay = yield* replayOf(repo, key, input, baseUrl);
    return Option.isSome(replay)
      ? replay.value
      : yield* Effect.fail(new Conflict({ field: 'idempotency key' }));
  });

/** What a request must share with the session its Idempotency-Key already names. */
type ReplayIdentity = Pick<
  NewCheckoutSession,
  'externalUserId' | 'origin' | 'startsAt' | 'firstCharge' | 'cardCheckMethod'
>;

/**
 * The stored response for an Idempotency-Key that already names a session; None when it
 * names none. The key alone is not identity: a reused key must never hand one contact
 * another contact's session, nor turn a /prolong into a plain checkout (or back), nor
 * start the paid period on a different date than this request asked for, nor turn a card
 * check into a full-price checkout (or back), nor switch its method (409).
 */
const replayOf = (
  repo: CheckoutRepo,
  key: string,
  identity: ReplayIdentity,
  baseUrl: string,
) =>
  Effect.gen(function* () {
    const existing = yield* repo.findByIdempotencyKey(key);
    if (Option.isNone(existing)) {
      return Option.none<SessionCreated>();
    }
    const stored = existing.value;
    if (
      stored.externalUserId !== identity.externalUserId ||
      stored.origin !== identity.origin ||
      !sameInstant(stored.startsAt, identity.startsAt) ||
      firstChargeOf(stored) !== firstChargeOf(identity) ||
      cardCheckMethodOf(stored) !== cardCheckMethodOf(identity)
    ) {
      return yield* Effect.fail(new Conflict({ field: 'idempotency key' }));
    }
    return Option.some(created(stored.id, stored.expiresAt, baseUrl));
  });

/** The origin a caller-created checkout stores. `reportAs: "renewal"` (a legacy payer
 * migrating in) is the only caller-settable label; it renames the outcome events and
 * nothing else. `"initial"` and an absent field both mean no label. */
export const callerOrigin = (
  reportAs: CreateCheckoutSession['reportAs'],
): CheckoutOrigin | null => (reportAs === 'renewal' ? 'migration' : null);

/**
 * The offer fields a caller's create stores beyond its terms: the preselected method and
 * its lock, when the paid period starts, and how long the link lives — a bounded offer
 * exactly until it closes, any other for the usual TTL.
 */
const offerOf = (
  input: CreateCheckoutSession,
  nowMillis: number,
  ttlSeconds: number,
): Pick<
  NewCheckoutSession,
  'method' | 'lockMethod' | 'startsAt' | 'payableUntil' | 'expiresAt'
> => ({
  // Card unless the caller passed one. The page can still switch it before Pay, unless
  // `lockMethod` fixes it.
  method: input.method ?? PaymentMethod.Card,
  lockMethod: input.lockMethod ?? false,
  startsAt: input.startsAt ?? null,
  payableUntil: input.payableUntil ?? null,
  expiresAt: input.payableUntil ?? new Date(nowMillis + ttlSeconds * 1000),
});

/**
 * A caller's create. A retry under an Idempotency-Key that already names a session replays
 * it BEFORE any validation: the now-relative bounds of `startsAt` / `payableUntil` held
 * when the session was created, and a retry after they lapsed must still get the same
 * session back, not a 422. Only a new session is validated. The answer echoes the stored
 * `firstCharge` and a card check's `cardCheckMethod` (identity guarantees a replay's
 * equal the request's).
 */
const createSession = (input: CreateCheckoutSession, request: FastifyRequest) =>
  Effect.map(createOrReplaySession(input, request), (created) => ({
    ...created,
    firstCharge: firstChargeOf(input),
    ...echoedCardCheckMethod(input),
  }));

const createOrReplaySession = (
  input: CreateCheckoutSession,
  request: FastifyRequest,
) =>
  Effect.gen(function* () {
    yield* serviceActor(request);
    yield* assertIdempotencyKey(request);
    const key = idempotencyKeyOf(request);
    const replay =
      key === null
        ? Option.none<SessionCreated>()
        : yield* replayOf(
            makeCheckoutRepo(yield* SqlClient.SqlClient),
            key,
            {
              externalUserId: input.externalUserId,
              origin: callerOrigin(input.reportAs),
              startsAt: input.startsAt ?? null,
              firstCharge: firstChargeOf(input),
              cardCheckMethod: cardCheckMethodOf(input),
            },
            request.server.appConfig.checkoutBaseUrl,
          );
    return Option.isSome(replay)
      ? replay.value
      : yield* createNewSession(input, request);
  });

const createNewSession = (
  input: CreateCheckoutSession,
  request: FastifyRequest,
) =>
  Effect.gen(function* () {
    yield* assertRedirects(input, request);
    yield* assertPromo(input);
    yield* assertCardCheckAdmitted(input, request);
    const nowMillis = yield* Clock.currentTimeMillis;
    yield* assertSchedule(input, nowMillis);
    const sql = yield* SqlClient.SqlClient;
    const id = `chk_${randomUUID()}`;
    return yield* insertOrReplay(
      makeCheckoutRepo(sql),
      {
        id,
        externalUserId: input.externalUserId,
        amount: input.amount,
        currency: input.currency,
        // A recurring checkout always carries its cadence (enforced by the schema); a
        // one-time purchase never renews, so it may omit `period` — store the zero-length
        // sentinel to satisfy the NOT NULL column (it is never read back for a one-time).
        period: input.period ?? ONE_TIME_PERIOD,
        ...offerOf(
          input,
          nowMillis,
          request.server.appConfig.wayforpay.sessionTtlSeconds,
        ),
        kind: CheckoutSessionKind.Checkout,
        // Schema-defaulted to true; false opts this checkout into a one-time payment.
        recurring: input.recurring,
        paymentId: null,
        successUrl: input.successUrl ?? null,
        failureUrl: input.failureUrl ?? null,
        // A one-time bonus period applied once, when this session is paid (see CheckoutPromo).
        promo: input.promo ?? null,
        // Renewal terms when they differ from the first charge (see CheckoutRenewal).
        renewal: input.renewal ?? null,
        // What the payer may pick instead of the flat terms (the schema checked that the
        // flat terms are among them).
        options: input.options ?? null,
        // Caller-created: renews no particular subscription.
        origin: callerOrigin(input.reportAs),
        renewalOf: null,
        // Absent means "none declared"; a sent `{}` is a value and replaces on extend.
        metadata: input.metadata ?? null,
        // Opt-in dedup key from the caller's header; null → always a fresh session.
        idempotencyKey: idempotencyKeyOf(request),
        // Where the receipt goes. '' when the caller sent none: no address, no email —
        // and the email sink then fails loudly rather than pretending it delivered.
        email: input.email ?? '',
        firstCharge: firstChargeOf(input),
        cardCheckMethod: cardCheckMethodOf(input),
      },
      request.server.appConfig.checkoutBaseUrl,
    );
  });

/**
 * Who may read a session: the BFF, by its secret header exactly as before, or a service
 * caller presenting its Bearer token (and no BFF header) to read the same body directly.
 * The BFF header wins, so a browser-supplied Authorization header passed through the BFF
 * never changes how a checkout page reads its session.
 */
const authorizeSessionRead = (request: FastifyRequest) => {
  if (
    request.headers['x-bff-secret'] === undefined &&
    extractBearer(request) !== null
  ) {
    return Effect.asVoid(serviceActor(request));
  }
  // `assertBffSecret` throws; as a typed failure the refusal is a 401, not a defect's 500.
  return Effect.suspend(() => {
    try {
      assertBffSecret(request);
      return Effect.void;
    } catch (error) {
      if (error instanceof Unauthorized) return Effect.fail(error);
      throw error;
    }
  });
};

/**
 * What a used-up change link shows when its pick switched the method with no payment
 * (the page flip): the method it switched to and the renewal link it may offer
 * (`findSwitchRenewal`). Null for every other session.
 */
const switchedOf = (
  sql: SqlClient.SqlClient,
  session: CheckoutSession,
  baseUrl: string,
) =>
  Effect.gen(function* () {
    if (
      !isSwitchShaped(session) ||
      // A verify-charge link never pays in crypto, so ending on it is always the switch,
      // even after a card attempt sent it to the provider.
      !(
        isVerifyChargeChange(session) ||
        (yield* completedWithoutProvider(sql)(session.id))
      )
    ) {
      return null;
    }
    const method = PaymentMethod.Crypto;
    const renewal = yield* findSwitchRenewal(sql)(session, method);
    return {
      method,
      payUrl: Option.match(renewal, {
        onNone: () => null,
        onSome: (id) => checkoutPath(baseUrl, id),
      }),
    };
  });

/** Both sides of the no-payment switch as the page sees them: whether a Crypto pick on
 * this link would be one, and whether one already used the link up. */
const switchViewOf = (
  sql: SqlClient.SqlClient,
  session: CheckoutSession,
  request: FastifyRequest,
) =>
  Effect.map(
    switchedOf(sql, session, request.server.appConfig.checkoutBaseUrl),
    (switched) => ({
      cryptoSwitches: isPageFlip(session, PaymentMethod.Crypto),
      switched,
    }),
  );

/** The refunded verify charge the page announces; absent on any other session. */
const verifyChargeView = (session: CheckoutSession, configuredMinor: number) =>
  cardCheckMethodOf(session) === 'charge_refund'
    ? { cardCheckChargeAmount: verifyChargeMinor(session, configuredMinor) }
    : {};

const getSession = (_input: unknown, request: FastifyRequest) =>
  Effect.gen(function* () {
    yield* authorizeSessionRead(request);
    const sql = yield* SqlClient.SqlClient;
    const id = readId(request);
    const repo = makeCheckoutRepo(sql);
    const found = yield* repo.findById(id);
    if (found._tag === 'None') {
      return yield* Effect.fail(new NotFound({ resource: 'checkout session' }));
    }
    const {
      amount,
      currency,
      period,
      recurring,
      status,
      kind,
      method,
      successUrl,
      failureUrl,
      expiresAt,
      renewal,
      origin,
      startsAt,
      payableUntil,
      lockMethod,
      closedReason,
    } = found.value;
    // `origin` itself is never returned (X11); the page sees only what it acts on.
    const prolong = origin === 'prolong';
    return {
      options: publicOptions(found.value),
      defaultOption: defaultOptionIndex(found.value),
      amount,
      currency,
      period,
      recurring,
      status,
      kind,
      method,
      successUrl,
      failureUrl,
      expiresAt,
      renewal,
      startsAt,
      payableUntil,
      firstCharge: firstChargeOf(found.value),
      ...echoedCardCheckMethod(found.value),
      ...verifyChargeView(
        found.value,
        request.server.appConfig.wayforpay.cardCheckChargeAmountMinor,
      ),
      closedReason: closedReason ?? null,
      methodLocked: prolong || lockMethod,
      prolong,
      everSentToProvider: yield* repo.everSentToProvider(id),
      ...(yield* switchViewOf(sql, found.value, request)),
    };
  });

/** Card (WayForPay): a `charge_refund` session (a card check, or an up-to-date sub's card
 * change) proves the card by a small USD Purchase that billing refunds (buildVerifyCharge);
 * any other card check by the 0 UAH Card Verify (buildVerify). Neither charges the plan.
 * Everything else is a signed Purchase form the browser POSTs to the provider. `session`
 * is the provider order (`orderFor`): its id is the order reference. */
const payCard = (
  session: CheckoutSession,
  request: FastifyRequest,
): Effect.Effect<PayInstruction> =>
  Effect.gen(function* () {
    const config = request.server.appConfig.wayforpay;
    const orderDate = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (cardCheckMethodOf(session) === 'charge_refund') {
      return buildVerifyCharge(
        config,
        session,
        orderDate,
        verifyChargeMinor(session, config.cardCheckChargeAmountMinor),
      );
    }
    if (session.firstCharge === 'card_check') {
      return buildVerify(config, session);
    }
    return buildPurchase(config, session, orderDate);
  });

/** Crypto (WhitePay): mint a FRESH order on-click and hand back its hosted redirect —
 * minting here (not at session creation) keeps WhitePay's ~2-min rate lock fresh (docs/26).
 * Guarded by `enabled` so a dark deploy refuses crypto (503) instead of calling with an
 * empty slug/token (docs/25). `external_order_id` = the order reference (`orderFor`), the
 * callback match key. */
const payCrypto = (
  session: CheckoutSession,
  request: FastifyRequest,
): Effect.Effect<
  PayInstruction,
  CryptoPaymentUnavailable | WhitePayError,
  WhitePay
> =>
  Effect.gen(function* () {
    if (!request.server.appConfig.whitepay.enabled) {
      return yield* Effect.fail(
        new CryptoPaymentUnavailable({ reason: 'whitepay disabled' }),
      );
    }
    const client = yield* WhitePay;
    const order = yield* client.createOrder({
      amount: session.amount,
      currency: session.currency,
      externalOrderId: session.id,
    });
    return { kind: 'redirect', url: order.acquiringUrl };
  });

/** What `/pay` reads and writes: the sessions, and the contact's live subscription. */
export interface PayRepos {
  readonly sessions: CheckoutRepo;
  readonly findActiveRecurring: FindActiveRecurring;
}

/** The refusal for a session whose offer has closed at `nowMillis` (`payableUntil`);
 * null while it is open. */
const closedAt = (
  session: Pick<CheckoutSession, 'payableUntil'>,
  nowMillis: number,
): CheckoutClosed | null =>
  session.payableUntil !== null && session.payableUntil.getTime() <= nowMillis
    ? new CheckoutClosed({ payableUntil: session.payableUntil })
    : null;

/** A session past its life is not claimable: 410 once its offer has closed, 409 when
 * terminal or past `expiresAt`. */
const assertClaimable = (
  session: CheckoutSession,
  nowMillis: number,
): Effect.Effect<void, Conflict | CheckoutClosed> => {
  // Checked again on the row actually claimed: a re-issue can hand back an existing live
  // session rather than the one `effectivePayable` looked at.
  const closed = closedAt(session, nowMillis);
  if (closed !== null) {
    return Effect.fail(closed);
  }
  if (
    session.status === CheckoutSessionStatus.Completed ||
    session.status === CheckoutSessionStatus.Expired ||
    session.status === CheckoutSessionStatus.Closed
  ) {
    return Effect.fail(
      new Conflict({ field: 'checkout session (completed or expired)' }),
    );
  }
  // Enforce the session TTL at claim time: a link past its `expiresAt` is not payable.
  // Without this the checkout URL (incl. the crypto manual-renewal link with its
  // advertised `windowExpiresAt`) would be a permanent bearer capability. State is still
  // reconciled from the provider webhook, so a payment begun before expiry still settles.
  if (session.expiresAt.getTime() <= nowMillis) {
    return Effect.fail(new Conflict({ field: 'checkout session (expired)' }));
  }
  return Effect.void;
};

/** The option `/pay` picked on `session`, or a 422 when the session offers no such one. */
const pickedOn = (
  session: CheckoutSession | NewCheckoutSession,
  option: number | undefined,
): Effect.Effect<PickedOption, UnprocessableEntity> =>
  Option.match(pickOption(session, option), {
    onNone: () =>
      Effect.fail(
        new UnprocessableEntity({ reason: 'unknown checkout option' }),
      ),
    onSome: Effect.succeed,
  });

/** The option `/pay` picked, held to Q8 on its own terms (the session at that option's
 * price and renewal), not the flat ones. */
const eligiblePick = (
  session: CheckoutSession,
  option: number | undefined,
  live: Option.Option<Payment>,
  method: PaymentMethod,
) =>
  Effect.tap(pickedOn(session, option), (picked) =>
    cyclesPayableBy(method, pickCycles(picked))
      ? assertNotIntroOnLiveSub({ ...session, ...picked.chosen.terms }, live)
      : Effect.fail(new OptionUnavailable({ option: picked.index })),
  );

/**
 * A lapsed link re-mints at the live sub's terms, which can drop the caller's options,
 * re-price a cycle option or change the currency. A non-default pick must still charge
 * exactly what the payer picked, in the currency the page showed; otherwise refuse
 * before anything is written. A default pick keeps the re-mint rules it always had.
 */
const assertPickKept = (
  session: CheckoutSession,
  intent: NewCheckoutSession,
  picked: PickedOption,
): Effect.Effect<void, OptionUnavailable> => {
  if (picked.choice.kind === 'default') {
    return Effect.void;
  }
  const again = pickOption(intent, picked.index);
  return intent.currency === session.currency &&
    Option.exists(again, (p) => samePick(p, picked))
    ? Effect.void
    : Effect.fail(new OptionUnavailable({ option: picked.index }));
};

/**
 * Resolve a session and atomically claim it for payment, or fail: 404 when unknown, 409
 * when terminal (completed/expired) or already claimed. The claim IS the idempotency
 * guard — the session id is the key, so a concurrent or repeat /pay (button spam, two
 * tabs, a scripted client) finds the row already pending, loses the created→pending
 * claim, and gets the 409. Exactly one provider order is ever minted per session
 * (docs/26). Returns the now-pending session, ready to hand to a provider.
 */
export const claimPayableSession = (
  { sessions: repo, findActiveRecurring }: PayRepos,
  id: string,
  { method, option }: SelectMethod,
  nowMillis: number,
) =>
  Effect.gen(function* () {
    const found = yield* repo.findById(id);
    if (found._tag === 'None') {
      return yield* Effect.fail(new NotFound({ resource: 'checkout session' }));
    }
    yield* assertClaimable(found.value, nowMillis);
    // The same two rules the preflight ran, now on the row we actually claim: a sub can
    // have gone live, or the session been swapped, since `resolvePayableSessionId` read.
    const live = liveOf(yield* findActiveRecurring(found.value.externalUserId));
    yield* assertMethodAllowed(found.value, method);
    yield* eligiblePick(found.value, option, live, method);
    const claimed = yield* repo.claimForPayment(
      id,
      method,
      new Date(nowMillis),
    );
    if (!claimed) {
      // The SQL backstop refuses a locked method too; tell that apart from a lost race.
      const current = yield* repo.findById(id);
      if (Option.isSome(current)) {
        yield* assertMethodAllowed(current.value, method);
      }
      return yield* Effect.fail(
        new Conflict({
          field: 'checkout session payment (already in progress)',
        }),
      );
    }
    return {
      ...found.value,
      method,
      status: CheckoutSessionStatus.Pending,
    } satisfies CheckoutSession;
  });

/**
 * Re-issue applies only to a session that was never handed to the provider.
 *
 * `Created` means the Pay button was never pressed, so `buildPurchase` never ran and no
 * `orderReference` ever reached WayForPay — there is no old order that could still be
 * paid alongside the new one. A `Pending` row is the opposite: the form WAS handed out,
 * its provider-side lifetime is whatever WayForPay defaulted to (every row predating
 * `orderTimeout` in this branch), and re-issuing beside it would leave two payable
 * orders for one intent. Both would match, both would book, and neither would
 * quarantine — the buyer pays twice and receives one period. So `Pending` keeps the old
 * refusal until it can be released deliberately.
 */
const isReissuable = (status: CheckoutSessionStatus): boolean =>
  status === CheckoutSessionStatus.Created ||
  status === CheckoutSessionStatus.Expired;

/**
 * A fresh purchase intent cloned from a lapsed one. Everything that belongs to the
 * BUYER's intent carries over; everything that identifies the old request does not.
 */
const clonedIntent = (
  session: CheckoutSession,
  expiresAt: Date,
): NewCheckoutSession => ({
  id: `chk_${randomUUID()}`,
  externalUserId: session.externalUserId,
  amount: session.amount,
  currency: session.currency,
  period: session.period,
  method: session.method ?? undefined,
  kind: CheckoutSessionKind.Checkout,
  recurring: session.recurring,
  paymentId: null,
  successUrl: session.successUrl,
  failureUrl: session.failureUrl,
  // The promo rode on the original intent and is still unspent — this checkout was
  // never paid — so it carries over rather than being silently dropped.
  promo: session.promo,
  // Carried like the promo: a re-issued link must still reach the buyer.
  email: session.email,
  // The declaration describes the purchase being re-offered, so it rides along rather
  // than being dropped because the first link expired.
  metadata: session.metadata,
  // The same intent renews on the same terms, and keeps its attribution: a plain clone
  // of a prolong/manual-renewal link still names the subscription it renews.
  renewal: session.renewal,
  // The same choices too, so the option index the page sent still means the same option.
  options: session.options,
  origin: session.origin,
  renewalOf: session.renewalOf,
  // Part of the offer: the clone starts the period where the original would have, and
  // keeps the caller's method lock. `payableUntil` is always null here: a bounded offer is
  // never re-issued (`effectivePayable`).
  startsAt: session.startsAt,
  payableUntil: session.payableUntil,
  lockMethod: session.lockMethod,
  // Never copied: the key is unique across live rows, and the clone is a new checkout,
  // not a replay of the caller's original request.
  idempotencyKey: null,
  expiresAt,
});

/** The contact's live (Active/PastDue) subscription, the only kind a prolongation or a
 * Q8 refusal acts on. The finder already excludes the rest; this keeps the rule local. */
const liveOf = (found: Option.Option<Payment>): Option.Option<Payment> =>
  Option.filter(found, isLive);

/** What a method-lock or Q8 check looks at — a stored session or an intent to mint. */
type PayableTerms = Pick<
  NewCheckoutSession,
  'amount' | 'period' | 'renewal' | 'origin' | 'externalUserId' | 'lockMethod'
> & { readonly method?: number | null | undefined };

/**
 * A `/prolong` session is locked to the method it was minted with (the subscription's),
 * and a caller's checkout to its `method` when created with `lockMethod`. A different pick
 * is a 400 that names the method to use. Every other session, including `manual_renewal`
 * (a crypto sub may pay by card and graduate back to autocharge), is open.
 */
const assertMethodAllowed = (
  terms: PayableTerms,
  method: number,
): Effect.Effect<void, MethodLocked> =>
  (terms.origin === 'prolong' || terms.lockMethod) &&
  terms.method !== undefined &&
  terms.method !== null &&
  terms.method !== method
    ? Effect.fail(new MethodLocked({ method: terms.method }))
    : Effect.void;

/**
 * Q8: an intro offer is for new customers. Paid by a contact with a live subscription it
 * would stack the intro period at the intro price, so it is refused while one exists —
 * lapsed or not, Active or PastDue.
 */
const assertNotIntroOnLiveSub = (
  terms: PayableTerms,
  live: Option.Option<Payment>,
): Effect.Effect<void, AlreadySubscribed> =>
  isIntroPriced(terms) && Option.isSome(live)
    ? Effect.fail(
        new AlreadySubscribed({ externalUserId: terms.externalUserId }),
      )
    : Effect.void;

/** The session `/pay` will actually charge: the stored one, or the replacement a re-issue
 * writes. Computed once, before any write, and the same value is what gets written. */
export type EffectivePayable =
  | { readonly _tag: 'Stored'; readonly session: CheckoutSession }
  | { readonly _tag: 'Reissue'; readonly intent: NewCheckoutSession };

const ORIGINS_REMINTED: readonly (CheckoutOrigin | null)[] = [
  'prolong',
  'manual_renewal',
];

/**
 * A replacement minted at the live subscription's CURRENT terms and method, never the
 * stale link's: no promo, no old amount. Where the buyer is sent afterwards still belongs
 * to the link they clicked, so the redirects and receipt address carry over.
 */
const remintedIntent = (
  session: CheckoutSession,
  sub: Payment,
  origin: CheckoutOrigin | null,
  expiresAt: Date,
): NewCheckoutSession => ({
  ...subscriptionTermsSession(sub, {
    sessionId: `chk_${randomUUID()}`,
    expiresAt,
    idempotencyKey: null,
    origin,
  }),
  successUrl: session.successUrl,
  failureUrl: session.failureUrl,
  email: session.email,
  // Part of the caller's offer, so a replacement keeps them. `startsAt` only matters if
  // the sub dies before this settles (stacking ignores it); the lock holds because
  // `replacementIntent` refuses a re-mint whose method would differ. `payableUntil` stays
  // null: a bounded offer is never re-minted.
  startsAt: session.startsAt,
  lockMethod: session.lockMethod,
  // A manual renewal and a prolong (pay-now or on-demand) link keep their cycle choices:
  // they are multiples of whatever the live sub's terms are. A caller's priced options
  // are the stale link's terms, so they go.
  options:
    origin === 'manual_renewal' || origin === 'prolong'
      ? session.options
      : null,
});

/** The replacement for a lapsed, re-issuable recurring checkout (rules on
 * `effectivePayable`). */
const replacementIntent = (
  session: CheckoutSession,
  live: Option.Option<Payment>,
  expiresAt: Date,
): Either.Either<NewCheckoutSession, AlreadySubscribed | Conflict> => {
  if (Option.isNone(live)) {
    return Either.right(clonedIntent(session, expiresAt));
  }
  const sub = live.value;
  // A re-mint charges the live sub's method; a caller's lock is never silently moved.
  if (session.lockMethod && sub.method !== session.method) {
    return Either.left(
      new Conflict({ field: 'checkout session (locked to another method)' }),
    );
  }
  if (ORIGINS_REMINTED.includes(session.origin)) {
    return Either.right(
      remintedIntent(session, sub, session.origin, expiresAt),
    );
  }
  if (sub.status === PaymentStatus.Active) {
    return Either.left(
      new AlreadySubscribed({ externalUserId: session.externalUserId }),
    );
  }
  const reminted = remintedIntent(session, sub, null, expiresAt);
  // A migration link keeps its reporting intent: if the sub dies before this settles, the
  // fresh row must still report recurring_*. Repricing, the open method picker and
  // renewalOf = null stay those of a plain re-mint.
  return Either.right(
    session.origin === 'migration'
      ? { ...reminted, origin: 'migration' }
      : reminted,
  );
};

/**
 * A `/prolong` or manual-renewal link that no longer describes the contact's live sub:
 * it names a different subscription (minted for A, while B is the live one now), or —
 * for a method-locked prolong — the sub has since changed method. Paid as-is it would
 * stack onto the live sub with another sub's terms, or flip the sub's method back, so
 * it is replaced like a lapsed link: re-minted at the live sub's current terms and method.
 */
const isStaleRenewal = (
  session: CheckoutSession,
  live: Option.Option<Payment>,
): boolean =>
  Option.isSome(live) &&
  ORIGINS_REMINTED.includes(session.origin) &&
  (session.renewalOf !== live.value.id ||
    (session.origin === 'prolong' && session.method !== live.value.method));

/**
 * Decide, without writing, which session `/pay` charges.
 *
 * First of all, a session whose `payableUntil` has passed is closed (`CheckoutClosed`,
 * 410), and a lapsed bounded session (one with a `payableUntil`) is closed too rather
 * than re-issued. A live link is paid as-is. A lapsed one re-issues — a new id, which is also the
 * `orderReference`, so a reference WayForPay has already seen is never re-POSTed, and the
 * old row stays matchable for a late callback. Guards, in order: a completed or pending
 * session is never re-issued; one-time and card-change sessions keep the old 409; a
 * `/prolong` or manual-renewal link for a contact with a live sub re-mints at that sub's
 * current terms and method; a plain link is refused while the contact is Active
 * (`AlreadySubscribed`), re-minted at the sub's current terms while PastDue (an old promo
 * link must not be replayable), and cloned on its own terms when there is no live sub —
 * including a `/prolong` or manual-renewal link whose sub has died (paid after death, AC 25).
 * A still-live `/prolong` or manual-renewal link that is stale (`isStaleRenewal`) takes the
 * same re-mint; a stale one already handed to the provider (Pending) is refused like a
 * lapsed Pending one, since a second payable order beside it could double-charge.
 */
export const effectivePayable = (
  session: CheckoutSession,
  live: Option.Option<Payment>,
  nowMillis: number,
  ttlSeconds: number,
): Either.Either<
  EffectivePayable,
  Conflict | AlreadySubscribed | CheckoutClosed
> => {
  // A closed offer is neither paid nor re-issued: a replacement would carry the same
  // `payableUntil` and be closed too.
  const closed = closedAt(session, nowMillis);
  if (closed !== null) {
    return Either.left(closed);
  }
  const lapsed =
    session.status === CheckoutSessionStatus.Expired ||
    session.expiresAt.getTime() <= nowMillis;
  if (!lapsed && !isStaleRenewal(session, live)) {
    return Either.right({ _tag: 'Stored', session });
  }
  // A card check is never re-issued, cloned or re-minted: a second session for one
  // attempt could be paid after the first was closed. The caller opens a new attempt.
  if (session.firstCharge === 'card_check') {
    return Either.left(
      new Conflict({ field: 'checkout session (card check expired)' }),
    );
  }
  // A bounded offer is never re-issued, cloned or re-minted: its `expiresAt` is its
  // `payableUntil`, so once it lapses the offer is over.
  if (session.payableUntil !== null) {
    return Either.left(
      new CheckoutClosed({ payableUntil: session.payableUntil }),
    );
  }
  if (!isReissuable(session.status)) {
    return Either.left(
      new Conflict({ field: 'checkout session (not re-issuable)' }),
    );
  }
  // Only a recurring checkout is re-issuable: a one-time purchase has no subscription
  // to check against (an immortal link would be unlimited repeat charges), and a
  // card-change session is minted by its own endpoint.
  if (!session.recurring || session.kind !== CheckoutSessionKind.Checkout) {
    return Either.left(new Conflict({ field: 'checkout session (expired)' }));
  }
  return Either.map(
    replacementIntent(session, live, new Date(nowMillis + ttlSeconds * 1000)),
    (intent): EffectivePayable => ({ _tag: 'Reissue', intent }),
  );
};

/**
 * Resolve the session id we should actually charge, re-issuing when the one in the link
 * has lapsed (see `effectivePayable`).
 *
 * Every refusal is decided BEFORE any write: Q8 on the stored session, then the method
 * lock on the effective one (a lapsed prolong link may re-mint locked to a different
 * method than the stored row). Only then the writes — releasing a Pending link, or the
 * re-issue — so a refused pick never moves a session.
 */
export const resolvePayableSessionId = (
  { sessions: repo, findActiveRecurring }: PayRepos,
  id: string,
  { method, option }: SelectMethod,
  nowMillis: number,
  ttlSeconds: number,
) =>
  Effect.gen(function* () {
    const found = yield* repo.findById(id);
    if (found._tag === 'None') {
      return yield* Effect.fail(new NotFound({ resource: 'checkout session' }));
    }
    const session = found.value;
    const live = liveOf(yield* findActiveRecurring(session.externalUserId));
    const picked = yield* eligiblePick(session, option, live, method);
    const effective = yield* effectivePayable(
      session,
      live,
      nowMillis,
      ttlSeconds,
    );
    yield* assertMethodAllowed(
      effective._tag === 'Stored' ? session : effective.intent,
      method,
    );
    if (effective._tag === 'Reissue') {
      yield* assertPickKept(session, effective.intent, picked);
    }
    if (effective._tag === 'Stored') {
      // A live link the buyer already pressed Pay on. `claimForPayment` only moves
      // Created → Pending, so without this the second press 409s and the buyer is shut
      // out for the rest of the TTL — 24 hours now that the TTL is a day. Release it and
      // let the normal claim re-hand the SAME orderReference: one order, not two, so
      // this cannot produce the double capture that re-issuing a Pending row would.
      if (
        session.status === CheckoutSessionStatus.Pending &&
        isRetryable(session, method)
      ) {
        yield* repo.releasePending(id);
      }
      return id;
    }
    // Reuses the user's live session on these terms when one already exists, so a buyer
    // clicking the same stale link repeatedly (their URL still carries the OLD id) gets
    // one order, not one per click. That reuse is also the rate bound: a user can hold
    // at most one live session at a time, so at most one provider order per TTL window.
    return yield* repo.reissueLapsed(effective.intent);
  });

/**
 * The provider order for the option the payer picked: the claimed session under that
 * option's reference (`checkoutRef`), priced at the option's total. The claim already
 * resolved the pick and ran its eligibility rules on it. A session without options
 * charges its flat terms; a non-default pick never reaches here on one (`assertPickKept`).
 */
const orderFor = (session: CheckoutSession, option: number | undefined) =>
  Effect.map(pickedOn(session, option), (picked) => ({
    ...session,
    id: checkoutRef(session.id, picked.choice),
    amount: picked.chosen.total,
  }));

const APPLIED_CRYPTO = {
  kind: 'applied',
  method: PaymentMethod.Crypto,
} as const satisfies PayInstruction;

/**
 * The locked subscription a flip may switch: still Active and not yet due by a fresh clock
 * read. A due row may already be in the scheduler's hands, which charges the token it read
 * after releasing the lock, so switching it now would still be charged by card. Otherwise a
 * 409 — ask for a new link (or retry after the renewal).
 */
const flippable = (
  locked: Option.Option<Payment>,
): Effect.Effect<Payment, Conflict> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Option.isSome(locked) &&
    locked.value.status === PaymentStatus.Active &&
    locked.value.nextPaymentDate.getTime() > now
      ? Effect.succeed(locked.value)
      : Effect.fail(
          new Conflict({
            field: 'checkout session (subscription no longer up to date)',
          }),
        ),
  );

/**
 * The no-payment switch to crypto (docs/32 §4.3): under the row lock, drop the card token
 * + record crypto, and enqueue `method_changed` since no charge event will announce it — in
 * ONE transaction, so the sub is never switched but unannounced. Already crypto with no
 * token is a genuine no-op: nothing is written or emitted. Otherwise the row must be
 * `flippable`. The caller names the message's dedup key (`idemKeyOf`): what counts as a
 * retry of the same switch depends on what the caller holds.
 */
const flipToCrypto = (
  sql: SqlClient.SqlClient,
  paymentId: string,
  idemKeyOf: (payment: Payment) => string,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const payments = makePaymentRepo(sql);
      const locked = yield* payments.lockById(paymentId);
      if (
        Option.isSome(locked) &&
        locked.value.method === PaymentMethod.Crypto &&
        locked.value.recurringTokenRef === null
      ) {
        return;
      }
      const payment = yield* flippable(locked);
      // Typed so a field rename can't silently drift from what methodChangeNotify decodes
      // in the worker (the queue payload is otherwise `unknown`).
      const payload: MethodChangeNotify = {
        paymentId: payment.id,
        externalUserId: payment.externalUserId,
        method: PaymentMethod.Crypto,
        at: yield* Clock.currentTimeMillis,
      };
      yield* payments.clearToken(payment.id);
      yield* payments.setMethod(payment.id, PaymentMethod.Crypto);
      yield* enqueue(sql)({
        messageType: PAYMENT_METHOD_CHANGE,
        idemKey: idemKeyOf(payment),
        payload,
      });
    }),
  );

/**
 * A Crypto pick on a method-less change link for an up-to-date sub (`isPageFlip`) takes
 * no payment: claim the session as completed and flip, in one transaction, so the link
 * cannot be reused and a double click (which loses the claim) flips nothing twice. The
 * message keys on the claimed session, so a later switch back and forth through another
 * link is announced again. None for every other pick, which pays through the provider.
 */
const flipOnPage = (
  sql: SqlClient.SqlClient,
  id: string,
  method: PaymentMethod,
  nowMillis: number,
) =>
  Effect.gen(function* () {
    if (method !== PaymentMethod.Crypto) {
      return Option.none<PayInstruction>();
    }
    const repo = makeCheckoutRepo(sql);
    const found = yield* repo.findById(id);
    if (Option.isNone(found) || !isPageFlip(found.value, method)) {
      return Option.none<PayInstruction>();
    }
    yield* assertClaimable(found.value, nowMillis);
    // A change session always names its payment; a missing one locks no row → 409.
    const paymentId = found.value.paymentId ?? '';
    yield* sql.withTransaction(
      Effect.gen(function* () {
        if (!(yield* repo.claimAsApplied(id, method))) {
          return yield* Effect.fail(
            new Conflict({
              field: 'checkout session payment (already in progress)',
            }),
          );
        }
        yield* flipToCrypto(sql, paymentId, () => `method-change:${id}`);
      }),
    );
    return Option.some<PayInstruction>(APPLIED_CRYPTO);
  });

const pay = (input: SelectMethod, request: FastifyRequest) =>
  Effect.gen(function* () {
    assertBffSecret(request);
    const sql = yield* SqlClient.SqlClient;
    const repo = makeCheckoutRepo(sql);
    const nowMillis = yield* Clock.currentTimeMillis;
    const repos: PayRepos = {
      sessions: repo,
      findActiveRecurring:
        makePaymentRepo(sql).findActiveRecurringByExternalUser,
    };
    const id = yield* resolvePayableSessionId(
      repos,
      readId(request),
      input,
      nowMillis,
      request.server.appConfig.wayforpay.sessionTtlSeconds,
    );
    const flipped = yield* flipOnPage(sql, id, input.method, nowMillis);
    if (Option.isSome(flipped)) {
      return flipped.value;
    }
    const claimed = yield* claimPayableSession(repos, id, input, nowMillis);
    // The claim resolved this same pick; a refusal here still releases it, like a failed
    // crypto mint below.
    const order = yield* orderFor(claimed, input.option).pipe(
      Effect.tapError(() => repo.releasePending(id)),
    );
    // A card handoff is a pure signed form (WayForPay dedups on our orderReference), so it
    // cannot fail. Only crypto calls out to WhitePay: if that mint fails (5xx / disabled),
    // release the claim so the buyer can retry or switch method instead of bricking here.
    if (input.method === PaymentMethod.Crypto) {
      return yield* payCrypto(order, request).pipe(
        Effect.tapError(() => repo.releasePending(id)),
      );
    }
    return yield* payCard(order, request);
  });

const providerOf = (request: FastifyRequest): string =>
  (request.params as { readonly provider: string }).provider;

const header = (request: FastifyRequest, key: string): string | undefined => {
  const value = request.headers[key];
  return typeof value === 'string' ? value : undefined;
};

/** WayForPay serviceUrl callback: 8-field HMAC-MD5, normalize, enqueue, signed accept. */
const wayForPayCallback = (body: unknown, request: FastifyRequest) =>
  Effect.gen(function* () {
    const config = request.server.appConfig.wayforpay;
    const payload = (body ?? {}) as CallbackPayload;
    if (!verifyCallback(config, payload)) {
      return yield* Effect.fail(new Unauthorized({ reason: 'bad signature' }));
    }
    const event = normalizeCallback(payload);
    const sql = yield* SqlClient.SqlClient;
    yield* enqueue(sql)({
      messageType: PAYMENT_EVENT_RECEIVED,
      idemKey: event.idemKey,
      payload: event,
    });
    const time = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return ackResponse(config, event.externalRef, time);
  });

/** WhitePay webhook: HMAC-SHA256 the RAW body against the webhook token (docs/26),
 * normalize into the same pipeline, ack HTTP 200. State is reconciled from the webhook,
 * never the browser redirect. */
const whitePayCallback = (body: unknown, request: FastifyRequest) =>
  Effect.gen(function* () {
    const config = request.server.appConfig.whitepay;
    const verified = verifyWebhook(
      Redacted.value(config.webhookToken),
      request.rawBody ?? '',
      header(request, 'signature'),
    );
    if (!verified) {
      return yield* Effect.fail(new Unauthorized({ reason: 'bad signature' }));
    }
    const event = normalizeWebhook(body);
    const sql = yield* SqlClient.SqlClient;
    yield* enqueue(sql)({
      messageType: PAYMENT_EVENT_RECEIVED,
      idemKey: event.idemKey,
      payload: event,
    });
    return { status: 'accepted' };
  });

/** Provider callbacks share one path (`:provider`); dispatch to the provider's verify +
 * normalize. The two providers ack differently (a signed W4P accept vs a bare 200), so
 * the route output is `Unknown` — an unknown provider is a 404 (AC8: adding one is local). */
const callback = (body: unknown, request: FastifyRequest) => {
  const provider = providerOf(request);
  if (provider === 'whitepay') {
    return whitePayCallback(body, request);
  }
  if (provider === 'wayforpay') {
    return wayForPayCallback(body, request);
  }
  return Effect.fail(new NotFound({ resource: 'provider' }));
};

/** A `card_change` session for a method change: it re-tokenizes/switches the SAME recurring
 * payment, preselecting the DESTINATION method (none when the payer picks it on the page,
 * docs/32 §7). Never one-time, carries no promo/redirects,
 * server-initiated so no idempotency key. `origin` records at mint time whether paying it
 * settles arrears (credits a period) — never inferred when it is paid. */
type ChangeOrigin = 'card_change' | 'card_change_arrears';

/** What a change session charges, and whether paying it settles arrears. */
type ChangeCharge = Pick<
  NewCheckoutSession,
  'amount' | 'currency' | 'cardCheckMethod' | 'lockMethod'
> & { readonly origin: ChangeOrigin };

const changeSession = (
  payment: Payment,
  targetMethod: number | undefined,
  charge: ChangeCharge,
  id: string,
  expiresAt: Date,
): NewCheckoutSession => ({
  id,
  externalUserId: payment.externalUserId,
  ...charge,
  period: payment.period,
  method: targetMethod,
  // Server-initiated re-tokenization, not a purchase form: the email sink resolves the
  // address at delivery time from the payment or an earlier session.
  email: '',
  // Reused for ALL method-change sessions (card- and crypto-target): the callback matcher
  // routes on this kind, while the applier keys on the event source, not this label.
  kind: CheckoutSessionKind.CardChange,
  recurring: true,
  paymentId: payment.id,
  successUrl: null,
  failureUrl: null,
  promo: null,
  renewal: null,
  options: null,
  renewalOf: null,
  // A method change re-tokenizes an existing payment rather than declaring a purchase, so
  // it supplies none and the payment keeps whatever it already carries.
  metadata: null,
  // It credits the existing payment, never creates one, and is minted on request.
  startsAt: null,
  payableUntil: null,
  idempotencyKey: null,
  expiresAt,
});

/** What the session of a checkout plan charges. A verify charge is USD whatever the
 * subscription bills in, credits no time, and exists only for a card: a link minted for
 * one is locked to it, so a crypto order for the verify charge can never be made. */
const changeChargeOf = (
  plan: Exclude<MethodChangePlan, { readonly action: 'flip' }>,
  payment: Payment,
  targetMethod: number | undefined,
  verifyMinor: number,
): ChangeCharge =>
  plan.action === 'arrears'
    ? {
        amount: plan.amount,
        currency: payment.currency,
        origin: 'card_change_arrears',
        lockMethod: false,
      }
    : {
        amount: verifyMinor,
        currency: Currency.USD,
        origin: 'card_change',
        cardCheckMethod: 'charge_refund',
        lockMethod: targetMethod !== undefined,
      };

/** The user's recurring payment a card/method change acts on ({@link changeablePayment}),
 * or a 409 when there is none that is not cancelled — start a fresh checkout. */
const resolveChangeable = (sql: SqlClient.SqlClient, externalUserId: string) =>
  Effect.gen(function* () {
    const found =
      yield* makePaymentRepo(sql).findByExternalUser(externalUserId);
    // Accepts a RenewalFailed (owed) payment — a deliberate divergence from
    // `findActiveRecurringByExternalUser`, which treats RenewalFailed as terminal.
    const payment = changeablePayment(found);
    if (payment === undefined) {
      return yield* Effect.fail(
        new ChangeUnavailable({
          reason: 'no changeable payment; start a new checkout',
        }),
      );
    }
    return payment;
  });

/** Issue the pay/verify checkout for a method change and return its SessionCreated link. */
const openChangeSession = (
  sql: SqlClient.SqlClient,
  payment: Payment,
  targetMethod: number | undefined,
  plan: Exclude<MethodChangePlan, { readonly action: 'flip' }>,
  request: FastifyRequest,
) =>
  Effect.gen(function* () {
    const config = request.server.appConfig.wayforpay;
    const nowMillis = yield* Clock.currentTimeMillis;
    const id = `chk_${randomUUID()}`;
    const expiresAt = new Date(nowMillis + config.sessionTtlSeconds * 1000);
    const charge = changeChargeOf(
      plan,
      payment,
      targetMethod,
      config.cardCheckChargeAmountMinor,
    );
    yield* makeCheckoutRepo(sql).insert(
      changeSession(payment, targetMethod, charge, id, expiresAt),
    );
    return created(id, expiresAt, request.server.appConfig.checkoutBaseUrl);
  });

/**
 * SendPulse-initiated card change (docs/23): re-tokenize the user's recurring CARD. A
 * cancelled payment (or none) is refused (409 — start a fresh checkout); a current one
 * proves the new card with a small charge that is refunded; a past_due/renewal_failed one
 * pays the owed amount (revives in place). The card-only special case of `methodChange`
 * below (kept for its callers).
 */
const cardChange = (input: CardChangeRequest, request: FastifyRequest) =>
  Effect.gen(function* () {
    yield* serviceActor(request);
    const sql = yield* SqlClient.SqlClient;
    const payment = yield* resolveChangeable(sql, input.externalUserId);
    const plan = planMethodChange(payment, PaymentMethod.Card);
    return yield* openChangeSession(
      sql,
      payment,
      PaymentMethod.Card,
      // A card change is never the no-payment flip (that path is crypto-only); the
      // fallback keeps the type total.
      plan.action === 'flip' ? { action: 'verify_charge' } : plan,
      request,
    );
  });

/**
 * SendPulse-initiated payment-method change (docs/32), previous-method agnostic:
 * switch the user's one recurring payment to `input.method` (0=Card, 1=Crypto), or with no
 * `method` hand back a link where the payer picks it (always `checkout`). Per
 * `planMethodChange`:
 * - `flip` (an up-to-date subscription → crypto): drop the card token + record crypto with
 *   NO payment — the existing scheduler then prompts a manual crypto renewal next cycle.
 *   Returns `{ kind: 'applied' }`.
 * - `checkout` (→ card always; → crypto while an amount is owed): issue a pay/verify session
 *   in the target method whose callback re-tokenizes/switches the SAME payment. Returns
 *   `{ kind: 'checkout', … }` with the link.
 */
const methodChange = (input: MethodChangeRequest, request: FastifyRequest) =>
  Effect.gen(function* () {
    yield* serviceActor(request);
    const sql = yield* SqlClient.SqlClient;
    const payment = yield* resolveChangeable(sql, input.externalUserId);
    const plan = planMethodChange(payment, input.method);
    if (plan.action === 'flip') {
      // A retry of this request holds no session, so it dedupes on the paid-through end,
      // which the flip does not move: one notification per period from this path.
      yield* flipToCrypto(
        sql,
        payment.id,
        (locked) =>
          `method-change:${locked.id}:${locked.currentPeriodEnd.toISOString()}`,
      );
      return APPLIED_CRYPTO;
    }
    const session = yield* openChangeSession(
      sql,
      payment,
      input.method,
      plan,
      request,
    );
    return { kind: 'checkout', ...session } as const;
  });

/**
 * The contact's live recurring subscription a `/prolong` extends, or a 404: only Active
 * and PastDue are prolongable (RenewalFailed and Cancelled start a fresh checkout).
 */
export const resolveProlongable = (
  findActiveRecurring: FindActiveRecurring,
  externalUserId: string,
): Effect.Effect<Payment, NotFound | SqlError.SqlError> =>
  findActiveRecurring(externalUserId).pipe(
    Effect.map(liveOf),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(new NotFound({ resource: 'recurring payment' })),
        // The finder only returns recurring rows; kept so the rule reads in one place.
        onSome: (sub) =>
          sub.recurring
            ? Effect.succeed(sub)
            : Effect.fail(new NotFound({ resource: 'recurring payment' })),
      }),
    ),
  );

/**
 * SendPulse-initiated prolongation (AC 6–8, 22–23): mint a hosted pay link that extends
 * the contact's live subscription by one period at its CURRENT terms. A plain recurring
 * checkout with `origin='prolong'`: the applier finds the live row at payment time and
 * stacks onto it, the method is locked to the sub's, and there are no redirects. A crypto
 * sub while WhitePay is off is refused up front (503) — the link could only fail.
 */
const prolong = (input: ProlongRequest, request: FastifyRequest) =>
  Effect.gen(function* () {
    yield* serviceActor(request);
    yield* assertIdempotencyKey(request);
    const sql = yield* SqlClient.SqlClient;
    const sub = yield* resolveProlongable(
      makePaymentRepo(sql).findActiveRecurringByExternalUser,
      input.externalUserId,
    );
    if (
      sub.method === PaymentMethod.Crypto &&
      !request.server.appConfig.whitepay.enabled
    ) {
      return yield* Effect.fail(
        new CryptoPaymentUnavailable({ reason: 'whitepay disabled' }),
      );
    }
    const nowMillis = yield* Clock.currentTimeMillis;
    const expiresAt = new Date(
      nowMillis + request.server.appConfig.wayforpay.sessionTtlSeconds * 1000,
    );
    return yield* insertOrReplay(
      makeCheckoutRepo(sql),
      {
        ...prolongSession(
          sub,
          `chk_${randomUUID()}`,
          expiresAt,
          idempotencyKeyOf(request),
        ),
        // Cycles come from MANUAL_RENEWAL_CYCLE_OPTIONS (OPERATOR decision 2026-10-29), same knob as the manual prompt and the pay-now link; a card sub gets one cycle (2026-12-16).
        options: cycleOptions(
          renewalCycles(
            sub.method,
            request.server.appConfig.scheduler.manualRenewalCycleOptions,
          ),
        ),
      },
      request.server.appConfig.checkoutBaseUrl,
    );
  });

/**
 * The caller's "no payment happened" close of a card-check session (§14.1 manager action),
 * with the shared service token. Safe by shape: it only ever closes a card-check session
 * that is still open, so the token cannot cancel a full-price checkout or undo a verify
 * that already activated. 200 when closed now or already Closed; 409 once Completed (the
 * verify activated); 422 for a session that is not a card check; 404 when unknown.
 */
const closeSession = (_input: unknown, request: FastifyRequest) =>
  Effect.gen(function* () {
    yield* serviceActor(request);
    const sql = yield* SqlClient.SqlClient;
    const id = readId(request);
    const repo = makeCheckoutRepo(sql);
    const found = yield* repo.findById(id);
    if (Option.isNone(found)) {
      return yield* Effect.fail(new NotFound({ resource: 'checkout session' }));
    }
    if (found.value.firstCharge !== 'card_check') {
      return yield* Effect.fail(
        new UnprocessableEntity({ reason: 'not a card-check session' }),
      );
    }
    if (yield* closeOpenCardCheck(sql)(id, 'superseded')) {
      return { status: 'closed' as const, closedReason: 'superseded' as const };
    }
    return yield* alreadySettled(repo, id);
  });

/** A close that lost to whatever settled the session first: 200 when that was a close
 * (with its reason), 409 when the verify activated it. */
const alreadySettled = (repo: CheckoutRepo, id: string) =>
  Effect.flatMap(repo.findById(id), (current) => {
    const settled = Option.getOrNull(current);
    return settled?.status === CheckoutSessionStatus.Closed &&
      settled.closedReason != null
      ? Effect.succeed({
          status: 'closed' as const,
          closedReason: settled.closedReason,
        })
      : Effect.fail(new Conflict({ field: 'checkout session (completed)' }));
  });

/** The caller's close of a card-check session. */
const closeRoute = (fastify: FastifyInstance): void => {
  route(fastify, {
    method: 'POST',
    path: '/api/checkout-sessions/:id/close',
    input: Schema.Unknown,
    output: CheckoutSessionClosed,
    handler: closeSession,
  });
};

export default function checkout(fastify: FastifyInstance): void {
  route(fastify, {
    method: 'POST',
    path: '/api/checkout-sessions',
    input: CreateCheckoutSession,
    output: SessionCreated,
    status: 201,
    handler: createSession,
  });

  route(fastify, {
    method: 'POST',
    path: '/api/payment/card-change',
    input: CardChangeRequest,
    output: SessionCreated,
    status: 201,
    handler: cardChange,
  });

  route(fastify, {
    method: 'POST',
    path: '/api/payment/prolong',
    input: ProlongRequest,
    output: SessionCreated,
    status: 201,
    handler: prolong,
  });

  route(fastify, {
    method: 'POST',
    path: '/api/payment/method-change',
    input: MethodChangeRequest,
    output: MethodChangeResult,
    handler: methodChange,
  });

  // Public JSON read (AC-9): BFF-proxied; no externalUserId in response.
  route(fastify, {
    method: 'GET',
    path: '/api/checkout-sessions/:id',
    input: Schema.Unknown,
    output: CheckoutSessionPublic,
    handler: getSession,
  });

  closeRoute(fastify);

  route(fastify, {
    method: 'POST',
    path: '/api/checkout-sessions/:id/pay',
    input: SelectMethod,
    output: PayInstruction,
    handler: pay,
  });

  route(fastify, {
    method: 'POST',
    path: '/api/providers/:provider/callback',
    input: Schema.Unknown,
    output: Schema.Unknown,
    handler: callback,
  });
}
