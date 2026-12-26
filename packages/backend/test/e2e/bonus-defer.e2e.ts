import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { PaymentStatus } from '@billing-service/shared';

import { loadConfig } from '@/config.js';
import {
  makeGate,
  type OnWorker,
  openGate,
  registerHandlers,
  withWorker,
} from '@/modules/charge/test/e2e-harness.js';

import {
  activate,
  awaitWaiters,
  gatedTick,
  holdLock,
  makeDue,
  reached,
  refusalOf,
} from './card-check-races.e2e.js';
import {
  auditRevisions,
  defer,
  deferredEvents,
  drainWithDefers,
  nextOf,
  operatorCookie,
  operatorDefer,
  seedPayment,
  withCardCheckApp,
} from './card-check.e2e.js';
import type { Scenario } from './http-harness.js';
import { type Http, httpContext, type Json, scalar } from './prolong.e2e.js';

/**
 * HTTP e2e for the bonus defer: `{reason:'bonus', days}` on the shared service token. What
 * it refuses and that a refusal writes nothing, what a grant writes, and that one key is
 * one grant whatever happens between the retries.
 */

const DAY = 24 * 60 * 60 * 1000;
const BONUS_DAYS = 28;

const bonus = (days: number, extra: Json = {}): Json => ({
  reason: 'bonus',
  days,
  ...extra,
});

const inDays = (days: number) => new Date(Date.now() + days * DAY);

/** `nextOf`'s row: both dates at `end`, and the revision. */
const rowAt = (end: Date, revision: number) =>
  [end.getTime(), end.getTime(), revision].join('|');

const plusDays = (from: Date, days: number) =>
  new Date(from.getTime() + days * DAY);

/** What defers wrote beside the payment: saved answers, audit rows, queued notifies. */
const traces = (http: Http) =>
  scalar(
    http,
    `SELECT (SELECT count(*) FROM idempotency_keys WHERE scope = 'payment.defer') || '|' || (SELECT count(*) FROM audit_log WHERE action = 'defer_payment') || '|' || (SELECT count(*) FROM messages WHERE "messageType" = 'payment_defer')`,
  );

// ---------------------------------------------------------------------------------
// refusals
// ---------------------------------------------------------------------------------

interface RefusalRow {
  readonly label: string;
  readonly call: Parameters<typeof defer>[2];
  readonly expected: readonly [number, string | undefined];
  readonly seed?: Partial<Parameters<typeof seedPayment>[0]>;
}

const INVALID = [422, 'invalid_request'] as const;

const shapeRows = (): readonly RefusalRow[] => [
  {
    label: 'no token',
    call: { body: bonus(BONUS_DAYS), secret: null },
    expected: [401, undefined],
  },
  {
    label: 'unknown token',
    call: { body: bonus(BONUS_DAYS), secret: 'nope' },
    expected: [401, undefined],
  },
  {
    label: 'no key',
    call: { body: bonus(BONUS_DAYS), key: null },
    expected: INVALID,
  },
  { label: 'zero days', call: { body: bonus(0) }, expected: INVALID },
  { label: 'over the longest', call: { body: bonus(31) }, expected: INVALID },
  {
    label: 'no days',
    call: { body: { reason: 'bonus' } },
    expected: INVALID,
  },
  {
    label: 'days and deferTo',
    call: { body: bonus(BONUS_DAYS, { deferTo: inDays(12).toISOString() }) },
    expected: INVALID,
  },
  {
    label: 'part of a day',
    call: { body: bonus(1.5) },
    expected: [400, undefined],
  },
];

const stateRows = (): readonly RefusalRow[] => [
  {
    label: 'past due',
    seed: { status: PaymentStatus.PastDue },
    call: { body: bonus(BONUS_DAYS) },
    expected: [422, 'not_active'],
  },
  {
    label: 'cancelled',
    seed: { status: PaymentStatus.Cancelled },
    call: { body: bonus(BONUS_DAYS) },
    expected: [422, 'not_active'],
  },
  {
    label: 'a due full-price renewal',
    seed: { next: inDays(-1), charged: true },
    call: { body: bonus(BONUS_DAYS) },
    expected: [422, 'charge_in_flight'],
  },
  {
    label: 'a due card check',
    seed: { next: inDays(-1), firstCharge: 'card_check' },
    call: { body: bonus(BONUS_DAYS) },
    expected: [422, 'charge_in_flight'],
  },
];

