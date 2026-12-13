import { describe, expect, it } from 'vitest';

import { refundRevert, type RefundTarget } from '@/modules/payment/domain.js';

/*
 * What a refund does to the payment it reverses (OPERATOR 2026-12-11): the extension that
 * order bought is taken back, so the payment ends where it ended before that order and
 * it is cancelled from the refund moment (a refund means a cancel). When nothing paid
 * remains at the refund moment, the payment lapses from that moment. Days a deferral
 * granted after that order stay: the refunded money did not buy them. Only the extension
 * that bought the current end is taken back — decided by which extension it is, never by comparing dates; a refund of
 * any other order leaves the payment as it is.
 */

const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const target = (overrides: Partial<RefundTarget>): RefundTarget => ({
  currentExtensionId: 'ext-b',
  extensionId: 'ext-b',
  endBefore: at('2026-12-20'),
  endAfter: at('2027-01-17'),
  currentEnd: at('2027-01-17'),
  previousExtensionId: 'ext-a',
  legacyCurrent: false,
  live: true,
  ...overrides,
});

const cases: {
  role: string;
  target: RefundTarget;
  refundAt: Date;
  expected: ReturnType<typeof refundRevert>;
}[] = [
  {
    role: 'the current extension refunded with days left returns to the end before it, cancelled from the refund',
    target: target({}),
    refundAt: at('2026-12-16'),
    expected: {
      kind: 'restore',
      end: at('2026-12-20'),
      currentExtensionId: 'ext-a',
      at: at('2026-12-16'),
    },
  },
  {
    role: 'the current extension refunded after a deferral keeps the deferred days on top of the end before it',
    target: target({ currentEnd: at('2027-01-20') }),
    refundAt: at('2026-12-16'),
    expected: {
      kind: 'restore',
      end: at('2026-12-23'),
      currentExtensionId: 'ext-a',
      at: at('2026-12-16'),
    },
  },
  {
    role: 'deferred days that carry the end before it past the refund moment restore it',
    target: target({ currentEnd: at('2027-01-20') }),
    refundAt: at('2026-12-22'),
    expected: {
      kind: 'restore',
      end: at('2026-12-23'),
      currentExtensionId: 'ext-a',
      at: at('2026-12-22'),
    },
  },
  {
    role: 'the order that created the payment refunded lapses from the refund',
    target: target({ endBefore: null, previousExtensionId: null }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'lapse', at: at('2026-12-16') },
  },
  {
    role: 'the order that created the payment refunded after a deferral keeps the deferred days from the refund moment',
    target: target({
      endBefore: null,
      previousExtensionId: null,
      currentEnd: at('2027-01-20'),
    }),
    refundAt: at('2026-12-16'),
    expected: {
      kind: 'restore',
      end: at('2026-12-19'),
      currentExtensionId: null,
      at: at('2026-12-16'),
    },
  },
  {
    role: 'an end before it already passed lapses from the refund',
    target: target({}),
    refundAt: at('2026-12-22'),
    expected: { kind: 'lapse', at: at('2026-12-22') },
  },
  {
    role: 'an end before it equal to the refund moment lapses',
    target: target({}),
    refundAt: at('2026-12-20'),
    expected: { kind: 'lapse', at: at('2026-12-20') },
  },
  {
    role: 'a refund of an order a newer payment stacked on changes nothing',
    target: target({ currentExtensionId: 'ext-c' }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
  {
    role: 'a refund of an order after a refund lapsed the payment changes nothing',
    target: target({ currentExtensionId: null }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
  {
    role: 'an order from before extensions that bought the current end marks it refunded, cancelled from the refund',
    target: target({
      currentExtensionId: null,
      extensionId: null,
      legacyCurrent: true,
    }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'legacy', at: at('2026-12-16'), live: true },
  },
  {
    role: 'an order from before extensions that bought the end of a payment no longer renewing is marked as not live',
    target: target({
      currentExtensionId: null,
      extensionId: null,
      legacyCurrent: true,
      live: false,
    }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'legacy', at: at('2026-12-16'), live: false },
  },
  {
    role: 'the current extension of a payment no longer renewing keeps its dates and is marked as not live',
    target: target({ live: false }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'legacy', at: at('2026-12-16'), live: false },
  },
  {
    role: 'an older extension of a payment no longer renewing changes nothing',
    target: target({ live: false, extensionId: 'ext-a' }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
  {
    role: 'an order from before extensions that did not buy the current end changes nothing',
    target: target({ extensionId: null, legacyCurrent: false }),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
];

describe('refundRevert', () => {
  it.each(cases)('$role', ({ target: t, refundAt, expected }) => {
    const decision = refundRevert(t, refundAt);

    expect(decision).toEqual(expected);
  });
});
