import {
  RECEIPT_GRACE_SECONDS,
  RECEIPT_SWEEP_INTERVAL_SECONDS,
  runReceiptSweep,
} from '@/modules/billing/receipt-sweep.js';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { SqlClient } from '@effect/sql';
import type { SqlError } from '@effect/sql';
import {
  type CheckoutSession,
  type Payment,
  PaymentMethod,
  SinkKind,
} from '@billing-service/shared';
import { Effect, Option } from 'effect';

import type { AppConfig } from '@/config.js';
import {
  defaultRetryConfig,
  deliveryRetryConfig,
} from '@/infra/queue/policy.js';
import { Queue } from '@/infra/queue/service.js';
import {
  TaskRegistry,
  type TaskRegistryService,
} from '@/infra/task-registry.js';
import { DELIVER_EVENT } from '@/modules/outbox/contracts.js';
import { Outbox, type OutboxService } from '@/modules/outbox/domain.js';
import {
  PAYMENT_EVENT_RECEIVED,
  PAYMENT_REBIND,
} from '@/modules/charge/contracts.js';
import {
  ChargePipeline,
  type ChargePipelineService,
} from '@/modules/charge/domain.js';
import {
  NO_PAY_NOW,
  type PayNowLink,
  sinkCancelled,
} from '@/modules/billing/events.js';
import {
  ForeignManualCheckout,
  ledgerClaimAdvance,
  runScheduler,
} from '@/modules/billing/scheduler.js';
import {
  CARD_CHECK_REFUND,
  cardCheckRefundHandler,
  cardCheckRefundRetryConfig,
  runCardCheckRefundSweep,
} from '@/modules/checkout/card-check-refund.js';
import {
  CARD_CHECK_STALL_INTERVAL_SECONDS,
  type CardCheckStallDeps,
  runCardCheckStallSweep,
} from '@/modules/checkout/card-check-stall.js';
import {
  PAY_NOW_UNPAID_INTERVAL_SECONDS,
  runPayNowUnpaidSweep,
} from '@/modules/checkout/pay-now-unpaid.js';
import { makeContactsRepo } from '@/modules/contacts/data-access.js';
import { runContactsSync } from '@/modules/contacts/sync.js';
import { makeSinksRepo } from '@/modules/sinks/data-access.js';
import {
  getContactProfile,
  getContactTags,
  type SendPulseClient,
} from '@/modules/sinks/sendpulse.js';
import { makeRateLimiter } from '@/infra/rate-limiter.js';
import {
  type CheckoutRepo,
  findRecentProlongClaim,
  makeCheckoutRepo,
} from '@/modules/checkout/data-access.js';
import {
  checkoutPath,
  cycleOptions,
  manualRenewalSession,
  offeredCycles,
  prolongSession,
  renewalCycles,
} from '@/modules/checkout/domain.js';
import { EXTERNAL_USER_ID_CHANGE } from '@/modules/identity/contracts.js';
import { externalUserIdChangedNotify } from '@/modules/identity/domain.js';
import {
  cancelNotify,
  deferNotify,
  lapseNotify,
  methodChangeNotify,
  reactivateNotify,
} from '@/modules/payment/cancel.js';
import {
  PAYMENT_CANCEL,
  PAYMENT_DEFER,
  PAYMENT_LAPSE,
  PAYMENT_METHOD_CHANGE,
  PAYMENT_REACTIVATE,
} from '@/modules/payment/contracts.js';
import {
  makePaymentRepo,
  type PaymentRepo,
} from '@/modules/payment/data-access.js';
import { enqueue } from '@/infra/queue/store.js';
import { WayForPay } from '@/modules/wayforpay/client.js';
import { makePollerStateRepo } from '@/modules/wayforpay/poller-state.js';
import { runPoller } from '@/modules/wayforpay/poller.js';

/**
 * Worker boot, factored out of the entrypoint so it can run in EITHER process:
 * its own OS process (`worker.ts`, foreground) or inside the HTTP server
 * (`main.ts`, forked) when `WORKER_ENABLED=true`. It registers the queue handlers,
 * forks the long-lived sources (poller, scheduler — each still gated by its own
 * flag), then runs the durable queue dispatch loop. Kept free of top-level side
 * effects so importing it never starts anything.
 */

type Ingest = ChargePipelineService['ingest'];

