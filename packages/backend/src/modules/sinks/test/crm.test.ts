import { describe, expect, it } from '@effect/vitest';
import {
  CHARGE_KINDS,
  EVENT_NAMES,
  type StoredEvent,
} from '@billing-service/shared';
import { Duration, Effect, Either, Fiber, TestClock } from 'effect';

import type { RateLimiter } from '@/infra/rate-limiter.js';
import {
  CRM_SKIPPED_KINDS,
  type CrmClient,
  crmBody,
  makeCrmConnector,
} from '@/modules/sinks/crm.js';
import type { FetchLike } from '@/modules/sinks/sendpulse.js';
import { snakeCaseKeys, toSnakeCase } from '@/modules/sinks/snake-case.js';
import {
  CRM_STANDARD_CATALOG,
  type CrmStandardCatalogName,
  decodeStandard,
} from '@/modules/sinks/test/crm-catalog.js';

const event = (over: Partial<StoredEvent> = {}): StoredEvent => ({
  id: 'evt_k1:succeeded',
  idempotencyKey: 'evt_k1:succeeded',
  name: 'recurring_payment_succeeded',
  occurredAt: new Date('2026-03-01T10:30:00Z'),
  correlationId: 'k1',
  externalUserId: 'sp:42',
  aggregateId: 'pay_1',
  payload: {
    amount: 30000,
    currency: 0,
    method: 0,
    period: 'P1M',
    source: 'wayforpay_charge',
    chargeKind: 'scheduled',
    nextPaymentDate: '2026-04-01T00:00:00.000Z',
    nextAmount: 30000,
    periodStart: '2026-03-01T00:00:00.000Z',
    periodEnd: '2026-04-01T00:00:00.000Z',
    recurring: true,
    metadata: null,
  },
  ...over,
});

describe('toSnakeCase', () => {
  it('renames at a camel boundary', () => {
    expect(toSnakeCase('externalUserId')).toBe('external_user_id');
    expect(toSnakeCase('periodStart')).toBe('period_start');
  });

  it('leaves a key that is already snake_case alone', () => {
    expect(toSnakeCase('next_payment_date')).toBe('next_payment_date');
    expect(toSnakeCase('amount')).toBe('amount');
  });

  it('keeps an acronym together instead of exploding it', () => {
    expect(toSnakeCase('orderURL')).toBe('order_url');
    expect(toSnakeCase('URLTarget')).toBe('url_target');
  });

  it('splits a trailing digit run', () => {
    expect(toSnakeCase('dueDate2')).toBe('due_date_2');
  });
});

describe('snakeCaseKeys', () => {
  it('recurses through nested objects and arrays', () => {
    expect(
      snakeCaseKeys({
        topLevel: { innerKey: [{ deepOne: 1 }] },
      }),
    ).toEqual({ top_level: { inner_key: [{ deep_one: 1 }] } });
  });

  it('leaves non-object leaves untouched', () => {
    expect(snakeCaseKeys({ aKey: null, bKey: 0, cKey: 'camelValue' })).toEqual({
      a_key: null,
      b_key: 0,
      // Only KEYS are renamed. A value is data, and rewriting it would corrupt it.
      c_key: 'camelValue',
    });
  });

  // The whole point of the exemption: `metadata` is the caller's own object, echoed back
  // unchanged by promise. A caller who sends `utmSource` must read `utmSource` back.
  it('does NOT rename keys inside metadata', () => {
    expect(
      snakeCaseKeys({
        externalUserId: 'sp:1',
        metadata: { utmSource: 'tg', nested: { campaignId: 7 } },
      }),
    ).toEqual({
      external_user_id: 'sp:1',
      metadata: { utmSource: 'tg', nested: { campaignId: 7 } },
    });
  });
});

const SUBSCRIPTION = 'pay_1';
const CORRELATION = 'wp:order-1|Approved';
const TRANSACTION = 'evt_k1:succeeded';

/** The subject fields every wire payload ends with. */
const SUBJECT = { aggregate_id: SUBSCRIPTION, correlation_id: CORRELATION };

/**
 * One row per event kind billing emits: the stored name and payload, then the name and
 * wire payload the CRM must receive. A kind with a CRM standard name (guildmaster
 * `STANDARD_EVENT_CATALOG`, v3) is posted under that name with the catalog's fields; any
 * other kind keeps its own name and its payload, snake_cased. Every wire payload ends with
 * the two subject fields.
 */