const assertRefused = async (http: Http, row: RefusalRow) => {
  const payment = await seedPayment({
    contact: `sp:bonus-${row.label}`,
    next: inDays(10),
    firstCharge: 'now',
    ...row.seed,
  });
  const before = await nextOf(http, payment.id);

  const refused = await refusalOf(await defer(http, payment.id, row.call));

  assert.deepEqual(refused, row.expected, row.label);
  assert.equal(await nextOf(http, payment.id), before, `${row.label}: the row`);
};

const cancellingAndUnknown = async (http: Http) => {
  const payment = await seedPayment({
    contact: 'sp:bonus-cancelling',
    next: inDays(10),
    firstCharge: 'now',
  });
  await requestCancel(http, payment.id);

  const cancelling = await defer(http, payment.id, { body: bonus(BONUS_DAYS) });
  const unknown = await defer(http, randomUUID(), { body: bonus(BONUS_DAYS) });

  assert.deepEqual(await refusalOf(cancelling), [422, 'cancelling']);
  assert.equal(unknown.status, 404, 'an unknown payment → 404');
};

const requestCancel = (http: Http, id: string) =>
  http.query(
    `UPDATE payments SET "cancelRequestedAt" = now() WHERE id = '${id}'`,
  );

const refusals: Scenario = {
  name: 'bonus defer (HTTP): refuses a bad token, a mixed or out-of-range body, no key, and a payment that is not renewing or is due; a refusal writes nothing',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-refuse');
    for (const row of [...shapeRows(), ...stateRows()]) {
      await assertRefused(http, row);
    }
    await cancellingAndUnknown(http);

    assert.equal(await traces(http), '0|0|0', 'no answer, audit or notify');
  },
};

/** The operator's session never grants a bonus, and the service token never a bare {days}. */
const branches: Scenario = {
  name: 'bonus defer (HTTP): the bonus and operator branches never stand in for each other',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-branch');
    const cookie = await operatorCookie(http);
    const next = inDays(10);
    const payment = await seedPayment({
      contact: 'sp:bonus-branch',
      next,
      firstCharge: 'now',
    });

    const operatorBonus = await operatorDefer(
      http,
      cookie,
      payment.id,
      bonus(BONUS_DAYS),
    );
    const serviceDays = await defer(http, payment.id, {
      body: { days: BONUS_DAYS },
    });

    assert.equal(operatorBonus.status, 401, 'an operator session → 401');
    assert.equal(serviceDays.status, 401, 'the service token on {days} → 401');
    assert.equal(await nextOf(http, payment.id), rowAt(next, 0), 'untouched');
  },
};

// ---------------------------------------------------------------------------------
// a grant and its replays
// ---------------------------------------------------------------------------------

const grantWrites = async (http: Http) => {
  const next = inDays(10);
  const end = plusDays(next, BONUS_DAYS);
  const payment = await seedPayment({
    contact: 'sp:bonus-grant',
    next,
    firstCharge: 'now',
    charged: true,
  });

  const res = await defer(http, payment.id, { body: bonus(BONUS_DAYS) });

  assert.deepEqual(
    [res.status, await res.json()],
    [202, { status: 'deferred', newPeriodEnd: end.toISOString(), revision: 1 }],
    'the answer',
  );
  assert.equal(await nextOf(http, payment.id), rowAt(end, 1), 'both dates');
  assert.equal(
    await scalar(
      http,
      `SELECT actor || '|' || (detail->>'days') || '|' || (detail->>'reason') FROM audit_log WHERE "targetId" = '${payment.id}' AND action = 'defer_payment'`,
    ),
    'service|28|bonus',
    'audited as the service',
  );
  await drainWithDefers();
  assert.deepEqual(
    JSON.parse(
      await scalar(
        http,
        `SELECT payload FROM domain_events WHERE "aggregateId" = '${payment.id}' AND name = 'payment_deferred'`,
      ),
    ),
    {
      newPeriodEnd: end.toISOString(),
      days: BONUS_DAYS,
      reason: 'bonus',
      revision: 1,
    },
    'the worker publishes it with its reason',
  );
};