const registerHandlers = (
  registry: TaskRegistryService,
  outbox: OutboxService,
  pipeline: ChargePipelineService,
  sql: SqlClient.SqlClient,
) =>
  Effect.gen(function* () {
    yield* registry.register(PAYMENT_EVENT_RECEIVED, (payload) =>
      pipeline.handleFromPayload(payload),
    );
    yield* registry.register(PAYMENT_REBIND, (payload) =>
      pipeline.rebindFromPayload(payload),
    );
    yield* registry.register(DELIVER_EVENT, (payload) =>
      outbox.deliverFromPayload(payload),
    );
    yield* registry.register(PAYMENT_CANCEL, cancelNotify(outbox.publish));
    yield* registry.register(
      PAYMENT_REACTIVATE,
      reactivateNotify(outbox.publish),
    );
    yield* registry.register(PAYMENT_DEFER, deferNotify(outbox.publish));
    yield* registry.register(
      PAYMENT_METHOD_CHANGE,
      methodChangeNotify(outbox.publish),
    );
    yield* registry.register(
      PAYMENT_LAPSE,
      lapseNotify(makePaymentRepo(sql), outbox.publish),
    );
    yield* registry.register(
      EXTERNAL_USER_ID_CHANGE,
      externalUserIdChangedNotify(outbox.publish),
    );
    yield* registry.register(
      CARD_CHECK_REFUND,
      cardCheckRefundHandler({
        sql,
        client: yield* WayForPay,
        publish: outbox.publish,
      }),
    );
  });

/** Fork the WayForPay migration poller (docs/15) if enabled. */
const startPoller = (config: AppConfig, ingest: Ingest) =>
  Effect.gen(function* () {
    if (!config.wayforpay.pollerEnabled) {
      return;
    }
    const client = yield* WayForPay;
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.forkDaemon(
      runPoller(
        { client, ingest, state: makePollerStateRepo(sql) },
        {
          account: config.wayforpay.merchantAccount,
          pollIntervalSeconds: config.wayforpay.pollIntervalSeconds,
          windowOverlapSeconds: config.wayforpay.windowOverlapSeconds,
          maxWindowSeconds: config.wayforpay.maxWindowSeconds,
        },
      ),
    );
    yield* Effect.logInfo('w4p migration poller started');
  });

/** Whether the session under a `manual:{subId}:{anchorMs}` key is this sub's own manual
 * renewal: the key embeds the sub's id, and the row renews no other sub for no other
 * purpose (NULL on both is a pre-deploy row the 0021 backfill did not label). */
const ownsManualKey = (session: CheckoutSession, sub: Payment): boolean =>
  session.idempotencyKey?.split(':')[1] === sub.id &&
  (session.renewalOf === null || session.renewalOf === sub.id) &&
  (session.origin === null || session.origin === 'manual_renewal');

/**
 * Mint (or reuse) OUR internal checkout session for a token-less (crypto) renewal prompt
 * (docs/28) and return its link + live window. ONE session per renewal cycle — keyed on the
 * cycle anchor (firstFailureAt, stable across the ladder), so the day-1/3/5 re-prompts reuse
 * the SAME link instead of minting a new independently-payable one each tick.
 */
export const manualCheckoutMinter =
  (sql: SqlClient.SqlClient, config: AppConfig) => (sub: Payment, now: Date) =>
    Effect.gen(function* () {
      const repo = makeCheckoutRepo(sql);
      const anchor = sub.firstFailureAt ?? now;
      const idempotencyKey = `manual:${sub.id}:${anchor.getTime().toString()}`;
      const windowExpiresAt = new Date(
        anchor.getTime() + config.scheduler.manualPaymentWindowSeconds * 1000,
      );
      const baseUrl = config.checkoutBaseUrl;
      const id = `chk_${randomUUID()}`;
      const cycles = config.scheduler.manualRenewalCycleOptions;
      const inserted = yield* repo.insert({
        ...manualRenewalSession(sub, id, windowExpiresAt, idempotencyKey),
        options: cycleOptions(cycles),
      });
      if (inserted) {
        return {
          checkoutUrl: checkoutPath(baseUrl, id),
          windowExpiresAt,
          cycleOptions: cycles,
        };
      }
      // A prior prompt this cycle already minted it — reuse that session/link. Ownership
      // is the key itself (it embeds this sub's id), not the contact: a docs/31 remap
      // renames only open sessions, and a pre-deploy session the 0021 backfill skipped has
      // no origin, so neither may stall the ladder. A row under the key that names another
      // sub or another purpose was planted through the shared key column: never send it.
      const existing = yield* repo.findByIdempotencyKey(idempotencyKey);
      if (Option.isNone(existing) || !ownsManualKey(existing.value, sub)) {
        yield* Effect.logError(
          'SETTLEMENT_ANOMALY manual checkout: idempotency key held by a foreign session',
        ).pipe(
          Effect.annotateLogs({
            paymentId: sub.id,
            idempotencyKey,
            sessionId: Option.isSome(existing) ? existing.value.id : null,
          }),
        );
        return yield* Effect.fail(
          new ForeignManualCheckout({ paymentId: sub.id, idempotencyKey }),
        );
      }
      // What that session offers, which a config change since it was minted does not move.
      return {
        checkoutUrl: checkoutPath(baseUrl, existing.value.id),
        windowExpiresAt: existing.value.expiresAt,
        cycleOptions: offeredCycles(existing.value),
      };
    });