const KINDS: readonly (readonly [
  StoredEvent['name'],
  Record<string, unknown>,
  string,
  Record<string, unknown>,
])[] = [
  [
    'initial_payment_succeeded',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      source: 'wayforpay_callback',
      chargeKind: 'checkout',
      nextPaymentDate: '2026-04-01T00:00:00.000Z',
      nextAmount: 120000,
      periodStart: '2026-03-01T00:00:00.000Z',
      periodEnd: '2026-04-01T00:00:00.000Z',
      recurring: true,
      metadata: null,
      checkoutSessionId: 'chk_paid',
      creditsPeriod: true,
    },
    'payment_succeeded',
    {
      transaction_id: TRANSACTION,
      payment_kind: 'initial',
      subscription_id: SUBSCRIPTION,
      checkout_session_id: 'chk_paid',
      charge_origin: 'checkout',
      amount_minor: 150000,
      currency: 0,
      credits_period: true,
      period: 'P1M',
      period_start: '2026-03-01T00:00:00.000Z',
      period_end: '2026-04-01T00:00:00.000Z',
      next_payment_date: '2026-04-01T00:00:00.000Z',
      method: 0,
      recurring: true,
      next_amount_minor: 120000,
      metadata: null,
      source: 'wayforpay_callback',
      ...SUBJECT,
    },
  ],
  [
    'recurring_payment_succeeded',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      source: 'wayforpay_charge',
      chargeKind: 'scheduled',
      nextPaymentDate: '2026-05-01T00:00:00.000Z',
      nextAmount: 150000,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
      recurring: true,
      metadata: { planCode: 'half_year' },
      cardCheckFirstCharge: true,
    },
    'payment_succeeded',
    {
      transaction_id: TRANSACTION,
      payment_kind: 'recurring',
      subscription_id: SUBSCRIPTION,
      charge_origin: 'scheduled',
      amount_minor: 150000,
      currency: 0,
      period: 'P1M',
      period_start: '2026-04-01T00:00:00.000Z',
      period_end: '2026-05-01T00:00:00.000Z',
      next_payment_date: '2026-05-01T00:00:00.000Z',
      method: 0,
      recurring: true,
      next_amount_minor: 150000,
      card_check_first_charge: true,
      metadata: { planCode: 'half_year' },
      source: 'wayforpay_charge',
      ...SUBJECT,
    },
  ],
  [
    'subscription_migrated',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      source: 'wayforpay_callback',
      chargeKind: 'checkout',
      nextPaymentDate: '2026-05-01T00:00:00.000Z',
      nextAmount: 150000,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
      recurring: true,
      metadata: null,
    },
    'subscription_migrated',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      source: 'wayforpay_callback',
      charge_kind: 'checkout',
      next_payment_date: '2026-05-01T00:00:00.000Z',
      next_amount: 150000,
      period_start: '2026-04-01T00:00:00.000Z',
      period_end: '2026-05-01T00:00:00.000Z',
      recurring: true,
      metadata: null,
      ...SUBJECT,
    },
  ],
  [
    'one_time_purchase_succeeded',
    {
      amount: 90000,
      currency: 0,
      method: 0,
      period: 'P3M',
      source: 'wayforpay_callback',
      chargeKind: 'checkout',
      nextPaymentDate: null,
      nextAmount: null,
      periodStart: '2026-03-01T00:00:00.000Z',
      periodEnd: '2026-06-01T00:00:00.000Z',
      recurring: false,
      metadata: null,
    },
    'payment_succeeded',
    {
      transaction_id: TRANSACTION,
      payment_kind: 'one_time',
      subscription_id: SUBSCRIPTION,
      charge_origin: 'checkout',
      amount_minor: 90000,
      currency: 0,
      period: 'P3M',
      period_start: '2026-03-01T00:00:00.000Z',
      period_end: '2026-06-01T00:00:00.000Z',
      method: 0,
      recurring: false,
      next_amount_minor: null,
      metadata: null,
      source: 'wayforpay_callback',
      ...SUBJECT,
    },
  ],
  [
    'initial_payment_failed',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      reason: 'Declined',
      source: 'wayforpay_callback',
    },
    'payment_failed',
    {
      transaction_id: TRANSACTION,
      subscription_id: SUBSCRIPTION,
      reason: 'Declined',
      amount_minor: 150000,
      currency: 0,
      method: 0,
      failure_stage: 'initial',
      source: 'wayforpay_callback',
      ...SUBJECT,
    },
  ],
  [
    // A declined prolongation leaves the subscription as it was: no stage, because the
    // catalog's `renewal` says the subscription ends.
    'recurring_payment_failed',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      reason: 'Declined',
      source: 'wayforpay_callback',
    },
    'payment_failed',
    {
      transaction_id: TRANSACTION,
      subscription_id: SUBSCRIPTION,
      reason: 'Declined',
      amount_minor: 150000,
      currency: 0,
      method: 0,
      source: 'wayforpay_callback',
      ...SUBJECT,
    },
  ],
  [
    'payment_created',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      renewal: { amount: 5000, period: 'P4W' },
      metadata: null,
    },
    'payment_created',
    {
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      renewal: { amount: 5000, period: 'P4W' },
      metadata: null,
      ...SUBJECT,
    },
  ],
  [
    'charge_retry_failed',
    {
      attempt: 2,
      nextRetryDate: '2026-03-04T00:00:00.000Z',
      reason: 'Insufficient funds',
      amount: 150000,
      currency: 0,
      method: 0,
    },
    'payment_failed',
    {
      transaction_id: TRANSACTION,
      subscription_id: SUBSCRIPTION,
      reason: 'Insufficient funds',
      amount_minor: 150000,
      currency: 0,
      method: 0,
      attempt: 2,
      next_retry_date: '2026-03-04T00:00:00.000Z',
      failure_stage: 'retry',
      ...SUBJECT,
    },
  ],
  [
    'renewal_failed',
    { reason: 'retries_exhausted' },
    'payment_failed',
    {
      transaction_id: TRANSACTION,
      subscription_id: SUBSCRIPTION,
      reason: 'retries_exhausted',
      failure_stage: 'renewal',
      ...SUBJECT,
    },
  ],
  [
    'payment_manual_required',
    {
      amount: 4900,
      currency: 1,
      method: 1,
      paymentId: 'pay_1',
      checkoutUrl: 'https://pay.example.test/c/chk_1',
      dueDate: '2026-03-01T00:00:00.000Z',
      windowExpiresAt: '2026-03-04T00:00:00.000Z',
      attempt: 1,
      nextRetryDate: '2026-03-02T00:00:00.000Z',
      cycleOptions: [1],
    },
    'payment_action_required',
    {
      subscription_id: SUBSCRIPTION,
      payment_id: 'pay_1',
      amount_minor: 4900,
      currency: 1,
      method: 1,
      checkout_url: 'https://pay.example.test/c/chk_1',
      due_date: '2026-03-01T00:00:00.000Z',
      window_expires_at: '2026-03-04T00:00:00.000Z',
      attempt: 1,
      next_retry_date: '2026-03-02T00:00:00.000Z',
      cycle_options: [1],
      ...SUBJECT,
    },
  ],
  [
    'upcoming_charge',
    {
      paymentId: 'pay_1',
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      chargeDate: '2026-03-08T00:00:00.000Z',
      noticeDays: 7,
      checkoutUrl: 'https://pay.example.test/c/chk_7',
      cycleOptions: [1, 3, 6],
    },
    'upcoming_charge',
    {
      payment_id: 'pay_1',
      amount: 150000,
      currency: 0,
      method: 0,
      period: 'P1M',
      charge_date: '2026-03-08T00:00:00.000Z',
      notice_days: 7,
      checkout_url: 'https://pay.example.test/c/chk_7',
      cycle_options: [1, 3, 6],
      ...SUBJECT,
    },
  ],
  [
    'charge_deferred',
    {
      paymentId: 'pay_1',
      method: 0,
      dueDate: '2026-03-09T09:00:00.000Z',
      deferredUntil: '2026-03-10T09:00:00.000Z',
      graceSeconds: 3600,
      sessionId: 'chk_9',
      claimedAt: '2026-03-09T08:30:00.000Z',
    },
    'charge_deferred',
    {
      payment_id: 'pay_1',
      method: 0,
      due_date: '2026-03-09T09:00:00.000Z',
      deferred_until: '2026-03-10T09:00:00.000Z',
      grace_seconds: 3600,
      session_id: 'chk_9',
      claimed_at: '2026-03-09T08:30:00.000Z',
      ...SUBJECT,
    },
  ],
  [
    'payment_cancelled',
    { reason: 'operator' },
    'renewal_cancelled',
    { subscription_id: SUBSCRIPTION, reason: 'operator', ...SUBJECT },
  ],
  [
    'payment_reactivated',
    {},
    'subscription_reactivated',
    { subscription_id: SUBSCRIPTION, ...SUBJECT },
  ],
  [
    'payment_deferred',
    {
      newPeriodEnd: '2026-04-08T00:00:00.000Z',
      days: 7,
      reason: 'campaign',
      revision: 3,
    },
    'subscription_deferred',
    {
      subscription_id: SUBSCRIPTION,
      new_period_end: '2026-04-08T00:00:00.000Z',
      days: 7,
      reason: 'campaign',
      revision: 3,
      ...SUBJECT,
    },
  ],
  [
    'method_changed',
    { method: 1 },
    'method_changed',
    { method: 1, ...SUBJECT },
  ],
  [
    'external_user_id_changed',
    { from: 'sp:41', to: 'sp:42', movedPayments: 3, movedSessions: 1 },
    'external_user_id_changed',
    {
      from: 'sp:41',
      to: 'sp:42',
      moved_payments: 3,
      moved_sessions: 1,
      ...SUBJECT,
    },
  ],
  [
    'card_change_succeeded',
    { method: 0 },
    'card_change_succeeded',
    { method: 0, ...SUBJECT },
  ],
  [
    'card_change_failed',
    { reason: 'Declined' },
    'card_change_failed',
    { reason: 'Declined', ...SUBJECT },
  ],
  [
    // The registry's refund keys (`amount`, `source`, `order_reference`,
    // `original_event_id`) ride along: the CRM judges `payment_refunded` by its registry
    // until it checks the name against the catalog, and refuses a refund the registry
    // rejects.
    'payment_refunded',
    {
      amount: 223750,
      currency: 0,
      source: 'wayforpay_callback',
      orderReference: 'chk_1',
      originalEventId: 'evt_w4pcb:chk_1|Approved:succeeded',
      reason: 'Refunded by merchant',
      periodEnd: '2026-03-20T00:00:00.000Z',
      cancelled: true,
    },
    'payment_refunded',
    {
      transaction_id: TRANSACTION,
      original_transaction_id: 'evt_w4pcb:chk_1|Approved:succeeded',
      amount_minor: 223750,
      currency: 0,
      reason: 'Refunded by merchant',
      source: 'wayforpay_callback',
      amount: 223750,
      order_reference: 'chk_1',
      original_event_id: 'evt_w4pcb:chk_1|Approved:succeeded',
      subscription_id: SUBSCRIPTION,
      period_end: '2026-03-20T00:00:00.000Z',
      cancelled: true,
      ...SUBJECT,
    },
  ],
  [
    'subscription_card_checked',
    {
      amount: 0,
      currency: 1,
      method: 0,
      period: 'P4W',
      source: 'wayforpay_callback',
      chargeKind: 'checkout',
      nextPaymentDate: '2026-04-01T00:00:00.000Z',
      nextAmount: 5000,
      periodStart: null,
      periodEnd: null,
      recurring: true,
      metadata: null,
      checkoutSessionId: 'chk_cc',
      cardCheckMethod: 'charge_refund',
    },
    'card_checked',
    {
      subscription_id: SUBSCRIPTION,
      checkout_session_id: 'chk_cc',
      currency: 1,
      next_amount_minor: 5000,
      next_payment_date: '2026-04-01T00:00:00.000Z',
      period: 'P4W',
      metadata: null,
      source: 'wayforpay_callback',
      card_check_method: 'charge_refund',
      ...SUBJECT,
    },
  ],
  [
    'card_check_failed',
    {
      reason: 'late',
      checkoutSessionId: 'chk_cc',
      metadata: null,
      cardCheckMethod: 'lookup',
    },
    'card_check_declined',
    {
      subscription_id: SUBSCRIPTION,
      checkout_session_id: 'chk_cc',
      reason: 'late',
      metadata: null,
      card_check_method: 'lookup',
      ...SUBJECT,
    },
  ],
  [
    'card_check_refund_failed',
    {
      orderReference: 'chk_cc',
      amount: 100,
      currency: 1,
      reasonCode: '1109',
      outcomeUncertain: false,
      checkoutSessionId: 'chk_cc',
      metadata: null,
    },
    'card_check_unrefunded',
    {
      subscription_id: SUBSCRIPTION,
      checkout_session_id: 'chk_cc',
      order_reference: 'chk_cc',
      amount_minor: 100,
      currency: 1,
      reason_code: '1109',
      outcome_uncertain: false,
      metadata: null,
      ...SUBJECT,
    },
  ],
  [
    'card_check_anomaly',
    {
      status: 'Approved',
      reasonCode: '1100',
      tokenPresent: true,
      checkoutSessionId: 'chk_cc',
      metadata: null,
    },
    'card_check_unclear',
    {
      subscription_id: SUBSCRIPTION,
      checkout_session_id: 'chk_cc',
      status: 'Approved',
      reason_code: '1100',
      token_present: true,
      metadata: null,
      ...SUBJECT,
    },
  ],
  [
    'unknown_payment_quarantined',
    {
      quarantineId: 'q_1',
      incomingEventId: 'in_1',
      source: 'whitepay_callback',
      externalRef: 'order-2',
      amount: 4900,
      currency: 1,
    },
    'unknown_payment_quarantined',
    {
      quarantine_id: 'q_1',
      incoming_event_id: 'in_1',
      source: 'whitepay_callback',
      external_ref: 'order-2',
      amount: 4900,
      currency: 1,
      ...SUBJECT,
    },
  ],
];

