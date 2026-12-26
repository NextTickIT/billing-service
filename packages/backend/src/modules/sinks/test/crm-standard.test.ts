import { describe, expect, it } from '@effect/vitest';
import {
  type CheckoutSession,
  CheckoutSessionKind,
  CheckoutSessionStatus,
  type DomainEvent,
  type Payment,
  PaymentMethod,
  PaymentStatus,
  type StoredEvent,
} from '@billing-service/shared';
import { Either } from 'effect';

import {
  chargeRetryFailed,
  paymentManualRequired,
  renewalFailed,
  sinkCancelled,
} from '@/modules/billing/events.js';
import type { Charge, Match } from '@/modules/charge/contracts.js';
import {
  boundPaymentSucceeded,
  initialPaymentFailed,
  initialPaymentSucceeded,
  oneTimePurchaseSucceeded,
  paymentRefunded,
  recurringPaymentFailed,
  recurringPaymentSucceeded,
} from '@/modules/charge/domain.js';
import { cardCheckStalled } from '@/modules/checkout/card-check-stall.js';
import {
  cancelLapsed,
  paymentCancelled,
  paymentDeferred,
  paymentReactivated,
} from '@/modules/payment/cancel.js';
import { crmBody } from '@/modules/sinks/crm.js';
import {
  type CrmStandardCatalogName,
  decodeStandard,
} from '@/modules/sinks/test/crm-catalog.js';

/*
 * Billing's events as their production builders make them, through the outbox's jsonb
 * round trip and the CRM connector, to the body the CRM receives. The card-check events,
 * the handover defer and a scheduled card-check first charge are covered the same way by
 * `wire-fixtures.test.ts`.
 */

const stored = (event: DomainEvent): StoredEvent => ({
  ...event,
  idempotencyKey: event.idempotencyKey ?? event.id,
  payload: JSON.parse(JSON.stringify(event.payload)) as Record<string, unknown>,
});

interface Posted {
  readonly name: CrmStandardCatalogName;
  readonly payload: Record<string, unknown>;
}

const posted = (event: DomainEvent): Posted =>
  JSON.parse(
    JSON.stringify(Either.getOrThrow(crmBody(stored(event)))),
  ) as Posted;

const CONTACT = '64f0c0ffee00000000abcd12';
const PAYMENT_ID = '3f6c2a10-5b7e-4d2a-9c1e-7a8b9c0d1e2f';
const SESSION_ID = 'chk_0b5e6a3c-1f2d-4c7b-9a8e-1234567890ab';
const PAID_AT = new Date('2026-12-01T09:00:00.000Z');
const PERIOD_END = new Date('2026-12-29T09:00:00.000Z');

const callback = (status: string, amount: number): Charge => ({
  source: 'wayforpay_callback',
  idemKey: `w4pcb:${SESSION_ID}|${status}`,
  externalRef: SESSION_ID,
  externalUserId: null,
  amount,
  currency: 1,
  status: status === 'Approved' ? 'succeeded' : 'failed',
  occurredAt: PAID_AT,
  payload: { orderReference: SESSION_ID, reason: 'Declined' },
});

const approved = callback('Approved', 5000);
const declined = callback('Declined', 5000);

const checkoutMatch: Match = {
  matched: true,
  kind: 'checkout',
  subscriptionId: null,
  externalUserId: CONTACT,
  period: 'P4W',
  method: PaymentMethod.Card,
  checkoutSessionId: SESSION_ID,
  metadata: { planCode: 'monthly' },
};

const firstWindow = {
  nextPaymentDate: PERIOD_END,
  periodStart: PAID_AT,
  periodEnd: PERIOD_END,
  metadata: { planCode: 'monthly' },
  nextAmount: 5000,
  creditsPeriod: true,
};

