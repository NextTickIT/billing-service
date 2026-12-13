import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { SqlClient } from '@effect/sql';
import { CheckoutSessionKind } from '@billing-service/shared';
import { Effect, Logger, Option } from 'effect';

import { enqueue } from '@/infra/queue/store.js';
import {
  ledgerClaimAdvance,
  scheduleTick,
  type SchedulerDeps,
} from '@/modules/billing/scheduler.js';
import { PAYMENT_REBIND } from '@/modules/charge/contracts.js';
import { makeChargeRepo } from '@/modules/charge/data-access.js';
import { ChargePipeline } from '@/modules/charge/domain.js';
import {
  asPayload,
  type Check,
  drain,
  type EffectScenario,
  expectRows,
  onDate,
  registerHandlers,
  settlementHandler,
  withWorker,
  type WorkerContext,
} from '@/modules/charge/test/e2e-harness.js';
import { makeCheckoutRepo } from '@/modules/checkout/data-access.js';
import { Outbox } from '@/modules/outbox/domain.js';
import { makePaymentRepo } from '@/modules/payment/data-access.js';
import { advanceLocked, isLive } from '@/modules/payment/domain.js';
import { normalizeCallback } from '@/modules/wayforpay/callback.js';
import { makePollerStateRepo } from '@/modules/wayforpay/poller-state.js';
import { pollTick } from '@/modules/wayforpay/poller.js';
import { lapseEnqueuer } from '@/worker-boot.js';

/**
 * Refunds through the real queue and database (docs/34): a WayForPay refund of a settled
 * order becomes one `payment_refunded`, whichever copies of it arrive, and a refund is
 * never bound as a payment. The `refund dates:` scenarios prove on Postgres what a refund
 * takes back (docs/35): the extension each order recorded (`payment_extensions`), the
 * locked target read (`ChargeRepo.lockRefundTarget`), the revert UPDATEs and the
 * `periodRefunded` fact a later payment reads. Run with `npm run test:e2e` (Docker).
 */

const BUYER = '64b7f0c2a1d3e4f5a6b7c8d9';

const seedSession = (
  id: string,
  externalUserId: string,
  startsAt: Date | null = null,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* makeCheckoutRepo(sql).insert({
      id,
      externalUserId,
      amount: 30000,
      currency: 0,
      period: 'P1M',
      kind: CheckoutSessionKind.Checkout,
      recurring: true,
      paymentId: null,
      successUrl: null,
      failureUrl: null,
      promo: null,
      renewal: null,
      origin: null,
      renewalOf: null,
      startsAt,
      payableUntil: null,
      lockMethod: false,
      options: null,
      idempotencyKey: null,
      email: '',
      metadata: null,
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    });
  });

const approved = (orderReference: string) =>
  normalizeCallback({
    orderReference,
    amount: '300',
    currency: 'UAH',
    transactionStatus: 'Approved',
    recToken: 'tok_refund',
    createdDate: '1788000000',
  });

const refunded = (orderReference: string, amount = '300') =>
  normalizeCallback({
    orderReference,
    amount,
    currency: 'UAH',
    transactionStatus: 'Refunded',
    reason: 'Refunded by merchant',
    createdDate: '1788600000',
  });

const ingestAll = (charges: readonly ReturnType<typeof normalizeCallback>[]) =>
  Effect.gen(function* () {
    const pipeline = yield* ChargePipeline;
    yield* Effect.forEach(charges, (c) => pipeline.ingest(c), {
      discard: true,
    });
    yield* drain;
  });

const approveThenRefund = (orderReference: string) =>
  Effect.gen(function* () {
    yield* registerHandlers;
    yield* seedSession(orderReference, BUYER);
    yield* ingestAll([approved(orderReference)]);
    yield* ingestAll([refunded(orderReference)]);
  });

const countOf = (name: string) =>
  `SELECT count(*) FROM domain_events WHERE name = '${name}'`;

const oneRefundOf = (orderReference: string): readonly Check[] => [
  [countOf('payment_refunded'), '1', 'one payment_refunded for the order'],
  [
    `SELECT id || ' ' || "externalUserId" || ' ' || ("aggregateId" = (SELECT id::text FROM payments WHERE "externalUserId" = '${BUYER}')) FROM domain_events WHERE name = 'payment_refunded'`,
    `evt_refund:${orderReference} ${BUYER} true`,
    'filed under the order, the buyer and the payment the success created',
  ],
  [
    `SELECT payload->>'originalEventId' || ' ' || (payload->>'amount') || ' ' || (payload->>'orderReference') FROM domain_events WHERE name = 'payment_refunded'`,
    `evt_w4pcb:${orderReference}|Approved:succeeded 30000 ${orderReference}`,
    'names the reversed success event, the refunded amount and the order',
  ],
];