/** A stored event of `name` whose payload fits its domain variant (the row above). */
const eventOf = (
  name: StoredEvent['name'],
  over: Partial<StoredEvent> = {},
): StoredEvent =>
  event({
    name,
    payload: KINDS.find(([stored]) => stored === name)?.[1] ?? {},
    ...over,
  });

/** What billing POSTs, as the CRM parses it: absent keys are gone, dates are strings. */
const wire = (e: StoredEvent): unknown =>
  JSON.parse(JSON.stringify(Either.getOrThrow(crmBody(e))));

describe('crmBody', () => {
  // The CRM keeps `id, name, occurred_at, external_user_id, payload` and dedupes on `id`;
  // its registry requires `aggregate_id` and `correlation_id` inside every billing
  // payload. The top-level copies and `idempotency_key` ride along for other readers.
  it.each(KINDS)(
    'posts %s under its CRM name, the subject fields inside the payload and the envelope on top',
    (name, payload, wireName, expectedPayload) => {
      const body = wire(
        event({
          name,
          correlationId: CORRELATION,
          aggregateId: SUBSCRIPTION,
          payload,
        }),
      );

      expect(body).toEqual({
        id: TRANSACTION,
        idempotency_key: TRANSACTION,
        name: wireName,
        occurred_at: '2026-03-01T10:30:00.000Z',
        external_user_id: 'sp:42',
        correlation_id: CORRELATION,
        aggregate_id: SUBSCRIPTION,
        payload: expectedPayload,
      });
    },
  );

  it('covers every event kind billing emits', () => {
    expect(KINDS.map(([name]) => name).sort()).toEqual([...EVENT_NAMES].sort());
  });
});

