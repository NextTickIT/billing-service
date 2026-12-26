import { describe, expect, it } from '@effect/vitest';
import { PaymentStatus } from '@billing-service/shared';

import {
  type BonusTarget,
  bonusDecision,
  isBonusDays,
} from '@/modules/payment/domain.js';

const DAY = 24 * 3_600_000;
const NOW = new Date('2026-12-26T10:00:00Z').getTime();

const target = (over: Partial<BonusTarget> = {}): BonusTarget => ({
  status: PaymentStatus.Active,
  cancelRequestedAt: null,
  nextPaymentDate: new Date(NOW + 10 * DAY),
  ...over,
});

describe('isBonusDays: the days one bonus may add', () => {
  it.each([
    ['a negative number', -1, false],
    ['zero', 0, false],
    ['the shortest bonus', 1, true],
    ['the longest bonus', 30, true],
    ['one day past the longest', 31, false],
  ])('%s', (_label, days, expected) => {
    const accepted = isBonusDays(days);

    expect(accepted).toBe(expected);
  });
});

describe('bonusDecision: what a bonus defer does to a payment', () => {
  it('an active payment with a charge ahead is deferred', () => {
    const decision = bonusDecision(target(), NOW);

    expect(decision).toEqual({ kind: 'defer' });
  });

  it.each([
    ['past due', PaymentStatus.PastDue],
    ['renewal failed', PaymentStatus.RenewalFailed],
    ['cancelled', PaymentStatus.Cancelled],
  ])('a %s payment is refused and names its status', (_label, status) => {
    const decision = bonusDecision(target({ status }), NOW);

    expect(decision).toMatchObject({
      kind: 'refuse',
      code: 'not_active',
      paymentStatus: status,
    });
  });

  it('an active payment with a cancel requested is refused', () => {
    const decision = bonusDecision(
      target({ cancelRequestedAt: new Date(NOW - DAY) }),
      NOW,
    );

    expect(decision).toMatchObject({ kind: 'refuse', code: 'cancelling' });
  });

  it.each([
    ['due a millisecond ago', -1, { kind: 'refuse', code: 'charge_in_flight' }],
    ['due exactly now', 0, { kind: 'refuse', code: 'charge_in_flight' }],
    ['due in a millisecond', 1, { kind: 'defer' }],
  ])('a payment %s', (_label, offset, expected) => {
    const decision = bonusDecision(
      target({ nextPaymentDate: new Date(NOW + offset) }),
      NOW,
    );

    expect(decision).toMatchObject(expected);
  });
});

describe('bonusDecision: a lasting refusal wins over the retryable one', () => {
  // The caller retries `charge_in_flight` and gives up on the other two, so a due payment
  // that will never take a bonus must say why.
  it.each([
    [
      'a due cancelling payment',
      target({
        cancelRequestedAt: new Date(NOW - DAY),
        nextPaymentDate: new Date(NOW),
      }),
      'cancelling',
    ],
    [
      'a due past-due payment',
      target({
        status: PaymentStatus.PastDue,
        nextPaymentDate: new Date(NOW),
      }),
      'not_active',
    ],
    [
      'a cancelled payment with its cancel stamp',
      target({
        status: PaymentStatus.Cancelled,
        cancelRequestedAt: new Date(NOW - DAY),
      }),
      'not_active',
    ],
  ])('%s', (_label, refused, expectedCode) => {
    const decision = bonusDecision(refused, NOW);

    expect(decision).toMatchObject({ kind: 'refuse', code: expectedCode });
  });
});