const reportOf = (counts: Partial<Record<string, number>>) => ({
  selected: 0,
  unresolved: 0,
  skipped: 0,
  emitted: 0,
  duplicate: 0,
  failed: 0,
  ...counts,
});

/** Three refunds quarantined before their originals settled (the pre-docs/34 state):
 * one of a buyer's order, one of a smoke-test order, one of an order billing never saw. */
const quarantinedBeforeOriginals = Effect.gen(function* () {
  yield* registerHandlers;
  yield* ingestAll([
    refunded('chk_backfill'),
    refunded('chk_smoke'),
    refunded('chk_unknown'),
  ]);
  yield* seedSession('chk_backfill', BUYER);
  yield* seedSession('chk_smoke', 'smoke-1784463928');
  yield* ingestAll([approved('chk_backfill'), approved('chk_smoke')]);
});

const BACKEND_DIR = fileURLToPath(new URL('../../../../', import.meta.url));
const COMMAND = 'charges:reprocess-refunded';

/** Run the operator command as production does: the worker entrypoint with the command
 * argument, its own process, against the scenario database (`setAppEnv` put it in env). */
const runCommand = () => {
  const result = spawnSync('npx', ['tsx', 'src/worker.ts', COMMAND], {
    cwd: BACKEND_DIR,
    env: process.env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  const line = result.stdout
    .split('\n')
    .find((l) => l.startsWith(`${COMMAND} {`));
  assert.equal(result.status, 0, `${COMMAND} exits 0: ${result.stderr}`);
  assert.ok(line, `${COMMAND} prints its counters`);
  return {
    line,
    report: JSON.parse(line.slice(COMMAND.length + 1)) as unknown,
  };
};

/**
 * A bind queued while the refund sat in quarantine, dispatched only after the refund was
 * attributed: the worker still refuses it. The route refuses such a bind today; this is
 * the message enqueued before that guard, or before the refund was resolved.
 */
const staleBindAfterResolution = Effect.gen(function* () {
  yield* registerHandlers;
  yield* ingestAll([refunded('chk_stale')]);
  const sql = yield* SqlClient.SqlClient;
  const [record] = yield* makeChargeRepo(sql).listOpenQuarantine();
  assert.ok(record, 'the refund is in the quarantine queue');
  yield* enqueue(sql)({
    messageType: PAYMENT_REBIND,
    idemKey: `rebind:${record.quarantineId}`,
    payload: {
      incomingEventId: record.incomingEventId,
      quarantineId: record.quarantineId,
      externalUserId: BUYER,
      subscriptionId: null,
      period: 'P1M',
      method: 0,
    },
  });
  // The original settles and the refund is attributed while the bind waits in the queue.
  yield* seedSession('chk_stale', BUYER);
  yield* (yield* settlementHandler())(asPayload(approved('chk_stale')));
  const report = yield* (yield* ChargePipeline).reprocessRefunded();
  assert.deepEqual(report, reportOf({ selected: 1, emitted: 1 }));
  yield* drain;
});

/** A refund whose quarantine cannot be resolved: a trigger fails the resolve, which
 * runs after `payment_refunded` was published inside the same transaction. */
const FAIL_RESOLVE = `
  CREATE FUNCTION fail_resolve() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'injected: resolve fails'; END $$;
  CREATE TRIGGER fail_resolve BEFORE UPDATE ON quarantine_records
    FOR EACH ROW WHEN (NEW.status = 'resolved') EXECUTE FUNCTION fail_resolve();
`;

/** Run `effect` with every log message it (and the fibers it forks) writes collected. */
const capturingLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const messages: string[] = [];
  const capture = Logger.make(({ message }) => {
    messages.push(
      (Array.isArray(message) ? message : [message]).map(String).join(' '),
    );
  });
  return {
    messages,
    effect: effect.pipe(Effect.provide(Logger.add(capture))),
  };
};

const reprocess = Effect.flatMap(ChargePipeline, (p) => p.reprocessRefunded());

const pollRefund = (orderReference: string, createdDate = '1788600000') =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* pollTick(
      {
        client: {
          transactionList: () =>
            Effect.succeed([
              {
                transactionType: 'REFUND',
                orderReference,
                createdDate,
                amount: '300',
                currency: 'UAH',
                transactionStatus: 'Refunded',
              },
            ]),
        },
        ingest: (yield* ChargePipeline).ingest,
        state: makePollerStateRepo(sql),
      },
      {
        account: 'acc',
        pollIntervalSeconds: 120,
        windowOverlapSeconds: 900,
        maxWindowSeconds: 21600,
      },
    );
    yield* drain;
  });