describe('crmBody — the CRM catalog', () => {
  it.each(
    KINDS.filter(([, , wireName]) =>
      Object.hasOwn(CRM_STANDARD_CATALOG, wireName),
    ),
  )(
    '%s fits the CRM catalog under its standard name',
    (name, payload, wireName) => {
      const body = wire(
        event({ name, aggregateId: SUBSCRIPTION, payload }),
      ) as { payload: unknown };

      expect(() =>
        decodeStandard(wireName as CrmStandardCatalogName, body.payload),
      ).not.toThrow();
    },
  );
});

describe('crmBody — payment_refunded', () => {
  it('posts a refund stored before billing reported the payment without a period end or a cancel', () => {
    const body = wire(
      event({
        name: 'payment_refunded',
        aggregateId: SUBSCRIPTION,
        payload: {
          amount: 223750,
          currency: 0,
          source: 'wayforpay_callback',
          orderReference: 'chk_1',
          originalEventId: 'evt_w4pcb:chk_1|Approved:succeeded',
        },
      }),
    );

    expect(body).toMatchObject({
      payload: { subscription_id: SUBSCRIPTION },
    });
    expect(body).not.toHaveProperty('payload.period_end');
    expect(body).not.toHaveProperty('payload.cancelled');
  });
});

describe('crmBody — what the payload carries', () => {
  it('never adds the SendPulse *_formatted twins', () => {
    const body = wire(eventOf('upcoming_charge')) as {
      payload: Record<string, unknown>;
    };
    // Those exist so a flow can drop a value into a Russian sentence. The CRM renders its
    // own UI from the canonical instant, and a pre-rendered date would be wrong for it.
    expect(
      Object.keys(body.payload).some((k) => k.endsWith('_formatted')),
    ).toBe(false);
  });

  it.each(['payment_created', 'recurring_payment_succeeded'] as const)(
    '%s passes a caller metadata object through verbatim',
    (name) => {
      const body = wire(
        eventOf(name, {
          payload: {
            ...KINDS.find(([stored]) => stored === name)?.[1],
            metadata: { planCode: 'half_year', utmSource: 'tg' },
          },
        }),
      ) as { payload: { metadata: unknown } };

      expect(body.payload.metadata).toEqual({
        planCode: 'half_year',
        utmSource: 'tg',
      });
    },
  );

  it('carries a null externalUserId (a quarantine event has no contact)', () => {
    const body = wire(
      eventOf('unknown_payment_quarantined', { externalUserId: null }),
    ) as { external_user_id: unknown };

    expect(body.external_user_id).toBe(null);
  });

  it('refuses a standard-named event that lacks what its standard name requires', () => {
    const body = crmBody(
      event({ name: 'payment_refunded', payload: { amount: 1 } }),
    );

    expect(Either.isLeft(body)).toBe(true);
    expect(JSON.stringify(body)).toContain(
      'stored payment_refunded evt_k1:succeeded lacks what its standard name requires: currency',
    );
  });

  it('names the failing path of a refused payload, never its values', () => {
    const body = crmBody(
      event({
        name: 'payment_refunded',
        payload: {
          amount: 'secret-amount',
          currency: 0,
          originalEventId: 'evt_k0:succeeded',
        },
      }),
    );

    expect(JSON.stringify(body)).toContain('amount');
    expect(JSON.stringify(body)).not.toContain('secret-amount');
  });
});