const payment: Payment = {
  id: PAYMENT_ID,
  externalUserId: CONTACT,
  amount: 5000,
  currency: 1,
  method: PaymentMethod.Card,
  period: 'P4W',
  status: PaymentStatus.Active,
  recurring: true,
  currentPeriodStart: PAID_AT,
  currentPeriodEnd: PERIOD_END,
  nextPaymentDate: PERIOD_END,
  recurringTokenRef: 'tok',
  firstFailureAt: null,
  retryAttempt: 0,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: PAID_AT,
  updatedAt: PAID_AT,
};

const session: CheckoutSession = {
  id: SESSION_ID,
  externalUserId: CONTACT,
  amount: 5000,
  currency: 1,
  period: 'P4W',
  method: PaymentMethod.Card,
  status: CheckoutSessionStatus.Pending,
  kind: CheckoutSessionKind.Checkout,
  recurring: true,
  paymentId: null,
  successUrl: null,
  failureUrl: null,
  promo: null,
  idempotencyKey: null,
  email: '',
  metadata: null,
  expiresAt: PERIOD_END,
  createdAt: PAID_AT,
  renewal: null,
  origin: 'migration',
  renewalOf: null,
  options: null,
  startsAt: PERIOD_END,
  payableUntil: null,
  lockMethod: true,
  firstCharge: 'card_check',
  closedReason: null,
};

const firstPayment = initialPaymentSucceeded(
  approved,
  checkoutMatch,
  PAYMENT_ID,
  firstWindow,
);

