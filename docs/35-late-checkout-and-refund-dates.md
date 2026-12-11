# 35 — Late payments and refunds: where the paid-through date goes

OPERATOR decisions of 2026-12-11. P is a payment's paid-through end (`currentPeriodEnd`).
The CRM takes billing's `period_end` / `next_payment_date` as the truth for these cases,
so billing must give the same P in every case below. Billing deploys before or with the
CRM change that relies on it.

## Grace, past due, quarantine

`RENEWAL_GRACE_DAYS = 7`, then `RENEWAL_PAST_DUE_DAYS = 7` (`shared/src/schemas/payment.ts`).
Quarantine starts at P + 14 days. These are calendar windows after P, not the `PastDue`
status (the 0/1/3/5/7 retry ladder).

## Which order bought the end (`payment_extensions`, migration 0031)

Every order whose money moves a payment's end records one `payment_extensions` row: the
order reference, the end before it (`endBefore`: NULL for the order that created the
payment, except a fresh payment that resumed a lapsed one records that payment's end P;
NULL too for an order credited onto time a refund had taken back, `periodRefunded`), the
end after it, and the extension that was current before it. The payment
points at the one that bought its current end (`payments."currentExtensionId"`).
Writers: a checkout that creates or stacks (`createOrExtend`), a renewal and an arrears
card change (`advanceLocked`). A card check bought nothing and records nothing.

`payments."periodRefunded"`: a refund took back the money behind the current end. New
money clears it.

## A recurring checkout (`payment/domain.ts` `applyOnce`)