describe('crmBody — the subject', () => {
  it('keeps the envelope subject when the payload carries keys of the same name', () => {
    const body = wire(
      event({
        name: 'method_changed',
        aggregateId: 'pay_real',
        correlationId: 'corr_real',
        payload: {
          method: 1,
          aggregateId: 'pay_spoofed',
          correlationId: 'corr_spoofed',
        },
      }),
    ) as { payload: Record<string, unknown> };

    expect(body.payload).toMatchObject({
      aggregate_id: 'pay_real',
      correlation_id: 'corr_real',
    });
  });
});

const noLimit: RateLimiter = { take: Effect.void, limit: (effect) => effect };

const deadlineMillis = 10_000;

interface Posted {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** The CRM's side of one POST: what it answers, or a transport failure. */
type Answer =
  | { readonly status: number; readonly body: string }
  | { readonly networkError: Error };

/** A CRM endpoint that records every POST and gives the same answer to each. */
const crmAnswering = (answer: Answer) => {
  const posts: Posted[] = [];
  const fetch: FetchLike = (url, init) => {
    posts.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    });
    return 'networkError' in answer
      ? Promise.reject(answer.networkError)
      : Promise.resolve({
          ok: answer.status >= 200 && answer.status < 300,
          status: answer.status,
          text: () => Promise.resolve(answer.body),
        });
  };
  return { posts, fetch };
};

const ack = (schemaStatus: string): Answer => ({
  status: 200,
  body: JSON.stringify({
    status: 'ok',
    event_id: 'crm_evt_1',
    schema_status: schemaStatus,
  }),
});

const client = (
  fetch: FetchLike,
  over: Partial<CrmClient> = {},
): CrmClient => ({
  token: 'crm-token',
  url: 'https://crm.example/api/public/v1/events',
  fetch,
  rateLimiter: noLimit,
  timeoutMillis: deadlineMillis,
  ...over,
});

/**
 * Deliver once. The delivery runs in a fiber while the test clock is moved a minute on, so
 * a connector that slept — an in-call backoff, a deadline — settles instead of hanging.
 */
