# 35 — Late checkouts and refunds: where the paid-through date goes

OPERATOR decisions of 2026-12-11. P is a payment's paid-through end (`currentPeriodEnd`).
The CRM takes billing's `period_end` / `next_payment_date` as the truth for these cases,
so billing must give the same P in every case below. Billing deploys before or with the
CRM change that relies on it.

## Grace, past due, quarantine

`RENEWAL_GRACE_DAYS = 7`, then `RENEWAL_PAST_DUE_DAYS = 7` (`shared/src/schemas/payment.ts`).
Quarantine starts at P + 14 days. These are calendar windows after P, not the `PastDue`
status (the 0/1/3/5/7 retry ladder).

## A recurring checkout (`payment/domain.ts` `applyOnce`)

| The payer's newest recurring payment | Paid | The new period starts |
|---|---|---|
| live (Active/PastDue), current period not refunded | before P + 14 d | at P (stacked) |
| live, paid at or after P + 14 d | — | at the payment |
| live, its current period refunded (a refund from before this change) | — | at the payment |
| renewal failed, or cancelled (the cancel counts as withdrawn) | before P + 14 d | at P, as a fresh row |
| same, at or after P + 14 d | — | at the payment |
| same, but the period ending at P was refunded, or the refund lapsed it | — | at the payment |
| same, but a card check created it and it never took money (P was the date the payer was paid elsewhere until) | — | at the payment |
| none, or only one-time payments | — | at the payment |

A one-time checkout and a card check always count from the payment. A PastDue row with
a pending cancel still stacks at P. Promo days and cycles apply on top of the start.

## A refund (`charge/domain.ts` `revertRefundedPeriod`)

A refund takes back what its money bought, under the payment's row lock, before
`payment_refunded` is published:

| The refunded success | The end before it | Result |
|---|---|---|
| is the payment's latest extension | after the refund moment | the end and the next charge go back to it; still active |
| is the latest extension | none, or not after the refund moment | the payment is cancelled, ending (and never charged) at the refund moment |
| has a later extension on top | — | nothing changes (taking a slice out of the middle is not decided) |
| reported no window | — | nothing changes |

"The end before it" is the latest earlier success (with a window) or operator defer of the
same payment whose own money was not refunded. A second copy of the same refund finds the
end already moved and writes nothing. Lookups use the partial index of migration 0031.

The refund backfill (`charges:reprocess-refunded`) goes through the same path, so running
it reverts the payments of refunds it attributes.