/** Whether the session under a `paynow:{subId}:{dueMs}` key is this sub's own pay-now link:
 * a prolong session renewing this very sub. Anything else was planted through the shared
 * key column and must never be sent. */
const ownsPayNowKey = (session: CheckoutSession, sub: Payment): boolean =>
  session.origin === 'prolong' && session.renewalOf === sub.id;

/**
 * Mint (or reuse) the pay-now link an `upcoming_charge` notice carries: a prolong session
 * at the sub's own terms, method locked. One link per (sub, due date): the key embeds the
 * due date, so every notice for that due date reuses the same link and a moved due date
 * gets a new one. The link is live until the due date; once it lapses, `/pay` re-mints it
 * at the sub's current terms with its cycle choices kept. A crypto sub gets no link while
 * WhitePay is off, because the rail cannot take a payment.
 */
export const payNowMinter =
  (repo: CheckoutRepo, config: AppConfig) =>
  (sub: Payment): Effect.Effect<PayNowLink, SqlError.SqlError> =>
    Effect.gen(function* () {
      if (sub.method === PaymentMethod.Crypto && !config.whitepay.enabled) {
        return NO_PAY_NOW;
      }
      const idempotencyKey = `paynow:${sub.id}:${sub.nextPaymentDate.getTime().toString()}`;
      const id = `chk_${randomUUID()}`;
      const cycles = renewalCycles(
        sub.method,
        config.scheduler.manualRenewalCycleOptions,
      );
      const inserted = yield* repo.insert({
        ...prolongSession(sub, id, sub.nextPaymentDate, idempotencyKey),
        options: cycleOptions(cycles),
      });
      if (inserted) {
        return {
          checkoutUrl: checkoutPath(config.checkoutBaseUrl, id),
          cycleOptions: cycles,
        };
      }
      const existing = yield* repo.findByIdempotencyKey(idempotencyKey);
      if (Option.isNone(existing) || !ownsPayNowKey(existing.value, sub)) {
        yield* Effect.logError(
          'pay-now checkout: idempotency key held by a foreign session',
        ).pipe(
          Effect.annotateLogs({
            paymentId: sub.id,
            idempotencyKey,
            sessionId: Option.isSome(existing) ? existing.value.id : null,
          }),
        );
        return NO_PAY_NOW;
      }
      // A card link minted before the card rule (2026-12-16) may still store 1/3/6:
      // advertise only what this sub's method may pay.
      return {
        checkoutUrl: checkoutPath(config.checkoutBaseUrl, existing.value.id),
        cycleOptions: renewalCycles(sub.method, offeredCycles(existing.value)),
      };
    });

/**
 * Build the scheduler's pre-charge "cancelled upstream?" check from the SendPulse
 * sink (docs/23). Reads the sink token once at boot; if the sink is disabled or
 * tokenless the check is OFF (always false → charges proceed as before). Fail-open:
 * any SendPulse error resolves to false and is logged, so an outage never stalls
 * renewals — a genuinely-cancelled contact is caught on a later tick.
 */
const makeUpstreamCancelledCheck = (
  sql: SqlClient.SqlClient,
  config: AppConfig,
) =>
  Effect.gen(function* () {
    const sink = yield* makeSinksRepo(sql).getWithSecret(SinkKind.SendPulse);
    const token =
      Option.isSome(sink) && sink.value.enabled ? sink.value.auth.token : '';
    if (token.length === 0) {
      yield* Effect.logWarning(
        'scheduler: SendPulse sink disabled or tokenless — upstream-cancel check OFF',
      );
      return (): Effect.Effect<boolean> => Effect.succeed(false);
    }
    const rateLimiter = yield* makeRateLimiter(
      config.sinks.sendpulse.rateLimitRps,
    );
    const client: SendPulseClient = {
      token,
      apiUrl: config.sinks.sendpulse.apiUrl,
      fetch: (url, init) => globalThis.fetch(url, init),
      rateLimiter,
    };
    const cancelTags = config.sinks.sendpulse.cancelTags;
    return (sub: Payment): Effect.Effect<boolean> =>
      getContactTags(client, sub.externalUserId).pipe(
        Effect.map((tags) => tags.some((tag) => cancelTags.includes(tag))),
        Effect.catchAll((error) =>
          Effect.logError(
            'scheduler: SendPulse tag check failed — charging anyway (fail-open)',
          ).pipe(
            Effect.annotateLogs({
              paymentId: sub.id,
              externalUserId: sub.externalUserId,
              reason: error.reason,
            }),
            Effect.as(false),
          ),
        ),
      );
  });