const deliver = (crm: CrmClient, e: StoredEvent) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.fork(
      Effect.either(makeCrmConnector(crm).deliver(e)),
    );
    yield* TestClock.adjust('1 minute');
    return yield* Fiber.join(fiber);
  });

const DELIVERED = { _tag: 'Right' };
const PERMANENT = { _tag: 'Left', left: { sink: 'crm', permanent: true } };
const RETRYABLE = { _tag: 'Left', left: { sink: 'crm', permanent: false } };

describe('makeCrmConnector — what the CRM stored', () => {
  // The successes and the refund (`payment_succeeded`, `payment_refunded`) move money; the
  // CRM acts on them only once they are `validated`, so anything else would be
  // acknowledged and never paid. Every other name is delivered unless the CRM rejected it.
  it.effect.each([
    ['initial_payment_succeeded', 'validated', DELIVERED],
    ['initial_payment_succeeded', 'unregistered', PERMANENT],
    ['initial_payment_succeeded', 'rejected', PERMANENT],
    ['recurring_payment_succeeded', 'validated', DELIVERED],
    ['recurring_payment_succeeded', 'unregistered', PERMANENT],
    ['recurring_payment_succeeded', 'rejected', PERMANENT],
    ['one_time_purchase_succeeded', 'validated', DELIVERED],
    ['one_time_purchase_succeeded', 'unregistered', PERMANENT],
    ['one_time_purchase_succeeded', 'rejected', PERMANENT],
    ['payment_refunded', 'validated', DELIVERED],
    ['payment_refunded', 'unregistered', PERMANENT],
    ['payment_refunded', 'rejected', PERMANENT],
    ['renewal_failed', 'validated', DELIVERED],
    // payment_failed waits for the CRM's switch to its catalog, like the card-check names.
    ['renewal_failed', 'unregistered', RETRYABLE],
    ['renewal_failed', 'rejected', PERMANENT],
    ['upcoming_charge', 'validated', DELIVERED],
    ['upcoming_charge', 'unregistered', DELIVERED],
    ['upcoming_charge', 'rejected', PERMANENT],
    // It rides beside a success event, which carries the money; this one does not, so a
    // CRM that has not registered it yet must not dead-letter it.
    ['subscription_migrated', 'validated', DELIVERED],
    ['subscription_migrated', 'unregistered', DELIVERED],
    ['subscription_migrated', 'rejected', PERMANENT],
  ] as const)('%s stored %s → %o', ([name, schemaStatus, expected]) =>
    Effect.gen(function* () {
      const crm = crmAnswering(ack(schemaStatus));

      const result = yield* deliver(client(crm.fetch), eventOf(name));

      expect(result).toMatchObject(expected);
      expect(crm.posts).toHaveLength(1);
    }),
  );

  it.effect('a refusal names the kind and how the CRM stored it', () =>
    Effect.gen(function* () {
      const crm = crmAnswering(ack('rejected'));

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject({
        _tag: 'Left',
        left: {
          reason: 'crm stored payment_succeeded as rejected (event crm_evt_1)',
        },
      });
    }),
  );

  it.effect(
    'a stored event that does not fit its own variant fails for good, unsent',
    () =>
      Effect.gen(function* () {
        const crm = crmAnswering(ack('validated'));

        const result = yield* deliver(
          client(crm.fetch),
          event({ name: 'payment_refunded', payload: { amount: 1 } }),
        );

        expect(result).toMatchObject(PERMANENT);
        expect(crm.posts).toHaveLength(0);
      }),
  );
});

describe('makeCrmConnector — the card-check kinds and the handover defer', () => {
  // The card-check facts and the handover defer are acted on only once `validated`. A CRM
  // that has not registered them yet is an image older than the release: ask again until
  // it is upgraded, never dead-letter them.
  it.effect.each([
    ['subscription_card_checked', 'validated', DELIVERED],
    ['subscription_card_checked', 'unregistered', RETRYABLE],
    ['subscription_card_checked', 'rejected', PERMANENT],
    ['card_check_failed', 'validated', DELIVERED],
    ['card_check_failed', 'unregistered', RETRYABLE],
    ['card_check_failed', 'rejected', PERMANENT],
    ['card_check_anomaly', 'validated', DELIVERED],
    ['card_check_anomaly', 'unregistered', RETRYABLE],
    ['card_check_anomaly', 'rejected', PERMANENT],
    ['card_check_refund_failed', 'validated', DELIVERED],
    ['card_check_refund_failed', 'unregistered', RETRYABLE],
    ['card_check_refund_failed', 'rejected', PERMANENT],
  ] as const)('%s stored %s → %o', ([name, schemaStatus, expected]) =>
    Effect.gen(function* () {
      const crm = crmAnswering(ack(schemaStatus));

      const result = yield* deliver(client(crm.fetch), eventOf(name));

      expect(result).toMatchObject(expected);
      expect(crm.posts).toHaveLength(1);
    }),
  );
});

const handover = {
  newPeriodEnd: '2026-12-02T00:00:00.000Z',
  days: 1,
  reason: 'handover',
  revision: 2,
};
const operatorDefer = {
  newPeriodEnd: '2026-12-06T00:00:00.000Z',
  days: 5,
  revision: 1,
};