/** One row per production builder: what it emits, and the name and facts the CRM gets. */
const EMITTED: readonly (readonly [
  string,
  DomainEvent,
  CrmStandardCatalogName,
  Record<string, unknown>,
])[] = [
  [
    'a first checkout payment',
    firstPayment,
    'payment_succeeded',
    {
      transaction_id: firstPayment.id,
      payment_kind: 'initial',
      subscription_id: PAYMENT_ID,
      checkout_session_id: SESSION_ID,
      charge_origin: 'checkout',
      amount_minor: 5000,
      next_amount_minor: 5000,
      period_end: PERIOD_END.toISOString(),
      metadata: { planCode: 'monthly' },
    },
  ],
  [
    'a renewal credited with a pending cancel kept',
    recurringPaymentSucceeded(approved, checkoutMatch, PAYMENT_ID, {
      ...firstWindow,
      cancelled: true,
    }),
    'payment_succeeded',
    {
      payment_kind: 'recurring',
      cancelled: true,
      period_end: PERIOD_END.toISOString(),
    },
  ],
  [
    'a one-time purchase',
    oneTimePurchaseSucceeded(
      approved,
      { ...checkoutMatch, recurring: false },
      PAYMENT_ID,
      firstWindow,
    ),
    'payment_succeeded',
    { payment_kind: 'one_time', next_amount_minor: null, recurring: false },
  ],
  [
    'an operator bind of a quarantined payment',
    boundPaymentSucceeded(approved, {
      incomingEventId: 'in_1',
      quarantineId: 'q_1',
      externalUserId: CONTACT,
      subscriptionId: null,
      period: 'P1M',
      method: PaymentMethod.Card,
    }),
    'payment_succeeded',
    {
      payment_kind: 'recurring',
      subscription_id: 'bound:in_1',
      period: 'P1M',
      credits_period: true,
    },
  ],
  [
    'a declined first checkout',
    initialPaymentFailed(declined, checkoutMatch),
    'payment_failed',
    { failure_stage: 'initial', reason: 'Declined', amount_minor: 5000 },
  ],
  [
    'a declined prolongation',
    recurringPaymentFailed(declined, {
      ...checkoutMatch,
      prolongOf: PAYMENT_ID,
    }),
    'payment_failed',
    { subscription_id: PAYMENT_ID, reason: 'Declined' },
  ],
  [
    'a failed scheduled charge with retries left',
    chargeRetryFailed(
      payment,
      {
        attempt: 2,
        nextRetryDate: new Date('2026-12-31T09:00:00.000Z'),
        reason: 'Insufficient funds',
      },
      PERIOD_END,
    ),
    'payment_failed',
    {
      failure_stage: 'retry',
      attempt: 2,
      next_retry_date: '2026-12-31T09:00:00.000Z',
      subscription_id: PAYMENT_ID,
    },
  ],
  [
    'the retry ladder running out',
    renewalFailed(payment, 'retries_exhausted', PERIOD_END),
    'payment_failed',
    { failure_stage: 'renewal', reason: 'retries_exhausted' },
  ],
  [
    'a soft cancel reaching its due date',
    cancelLapsed(
      {
        paymentId: PAYMENT_ID,
        externalUserId: CONTACT,
        cancelRequestedAt: '2026-12-10T08:00:00.000Z',
      },
      PERIOD_END,
    ),
    'payment_failed',
    { failure_stage: 'renewal', reason: 'cancelled' },
  ],
  [
    'an operator cancel',
    paymentCancelled(
      {
        subscriptionId: PAYMENT_ID,
        externalUserId: CONTACT,
        reason: 'operator',
        cancelRequestedAt: '2026-12-10T08:00:00.000Z',
      },
      PAID_AT,
    ),
    'renewal_cancelled',
    { subscription_id: PAYMENT_ID, reason: 'operator' },
  ],
  [
    'a cancel the contact made on the SendPulse side',
    sinkCancelled(payment, 'sendpulse_tag', PAID_AT, PAID_AT),
    'renewal_cancelled',
    { subscription_id: PAYMENT_ID, reason: 'sendpulse_tag' },
  ],
  [
    'a reactivation',
    paymentReactivated(
      {
        paymentId: PAYMENT_ID,
        externalUserId: CONTACT,
        at: PAID_AT.getTime(),
      },
      PAID_AT,
    ),
    'subscription_reactivated',
    { subscription_id: PAYMENT_ID },
  ],
  [
    'an operator defer',
    paymentDeferred(
      {
        paymentId: PAYMENT_ID,
        externalUserId: CONTACT,
        newPeriodEnd: '2027-01-05T09:00:00.000Z',
        days: 7,
        at: PAID_AT.getTime(),
        revision: 1,
      },
      PAID_AT,
    ),
    'subscription_deferred',
    {
      subscription_id: PAYMENT_ID,
      new_period_end: '2027-01-05T09:00:00.000Z',
      days: 7,
      revision: 1,
    },
  ],
  [
    'a bonus defer',
    paymentDeferred(
      {
        paymentId: PAYMENT_ID,
        externalUserId: CONTACT,
        newPeriodEnd: '2027-01-26T09:00:00.000Z',
        days: 28,
        at: PAID_AT.getTime(),
        reason: 'bonus',
        revision: 2,
      },
      PAID_AT,
    ),
    'subscription_deferred',
    {
      subscription_id: PAYMENT_ID,
      new_period_end: '2027-01-26T09:00:00.000Z',
      days: 28,
      reason: 'bonus',
      revision: 2,
    },
  ],
  [
    'a renewal without a token',
    paymentManualRequired(
      { ...payment, method: PaymentMethod.Crypto, recurringTokenRef: null },
      {
        checkoutUrl: 'https://bill.example.test/checkout/chk_manual',
        windowExpiresAt: new Date('2027-01-05T09:00:00.000Z'),
        cycleOptions: [1, 3],
      },
      PERIOD_END,
      { attempt: 1, nextRetryDate: new Date('2026-12-30T09:00:00.000Z') },
    ),
    'payment_action_required',
    {
      subscription_id: PAYMENT_ID,
      payment_id: PAYMENT_ID,
      method: PaymentMethod.Crypto,
      checkout_url: 'https://bill.example.test/checkout/chk_manual',
      due_date: PERIOD_END.toISOString(),
      window_expires_at: '2027-01-05T09:00:00.000Z',
    },
  ],
  [
    'a refund of the first payment',
    paymentRefunded(callback('Refunded', -5000), {
      idemKey: approved.idemKey,
      externalUserId: CONTACT,
      paymentId: PAYMENT_ID,
    }),
    'payment_refunded',
    { original_transaction_id: firstPayment.id, amount_minor: 5000 },
  ],
  [
    'a card check whose callback never came',
    cardCheckStalled(session, PAID_AT),
    'card_check_declined',
    {
      subscription_id: SESSION_ID,
      checkout_session_id: SESSION_ID,
      reason: 'declined',
    },
  ],
];