/**
 * The scheduler's `lapse` dep. Keyed on the due date it lapses AND the cancellation it
 * lapses, never the tick's clock: the row keeps coming back from `findDue` until
 * `markCancelledLapsed` commits, so a time-based key would enqueue one message per tick.
 * The due date makes a lapse made stale by a defer a no-op while the real one at the moved
 * date gets its own key; the cancellation stamp gives a fresh cancel after a mid-flight
 * reactivation its own key in the same period. A null `cancelRequestedAt` cannot reach
 * here: the scheduler only lapses cancel-pending rows. Dying is deliberate — an epoch
 * fallback would make the key constant per due date again and silently restore the very
 * bug this fixes, so a loud defect beats a quiet regression.
 */
export const lapseEnqueuer =
  (sql: SqlClient.SqlClient) =>
  (
    sub: Pick<
      Payment,
      'id' | 'externalUserId' | 'nextPaymentDate' | 'cancelRequestedAt'
    >,
  ) => {
    if (sub.cancelRequestedAt === null) {
      return Effect.die(
        `lapse requested for ${sub.id} with no cancelRequestedAt`,
      );
    }
    const cancelRequestedAt = sub.cancelRequestedAt.toISOString();
    const dueAt = sub.nextPaymentDate.getTime();
    return enqueue(sql)({
      messageType: PAYMENT_LAPSE,
      idemKey: `lapse:${sub.id}:${dueAt.toString()}:${cancelRequestedAt}`,
      payload: {
        paymentId: sub.id,
        externalUserId: sub.externalUserId,
        dueAt,
        cancelRequestedAt,
      },
    }).pipe(Effect.asVoid);
  };

/**
 * The scheduler's `cancelUpstream` dep: the contact cancelled upstream, so flip to
 * cancelled + record payment_cancelled (unmapped to a flow → no echo back to a user who
 * already cancelled). One transaction, like the lapse: a publish failure rolls the cancel
 * back, so the terminal event can never be lost after the flip commits.
 */
const upstreamCanceller =
  (subs: PaymentRepo, publish: OutboxService['publish']) =>
  (sub: Payment, now: Date) =>
    subs.transaction(
      subs.cancelUpstream(sub.id, now).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (cancelRequestedAt) =>
              publish(
                sinkCancelled(
                  sub,
                  'sendpulse_cancelled',
                  now,
                  cancelRequestedAt,
                ),
              ),
          }),
        ),
      ),
    );

/** Fork the recurring-charge scheduler (FR-004) if enabled. */
const startScheduler = (
  config: AppConfig,
  ingest: Ingest,
  publish: OutboxService['publish'],
) =>
  Effect.gen(function* () {
    if (!config.scheduler.enabled) {
      return;
    }
    const client = yield* WayForPay;
    const sql = yield* SqlClient.SqlClient;
    const subs = makePaymentRepo(sql);
    // Pre-charge safety net: don't charge a contact who cancelled upstream (SendPulse).
    const upstreamCancelled = yield* makeUpstreamCancelledCheck(sql, config);
    yield* Effect.forkDaemon(
      runScheduler(
        {
          subs,
          client,
          ingest,
          publish,
          lapse: lapseEnqueuer(sql),
          upstreamCancelled,
          cancelUpstream: upstreamCanceller(subs, publish),
          // Token-less (crypto) renewal prompt (docs/28): mint/reuse our internal checkout.
          createManualCheckout: manualCheckoutMinter(sql, config),
          claimAdvance: ledgerClaimAdvance(sql),
          mintPayNow: payNowMinter(makeCheckoutRepo(sql), config),
          recentProlongClaim: (sub, since) =>
            findRecentProlongClaim(sql)(sub.id, since),
        },
        {
          intervalSeconds: config.scheduler.intervalSeconds,
          batchSize: config.scheduler.batchSize,
          upcomingChargeNoticeDays: config.scheduler.upcomingChargeNoticeDays,
          payNowClaimGraceSeconds: config.scheduler.payNowClaimGraceSeconds,
        },
      ),
    );
    yield* Effect.logInfo('recurring scheduler started');
  });

