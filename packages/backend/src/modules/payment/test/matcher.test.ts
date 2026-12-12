import { it } from '@effect/vitest';
import type { Payment } from '@billing-service/shared';
import { Effect, Option } from 'effect';
import { expect } from 'vitest';

import type { Charge, ChargeStatus } from '@/modules/charge/contracts.js';
import type { PaymentRepo } from '@/modules/payment/data-access.js';
import { makeRecurringMatcher } from '@/modules/payment/matcher.js';

const sub: Payment = {
  id: '11111111-1111-1111-1111-111111111111',
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P1M',
  status: 0,
  recurring: true,
  currentPeriodStart: new Date(0),
  currentPeriodEnd: new Date(0),
  nextPaymentDate: new Date(0),
  recurringTokenRef: 'tok',
  firstFailureAt: null,
  retryAttempt: 0,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const die = () => Effect.die('unused');
const repo = (found: Payment | null): PaymentRepo => ({
  transaction: (effect) => effect,
  lockPayer: () => Effect.void,
  lockById: () => Effect.die('unused'),
  findById: () =>
    Effect.succeed(found === null ? Option.none() : Option.some(found)),
  findActiveRecurringByExternalUser: die,
  findDue: die,
  findUpcomingForNotice: die,
  insert: die,
  extend: die,
  advanceAfterSuccess: die,
  recordRetry: die,
  markRenewalFailed: die,
  findByExternalUser: die,
  recordExtension: () => Effect.void,
  resumeFacts: die,
  findByContactName: die,
  listAll: die,
  requestCancel: die,
  clearCancelRequest: die,
  markCancelledLapsed: die,
  cancelUpstream: die,
  defer: die,
  deferCharge: die,
  markFirstMoney: () => Effect.void,
  updateToken: die,
  setMethod: die,
  clearToken: die,
  setEmail: () => Effect.succeed(0),
  renameExternalUser: die,
});

const event = (
  externalRef: string,
  status: ChargeStatus = 'succeeded',
): Charge => ({
  source: 'wayforpay_charge',
  idemKey: 'k',
  externalRef,
  externalUserId: null,
  amount: 30000,
  currency: 0,
  status,
  occurredAt: new Date(0),
  payload: {},
});

it.effect('matches our sub_<id>_ orderReference to the payment', () =>
  makeRecurringMatcher(repo(sub))(event(`sub_${sub.id}_1700000000`)).pipe(
    Effect.map((result) => {
      expect(result.matched).toBe(true);
      if (result.matched) {
        expect(result.kind).toBe('recurring');
        expect(result.subscriptionId).toBe(sub.id);
      }
    }),
  ),
);

it.effect('does not match a legacy _WFPREG reference', () =>
  makeRecurringMatcher(repo(sub))(event('order_WFPREG-123-1')).pipe(
    Effect.map((result) => {
      expect(result.matched).toBe(false);
    }),
  ),
);

it.effect('does not match a non-succeeded charge', () =>
  makeRecurringMatcher(repo(sub))(event(`sub_${sub.id}_1`, 'failed')).pipe(
    Effect.map((result) => {
      expect(result.matched).toBe(false);
    }),
  ),
);

// A plan or method changed while the charge message waited (P1M→P3M, card→crypto) must not
// rewrite what the scheduler charged: the snapshot's terms win over the row's.
it.effect(
  'takes the charged period and method from the scheduler snapshot, not the row',
  () =>
    makeRecurringMatcher(repo({ ...sub, period: 'P3M', method: 1 }))({
      ...event(`sub_${sub.id}_1700000000`),
      settlement: {
        period: 'P1M',
        method: 0,
        periodStart: new Date('2026-01-01T00:00:00Z'),
        periodEnd: new Date('2026-02-01T00:00:00Z'),
        nextPaymentDate: new Date('2026-02-01T00:00:00Z'),
        metadata: null,
      },
    }).pipe(
      Effect.map((result) => {
        expect(result).toMatchObject({ period: 'P1M', method: 0 });
      }),
    ),
);

it.effect('without a snapshot, the charged terms are the row as it is', () =>
  makeRecurringMatcher(repo({ ...sub, period: 'P3M', method: 1 }))(
    event(`sub_${sub.id}_1700000000`),
  ).pipe(
    Effect.map((result) => {
      expect(result).toMatchObject({ period: 'P3M', method: 1 });
    }),
  ),
);