| The payer's recurring payment (live; else the one with the latest end) | Paid | The new period starts |
|---|---|---|
| live (Active/PastDue), current period not refunded | before P + 14 d | at P (stacked) |
| live, paid at or after P + 14 d | — | at the payment |
| live, `periodRefunded` (marked by migration 0031 or a pre-0031 order's refund) | — | at the payment |
| renewal failed, or cancelled (the cancel counts as withdrawn) | before P + 14 d | at the later of P and the session's `startsAt` (the legacy paid-until), past or future, as a fresh row |
| same, at or after P + 14 d | — | at the payment, or at a later future `startsAt` |
| same, but `periodRefunded` (its time was refunded, or a refund lapsed it) | — | at the payment, or at a later future `startsAt` |
| same, but a card check created it and it never took money (P was the date the payer was paid elsewhere until) | — | at the payment |
| none, or only one-time payments | — | at the payment, or at a later `startsAt` |

A one-time checkout and a card check always count from the payment. A PastDue row with
a pending cancel still stacks at P. Promo days and cycles apply on top of the start.

"The latest end" picks the row that holds the real paid-until, not the newest row: a row
created later and closed early (a campaign purchase cancelled for an offer) never shadows
it. When ends tie, a row that took money outranks an unpaid card check, so a card check's
promise never hides the paid row (both end 7 Dec, paid 17 Dec → 7 Dec..4 Jan).

A future `startsAt` is a planned first start, not a late payment: the CRM's WayForPay
migration sets it to the payer's legacy paid-until, and it is the only caller that sets
one. Before P + 14 d the period starts at the later of the resumed P and `startsAt`,
past or future: `startsAt` is the payer's legacy paid-until, and paid time is never cut
(P28D: P = 7 Dec, paid 17 Dec, `startsAt` 25 Dec → 25 Dec..22 Jan; P = 7 Dec, paid 17 Dec,
`startsAt` 10 Dec → 10 Dec..7 Jan; P = 20 Dec, paid 10 Dec, `startsAt` 15 Dec →
20 Dec..17 Jan). At or after P + 14 d nothing is resumed: a future `startsAt` beats the
payment (P = 7 Dec, paid 21 Dec, `startsAt` 25 Dec → 25 Dec..22 Jan) and a past one is
ignored (P = 7 Dec, paid 21 Dec, `startsAt` 15 Dec → 21 Dec..18 Jan).
The general checkout API still accepts a future `startsAt` from any caller: that only the
migration sets one is a fact about today's callers, and nothing enforces it.

## A renewal or arrears card change (`advanceLocked`)

The same rule: stacked on P before P + 14 d; counted from the charge at or after it, or
when `periodRefunded` (P = 7 Dec, a 28-day renewal credited 21 Dec → 18 Jan).

A payment the client made (an arrears card change) withdraws a pending cancel, as a
checkout does. Our own scheduled charge keeps any cancel present when it credits
(`advanceLocked(..., keepCancel = true)`), with no clock comparison: the scheduler only
charges a row with no cancel, so a cancel there now came while the charge was in flight,
and the client's last act was cancelling. They keep the period the charge paid for and lapse at its end.

## Known, left as is

- A period of 14 days or less resumed near P + 14 d can already be due when credited (P
  plus the period is not after the payment), so the next charge is due at once.
- A card check that never took money and lapsed: a new checkout counts from the payment,
  but an arrears card change on that row stacks at its P (the arrears path does not read
  the card-check fact).

## A refund (`charge/domain.ts` `revertRefundedPeriod`)

A refund takes back the extension its order bought, under the payment's row lock, before
`payment_refunded` is published. Decided by which extension is current, never by
comparing dates:

| The refunded order | The end before it | Result |
|---|---|---|
| bought the current end | after the refund moment (counting days deferred since the order) | the end and the next charge date go back to it, plus any days deferred since the order, its extension is current again, and the payment is cancelled from the refund moment (`cancelRequestedAt`), whether or not it was cancelled before |
| bought the current end | none (it created the payment), or not after the refund moment | the payment is cancelled, ending (and never charged) at the refund moment; `periodRefunded` |
| bought an earlier end (a newer order stacked on it, or a refund already lapsed the payment) | — | nothing changes (taking a slice out of the middle is not decided) |
| is from before 0031 and bought the current end (its success is the payment's latest with a window) | — | the dates stay (what it bought is unknown); `periodRefunded`, and the payment is cancelled from the refund moment unless already cancelled |
| is from before 0031 and did not | — | nothing changes |

A refund means a cancel (OPERATOR 2026-12-11). After a restore, access lasts until the
restored end; the scheduler never charges there: as after an explicit cancel, it lapses
the payment instead (status Cancelled). A checkout before that end + 14 d resumes from it
and withdraws the cancel, as for any cancel: stacked while the row is still live, a fresh
row from the restored end once it lapsed. `nextPaymentDate` stays at the restored end (the
column is NOT NULL; the pending cancel, not the date, is what stops the charge).

A refund takes back exactly the time its order bought. A deferral moves the end without
a new extension, so its days stay: P 20 Dec, a renewal to 17 Jan, deferred +3 to 20 Jan,
the renewal refunded on 25 Dec → 23 Dec, cancelled. When the order created the payment or
was credited onto refunded time, nothing paid precedes it and the payment lapses at the
refund, deferred days included.

A payment credited onto a period a pre-0031 refund marked refunded counts from the
payment and records no end before it, so its own refund lapses the payment: the refunded
end never returns. A card check's 1 USD verify refund is settled by the card-check step
and never reaches this path (no fixed success, no `payment_refunded`).

A copy of a refund whose `payment_refunded` is already stored takes nothing back. Example:
A to 20 Dec; B stacked on 15 Dec to 20 Jan; a refund of A on 16 Dec changes nothing; a
refund of B on 17 Dec restores 20 Dec.

The refund backfill (`charges:reprocess-refunded`) goes through the same path, so running
it reverts the payments of refunds it attributes.

A fresh payment that resumed a lapsed one records that payment's end P as the end before
it, so a refund with P still ahead (a cancel with time left, withdrawn by paying) puts the
fresh payment back at P, cancelled from the refund — the date the CRM restores for the
contact.

Billing keeps these dates per payment; the CRM takes the maximum over the contact's
subscriptions. Example: A renews sub-1 to 17 Jan (from its end E), sub-2 ends 20 Dec, A
is refunded: billing puts sub-1 back at E, cancelled (or lapses it at the refund when E
is not after it) and leaves sub-2 at 20 Dec; the CRM's max(E, 20 Dec) is the later of
those two billing dates.

### What `payment_refunded` reports (CRM contract)

Billing posts the payment as the refund left it, so the CRM reads billing's dates instead
of mirroring the extensions. On the CRM wire (`sinks/crm-standard.ts`), next to the keys
it already carries:

| Key | Type | Meaning |
|---|---|---|
| `subscription_id` | string | the payment the refunded charge was fixed to (`aggregateId`); always present |
| `period_end` | string, ISO-8601 UTC | the payment's `currentPeriodEnd` after the revert: the restored end, the refund moment when it lapsed, or the unchanged end of a pre-0031 order |
| `cancelled` | boolean | whether a cancel is pending after the revert; `true` for every revert, since a refund means a cancel |

`period_end` and `cancelled` are absent when the refund moved nothing: an older order,
one a newer payment stacked on, a repeated copy, or a refund stored before billing
reported them. The CRM keeps the contact's dates as they are then. The stored domain
event carries the same facts in camelCase (`periodEnd`, `cancelled`). The values come
from the revert UPDATE's `RETURNING`, not from a second read.

### Pre-0031 refunds still live (OPERATOR, not run)

Before 0031 a refund changed no dates and set no cancel. A payment whose current period
was refunded then is still live and will be charged at its end. Fixing these rows is a
prod data change, so it is for OPERATOR. The count below is a dry run and has not been
run against prod. After 0031 is deployed (its backfill sets `periodRefunded`):

```sql
SELECT count(*) FROM payments
WHERE "periodRefunded" AND recurring
  AND status IN (0, 1)            -- Active, PastDue
  AND "cancelRequestedAt" IS NULL;
```

Before the deploy, the same set is the migration's backfill condition:

```sql
SELECT count(*) FROM payments p
WHERE p.recurring AND p.status IN (0, 1) AND p."cancelRequestedAt" IS NULL
  AND NOT (p."firstCharge" = 'card_check' AND p."firstMoneyAt" IS NULL)
  AND (SELECT s.id FROM domain_events s
       WHERE s."aggregateId" = p.id::text
         AND s.name IN ('initial_payment_succeeded', 'recurring_payment_succeeded',
                        'one_time_purchase_succeeded')
         AND s.payload->>'periodEnd' IS NOT NULL
       ORDER BY s."createdAt" DESC, s.id DESC LIMIT 1)
      IN (SELECT x.payload->>'originalEventId' FROM domain_events x
          WHERE x.name = 'payment_refunded' AND x."aggregateId" = p.id::text);
```

## Proof on Postgres

`src/modules/charge/test/refund.e2e.ts`, the `refund dates:` scenarios (`npm run test:e2e`,
Docker): the extension writes, the locked refund target, the revert UPDATEs and
`periodRefunded`, through the real pipeline — B4 above, restore → same-end renewal →
checkout, a refunded early renewal cancelled and lapsed uncharged at the restored end
then resumed by a checkout, a refund of a payment that resumed a cancelled one, a refund
copy after a newer payment, a repurchase after a whole refund, a pre-0031 order
(cancelled, then a payment and its refund lapse it), a refund after a deferral, what
`payment_refunded` reports (restored end or refund moment, and the cancel), and a
renewal at P + 14 d. `test/e2e/card-check-charge.e2e.ts` proves the verify refund leaves
the card-checked payment untouched.
