import { describe, expect, it } from 'vitest';

import { refundRevert } from '@/modules/payment/domain.js';

/*
 * What a refund does to the payment it reverses (OPERATOR 2026-12-11): the extension that
 * money bought is taken back, so the payment ends where it ended before that payment and
 * the next charge falls there. When nothing paid remains at the refund moment, the
 * payment lapses from that moment. Only the latest extension is taken back; a refund of
 * an older charge leaves the payment as it is.
 */

const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const cases: {
  role: string;
  currentEnd: Date;
  refundedEnd: Date | null;
  previousEnd: Date | null;
  refundAt: Date;
  expected: ReturnType<typeof refundRevert>;
}[] = [
  {
    role: 'an early renewal refunded with days left returns to the old date, still active',
    currentEnd: at('2027-01-17'),
    refundedEnd: at('2027-01-17'),
    previousEnd: at('2026-12-20'),
    refundAt: at('2026-12-16'),
    expected: { kind: 'restore', end: at('2026-12-20') },
  },
  {
    role: 'the only period refunded lapses from the refund',
    currentEnd: at('2027-01-17'),
    refundedEnd: at('2027-01-17'),
    previousEnd: null,
    refundAt: at('2026-12-16'),
    expected: { kind: 'lapse', at: at('2026-12-16') },
  },
  {
    role: 'a restored date already passed lapses from the refund',
    currentEnd: at('2027-01-17'),
    refundedEnd: at('2027-01-17'),
    previousEnd: at('2026-12-20'),
    refundAt: at('2026-12-22'),
    expected: { kind: 'lapse', at: at('2026-12-22') },
  },
  {
    role: 'a restored date equal to the refund moment lapses',
    currentEnd: at('2027-01-17'),
    refundedEnd: at('2027-01-17'),
    previousEnd: at('2026-12-20'),
    refundAt: at('2026-12-20'),
    expected: { kind: 'lapse', at: at('2026-12-20') },
  },
  {
    role: 'a refund of an older charge, with a later extension on top, changes nothing',
    currentEnd: at('2027-02-14'),
    refundedEnd: at('2027-01-17'),
    previousEnd: at('2026-12-20'),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
  {
    role: 'a refund of a success that reported no window changes nothing',
    currentEnd: at('2027-01-17'),
    refundedEnd: null,
    previousEnd: at('2026-12-20'),
    refundAt: at('2026-12-16'),
    expected: { kind: 'none' },
  },
];

describe('refundRevert', () => {
  it.each(cases)(
    '$role',
    ({ currentEnd, refundedEnd, previousEnd, refundAt, expected }) => {
      const decision = refundRevert(
        { currentEnd, refundedEnd, previousEnd },
        refundAt,
      );

      expect(decision).toEqual(expected);
    },
  );
});
