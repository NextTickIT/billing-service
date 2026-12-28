import assert from 'node:assert/strict';

import {
  CheckoutSessionStatus,
  PAYMENT_METHOD_CHANGE,
  PaymentMethod,
  PaymentStatus,
} from '@billing-service/shared';

import { Effect } from 'effect';

import { TaskRegistry } from '@/infra/task-registry.js';
import { drain, type OnWorker } from '@/modules/charge/test/e2e-harness.js';

import { Outbox } from '@/modules/outbox/domain.js';
import { methodChangeNotify } from '@/modules/payment/cancel.js';

import { bearer } from './card-check.e2e.js';
import {
  chargeCallback,
  eventNames,
  pollerRow,
  refundState,
  refundTasks,
  w4pEndpoint,
  withChargeRefund,
} from './card-check-charge.e2e.js';
import { postJson, type Scenario } from './http-harness.js';
import {
  type Http,
  httpContext,
  type Json,
  pay,
  publicRead,
  scalar,
  seedSubs,
} from './prolong.e2e.js';

/**
 * HTTP e2e for the card change of an up-to-date subscription (docs/36): the new card is
 * proved by a 1 USD charge that billing refunds, the subscription's dates and money ledger
 * never move, and a declined card leaves the same link payable.
 */

const END = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
const VERIFY_CHARGE = 100;
const ARREARS = 30000;
const DECLINED = { transactionStatus: 'Declined', reasonCode: '1101' };

type Endpoint = Awaited<ReturnType<typeof w4pEndpoint>>;

/** One app + worker on a local WayForPay that refunds, with one seeded card sub. */
const scenario = (
  name: string,
  contact: string,
  status: PaymentStatus,
  body: (http: Http, run: OnWorker, endpoint: Endpoint) => Promise<void>,
): Scenario => ({
  name,
  run: async ({ baseUrl, query }) => {
    const http = await httpContext(baseUrl, query, contact.replace(':', '-'));
    const endpoint = await w4pEndpoint(() => 'refunded');
    await seedSubs([{ externalUserId: contact, end: END, status }]);
    try {
      await withChargeRefund(http, endpoint, (on, run) =>
        body(on, run, endpoint),
      );
    } finally {
      endpoint.server.close();
    }
  },
});

const changeLink = async (
  http: Http,
  contact: string,
  path = 'method-change',
): Promise<string> => {
  const res = await postJson(
    `${http.baseUrl}/api/payment/${path}`,
    { externalUserId: contact },
    bearer(http.secret),
  );
  assert.ok(res.ok, `${path} ${contact} → ${String(res.status)}`);
  return String(((await res.json()) as Json)['sessionId']);
};

const subOf = (http: Http, contact: string) =>
  scalar(
    http,
    `SELECT method || '|' || coalesce("recurringTokenRef", 'null') || '|' || status FROM payments WHERE "externalUserId" = '${contact}'`,
  );

const datesOf = (http: Http, contact: string) =>
  scalar(
    http,
    `SELECT "currentPeriodStart" || '|' || "currentPeriodEnd" || '|' || "nextPaymentDate" FROM payments WHERE "externalUserId" = '${contact}'`,
  );

const quarantined = (http: Http, ref: string) =>
  scalar(
    http,
    `SELECT count(*) FROM quarantine_records q JOIN charges c ON c.id = q."incomingEventId" WHERE c."externalRef" = '${ref}'`,
  );

const fixations = (http: Http, contact: string) =>
  scalar(
    http,
    `SELECT count(*) FROM charge_fixations WHERE "externalUserId" = '${contact}'`,
  );

const CARD_SUB = (token: string) =>
  `${String(PaymentMethod.Card)}|${token}|${String(PaymentStatus.Active)}`;
const CRYPTO_SUB = `${String(PaymentMethod.Crypto)}|null|${String(PaymentStatus.Active)}`;

/** The journal copy of an approved verify charge, as the poller sees it: no token. */
const approvedRow = (ref: string) => ({
  transactionType: 'PURCHASE',
  orderReference: ref,
  createdDate: '1795000000',
  amount: '1',
  currency: 'USD',
  transactionStatus: 'Approved',
});

const CHANGED = 'sp:chg-ok';

/** A declined card, then another card on the same link: the same order, handed out again. */
const declineThenRetry = async (http: Http, run: OnWorker, id: string) => {
  const first = await pay(http, id, PaymentMethod.Card);
  await chargeCallback(http, id, { ...DECLINED, recToken: '' });
  await run(drain);
  const second = await pay(http, id, PaymentMethod.Card);

  assert.equal(first.status, 200, 'first card');
  assert.equal(second.status, 200, 'the link still pays after a decline');
  const fields = second.body['fields'] as Json;
  assert.deepEqual(
    [fields['orderReference'], fields['amount'], fields['currency']],
    [id, 1, 'USD'],
    'the same 1 USD order',
  );
  assert.equal(
    await subOf(http, CHANGED),
    CARD_SUB('tok_old'),
    'a decline leaves the old card in place',
  );
};