/** Fork the contacts-cache sync (migration 0019) if enabled and the SendPulse sink
 * has a token — keeps each payment contact's name searchable for the operator. */
const startContactsSync = (config: AppConfig) =>
  Effect.gen(function* () {
    if (!config.contactsSync.enabled) {
      return;
    }
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* makeSinksRepo(sql).getWithSecret(SinkKind.SendPulse);
    const token =
      Option.isSome(sink) && sink.value.enabled ? sink.value.auth.token : '';
    if (token.length === 0) {
      yield* Effect.logWarning(
        'contacts sync: SendPulse sink disabled or tokenless — sync OFF',
      );
      return;
    }
    const rateLimiter = yield* makeRateLimiter(
      config.sinks.sendpulse.rateLimitRps,
    );
    const client: SendPulseClient = {
      token,
      apiUrl: config.sinks.sendpulse.apiUrl,
      fetch: (url, init) => globalThis.fetch(url, init),
      rateLimiter,
    };
    yield* Effect.forkDaemon(
      runContactsSync(
        {
          contacts: makeContactsRepo(sql),
          fetchProfile: (id) => getContactProfile(client, id),
        },
        {
          intervalSeconds: config.contactsSync.intervalSeconds,
          ttlSeconds: config.contactsSync.ttlSeconds,
          batchSize: config.contactsSync.batchSize,
        },
      ),
    );
    yield* Effect.logInfo('contacts sync started');
  });

/** The sweeps that ask WayForPay about open sessions no callback resolved. */
const startStatusSweeps = (
  sql: SqlClient.SqlClient,
  publish: CardCheckStallDeps['publish'],
) =>
  Effect.gen(function* () {
    const client = yield* WayForPay;
    // A card check WayForPay never answers (a 3-D Secure code that never came) is
    // reported as declined here, so the payer is offered the fallback.
    yield* Effect.forkDaemon(
      runCardCheckStallSweep(
        { sql, client, publish },
        CARD_CHECK_STALL_INTERVAL_SECONDS,
      ),
    );
    // A lapsed pay-now session WayForPay refused (or never saw) is closed `unpaid` here,
    // so the caller offers a new attempt instead of a manager.
    yield* Effect.forkDaemon(
      runPayNowUnpaidSweep({ sql, client }, PAY_NOW_UNPAID_INTERVAL_SECONDS),
    );
  });

/**
 * Register handlers, start the gated sources, then run the queue dispatch loop.
 * The returned effect never completes (the loop runs forever): the standalone
 * worker awaits it; the server forks it.
 */
export const bootWorker = (config: AppConfig) =>
  Effect.gen(function* () {
    const workerId = `${hostname()}:${process.pid.toString()}`;
    yield* Effect.logInfo('worker started').pipe(
      Effect.annotateLogs('workerId', workerId),
    );
    const registry = yield* TaskRegistry;
    const outbox = yield* Outbox;
    const pipeline = yield* ChargePipeline;
    const sql = yield* SqlClient.SqlClient;
    yield* registerHandlers(registry, outbox, pipeline, sql);
    yield* startPoller(config, pipeline.ingest);
    yield* startScheduler(config, pipeline.ingest, outbox.publish);
    yield* startContactsSync(config);
    // A credited scheduled order whose receipt never settled is re-driven here.
    yield* Effect.forkDaemon(
      runReceiptSweep(sql, {
        intervalSeconds: RECEIPT_SWEEP_INTERVAL_SECONDS,
        graceSeconds: RECEIPT_GRACE_SECONDS,
      }),
    );
    // A refund still owed whose task dead-lettered is re-driven here.
    yield* Effect.forkDaemon(
      runCardCheckRefundSweep(sql, RECEIPT_SWEEP_INTERVAL_SECONDS),
    );
    yield* startStatusSweeps(sql, outbox.publish);
    const queue = yield* Queue;
    return yield* queue.run({
      workerId,
      pollIntervalMillis: config.queue.pollIntervalMillis,
      batchSize: config.queue.batchSize,
      visibilityTimeoutMillis: config.queue.visibilityTimeoutMillis,
      retry: { ...defaultRetryConfig, maxAttempts: config.queue.maxAttempts },
      retryByType: {
        [DELIVER_EVENT]: deliveryRetryConfig,
        [CARD_CHECK_REFUND]: cardCheckRefundRetryConfig,
      },
    });
  });