const longestBonus = async (http: Http) => {
  const next = inDays(10);
  const payment = await seedPayment({
    contact: 'sp:bonus-longest',
    next,
    firstCharge: 'now',
  });

  const res = await defer(http, payment.id, { body: bonus(30) });

  assert.equal(res.status, 202, 'the longest bonus is accepted');
  assert.equal(await nextOf(http, payment.id), rowAt(plusDays(next, 30), 1));
};

const grant: Scenario = {
  name: 'bonus defer (HTTP): a grant moves both dates, is audited as the service, and is published with reason bonus',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-grant');
    await grantWrites(http);
    await longestBonus(http);
  },
};

/** The answer is lost, the payment is cancelled, and the same key comes back. */
const replayAfterCancel = async (http: Http) => {
  const next = inDays(10);
  const payment = await seedPayment({
    contact: 'sp:bonus-lost',
    next,
    firstCharge: 'now',
  });
  const call = { body: bonus(BONUS_DAYS), key: 'bonus-lost' };
  const first = await (await defer(http, payment.id, call)).json();
  await requestCancel(http, payment.id);

  const again = await defer(http, payment.id, call);

  assert.deepEqual([again.status, await again.json()], [202, first]);
  assert.equal(
    await nextOf(http, payment.id),
    rowAt(plusDays(next, BONUS_DAYS), 1),
    'the days were added once',
  );
  await drainWithDefers();
  assert.equal(await deferredEvents(http, payment.id), '1:bonus', 'one event');
  return { call, first };
};

/** The CRM picks another of the contact's payments on the retry: still one grant. */
const replayOnAnotherPayment = async (
  http: Http,
  { call, first }: Awaited<ReturnType<typeof replayAfterCancel>>,
) => {
  const next = inDays(20);
  const other = await seedPayment({
    contact: 'sp:bonus-other',
    next,
    firstCharge: 'now',
  });

  const res = await defer(http, other.id, call);

  assert.deepEqual([res.status, await res.json()], [202, first]);
  assert.equal(await nextOf(http, other.id), rowAt(next, 0), 'untouched');
};

const refusedKeyRetries = async (http: Http) => {
  const payment = await seedPayment({
    contact: 'sp:bonus-retry',
    next: inDays(-1),
    firstCharge: 'now',
  });
  const call = { body: bonus(BONUS_DAYS), key: 'bonus-retry' };
  const refused = await refusalOf(await defer(http, payment.id, call));
  const renewed = inDays(27);
  await http.query(
    `UPDATE payments SET "currentPeriodEnd" = '${renewed.toISOString()}', "nextPaymentDate" = '${renewed.toISOString()}' WHERE id = '${payment.id}'`,
  );

  const retried = await defer(http, payment.id, call);

  assert.deepEqual(refused, [422, 'charge_in_flight'], 'due: refused');
  assert.equal(retried.status, 202, 'the same key works once renewed');
  assert.equal(
    await nextOf(http, payment.id),
    rowAt(plusDays(renewed, BONUS_DAYS), 1),
  );
};

const replays: Scenario = {
  name: 'bonus defer (HTTP): a committed key replays after a cancel and on another payment; a refused key can be retried',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-replay');
    const lost = await replayAfterCancel(http);
    await replayOnAnotherPayment(http, lost);
    await refusedKeyRetries(http);
  },
};

// ---------------------------------------------------------------------------------
// two bonuses, and a bonus against another writer
// ---------------------------------------------------------------------------------

const concurrentCalls = async (http: Http, keys: readonly [string, string]) => {
  const next = inDays(10);
  const payment = await seedPayment({
    contact: `sp:bonus-${keys.join('-')}`,
    next,
    firstCharge: 'now',
  });
  const answers = await Promise.all(
    keys.map((key) =>
      defer(http, payment.id, { body: bonus(BONUS_DAYS), key }),
    ),
  );
  assert.deepEqual(
    answers.map((a) => a.status),
    [202, 202],
    'both answered',
  );
  await drainWithDefers();
  return { id: payment.id, next };
};