/** The approved charge and its refund, each seen by the callback and by the poller. */
const settleEveryCopy = async (http: Http, run: OnWorker, id: string) => {
  await chargeCallback(http, id, { recToken: 'tok_new' });
  await pollerRow(run, approvedRow(id));
  await run(drain);
  await chargeCallback(http, id, { transactionStatus: 'Refunded' });
  await pollerRow(run, {
    ...approvedRow(id),
    transactionType: 'REFUND',
    createdDate: '1795000100',
    transactionStatus: 'Refunded',
  });
  await run(drain);
};

const assertNoMoneyTrace = async (http: Http, id: string) => {
  assert.equal(
    await eventNames(http, CHANGED),
    'card_change_failed,card_change_succeeded',
    'no payment and no refund of one is reported',
  );
  assert.equal(await fixations(http, CHANGED), '0', 'no payment recorded');
  assert.equal(await quarantined(http, id), '0', 'nothing quarantined');
};

const assertRefundedOnce = async (
  http: Http,
  endpoint: Endpoint,
  id: string,
) => {
  assert.equal(await refundTasks(http, id), '1', 'one refund task');
  assert.deepEqual(
    endpoint.refunds(id).map((b) => [b['amount'], b['currency']]),
    [[1, 'USD']],
    'one REFUND of the 1 USD',
  );
  assert.equal(await refundState(http, id), 'refunded|true');
};

const changedAndRefunded = scenario(
  'card change: a declined card leaves the link payable, the next one is attached, its 1 USD is refunded once, and neither the dates nor the money ledger move',
  CHANGED,
  PaymentStatus.Active,
  async (http, run, endpoint) => {
    const dates = await datesOf(http, CHANGED);
    const id = await changeLink(http, CHANGED);
    const read = await publicRead(http, id);
    assert.deepEqual(
      [read['amount'], read['currency'], read['cardCheckChargeAmount']],
      [VERIFY_CHARGE, 1, VERIFY_CHARGE],
      'the page can say what is charged and refunded',
    );

    await declineThenRetry(http, run, id);
    await settleEveryCopy(http, run, id);
    const reused = await pay(http, id, PaymentMethod.Card);

    assert.equal(await subOf(http, CHANGED), CARD_SUB('tok_new'));
    assert.equal(await datesOf(http, CHANGED), dates, 'dates unchanged');
    await assertNoMoneyTrace(http, id);
    await assertRefundedOnce(http, endpoint, id);
    assert.equal(reused.status, 409, 'a used link cannot pay again');
  },
);

const POLLED = 'sp:chg-polled';

const pollerFirst = scenario(
  'card change: the poller copy landing before the callback refunds the charge, reports nothing, and the callback still attaches the card',
  POLLED,
  PaymentStatus.Active,
  async (http, run, endpoint) => {
    const id = await changeLink(http, POLLED);
    await pay(http, id, PaymentMethod.Card);

    await pollerRow(run, approvedRow(id));
    await run(drain);
    assert.equal(await eventNames(http, POLLED), '', 'nothing reported yet');
    assert.equal(await subOf(http, POLLED), CARD_SUB('tok_old'));
    await chargeCallback(http, id, { recToken: 'tok_new' });
    await run(drain);

    assert.equal(await subOf(http, POLLED), CARD_SUB('tok_new'));
    assert.equal(await eventNames(http, POLLED), 'card_change_succeeded');
    assert.equal(endpoint.refunds(id).length, 1, 'refunded once');
  },
);

/** The page flip's own message, which the shared worker does not handle. */
const registerMethodChange = Effect.gen(function* () {
  const registry = yield* TaskRegistry;
  yield* registry.register(
    PAYMENT_METHOD_CHANGE,
    methodChangeNotify((yield* Outbox).publish),
  );
});

const SWITCHED = 'sp:chg-crypto';

const cryptoAfterDecline = scenario(
  'card change: crypto picked after a declined card is still the free switch, and a card approved afterwards is only refunded',
  SWITCHED,
  PaymentStatus.Active,
  async (http, run, endpoint) => {
    await run(registerMethodChange);
    const id = await changeLink(http, SWITCHED);
    await pay(http, id, PaymentMethod.Card);
    await chargeCallback(http, id, { ...DECLINED, recToken: '' });
    await run(drain);

    const picked = await pay(http, id, PaymentMethod.Crypto);
    const read = await publicRead(http, id);
    await chargeCallback(http, id, { recToken: 'tok_late' });
    await run(drain);

    assert.deepEqual(picked.body, {
      kind: 'applied',
      method: PaymentMethod.Crypto,
    });
    assert.deepEqual(
      read['switched'],
      { method: PaymentMethod.Crypto, payUrl: null },
      'the used link reads as a switch, not as a payment',
    );
    assert.equal(await subOf(http, SWITCHED), CRYPTO_SUB, 'stays on crypto');
    assert.equal(endpoint.refunds(id).length, 1, 'the late charge is returned');
  },
);

