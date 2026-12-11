import { SqlClient } from '@effect/sql';
import { Effect } from 'effect';

/**
 * Migration 0031 — `domain_events_refunds`: the refunds of one payment, looked up by every
 * checkout that may resume or stack onto a payment (`PaymentRepo.resumeFacts`) and by
 * every refund that takes back the time it bought (`ChargeRepo.refundedPeriodFacts`).
 * Partial on `payment_refunded`, so it holds only refunds and stays small.
 *
 * A plain CREATE INDEX blocks writes to `domain_events` while it scans the table (it reads
 * every row, though it keeps only the refunds); the outbox waits that long. No column
 * changes, so the previous image runs unchanged.
 */
export default Effect.flatMap(SqlClient.SqlClient, (sql) =>
  sql`CREATE INDEX IF NOT EXISTS domain_events_refunds ON domain_events ("aggregateId") WHERE name = 'payment_refunded'`.pipe(
    Effect.asVoid,
  ),
);