const twoBonuses: Scenario = {
  name: 'bonus defer (HTTP): two keys at once on one payment add both; one key sent twice at once adds one',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-two');

    const two = await concurrentCalls(http, ['friend-a', 'friend-b']);
    const same = await concurrentCalls(http, ['friend-c', 'friend-c']);

    assert.equal(
      await nextOf(http, two.id),
      rowAt(plusDays(two.next, 2 * BONUS_DAYS), 2),
      'two keys: both bonuses',
    );
    assert.equal(await deferredEvents(http, two.id), '1:bonus,2:bonus');
    assert.equal(await auditRevisions(http, two.id), '1:bonus,2:bonus');
    assert.equal(
      await nextOf(http, same.id),
      rowAt(plusDays(same.next, BONUS_DAYS), 1),
      'one key: one bonus',
    );
    assert.equal(await deferredEvents(http, same.id), '1:bonus');
  },
};

/** A refund moves the end back, so the next bonus lands on an end already announced. */
const reusedEnd: Scenario = {
  name: 'bonus defer (HTTP): a second bonus reaching the same end as the first, after the end moved back, is still published',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-reused');
    const next = inDays(10);
    const payment = await seedPayment({
      contact: 'sp:bonus-reused',
      next,
      firstCharge: 'now',
    });
    await defer(http, payment.id, { body: bonus(BONUS_DAYS) });
    await http.query(
      `UPDATE payments SET "currentPeriodEnd" = '${next.toISOString()}', "nextPaymentDate" = '${next.toISOString()}' WHERE id = '${payment.id}'`,
    );

    await defer(http, payment.id, { body: bonus(BONUS_DAYS) });

    await drainWithDefers();
    assert.equal(
      await nextOf(http, payment.id),
      rowAt(plusDays(next, BONUS_DAYS), 2),
    );
    assert.equal(await deferredEvents(http, payment.id), '1:bonus,2:bonus');
  },
};

/** A cancel commits while the bonus waits for the row: the bonus decides on the new row. */
const cancelWhileWaiting = async (http: Http, run: OnWorker) => {
  const next = inDays(10);
  const payment = await seedPayment({
    contact: 'sp:bonus-wait',
    next,
    firstCharge: 'now',
  });
  const gate = await run(makeGate);
  const holder = holdLock(
    run,
    gate,
    (sql) =>
      sql`UPDATE payments SET "cancelRequestedAt" = now() WHERE id = ${payment.id}`,
  );
  await reached(run, gate);
  const waiting = defer(http, payment.id, { body: bonus(BONUS_DAYS) });
  await run(awaitWaiters(1));

  await run(openGate(gate));

  await holder;
  assert.deepEqual(await refusalOf(await waiting), [422, 'cancelling']);
  assert.equal(await nextOf(http, payment.id), rowAt(next, 0), 'untouched');
};

/** The scheduler's CHARGE is out: refused. Approved: the days go onto the new period. */
const schedulerInFlight = async (http: Http, run: OnWorker) => {
  const { payment } = await activate(http, run, 'sp:bonus-flight');
  const call = { body: bonus(BONUS_DAYS), key: 'bonus-flight' };
  const gate = await run(makeGate);
  await makeDue(http, payment.id);
  const ticking = run(gatedTick({ charge: gate }));
  await reached(run, gate);

  const inFlight = await refusalOf(await defer(http, payment.id, call));
  await run(openGate(gate));
  await ticking;
  const renewedEnd = Number((await nextOf(http, payment.id)).split('|')[0]);
  const after = await defer(http, payment.id, call);

  assert.deepEqual(inFlight, [422, 'charge_in_flight'], 'mid-CHARGE');
  assert.ok(renewedEnd > Date.now(), 'the charge was credited');
  assert.equal(after.status, 202, 'the same key once credited');
  assert.equal(
    await nextOf(http, payment.id),
    rowAt(plusDays(new Date(renewedEnd), BONUS_DAYS), 1),
  );
};

const races: Scenario = {
  name: 'bonus defer races: a cancel committed while it waits for the row refuses it; a scheduler CHARGE in flight refuses it until credited',
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, 'bonus-races');
    await withCardCheckApp(http, (on) =>
      withWorker(loadConfig(), async (run) => {
        await run(registerHandlers);
        await cancelWhileWaiting(on, run);
        await schedulerInFlight(on, run);
      }),
    );
  },
};

export const bonusDeferScenarios: readonly Scenario[] = [
  refusals,
  branches,
  grant,
  replays,
  twoBonuses,
  reusedEnd,
  races,
];