/** WayForPay's `createdDate` (unix seconds) of a UTC midnight. */
const epoch = (isoDay: string) =>
  String(Date.parse(`${isoDay}T00:00:00Z`) / 1000);

/** A checkout of the buyer paid on `isoDay` (P1M, its own session), its period starting
 * no earlier than `startsAt` (the legacy paid-until a WFP migration link carries). */
const paidOn = (
  orderReference: string,
  isoDay: string,
  startsAt: Date | null = null,
) =>
  Effect.gen(function* () {
    yield* seedSession(orderReference, BUYER, startsAt);
    yield* ingestAll([
      normalizeCallback({
        orderReference,
        amount: '300',
        currency: 'UAH',
        transactionStatus: 'Approved',
        recToken: 'tok_refund',
        createdDate: epoch(isoDay),
      }),
    ]);
  });

/** The order refunded by callback on `isoDay`. */
const refundedOn = (orderReference: string, isoDay: string) =>
  ingestAll([
    normalizeCallback({
      orderReference,
      amount: '300',
      currency: 'UAH',
      transactionStatus: 'Refunded',
      reason: 'Refunded by merchant',
      createdDate: epoch(isoDay),
    }),
  ]);

/** The buyer's payments, oldest first: status, start and end days, refunded flag. */
const BUYER_ROWS = `SELECT string_agg(status || ' ' || to_char("currentPeriodStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD') || '..' || to_char("currentPeriodEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' next ' || to_char("nextPaymentDate" AT TIME ZONE 'UTC', 'YYYY-MM-DD') || CASE WHEN "periodRefunded" THEN ' refunded' ELSE '' END, ' | ' ORDER BY "createdAt", id) FROM payments WHERE "externalUserId" = '${BUYER}'`;

/** Which order's extension bought each payment's current end ('none' when none did). */
const CURRENT_ORDER = `SELECT string_agg(coalesce(x."orderRef", 'none'), ' | ' ORDER BY p."createdAt", p.id) FROM payments p LEFT JOIN payment_extensions x ON x.id = p."currentExtensionId" WHERE p."externalUserId" = '${BUYER}'`;

/** What `payment_refunded` for `orderReference` reports: the payment's end (UTC day) and
 * whether a cancel is pending, as the refund left it; `none` when it reports neither. */
const REFUND_REPORTED = (orderReference: string) =>
  `SELECT coalesce(left(payload->>'periodEnd', 10), 'none') || ' ' || coalesce(payload->>'cancelled', 'none') FROM domain_events WHERE id = 'evt_refund:${orderReference}'`;

const SET_STATUS = (status: number) =>
  `UPDATE payments SET status = ${String(status)} WHERE "externalUserId" = '${BUYER}'`;

/** The buyer's payments, oldest first: whether a cancel is pending and since when. */
const BUYER_CANCELS = `SELECT string_agg(coalesce(to_char("cancelRequestedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'none'), ' | ' ORDER BY "createdAt", id) FROM payments WHERE "externalUserId" = '${BUYER}'`;

/** The refund callback's time: after the tick started the charge, before its approval. */
const MID_CHARGE_REFUND = '2026-12-07T00:05:00Z';
/** When the provider approved the charge. */
const APPROVAL = '2026-12-07T00:10:00Z';

/** A scheduler tick that must not charge anyone on `isoDay`, then the worker's pass. */
const tickWithoutCharging = (isoDay: string) =>
  tickCharging(new Date(`${isoDay}T00:00:00Z`), {
    charge: () => Effect.die('a refund-cancelled row was charged'),
  });

/** A scheduler tick at `clock` charging with `client`, then the worker's pass. */
const tickCharging = (clock: Date, client: SchedulerDeps['client']) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* scheduleTick(
      {
        subs: makePaymentRepo(sql),
        client,
        ingest: (yield* ChargePipeline).ingest,
        publish: (yield* Outbox).publish,
        lapse: lapseEnqueuer(sql),
        upstreamCancelled: () => Effect.succeed(false),
        cancelUpstream: () => Effect.die('no upstream cancel expected'),
        claimAdvance: ledgerClaimAdvance(sql),
        mintPayNow: () => Effect.die('unused'),
        recentProlongClaim: () => Effect.succeed(Option.none()),
        createManualCheckout: () => Effect.die('no manual checkout expected'),
      },
      {
        intervalSeconds: 60,
        batchSize: 10,
        upcomingChargeNoticeDays: [],
        payNowClaimGraceSeconds: 3600,
      },
    ).pipe(onDate(clock));
    yield* drain;
  });