const TOKENLESS = 'sp:chg-notoken';

const chargedWithoutToken = scenario(
  'card change: an approved charge without a card token is refunded and reported as failed, the old card stays',
  TOKENLESS,
  PaymentStatus.Active,
  async (http, run, endpoint) => {
    const id = await changeLink(http, TOKENLESS);
    await pay(http, id, PaymentMethod.Card);

    await chargeCallback(http, id, { recToken: '' });
    await run(drain);

    assert.equal(await subOf(http, TOKENLESS), CARD_SUB('tok_old'));
    assert.equal(await eventNames(http, TOKENLESS), 'card_change_failed');
    assert.equal(endpoint.refunds(id).length, 1, 'the money goes back');
  },
);

const CANCELLED = 'sp:chg-cancelled';

const cancelledMeanwhile = scenario(
  'card change: a subscription cancelled while the payer pays gets no card; the charge is refunded and the change reported as failed',
  CANCELLED,
  PaymentStatus.Active,
  async (http, run, endpoint) => {
    const id = await changeLink(http, CANCELLED);
    await pay(http, id, PaymentMethod.Card);
    await http.query(
      `UPDATE payments SET status = ${String(PaymentStatus.Cancelled)} WHERE "externalUserId" = '${CANCELLED}'`,
    );

    await chargeCallback(http, id, { recToken: 'tok_new' });
    await run(drain);

    assert.equal(
      await subOf(http, CANCELLED),
      `${String(PaymentMethod.Card)}|tok_old|${String(PaymentStatus.Cancelled)}`,
    );
    assert.equal(await eventNames(http, CANCELLED), 'card_change_failed');
    assert.equal(endpoint.refunds(id).length, 1, 'the money goes back');
  },
);

const LOCKED = 'sp:chg-locked';

const cardOnlyLink = scenario(
  'card change: a link minted for a card takes no crypto, so the verify charge can never become a crypto order',
  LOCKED,
  PaymentStatus.Active,
  async (http) => {
    const id = await changeLink(http, LOCKED, 'card-change');
    const read = await publicRead(http, id);

    const picked = await pay(http, id, PaymentMethod.Crypto);

    assert.equal(read['methodLocked'], true, 'the page hides the picker');
    assert.deepEqual(
      [picked.status, picked.body['code']],
      [400, 'method_locked'],
      'crypto refused',
    );
    assert.equal(await subOf(http, LOCKED), CARD_SUB('tok_old'));
  },
);

/** Crypto is refused on an owed link whose card charge may still land, also in the
 * instant between a card retry's release and its claim (frozen here). */
const assertNoCryptoBesideCard = async (http: Http, id: string) => {
  const pending = await pay(http, id, PaymentMethod.Crypto);
  await http.query(
    `UPDATE checkout_sessions SET status = ${String(CheckoutSessionStatus.Created)} WHERE id = '${id}'`,
  );
  const released = await pay(http, id, PaymentMethod.Crypto);

  assert.deepEqual([pending.status, released.status], [409, 409]);
};

const OWED = 'sp:chg-owed';

const owedRetry = scenario(
  'card change: an owed link still collects the arrears after a decline, and refunds nothing',
  OWED,
  PaymentStatus.PastDue,
  async (http, run, endpoint) => {
    const id = await changeLink(http, OWED);
    assert.equal((await publicRead(http, id))['amount'], ARREARS);
    await pay(http, id, PaymentMethod.Card);
    await chargeCallback(http, id, {
      ...DECLINED,
      amount: '300',
      currency: 'UAH',
      recToken: '',
    });
    await run(drain);

    await assertNoCryptoBesideCard(http, id);
    const again = await pay(http, id, PaymentMethod.Card);
    await chargeCallback(http, id, {
      amount: '300',
      currency: 'UAH',
      recToken: 'tok_new',
    });
    await run(drain);

    assert.equal(again.status, 200, 'the link still pays after a decline');
    assert.equal((again.body['fields'] as Json)['amount'], 300);
    assert.equal(await subOf(http, OWED), CARD_SUB('tok_new'), 'revived');
    assert.equal(
      await scalar(
        http,
        `SELECT status FROM checkout_sessions WHERE id = '${id}'`,
      ),
      String(CheckoutSessionStatus.Completed),
    );
    assert.equal(endpoint.refunds(id).length, 0, 'arrears are not refunded');
  },
);

export const cardChangeScenarios: readonly Scenario[] = [
  changedAndRefunded,
  pollerFirst,
  cryptoAfterDecline,
  chargedWithoutToken,
  cancelledMeanwhile,
  cardOnlyLink,
  owedRetry,
];
