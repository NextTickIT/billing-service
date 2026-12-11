import {
  type CreatePayment,
  type Payment,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Option } from 'effect';
import { describe, expect, it } from 'vitest';

import type { PaymentRepo } from '@/modules/payment/data-access.js';
import { createOrExtend } from '@/modules/payment/domain.js';

/*
 * A new checkout from someone whose subscription ran out unpaid (OPERATOR 2026-12-11).
 * P = the previous paid-until, 2026-12-07T00:00Z. Grace is 7 days and past due 7 more, so
 * a checkout paid before P + 14 days (2026-12-21T00:00Z) extends from P with no drift,
 * after an explicit cancel too (the cancel counts as withdrawn). At or after it
 * (quarantine), when the period that ended at P was refunded, or with no earlier
 * subscription, the period counts from the payment moment.
 */

const at = (iso: string) => new Date(iso);
const previousEnd = at('2026-12-07T00:00:00.000Z');

const makePayment = (overrides: Partial<Payment> = {}): Payment => ({
  id: 'sub_old',
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P28D',
  status: PaymentStatus.RenewalFailed,
  recurring: true,
  currentPeriodStart: at('2026-11-09T00:00:00.000Z'),
  currentPeriodEnd: previousEnd,
  nextPaymentDate: at('2026-12-14T00:00:00.000Z'),
  recurringTokenRef: 'tok',
  firstFailureAt: previousEnd,
  retryAttempt: 4,
  cancelRequestedAt: null,
  metadata: null,
  createdAt: at('2026-11-09T00:00:00.000Z'),
  updatedAt: at('2026-12-14T00:00:00.000Z'),
  ...overrides,
});

const makeCheckout = (paidAt: string) => ({
  externalUserId: 'sp:1',
  amount: 30000,
  currency: 0,
  method: 0,
  period: 'P28D',
  recurring: true,
  recurringTokenRef: 'tok_new',
  paidAt: at(paidAt),
});

/** No live payment; `history` is what the user holds, newest first; `refunded` names the
 * payments whose current period's money went back. */
const repoWith = (
  history: readonly Payment[],
  refunded: readonly string[] = [],
) => {
  const inserted: CreatePayment[] = [];
  const repo = {
    findActiveRecurringByExternalUser: () => Effect.succeed(Option.none()),
    findByExternalUser: () => Effect.succeed(history),
    isCurrentPeriodRefunded: (id: string) =>
      Effect.succeed(refunded.includes(id)),
    insert: (input: CreatePayment) =>
      Effect.sync(() => {
        inserted.push(input);
        return { ...input, id: 'sub_new', cancelRequestedAt: null };
      }),
    markFirstMoney: () => Effect.void,
  } as unknown as PaymentRepo;
  return { repo, inserted };
};

const cancelled = (overrides: Partial<Payment> = {}) =>
  makePayment({
    status: PaymentStatus.Cancelled,
    cancelRequestedAt: at('2026-12-01T00:00:00.000Z'),
    ...overrides,
  });

const lapseCases: {
  role: string;
  history: Payment[];
  refunded?: string[];
  paidAt: string;
  expectedStart: string;
  expectedEnd: string;
}[] = [
  {
    role: 'in grace extends from the old paid-until',
    history: [makePayment()],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'in past due extends from the old paid-until (the 17 Dec example)',
    history: [makePayment()],
    paidAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'just before quarantine extends from the old paid-until',
    history: [makePayment()],
    paidAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'exactly when quarantine starts counts from the payment',
    history: [makePayment()],
    paidAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'long into quarantine counts from the payment',
    history: [makePayment()],
    paidAt: '2027-02-01T00:00:00.000Z',
    expectedStart: '2027-02-01T00:00:00.000Z',
    expectedEnd: '2027-03-01T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel extends from the old paid-until, as if withdrawn',
    history: [cancelled()],
    paidAt: '2026-12-17T09:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel, just before quarantine, extends from the old paid-until',
    history: [cancelled()],
    paidAt: '2026-12-20T23:59:59.999Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'after an explicit cancel, exactly when quarantine starts, counts from the payment',
    history: [cancelled()],
    paidAt: '2026-12-21T00:00:00.000Z',
    expectedStart: '2026-12-21T00:00:00.000Z',
    expectedEnd: '2027-01-18T00:00:00.000Z',
  },
  {
    role: 'after a failed renewal that also carries a cancel request extends from the old paid-until',
    history: [
      makePayment({ cancelRequestedAt: at('2026-12-09T00:00:00.000Z') }),
    ],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'whose last period was refunded counts from the payment',
    history: [makePayment()],
    refunded: ['sub_old'],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'whose cancelled last period was refunded counts from the payment',
    history: [cancelled()],
    refunded: ['sub_old'],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'whose newest subscription ended long ago ignores an older one ending at P',
    history: [
      cancelled({
        id: 'sub_newer',
        currentPeriodEnd: at('2026-11-01T00:00:00.000Z'),
      }),
      makePayment(),
    ],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'with only a one-time payment before counts from the payment',
    history: [makePayment({ recurring: false })],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
  {
    role: 'with a one-time payment newer than the failed subscription extends from the subscription',
    history: [makePayment({ id: 'one_time', recurring: false }), makePayment()],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-07T00:00:00.000Z',
    expectedEnd: '2027-01-04T00:00:00.000Z',
  },
  {
    role: 'from a first-time payer counts from the payment',
    history: [],
    paidAt: '2026-12-10T12:00:00.000Z',
    expectedStart: '2026-12-10T12:00:00.000Z',
    expectedEnd: '2027-01-07T12:00:00.000Z',
  },
];

describe('a checkout after an unpaid lapse', () => {
  it.each(lapseCases)(
    '$role',
    ({ history, refunded, paidAt, expectedStart, expectedEnd }) => {
      const { repo, inserted } = repoWith(history, refunded);

      const result = Effect.runSync(createOrExtend(repo)(makeCheckout(paidAt)));

      expect(result.created).toBe(true);
      expect(result.periodStart).toEqual(at(expectedStart));
      expect(result.periodEnd).toEqual(at(expectedEnd));
      expect(result.nextPaymentDate).toEqual(at(expectedEnd));
      expect(inserted[0]?.currentPeriodStart).toEqual(at(expectedStart));
      expect(inserted[0]?.currentPeriodEnd).toEqual(at(expectedEnd));
      expect(inserted[0]?.nextPaymentDate).toEqual(at(expectedEnd));
    },
  );

  it('several cycles in past due run from the old paid-until as one duration', () => {
    const { repo } = repoWith([makePayment({ period: 'P1M' })]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        period: 'P1M',
        cycles: 3,
      }),
    );

    expect(result.periodEnd).toEqual(at('2027-03-07T00:00:00.000Z'));
  });

  it('a promo bonus in past due lands after the period that runs from the old paid-until', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        promoBonus: 'P7D',
      }),
    );

    expect(result.periodEnd).toEqual(at('2027-01-11T00:00:00.000Z'));
  });

  it('a one-time checkout in past due still counts from the payment', () => {
    const { repo } = repoWith([makePayment()]);

    const result = Effect.runSync(
      createOrExtend(repo)({
        ...makeCheckout('2026-12-17T09:00:00.000Z'),
        recurring: false,
      }),
    );

    expect(result.periodStart).toEqual(at('2026-12-17T09:00:00.000Z'));
  });
});