const ACTIVE = '0';
const RENEWAL_FAILED = 2;
const PAST_DUE = 1;
const CANCELLED = '3';

const refundDateScenarios: readonly EffectScenario[] = [
  {
    // A payer cancelled with time left (the row is Cancelled, its end 20 Dec still ahead),
    // paid again on 2 Dec — a fresh row resuming from 20 Dec — and was refunded on 3 Dec.
    // The fresh row goes back to 20 Dec, cancelled from the refund, as the CRM restores
    // the contact's previous end.
    name: 'refund dates: a refunded payment that resumed a cancelled one goes back to that end, cancelled',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await query(
          `UPDATE payments SET status = ${CANCELLED}, "cancelRequestedAt" = '2026-12-01T00:00:00Z' WHERE "externalUserId" = '${BUYER}'`,
        );
        await run(paidOn('chk_b', '2026-12-02'));

        await run(refundedOn('chk_b', '2026-12-03'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-20..2026-12-20 next 2026-12-20 | ${ACTIVE} 2026-12-20..2026-12-20 next 2026-12-20`,
            'the fresh row is back at the resumed end',
          ],
          [
            BUYER_CANCELS,
            '2026-12-01 | 2026-12-03',
            'and cancelled from the refund',
          ],
        ]);
      }),
  },
  {
    // A refund means a cancel (OPERATOR 2026-12-11): an early renewal refunded with days
    // left keeps access to the restored end, is never charged there, lapses instead, and
    // a checkout before that end + 14 d resumes from it.
    name: 'refund dates: a refunded early renewal is cancelled, lapses uncharged at the restored end, and a checkout resumes it',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await run(paidOn('chk_b', '2026-12-15'));

        await run(refundedOn('chk_b', '2026-12-17'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2026-12-20 next 2026-12-20`,
            'back to the end before the renewal: access until then',
          ],
          [BUYER_CANCELS, '2026-12-17', 'cancelled from the refund moment'],
        ]);

        await run(tickWithoutCharging('2026-12-20'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-20..2026-12-20 next 2026-12-20`,
            'the restored date lapses it, with no charge',
          ],
          [
            `SELECT count(*) FROM charges WHERE status = 'succeeded'`,
            '2',
            'no charge beyond the two checkouts',
          ],
        ]);

        await run(paidOn('chk_c', '2026-12-25'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-20..2026-12-20 next 2026-12-20 | ${ACTIVE} 2026-12-20..2027-01-20 next 2027-01-20`,
            'the checkout before quarantine resumes from the restored end, active',
          ],
        ]);
      }),
  },
  {
    // A (to 20 Dec) then B stacked on 15 Dec (to 20 Jan). Refunding A, an order B stacked
    // on, changes nothing; refunding B then restores 20 Dec. C, paid on 18 Dec, stacks
    // back to 20 Jan — the very end B had, which a date comparison took for B's refunded
    // period — so a checkout after its renewal failed still resumes from 20 Jan.
    name: 'refund dates: only the current extension is taken back, and a same-end renewal is paid time',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await run(paidOn('chk_b', '2026-12-15'));

        await run(refundedOn('chk_a', '2026-12-16'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2027-01-20 next 2027-01-20`,
            'a refund of an order a newer one stacked on moves nothing',
          ],
        ]);

        await run(refundedOn('chk_b', '2026-12-17'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2026-12-20 next 2026-12-20`,
            'the refund of the current extension restores the end before it',
          ],
          [CURRENT_ORDER, 'chk_a', 'the earlier extension is current again'],
          [
            BUYER_CANCELS,
            '2026-12-17',
            'the refund cancels it from the refund moment',
          ],
        ]);

        await run(paidOn('chk_c', '2026-12-18'));
        await expectRows(query, [
          [BUYER_CANCELS, 'none', 'paying again withdraws the cancel'],
        ]);
        await query(SET_STATUS(RENEWAL_FAILED));
        await run(paidOn('chk_d', '2027-01-25'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${String(RENEWAL_FAILED)} 2026-11-20..2027-01-20 next 2027-01-20 | ${ACTIVE} 2027-01-20..2027-02-20 next 2027-02-20`,
            'the same-end renewal is paid: the late checkout resumes from its end',
          ],
          [
            CURRENT_ORDER,
            'chk_c | chk_d',
            'each end names the order that bought it',
          ],
        ]);
      }),
  },
  {
    name: 'refund dates: a copy of a refund that arrives after a newer payment takes nothing back',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await run(paidOn('chk_b', '2026-12-15'));
        await run(refundedOn('chk_b', '2026-12-17'));
        await run(paidOn('chk_c', '2026-12-18'));

        await run(pollRefund('chk_b', epoch('2026-12-17')));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2027-01-20 next 2027-01-20`,
            'the newer payment keeps its time',
          ],
          [countOf('payment_refunded'), '1', 'one refund reported'],
        ]);
      }),
  },
  {
    name: 'refund dates: a purchase refunded whole lapses at the refund, and a repurchase does not resume it',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));

        await run(refundedOn('chk_a', '2026-11-25'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-20..2026-11-25 next 2026-11-25 refunded`,
            'nothing paid remains: cancelled from the refund, the period refunded',
          ],
          [
            REFUND_REPORTED('chk_a'),
            '2026-11-25 true',
            'the refund reports the end at the refund and the cancel',
          ],
        ]);

        await run(paidOn('chk_b', '2026-11-27'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-20..2026-11-25 next 2026-11-25 refunded | ${ACTIVE} 2026-11-27..2026-12-27 next 2026-12-27`,
            'the repurchase counts from its own payment',
          ],
        ]);
      }),
  },
  {
    // B-B1 and the legacy chain (Codex r4): a refund of a pre-extension order cancels the
    // payment; a payment credited onto that refunded time records no end before it, so
    // its own refund lapses the payment instead of giving the refunded time back.
    name: 'refund dates: a refund of an order from before extensions cancels the payment, and a later refunded payment never gives its time back',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await query(
          `UPDATE payments SET "currentExtensionId" = NULL; DELETE FROM payment_extensions`,
        );

        await run(refundedOn('chk_a', '2026-11-25'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2026-12-20 next 2026-12-20 refunded`,
            'the dates stay as before extensions; the period is marked refunded',
          ],
          [BUYER_CANCELS, '2026-11-25', 'cancelled from the refund'],
        ]);

        await run(paidOn('chk_b', '2026-11-27'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-27..2026-12-27 next 2026-12-27`,
            'paid onto refunded time: counted from the payment, the cancel withdrawn',
          ],
          [BUYER_CANCELS, 'none', 'paying again withdraws the cancel'],
        ]);

        await run(refundedOn('chk_b', '2026-11-28'));
        await expectRows(query, [
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-27..2026-11-28 next 2026-11-28 refunded`,
            'nothing paid remains: lapsed at the refund, the refunded 20 Dec never returns',
          ],
        ]);
      }),
  },
  {
    // Codex r4 billing 4: a refund takes back exactly its extension; days an operator
    // deferred after it stay (P 20 Dec, renewal to 17 Jan, +3 → 20 Jan, refund → 23 Dec).
    name: 'refund dates: a refund after a deferral keeps the deferred days on top of the end before it',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await run(paidOn('chk_b', '2026-11-22'));
        await query(
          `UPDATE payments SET "currentPeriodEnd" = "currentPeriodEnd" + interval '3 days', "nextPaymentDate" = "currentPeriodEnd" + interval '3 days' WHERE "externalUserId" = '${BUYER}'`,
        );

        await run(refundedOn('chk_b', '2026-11-25'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2026-12-23 next 2026-12-23`,
            'the end before chk_b (20 Dec) plus the 3 deferred days',
          ],
          [BUYER_CANCELS, '2026-11-25', 'cancelled from the refund'],
          [CURRENT_ORDER, 'chk_a', "chk_a's extension is current again"],
          [
            REFUND_REPORTED('chk_b'),
            '2026-12-23 true',
            'the refund reports the restored end and the cancel',
          ],
        ]);
      }),
  },
  {
    // Rule 3 (lead decision, Track B r1): deferred days survive a refund even when nothing
    // paid preceded the order. The first payment (to 20 Dec) gets +3 days, then is
    // refunded on 25 Nov: the 3 days run from the refund, to 28 Nov, cancelled.
    name: 'refund dates: a refunded first payment keeps the deferred days from the refund moment, cancelled',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-20'));
        await query(
          `UPDATE payments SET "currentPeriodEnd" = "currentPeriodEnd" + interval '3 days', "nextPaymentDate" = "currentPeriodEnd" + interval '3 days' WHERE "externalUserId" = '${BUYER}'`,
        );

        await run(refundedOn('chk_a', '2026-11-25'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-11-20..2026-11-28 next 2026-11-28`,
            'the refund moment plus the 3 deferred days, access until then',
          ],
          [BUYER_CANCELS, '2026-11-25', 'cancelled from the refund'],
          [
            REFUND_REPORTED('chk_a'),
            '2026-11-28 true',
            'the refund reports that end and the cancel',
          ],
        ]);
      }),
  },
  {
    // M2 (lead decision, Track B r1): a WFP-migration pay-now resumed the old billing row
    // (P = 7 Dec) and started at the later legacy paid-until (25 Dec). Its refund restores
    // max(P, startsAt) = 25 Dec, cancelled: the legacy time was paid, never cut.
    name: 'refund dates: a refunded migration pay-now that resumed an old end goes back to the later legacy paid-until',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-07'));
        await query(SET_STATUS(RENEWAL_FAILED));
        await run(
          paidOn('chk_b', '2026-12-17', new Date('2026-12-25T00:00:00Z')),
        );

        await run(refundedOn('chk_b', '2026-12-18'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${String(RENEWAL_FAILED)} 2026-11-07..2026-12-07 next 2026-12-07 | ${ACTIVE} 2026-12-25..2026-12-25 next 2026-12-25`,
            'the fresh row is back at the legacy paid-until, not the old 7 Dec',
          ],
          [
            REFUND_REPORTED('chk_b'),
            '2026-12-25 true',
            'the refund reports the legacy paid-until and the cancel',
          ],
        ]);
      }),
  },
  {
    // The same with no billing row to resume: the period started at the future legacy
    // paid-until, so its refund restores that date.
    name: 'refund dates: a refunded migration pay-now with no earlier payment goes back to the legacy paid-until',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(
          paidOn('chk_a', '2026-12-17', new Date('2026-12-25T00:00:00Z')),
        );

        await run(refundedOn('chk_a', '2026-12-18'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-12-25..2026-12-25 next 2026-12-25`,
            'back at the legacy paid-until',
          ],
          [
            REFUND_REPORTED('chk_a'),
            '2026-12-25 true',
            'the refund reports the legacy paid-until and the cancel',
          ],
        ]);
      }),
  },
  {
    // Lead decision 4 (Track B r1): a pre-0031 order's refund of a payment that long
    // expired reports no end and no cancel, so the CRM changes nothing. The period is
    // still marked refunded, as for a live one.
    name: 'refund dates: a refund of an order from before extensions on an expired payment reports nothing',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-09-20'));
        await query(
          `UPDATE payments SET "currentExtensionId" = NULL; DELETE FROM payment_extensions`,
        );
        await query(SET_STATUS(RENEWAL_FAILED));

        await run(refundedOn('chk_a', '2026-11-25'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${String(RENEWAL_FAILED)} 2026-09-20..2026-10-20 next 2026-10-20 refunded`,
            'the dates stay; the period is marked refunded',
          ],
          [
            REFUND_REPORTED('chk_a'),
            'none none',
            'no end and no cancel reported',
          ],
        ]);
      }),
  },
  {
    // Track B r2 B2 (lead): the scheduler charges the payment `chk_a` bought; while the
    // provider answers, the client is refunded (a real refund callback) and buys again
    // (`chk_b`, its own checkout). The approval comes after both, so the success is
    // stamped with it and lands after the refund in every consumer's order; it extends
    // the new payment.
    name: 'refund dates: a scheduled charge approved after a refund and a new purchase is stamped at its approval and extends the new payment',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-07'));
        const clock = new Date('2026-12-07T00:00:00Z');

        // The client's charge runs inside the tick: it borrows the worker's services.
        await run(
          Effect.flatMap(Effect.context<WorkerContext>(), (services) =>
            tickCharging(clock, {
              charge: () =>
                ingestAll([
                  normalizeCallback({
                    orderReference: 'chk_a',
                    amount: '300',
                    currency: 'UAH',
                    transactionStatus: 'Refunded',
                    reason: 'Refunded by merchant',
                    createdDate: String(Date.parse(MID_CHARGE_REFUND) / 1000),
                  }),
                ]).pipe(
                  Effect.andThen(paidOn('chk_b', '2026-12-07')),
                  Effect.andThen(
                    Effect.sync(() => {
                      clock.setTime(Date.parse(APPROVAL));
                    }),
                  ),
                  Effect.as({
                    transactionStatus: 'Approved' as const,
                    createdDate: '1700000000',
                  }),
                  Effect.provide(services),
                  Effect.orDie,
                ),
            }),
          ),
        );

        await expectRows(query, [
          [
            `SELECT to_char("occurredAt" AT TIME ZONE 'UTC', 'HH24:MI') FROM domain_events WHERE name = 'recurring_payment_succeeded' AND "externalUserId" = '${BUYER}'`,
            '00:10',
            'the success is stamped at the approval',
          ],
          [
            `SELECT (SELECT "occurredAt" FROM domain_events WHERE id = 'evt_refund:chk_a') < (SELECT "occurredAt" FROM domain_events WHERE name = 'recurring_payment_succeeded' AND "externalUserId" = '${BUYER}')`,
            't',
            'the refund comes before the success',
          ],
          [
            BUYER_ROWS,
            `${CANCELLED} 2026-11-07..2026-12-07 next 2026-12-07 refunded | ${ACTIVE} 2026-12-07..2027-02-07 next 2027-02-07`,
            'the refunded payment stays closed; the new one is extended by the charge',
          ],
          [
            `SELECT "aggregateId" = (SELECT id::text FROM payments WHERE "externalUserId" = '${BUYER}' AND status = 0) FROM domain_events WHERE name = 'recurring_payment_succeeded' AND "externalUserId" = '${BUYER}'`,
            't',
            'the success is filed under the new payment',
          ],
        ]);
      }),
  },
  {
    // Lead decision 4 (Track B r2, every refund kind): the refund of the order that bought
    // the end of a payment that long expired keeps its dates and reports nothing, so the
    // CRM changes nothing. The period is still marked refunded.
    name: 'refund dates: a refund of the current extension of an expired payment keeps its dates and reports nothing',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-09-20'));
        await query(SET_STATUS(RENEWAL_FAILED));

        await run(refundedOn('chk_a', '2026-11-25'));

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${String(RENEWAL_FAILED)} 2026-09-20..2026-10-20 next 2026-10-20 refunded`,
            'the dates stay; the period is marked refunded',
          ],
          [
            REFUND_REPORTED('chk_a'),
            'none none',
            'no end and no cancel reported',
          ],
        ]);
      }),
  },
  {
    // Track B r2 (lead): a refund that lapses a payment mid retry ladder stops billing's
    // own retries; it reports no failure (the CRM reads the stopped cycle from the
    // refund's cancel).
    name: 'refund dates: a refund that lapses a payment in its retry ladder stops the retries and reports no failure',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-07'));
        await query(
          `UPDATE payments SET status = ${String(PAST_DUE)}, "firstFailureAt" = '2026-12-07', "retryAttempt" = 1, "nextPaymentDate" = '2026-12-09' WHERE "externalUserId" = '${BUYER}'`,
        );

        await run(refundedOn('chk_a', '2026-12-08'));
        await run(tickWithoutCharging('2026-12-09'));

        await expectRows(query, [
          [
            `SELECT status || ' ' || ("firstFailureAt" IS NULL) || ' ' || "retryAttempt" FROM payments WHERE "externalUserId" = '${BUYER}'`,
            `${CANCELLED} true 0`,
            'closed, with no retry left',
          ],
          [
            `SELECT count(*) FROM domain_events WHERE "externalUserId" = '${BUYER}' AND name IN ('renewal_failed', 'payment_failed', 'payment_manual_required')`,
            '0',
            'no failure reported',
          ],
        ]);
      }),
  },
  {
    // B1: P = 7 Dec; the renewal credited on 21 Dec, when quarantine starts, counts from
    // the charge. The one credited the day before stacks onto P.
    name: 'refund dates: a renewal credited once quarantine has begun counts from the charge',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(registerHandlers);
        await run(paidOn('chk_a', '2026-11-07'));
        await query(SET_STATUS(PAST_DUE));
        const id = (
          await query(
            `SELECT id FROM payments WHERE "externalUserId" = '${BUYER}'`,
          )
        ).trim();

        await run(
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            advanceLocked(makePaymentRepo(sql), 'ord_renew')(
              id,
              'P28D',
              new Date('2026-12-21T00:00:00Z'),
              isLive,
            ),
          ),
        );

        await expectRows(query, [
          [
            BUYER_ROWS,
            `${ACTIVE} 2026-12-21..2027-01-18 next 2027-01-18`,
            'from the charge, not from 7 Dec',
          ],
          [
            `SELECT x."orderRef" || ' ' || to_char(x."endBefore" AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' ' || (p."currentExtensionId" = x.id) FROM payment_extensions x JOIN payments p ON p.id = x."paymentId" WHERE x."orderRef" = 'ord_renew'`,
            'ord_renew 2026-12-07 true',
            'the renewal is recorded with the end it moved from, and is current',
          ],
        ]);
      }),
  },
];

export const refundScenarios: readonly EffectScenario[] = [
  ...refundDateScenarios,
  {
    name: 'refund: Approved then Refunded callbacks emit one event of each name',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(approveThenRefund('chk_r1'));

        await expectRows(query, [
          [countOf('initial_payment_succeeded'), '1', 'one success'],
          [countOf('unknown_payment_quarantined'), '0', 'nothing quarantined'],
          ...oneRefundOf('chk_r1'),
          [
            `SELECT string_agg(status || ':' || "matchResult", ',' ORDER BY status) FROM charges`,
            'refunded:matched,succeeded:matched',
            'both charges stored and closed',
          ],
        ]);
      }),
  },
  {
    name: "refund: the poller's copy of a refunded callback adds no second event",
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(approveThenRefund('chk_r2'));

        await run(pollRefund('chk_r2'));

        await expectRows(query, [
          [
            `SELECT count(*) FROM charges WHERE status = 'refunded' AND "matchResult" = 'matched'`,
            '2',
            'callback and poller copies both stored and closed',
          ],
          ...oneRefundOf('chk_r2'),
        ]);
      }),
  },
  {
    // docs/34 D4: one refund per order. The callback key is order + status, so a second
    // refund of the order is dropped at ingest and never reaches the pipeline.
    name: 'refund: a second Refunded callback for the order still leaves one event',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(approveThenRefund('chk_r3'));

        await run(ingestAll([refunded('chk_r3', '100')]));

        await expectRows(query, [
          [
            `SELECT count(*) FROM charges WHERE status = 'refunded'`,
            '1',
            'the second callback stored no charge',
          ],
          ...oneRefundOf('chk_r3'),
        ]);
      }),
  },
  {
    name: 'refund: a bind queued before the refund was attributed is refused when it is dispatched',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        const logs = capturingLogs(staleBindAfterResolution);
        await run(logs.effect);

        assert.ok(
          logs.messages.includes(
            'REBIND_REFUSED the charge is a refund; nothing written',
          ),
          'the worker logged the refusal',
        );
        await expectRows(query, [
          [
            `SELECT status FROM messages WHERE "messageType" = 'payment_rebind'`,
            'success',
            'the stale bind was dispatched and completed, not failed',
          ],
          [
            `SELECT count(*) FROM charge_fixations f JOIN charges c ON c.id = f."incomingEventId" WHERE c.status = 'refunded'`,
            '0',
            'no fixation for the refund',
          ],
          [countOf('recurring_payment_succeeded'), '0', 'no success event'],
          [countOf('payment_refunded'), '1', 'the refund was reported'],
          [
            `SELECT status || ':' || coalesce("boundPaymentId"::text, 'none') FROM quarantine_records`,
            'resolved:none',
            'resolved by the refund, bound to nothing',
          ],
        ]);
      }),
  },
  {
    name: 'refund: charges:reprocess-refunded run twice reports, emits once, and the second run emits nothing',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(quarantinedBeforeOriginals);

        const first = runCommand();
        const second = runCommand();

        console.log(`    first:  ${first.line}`);
        console.log(`    second: ${second.line}`);
        assert.deepEqual(
          first.report,
          reportOf({ selected: 3, emitted: 1, skipped: 1, unresolved: 1 }),
        );
        assert.deepEqual(
          second.report,
          reportOf({ selected: 2, skipped: 1, unresolved: 1 }),
        );
        await expectRows(query, [
          ...oneRefundOf('chk_backfill'),
          [
            `SELECT q.status || ':' || c."matchResult" FROM quarantine_records q JOIN charges c ON c.id = q."incomingEventId" WHERE c."externalRef" = 'chk_backfill'`,
            'resolved:matched',
            'the backfilled refund left the quarantine',
          ],
          [
            `SELECT string_agg(c."externalRef", ',' ORDER BY c."externalRef") FROM quarantine_records q JOIN charges c ON c.id = q."incomingEventId" WHERE q.status = 'open'`,
            'chk_smoke,chk_unknown',
            'the smoke-test and unknown refunds stay quarantined',
          ],
          [
            `SELECT count(*) FROM event_deliveries d JOIN domain_events e ON e.id = d."eventId" WHERE e.name = 'payment_refunded'`,
            '1',
            'the emitted refund fanned out to the sink',
          ],
        ]);
      }),
  },
  {
    name: 'refund: a failure after the publish rolls the whole refund settlement back',
    run: ({ config, query }) =>
      withWorker(config, async (run) => {
        await run(quarantinedBeforeOriginals);
        const deliveriesBefore = (
          await query('SELECT count(*) FROM event_deliveries')
        ).trim();
        await query(FAIL_RESOLVE);

        const report = await run(reprocess);

        assert.deepEqual(
          report,
          reportOf({ selected: 3, failed: 1, skipped: 1, unresolved: 1 }),
        );
        await expectRows(query, [
          [countOf('payment_refunded'), '0', 'no refund event persisted'],
          [
            'SELECT count(*) FROM event_deliveries',
            deliveriesBefore,
            'no delivery fanned out',
          ],
          [
            `SELECT q.status || ':' || c."matchResult" FROM quarantine_records q JOIN charges c ON c.id = q."incomingEventId" WHERE c."externalRef" = 'chk_backfill'`,
            'open:quarantined',
            'the refund is still quarantined',
          ],
        ]);
      }),
  },
];