const bonusDefer = {
  newPeriodEnd: '2027-01-26T00:00:00.000Z',
  days: 28,
  reason: 'bonus',
  revision: 3,
};

describe('makeCrmConnector — the handover defer', () => {
  it.effect.each([
    ['a handover defer', 'payment_deferred', handover, 'validated', DELIVERED],
    [
      'a handover defer',
      'payment_deferred',
      handover,
      'unregistered',
      RETRYABLE,
    ],
    ['a handover defer', 'payment_deferred', handover, 'rejected', PERMANENT],
    [
      'an operator defer',
      'payment_deferred',
      operatorDefer,
      'validated',
      DELIVERED,
    ],
    [
      'an operator defer',
      'payment_deferred',
      operatorDefer,
      'unregistered',
      DELIVERED,
    ],
    [
      'an operator defer',
      'payment_deferred',
      operatorDefer,
      'rejected',
      PERMANENT,
    ],
    ['a bonus defer', 'payment_deferred', bonusDefer, 'validated', DELIVERED],
    ['a bonus defer', 'payment_deferred', bonusDefer, 'rejected', PERMANENT],
    // Only a payment_deferred is a handover defer, whatever another payload says.
    [
      'a "handover" reason on another kind',
      'payment_cancelled',
      handover,
      'unregistered',
      DELIVERED,
    ],
  ] as const)(
    '%s stored %s → %o',
    ([, name, payload, schemaStatus, expected]) =>
      Effect.gen(function* () {
        const crm = crmAnswering(ack(schemaStatus));

        const result = yield* deliver(
          client(crm.fetch),
          event({ name, payload }),
        );

        expect(result).toMatchObject(expected);
      }),
  );
});

describe('makeCrmConnector — an unreadable 2xx', () => {
  // Nothing in such a body says whether the CRM kept the event, so it is asked again
  // later (it dedupes on `id`) — by the queue, not in a tight loop.
  it.effect.each([
    ['an HTML proxy page', '<html>502 Bad Gateway</html>'],
    ['an empty body', ''],
    ['JSON without schema_status', '{"status":"ok","event_id":"crm_evt_1"}'],
    [
      'an unknown schema_status',
      '{"status":"ok","event_id":"crm_evt_1","schema_status":"queued"}',
    ],
    [
      'a status other than ok',
      '{"status":"error","event_id":"crm_evt_1","schema_status":"validated"}',
    ],
  ] as const)('%s is a retryable failure', ([, body]) =>
    Effect.gen(function* () {
      const crm = crmAnswering({ status: 200, body });

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject(RETRYABLE);
      expect(crm.posts).toHaveLength(1);
    }),
  );
});

describe('makeCrmConnector — HTTP status', () => {
  // The answers are canned: these rows prove how the connector maps a status code, not why
  // the CRM sends it. Which refusal a status stands for (a missing scope, a rejected
  // payload) is the CRM's contract and is tested on that side.
  it.effect.each([
    ['400', 400],
    ['403', 403],
    ['404', 404],
    ['422', 422],
  ] as const)('%s is permanent, posted once', ([, status]) =>
    Effect.gen(function* () {
      const crm = crmAnswering({ status, body: '{"error":"x"}' });

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject(PERMANENT);
      expect(crm.posts).toHaveLength(1);
    }),
  );

  it.effect.each([
    ['401 (a token the operator has not fixed yet)', 401],
    ['408 (a request timeout: send it again)', 408],
  ] as const)('%s is retryable on the queue, posted once', ([, status]) =>
    Effect.gen(function* () {
      const crm = crmAnswering({ status, body: '{"error":"x"}' });

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject(RETRYABLE);
      expect(crm.posts).toHaveLength(1);
    }),
  );

  it.effect.each([
    ['500', 500],
    ['503', 503],
    ['429', 429],
  ] as const)(
    // One bounded POST per delivery attempt: retrying inside the call held the single
    // dispatcher, and every delivery behind it, for about a minute per message.
    '%s is left to the queue, posted once',
    ([, status]) =>
      Effect.gen(function* () {
        const crm = crmAnswering({ status, body: '' });

        const result = yield* deliver(client(crm.fetch), event());

        expect(result).toMatchObject(RETRYABLE);
        expect(crm.posts).toHaveLength(1);
      }),
  );

  it.effect('a network error is left to the queue, posted once', () =>
    Effect.gen(function* () {
      const crm = crmAnswering({
        networkError: new TypeError('fetch failed'),
      });

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject(RETRYABLE);
      expect(crm.posts).toHaveLength(1);
    }),
  );
});

describe('makeCrmConnector — an enabled sink missing its config', () => {
  // A delivery that waits for the operator, never a silent success: the event is still
  // owed to the CRM.
  it.effect.each([
    ['no url', { url: '' }, 'crm sink enabled without url'],
    ['no token', { token: '' }, 'crm sink enabled without token'],
    ['neither', { url: '', token: '' }, 'crm sink enabled without url, token'],
  ] as const)(
    '%s fails retryably and posts nothing',
    ([, over, expectedReason]) =>
      Effect.gen(function* () {
        const crm = crmAnswering(ack('validated'));

        const result = yield* deliver(client(crm.fetch, over), event());

        expect(result).toMatchObject({
          _tag: 'Left',
          left: { permanent: false, reason: expectedReason },
        });
        expect(crm.posts).toHaveLength(0);
      }),
  );
});