describe('what the CRM receives from each billing builder', () => {
  it.each(EMITTED)('%s is posted as %s', (_label, event, expectedName) => {
    const body = posted(event);

    expect(body.name).toBe(expectedName);
  });

  it.each(EMITTED)('%s fits the CRM catalog', (_label, event) => {
    const body = posted(event);

    expect(() => decodeStandard(body.name, body.payload)).not.toThrow();
  });

  it.each(EMITTED)(
    '%s carries its facts in the catalog fields',
    (_label, event, _name, expectedFacts) => {
      const body = posted(event);

      expect(body.payload).toMatchObject(expectedFacts);
    },
  );

  it('a payment is identified by the id of the event that reported it', () => {
    const body = posted(firstPayment);

    expect(body.payload['transaction_id']).toBe(
      'evt_w4pcb:chk_0b5e6a3c-1f2d-4c7b-9a8e-1234567890ab|Approved:succeeded',
    );
  });

  it('a declined prolongation names no failure stage: the subscription goes on', () => {
    const body = posted(
      recurringPaymentFailed(declined, {
        ...checkoutMatch,
        prolongOf: PAYMENT_ID,
      }),
    );

    expect(body.payload).not.toHaveProperty('failure_stage');
  });

  it('a payment without a known window posts no null instants', () => {
    const body = posted(
      boundPaymentSucceeded(approved, {
        incomingEventId: 'in_1',
        quarantineId: 'q_1',
        externalUserId: CONTACT,
        subscriptionId: null,
        period: 'P1M',
        method: PaymentMethod.Card,
      }),
    );

    expect(body.payload).not.toHaveProperty('period_start');
    expect(body.payload).not.toHaveProperty('period_end');
    expect(body.payload).not.toHaveProperty('next_payment_date');
  });
});

/** A row as an older billing stored it: today's event without the fields added since. */
const legacy = (
  event: DomainEvent,
  missing: readonly string[],
  name: string = event.name,
): StoredEvent => {
  const row = stored(event);
  return {
    ...row,
    name: name as StoredEvent['name'],
    payload: Object.fromEntries(
      Object.entries(row.payload).filter(([key]) => !missing.includes(key)),
    ),
  };
};

const postedRow = (row: StoredEvent): Posted =>
  JSON.parse(JSON.stringify(Either.getOrThrow(crmBody(row)))) as Posted;

const LEGACY: readonly (readonly [string, StoredEvent])[] = [
  [
    'a recurring success stored before nextAmount',
    legacy(firstPayment, ['nextAmount'], 'recurring_payment_succeeded'),
  ],
  [
    'an operator defer stored before revision',
    legacy(
      paymentDeferred(
        {
          paymentId: PAYMENT_ID,
          externalUserId: CONTACT,
          newPeriodEnd: '2027-01-05T09:00:00.000Z',
          days: 7,
          at: PAID_AT.getTime(),
          revision: 1,
        },
        PAID_AT,
      ),
      ['revision'],
    ),
  ],
  [
    'a failed retry stored before its money and method',
    legacy(
      chargeRetryFailed(
        payment,
        {
          attempt: 2,
          nextRetryDate: new Date('2026-12-31T09:00:00.000Z'),
          reason: 'Insufficient funds',
        },
        PERIOD_END,
      ),
      ['amount', 'currency', 'method'],
    ),
  ],
];

describe('what the CRM receives for a row an older billing stored', () => {
  it.each(LEGACY)('%s still fits the CRM catalog', (_label, row) => {
    const body = postedRow(row);

    expect(() => decodeStandard(body.name, body.payload)).not.toThrow();
  });

  it('a row missing a field the catalog requires is refused, not sent', () => {
    const row = legacy(firstPayment, ['amount']);

    const body = crmBody(row);

    expect(Either.isLeft(body)).toBe(true);
  });
});