describe('makeCrmConnector — the request', () => {
  it.effect(
    'POSTs the envelope to the configured url with the three headers',
    () =>
      Effect.gen(function* () {
        const crm = crmAnswering(ack('validated'));
        const e = event({ idempotencyKey: 'idem_evt_k1' });

        yield* deliver(client(crm.fetch), e);

        expect(crm.posts).toHaveLength(1);
        expect(crm.posts[0]).toMatchObject({
          url: 'https://crm.example/api/public/v1/events',
          method: 'POST',
          body: { id: 'evt_k1:succeeded', name: 'payment_succeeded' },
        });
        expect(crm.posts[0]?.headers).toEqual({
          'Content-Type': 'application/json',
          Authorization: 'Bearer crm-token',
          'Idempotency-Key': 'idem_evt_k1',
        });
      }),
  );
});

/** A promise that settles only when `signal` aborts — a peer that went quiet. */
const stalled = <A>(signal: AbortSignal | undefined): Promise<A> =>
  new Promise<A>((_resolve, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('aborted', 'AbortError'));
    });
  });

/** A CRM that accepts the POST and then goes quiet at `where`. */
const crmStalling = (where: 'headers' | 'body') => {
  let posts = 0;
  const fetch: FetchLike = (_url, init) => {
    posts += 1;
    return where === 'headers'
      ? stalled(init.signal)
      : Promise.resolve({
          ok: true,
          status: 200,
          text: () => stalled<string>(init.signal),
        });
  };
  return { fetch, posts: () => posts };
};

/** A CRM whose `validated` answer is held until the test releases it. */
const crmHeld = () => {
  let release: () => void = () => undefined;
  const fetch: FetchLike = () =>
    new Promise((resolve) => {
      release = () => {
        resolve({
          ok: true,
          status: 200,
          text: () =>
            Promise.resolve(
              '{"status":"ok","event_id":"crm_evt_1","schema_status":"validated"}',
            ),
        });
      };
    });
  return {
    fetch,
    release: () => {
      release();
    },
  };
};

describe('makeCrmConnector — the deadline', () => {
  // The dispatcher runs one message at a time; a CRM that stops answering must cost one
  // deadline per queue attempt, not hold every delivery behind it.
  it.effect.each([
    ['no headers ever arrive', 'headers'],
    ['headers arrive and the body stalls', 'body'],
  ] as const)('%s → retryable timeout, posted once', ([, where]) =>
    Effect.gen(function* () {
      const crm = crmStalling(where);

      const result = yield* deliver(client(crm.fetch), event());

      expect(result).toMatchObject({
        _tag: 'Left',
        left: {
          permanent: false,
          reason: 'crm POST timed out after 10000ms',
        },
      });
      expect(crm.posts()).toBe(1);
    }),
  );

  it.effect('an answer one millisecond before the deadline is delivered', () =>
    Effect.gen(function* () {
      const crm = crmHeld();
      const fiber = yield* Effect.fork(
        Effect.either(makeCrmConnector(client(crm.fetch)).deliver(event())),
      );
      yield* TestClock.adjust(Duration.millis(deadlineMillis - 1));

      crm.release();
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject(DELIVERED);
    }),
  );

  it.effect('an answer held until the deadline is a timeout', () =>
    Effect.gen(function* () {
      const crm = crmHeld();
      const fiber = yield* Effect.fork(
        Effect.either(makeCrmConnector(client(crm.fetch)).deliver(event())),
      );
      yield* TestClock.adjust(Duration.millis(deadlineMillis));

      crm.release();
      const result = yield* Fiber.join(fiber);

      expect(result).toMatchObject(RETRYABLE);
    }),
  );
});

// The CRM registry (guildmaster c8bd978d) accepts exactly these two values; any other is
// stored `rejected`, which this connector dead-letters for every success kind. The union
// is pinned here so a new value cannot ship before the CRM accepts it.
const expectedCrmChargeKinds = ['scheduled', 'checkout'];

describe('charge_kind', () => {
  it('has exactly the values the CRM registry accepts', () => {
    expect([...CHARGE_KINDS].sort()).toEqual(
      [...expectedCrmChargeKinds].sort(),
    );
  });
});

describe('makeCrmConnector — kinds the CRM never receives', () => {
  // A quarantined payment is unfixed; the CRM gets it only once bound, as a success event.
  it.effect('a quarantine event is delivered without a request', () =>
    Effect.gen(function* () {
      const crm = crmAnswering(ack('validated'));

      const result = yield* deliver(
        client(crm.fetch),
        eventOf('unknown_payment_quarantined', { externalUserId: null }),
      );

      expect(result).toMatchObject(DELIVERED);
      expect(crm.posts).toHaveLength(0);
    }),
  );

  it('skips exactly the quarantine kind', () => {
    expect([...CRM_SKIPPED_KINDS]).toEqual(['unknown_payment_quarantined']);
  });
});
