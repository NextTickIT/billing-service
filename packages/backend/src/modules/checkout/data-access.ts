import { SqlClient } from '@effect/sql';
import type { SqlError } from '@effect/sql';
import {
  cardCheckMethodOf,
  type CheckoutClosedReason,
  CheckoutSession,
  CheckoutSessionKind,
  CheckoutSessionStatus,
  firstChargeOf,
  type NewCheckoutSession,
  PaymentMethod,
  PaymentStatus,
} from '@billing-service/shared';
import { Effect, Option } from 'effect';

import { columnList } from '@/infra/db/columns.js';

export interface CheckoutRepo {
  /**
   * Insert a session, keyed on `idempotencyKey` via INSERT … ON CONFLICT DO NOTHING:
   * returns true when THIS call inserted the row, false when a session for that key
   * already exists (a retry or a concurrent create that lost the race). A null key never
   * conflicts (the unique index is partial), so a key-less insert always returns true.
   */
  readonly insert: (
    input: NewCheckoutSession,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly findById: (
    id: string,
  ) => Effect.Effect<Option.Option<CheckoutSession>, SqlError.SqlError>;
  /**
   * Whether a session was ever handed to a provider: it is Pending or Completed, or it
   * carries `firstSentToProviderAt` (stamped by the first claim, never cleared, so a
   * release cannot hide it) or, for a row claimed before that column, `claimedAt`.
   * False for an unknown id.
   */
  readonly everSentToProvider: (
    id: string,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** The session an idempotency key maps to (for replaying a deduped create). */
  readonly findByIdempotencyKey: (
    key: string,
  ) => Effect.Effect<Option.Option<CheckoutSession>, SqlError.SqlError>;
  /**
   * Re-issue a lapsed checkout: return the id of the user's existing live session on
   * these exact terms, or insert `input` and return its id.
   *
   * Serialized per user by an advisory lock, and reusing a live session rather than
   * minting beside it, because every mint here becomes a real provider order. Without
   * both, the buyer's link still carries the OLD id, so every further Pay click — and
   * every extra tab — would mint another payable order for the same intent.
   *
   * Terms are matched, not just liveness: handing back a session at a different amount
   * or period would silently charge something other than what this link promised. So
   * are `renewal`, `options`, `origin`, `renewalOf`, `startsAt`, `payableUntil` and
   * `lockMethod`: a replacement for one subscription is never handed to a link for another
   * on the same terms, a reused session starts the period where this one would, and a
   * method-locked replacement (prolong or `lockMethod`) is reused only for the same method.
   */
  readonly reissueLapsed: (
    input: NewCheckoutSession,
  ) => Effect.Effect<string, SqlError.SqlError>;
  /**
   * Atomically claim a payable session for payment: record the chosen method and move
   * it to `pending`, but ONLY from `created`. The session id is the idempotency key —
   * a second concurrent or repeat /pay (button spam, two tabs) finds the row no longer
   * `created` and loses the claim, so exactly one caller mints exactly one provider
   * order per session. Returns true iff this call won the claim.
   *
   * A `prolong` or `lockMethod` session is method-locked: the claim also loses when
   * `method` differs from the session's. This is the SQL backstop behind the route's own check, so a race
   * can never switch a locked session to another method.
   *
   * `at` is stamped into `"claimedAt"` (SQL-only, not on `CheckoutSession`): the near-due
   * pay-now guard reads it to hold back a charge the buyer is paying right now. The first
   * claim also stamps `"firstSentToProviderAt"`, which no release or re-claim changes: a
   * claim is the hand-out (the form or crypto order follows it in the same request), so a
   * claim whose crypto mint then fails still counts — erring towards "a payment may land".
   */
  readonly claimForPayment: (
    id: string,
    method: number,
    at: Date,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /**
   * Claim a method-less change session for a pick that takes effect with no payment (the
   * page flip, docs/32 §7): record `method` and complete it, but ONLY from `created` with
   * no method yet. Like `claimForPayment` the session id is the idempotency key — a
   * double click loses here, so the flip it guards runs once. True iff this call won.
   */
  readonly claimAsApplied: (
    id: string,
    method: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /**
   * Release a claim back to `created` after the provider mint failed, so the buyer can
   * retry (or pick another method) instead of the session bricking in `pending`. Only a
   * still-`pending` row is reopened — a callback that completed the session meanwhile is
   * never reverted. A Pending row was handed out, so the release first records that in
   * `"firstSentToProviderAt"` (unless already set), in the same statement.
   */
  readonly releasePending: (
    id: string,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * Complete a session unless it already is, returning true iff THIS call completed
   * it. The settlement claim: exactly one charge settles a session; a different charge
   * that reaches an already-completed session gets false and is quarantined. A Closed
   * session is never completed: it was closed as unpayable, so late money is quarantined.
   */
  readonly completeIfOpen: (
    id: string,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /**
   * Remap OPEN (created/pending) sessions of one external user to another (docs/31),
   * returning how many moved. Only in-flight sessions move so a pending payment
   * completes under the new id; completed/expired sessions are historical facts and
   * keep their original id. `externalUserId` is carried verbatim (AC9).
   */
  readonly renameOpenSessionsExternalUser: (
    from: string,
    to: string,
  ) => Effect.Effect<number, SqlError.SqlError>;
}

const COLUMNS = columnList(CheckoutSession.fields);

const insert = (sql: SqlClient.SqlClient) => (input: NewCheckoutSession) => {
  // jsonb bound as `${JSON.stringify(x)}::jsonb`; a bare null stays SQL NULL (no promo),
  // never the jsonb `'null'` literal — mirrors the queue/outbox jsonb convention.
  const promo = input.promo === null ? null : JSON.stringify(input.promo);
  const renewal = input.renewal === null ? null : JSON.stringify(input.renewal);
  const options = input.options === null ? null : JSON.stringify(input.options);
  // Same convention: a SQL NULL for "none", never the jsonb `'null'` literal. `{}` is a
  // real value here and must survive as `{}` — see `Metadata`.
  const metadata =
    input.metadata == null ? null : JSON.stringify(input.metadata);
  // ON CONFLICT keys on the partial unique index (idempotencyKey IS NOT NULL): a repeat
  // or concurrent create with the same key hits DO NOTHING and returns no row; a null key
  // is outside the index, so it never conflicts and always inserts.
  return sql<{ readonly id: string }>`
    INSERT INTO checkout_sessions
      (id, "externalUserId", amount, currency, period, method, kind, recurring,
       "paymentId", "successUrl", "failureUrl", promo, "idempotencyKey", email,
       "expiresAt", renewal, origin, "renewalOf", options, metadata, "startsAt",
       "payableUntil", "lockMethod", "firstCharge", "cardCheckMethod")
    VALUES
      (${input.id}, ${input.externalUserId}, ${input.amount}, ${input.currency},
       ${input.period}, ${input.method ?? null}, ${input.kind}, ${input.recurring},
       ${input.paymentId}, ${input.successUrl}, ${input.failureUrl},
       ${promo}::jsonb, ${input.idempotencyKey}, ${input.email},
       ${input.expiresAt}, ${renewal}::jsonb, ${input.origin}, ${input.renewalOf},
       ${options}::jsonb, ${metadata}::jsonb, ${input.startsAt},
       ${input.payableUntil}, ${input.lockMethod}, ${firstChargeOf(input)},
       ${cardCheckMethodOf(input)})
    ON CONFLICT ("idempotencyKey") WHERE "idempotencyKey" IS NOT NULL DO NOTHING
    RETURNING id
  `.pipe(Effect.map((rows) => rows.length > 0));
};

const findById = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<CheckoutSession>`
    SELECT ${sql.unsafe(COLUMNS)} FROM checkout_sessions WHERE id = ${id}
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

const everSentToProvider = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<{ readonly sent: boolean }>`
    SELECT (status IN (${CheckoutSessionStatus.Pending}, ${CheckoutSessionStatus.Completed})
            OR "firstSentToProviderAt" IS NOT NULL OR "claimedAt" IS NOT NULL) AS sent
    FROM checkout_sessions WHERE id = ${id}
  `.pipe(Effect.map((rows) => rows[0]?.sent === true));

const findByIdempotencyKey = (sql: SqlClient.SqlClient) => (key: string) =>
  sql<CheckoutSession>`
    SELECT ${sql.unsafe(COLUMNS)} FROM checkout_sessions
    WHERE "idempotencyKey" = ${key}
  `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

const reissueLapsed =
  (sql: SqlClient.SqlClient) => (input: NewCheckoutSession) => {
    const renewal =
      input.renewal === null ? null : JSON.stringify(input.renewal);
    const options =
      input.options === null ? null : JSON.stringify(input.options);
    // The declaration is part of the intent: the success event echoes the paid session's,
    // so a live session declaring another purchase must not be handed back. NULL and `{}`
    // stay distinct (`Metadata`); jsonb equality ignores key order.
    const metadata =
      input.metadata == null ? null : JSON.stringify(input.metadata);
    return sql.withTransaction(
      Effect.gen(function* () {
        // Serialize per user for the read-then-insert below. Without it two tabs both
        // see "no live session" and both mint, leaving two payable provider orders for
        // one intent — with no rootId linking them, nothing downstream would notice.
        yield* sql`SELECT pg_advisory_xact_lock(hashtext(${input.externalUserId}))`;
        // `Pending` counts as live, not just `Created`. The caller claims whatever this
        // returns, which flips it to Pending immediately — so matching `Created` alone
        // would never see the session handed out moments earlier, and every repeat click
        // would mint another payable order. Reset it to Created in the same transaction
        // so the caller's claim still wins; the buyer gets the SAME orderReference back.
        // `paymentId IS NULL` keeps card-change sessions out: those belong to their own
        // endpoint and must never be handed to a plain checkout; a card check is never
        // re-issued, so it is never handed back either. The outer WHERE re-checks the
        // status on the row it locked: the subquery's snapshot predates a close or a
        // settlement it waited for, and resetting such a row would reopen it.
        const live = yield* sql<{ readonly id: string }>`
          UPDATE checkout_sessions SET status = ${CheckoutSessionStatus.Created}
          WHERE status IN (${CheckoutSessionStatus.Created}, ${CheckoutSessionStatus.Pending})
            AND id = (
            SELECT id FROM checkout_sessions
            WHERE "externalUserId" = ${input.externalUserId}
              AND status IN (${CheckoutSessionStatus.Created}, ${CheckoutSessionStatus.Pending})
              AND "paymentId" IS NULL
              AND "expiresAt" > now()
              AND kind = ${CheckoutSessionKind.Checkout}
              AND recurring = ${input.recurring}
              AND amount = ${input.amount}
              AND currency = ${input.currency}
              AND period = ${input.period}
              AND renewal IS NOT DISTINCT FROM ${renewal}::jsonb
              AND options IS NOT DISTINCT FROM ${options}::jsonb
              AND metadata IS NOT DISTINCT FROM ${metadata}::jsonb
              AND origin IS NOT DISTINCT FROM ${input.origin}
              AND "renewalOf" IS NOT DISTINCT FROM ${input.renewalOf}
              AND "startsAt" IS NOT DISTINCT FROM ${input.startsAt}
              AND "payableUntil" IS NOT DISTINCT FROM ${input.payableUntil}
              AND "lockMethod" = ${input.lockMethod}
              AND "firstCharge" = 'now'
              AND ((origin IS DISTINCT FROM 'prolong' AND NOT "lockMethod")
                OR method = ${input.method ?? null})
            ORDER BY "createdAt" DESC
            LIMIT 1
          )
          RETURNING id
        `;
        const existing = live[0]?.id;
        if (existing !== undefined) {
          return existing;
        }
        yield* insert(sql)(input);
        return input.id;
      }),
    );
  };

/**
 * Take an open link for one payment attempt. The last condition is `isRetryable` held
 * atomically: a retry passes through `Created`, and in that instant a crypto pick must not
 * take a change link whose card charge may still land, or the arrears are paid twice.
 */
const claimForPayment =
  (sql: SqlClient.SqlClient) => (id: string, method: number, at: Date) =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions
      SET method = ${method}, status = ${CheckoutSessionStatus.Pending},
          "claimedAt" = ${at},
          "firstSentToProviderAt" = COALESCE("firstSentToProviderAt", ${at})
      WHERE id = ${id} AND status = ${CheckoutSessionStatus.Created}
        AND ((origin IS DISTINCT FROM 'prolong' AND NOT "lockMethod")
          OR method = ${method})
        AND NOT ("paymentId" IS NOT NULL
          AND "firstSentToProviderAt" IS NOT NULL
          AND "cardCheckMethod" <> 'charge_refund'
          AND method = ${PaymentMethod.Card}
          AND ${method}::int <> ${PaymentMethod.Card})
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

const claimAsApplied =
  (sql: SqlClient.SqlClient) => (id: string, method: number) =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions
      SET method = ${method}, status = ${CheckoutSessionStatus.Completed}
      WHERE id = ${id} AND status = ${CheckoutSessionStatus.Created}
        AND (method IS NULL
          OR ("cardCheckMethod" = 'charge_refund' AND NOT "lockMethod"))
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

const releasePending = (sql: SqlClient.SqlClient) => (id: string) =>
  sql`
    UPDATE checkout_sessions
    SET status = ${CheckoutSessionStatus.Created},
        "firstSentToProviderAt" = COALESCE("firstSentToProviderAt", "claimedAt", now()),
        "claimedAt" = NULL
    WHERE id = ${id} AND status = ${CheckoutSessionStatus.Pending}
  `.pipe(Effect.asVoid);

const completeIfOpen = (sql: SqlClient.SqlClient) => (id: string) =>
  sql<{ readonly id: string }>`
    UPDATE checkout_sessions SET status = ${CheckoutSessionStatus.Completed}
    WHERE id = ${id}
      AND status NOT IN (${CheckoutSessionStatus.Completed}, ${CheckoutSessionStatus.Closed})
    RETURNING id
  `.pipe(Effect.map((rows) => rows.length > 0));

const renameOpenSessionsExternalUser =
  (sql: SqlClient.SqlClient) => (from: string, to: string) =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions SET "externalUserId" = ${to}
      WHERE "externalUserId" = ${from}
        AND status IN (${CheckoutSessionStatus.Created}, ${CheckoutSessionStatus.Pending})
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length));

/**
 * Whether a session was completed with no provider ever involved, which only
 * `claimAsApplied` does: every paid session was claimed first, and a claim stamps
 * `"firstSentToProviderAt"` for good.
 */
export const completedWithoutProvider =
  (sql: SqlClient.SqlClient) => (id: string) =>
    sql<{ readonly id: string }>`
      SELECT id FROM checkout_sessions
      WHERE id = ${id} AND status = ${CheckoutSessionStatus.Completed}
        AND "firstSentToProviderAt" IS NULL AND "claimedAt" IS NULL
    `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * The renewal link a used-up switch may offer: the newest still-payable pay-now or
 * manual-renewal session of the subscription the switch acted on, while that subscription
 * is live and still pays by `method`. The link, the subscription and the switch must all
 * belong to one contact: after a remap (docs/31) a completed session keeps its old contact,
 * and must not hand out the new contact's link. A Pending pay-now link of another method
 * is left out, because `/pay` refuses it (a stale link already at a provider is never
 * re-minted); a lapsed one too, since the scheduler mints the next.
 */
export const findSwitchRenewal =
  (sql: SqlClient.SqlClient) =>
  (
    switched: Pick<CheckoutSession, 'paymentId' | 'externalUserId'>,
    method: PaymentMethod,
  ) =>
    sql<{ readonly id: string }>`
      SELECT r.id FROM checkout_sessions r
      JOIN payments p ON p.id::text = r."renewalOf"
      WHERE r."renewalOf" = ${switched.paymentId}
        AND p."externalUserId" = ${switched.externalUserId}
        AND r."externalUserId" = ${switched.externalUserId}
        AND p.status IN (${PaymentStatus.Active}, ${PaymentStatus.PastDue})
        AND p.method = ${method}
        AND r.origin IN ('prolong', 'manual_renewal')
        AND r."expiresAt" > now()
        AND (r.status = ${CheckoutSessionStatus.Created}
          OR (r.status = ${CheckoutSessionStatus.Pending}
            AND (r.origin = 'manual_renewal' OR r.method = p.method)))
      ORDER BY r."createdAt" DESC
      LIMIT 1
    `.pipe(Effect.map((rows) => Option.fromNullable(rows[0]?.id)));

/**
 * A session read under a row lock held to the end of the surrounding transaction: the
 * card-check dispatch decides and writes under it, and `closeOpenCardCheck` (one UPDATE,
 * which takes the same lock) waits for it, so a close and a verify never both win.
 */
export const lockSessionById =
  (sql: SqlClient.SqlClient) =>
  (
    id: string,
  ): Effect.Effect<Option.Option<CheckoutSession>, SqlError.SqlError> =>
    sql<CheckoutSession>`
      SELECT ${sql.unsafe(COLUMNS)} FROM checkout_sessions WHERE id = ${id} FOR UPDATE
    `.pipe(Effect.map((rows) => Option.fromNullable(rows[0])));

/**
 * Close a card-check session that is still open (Created/Pending), recording why. Returns
 * true iff THIS call closed it. Nothing else is ever closed: a full-price session, or one
 * already Completed or Closed, is left as it is.
 */
export const closeOpenCardCheck =
  (sql: SqlClient.SqlClient) =>
  (
    id: string,
    reason: CheckoutClosedReason,
  ): Effect.Effect<boolean, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions
      SET status = ${CheckoutSessionStatus.Closed}, "closedReason" = ${reason}
      WHERE id = ${id}
        AND status IN (${CheckoutSessionStatus.Created}, ${CheckoutSessionStatus.Pending})
        AND "firstCharge" = 'card_check'
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Close a lapsed pay-now session as `unpaid`, re-checking in the same statement (which
 * takes the row lock a settlement's `completeIfOpen` also takes) that it is still open,
 * has no options, and its `payableUntil` lies at or before `lapsedBy`. True iff THIS call
 * closed it; a payment that won the lock first leaves it Completed.
 */
export const closeUnpaidPayNow =
  (sql: SqlClient.SqlClient) =>
  (id: string, lapsedBy: Date): Effect.Effect<boolean, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions
      SET status = ${CheckoutSessionStatus.Closed}, "closedReason" = 'unpaid'
      WHERE id = ${id}
        AND status IN (${CheckoutSessionStatus.Created}, ${CheckoutSessionStatus.Pending})
        AND "firstCharge" = 'now'
        AND options IS NULL
        AND "payableUntil" <= ${lapsedBy}
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

/** Where a `charge_refund` card check's refund stands (SQL-only, not on the session). */
export type VerifyRefundState = 'pending' | 'in_flight' | 'refunded' | 'failed';

/**
 * Record that a refund is owed for this session's verify charge: NULL → `pending`, true
 * iff THIS call set it. A second copy of the approved charge (callback + poller), or one
 * whose refund already settled, sets nothing and so enqueues nothing.
 */
export const markVerifyRefundOwed =
  (sql: SqlClient.SqlClient) =>
  (id: string): Effect.Effect<boolean, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions SET "verifyRefundState" = 'pending'
      WHERE id = ${id} AND "verifyRefundState" IS NULL
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Take ownership of the next REFUND attempt: `pending` → `in_flight`, counting the
 * attempt, or take over an `in_flight` claim older than `leaseSeconds` (its worker died or
 * timed out). Returns the attempt number, or None when the refund is settled, failed,
 * owned by a live claim, or its row is locked right now — so two deliveries never both
 * call. The row is taken with SKIP LOCKED, never waited for, and the lease is read and
 * stamped with `clock_timestamp()`: `now()` is the transaction's start, so a claim that
 * had waited on the lock would stamp, and judge, a lease already in the past.
 */
export const claimVerifyRefund =
  (sql: SqlClient.SqlClient) =>
  (
    id: string,
    leaseSeconds: number,
  ): Effect.Effect<Option.Option<number>, SqlError.SqlError> =>
    sql<{ readonly attempts: number }>`
      WITH target AS (
        SELECT id FROM checkout_sessions
        WHERE id = ${id}
          AND ("verifyRefundState" = 'pending'
            OR ("verifyRefundState" = 'in_flight'
              AND "verifyRefundClaimedAt"
                < clock_timestamp() - make_interval(secs => ${leaseSeconds})))
        FOR UPDATE SKIP LOCKED
      )
      UPDATE checkout_sessions c
      SET "verifyRefundState" = 'in_flight', "verifyRefundClaimedAt" = clock_timestamp(),
          "verifyRefundAttempts" = c."verifyRefundAttempts" + 1
      FROM target WHERE c.id = target.id
      RETURNING c."verifyRefundAttempts" AS attempts
    `.pipe(Effect.map((rows) => Option.fromNullable(rows[0]?.attempts)));

/** The refund's state, for a delivery that could not claim it; None for no session. */
export const verifyRefundStateOf =
  (sql: SqlClient.SqlClient) =>
  (
    id: string,
  ): Effect.Effect<
    Option.Option<VerifyRefundState | null>,
    SqlError.SqlError
  > =>
    sql<{ readonly state: VerifyRefundState | null }>`
      SELECT "verifyRefundState" AS state FROM checkout_sessions WHERE id = ${id}
    `.pipe(
      Effect.map((rows) =>
        Option.map(Option.fromNullable(rows[0]), (r) => r.state),
      ),
    );

/** Who holds a claim: the session and the attempt number its claim returned. Writes that
 * end a claim name it, so a worker whose claim was taken over changes nothing. */
export interface VerifyRefundClaim {
  readonly id: string;
  readonly attempt: number;
}

/** Hand an attempt that ended without an answer back to `pending`, for the next one. */
export const releaseVerifyRefund =
  (sql: SqlClient.SqlClient) =>
  (claim: VerifyRefundClaim): Effect.Effect<void, SqlError.SqlError> =>
    sql`
      UPDATE checkout_sessions SET "verifyRefundState" = 'pending'
      WHERE id = ${claim.id} AND "verifyRefundState" = 'in_flight'
        AND "verifyRefundAttempts" = ${claim.attempt}
    `.pipe(Effect.asVoid);

/**
 * The refund is confirmed: by our REFUND call or by the provider's own Refunded/Voided
 * row. A `failed` refund flips too — the provider's row is the truth, and support must
 * not refund by hand what was already returned. True iff THIS call settled it.
 */
export const settleVerifyRefund =
  (sql: SqlClient.SqlClient) =>
  (id: string, at: Date): Effect.Effect<boolean, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions
      SET "verifyRefundState" = 'refunded', "verifyRefundedAt" = ${at}
      WHERE id = ${id} AND "verifyRefundState" IS DISTINCT FROM 'refunded'
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

/** Give up on the refund this claim owns; true iff THIS call did (so its event publishes
 * once). */
export const failVerifyRefund =
  (sql: SqlClient.SqlClient) =>
  (claim: VerifyRefundClaim): Effect.Effect<boolean, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      UPDATE checkout_sessions SET "verifyRefundState" = 'failed'
      WHERE id = ${claim.id} AND "verifyRefundState" = 'in_flight'
        AND "verifyRefundAttempts" = ${claim.attempt}
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0));

/**
 * Refunds still owed whose task the queue gave up on (`fail`): the sweep makes those tasks
 * due again with a fresh queue budget, so an outage that outlasts the queue's retries
 * delays a refund, or its failure report, but never drops it. The REFUND budget lives on
 * the session and is not reset.
 */
export const reviveOwedRefunds =
  (sql: SqlClient.SqlClient) =>
  (
    messageType: string,
    limit: number,
  ): Effect.Effect<number, SqlError.SqlError> =>
    sql<{ readonly id: string }>`
      WITH upd AS (
        UPDATE messages m
        SET status = 'retry', "retryAt" = now(), "finishedAt" = NULL,
            "failureCount" = 0
        WHERE m.id IN (
          SELECT m2.id FROM messages m2
          JOIN checkout_sessions c ON c.id = m2.payload->>'checkoutSessionId'
          WHERE m2."messageType" = ${messageType}
            AND m2.status = 'fail'
            AND c."verifyRefundState" IN ('pending', 'in_flight')
          LIMIT ${limit}
        )
        RETURNING m.id
      ),
      logged AS (
        INSERT INTO message_status_events ("messageId", status)
        SELECT id, 'retry' FROM upd
      )
      SELECT id FROM upd
    `.pipe(Effect.map((rows) => rows.length));

/**
 * The latest prolong session for `subId` that the buyer claimed (pressed Pay) at or after
 * `since` and that has not settled yet (`Pending`). The near-due pay-now guard reads it
 * inside the scheduler's row-locked decision. A plain SELECT, no lock: the scheduler holds
 * only the payment row, while settlement locks checkout then payment, so no deadlock.
 * Covers pay-now and on-demand `/prolong` links alike, since both carry `renewalOf`.
 */
export const findRecentProlongClaim =
  (sql: SqlClient.SqlClient) =>
  (
    subId: string,
    since: Date,
  ): Effect.Effect<
    Option.Option<{ readonly sessionId: string; readonly claimedAt: Date }>,
    SqlError.SqlError
  > =>
    sql<{ readonly id: string; readonly claimedAt: Date }>`
      SELECT id, "claimedAt" FROM checkout_sessions
      WHERE origin = 'prolong'
        AND "renewalOf" = ${subId}
        AND status = ${CheckoutSessionStatus.Pending}
        AND "claimedAt" >= ${since}
      ORDER BY "claimedAt" DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) =>
        Option.map(Option.fromNullable(rows[0]), (row) => ({
          sessionId: row.id,
          claimedAt: row.claimedAt,
        })),
      ),
    );

export const makeCheckoutRepo = (sql: SqlClient.SqlClient): CheckoutRepo => ({
  insert: insert(sql),
  findById: findById(sql),
  everSentToProvider: everSentToProvider(sql),
  findByIdempotencyKey: findByIdempotencyKey(sql),
  reissueLapsed: reissueLapsed(sql),
  claimForPayment: claimForPayment(sql),
  claimAsApplied: claimAsApplied(sql),
  releasePending: releasePending(sql),
  completeIfOpen: completeIfOpen(sql),
  renameOpenSessionsExternalUser: renameOpenSessionsExternalUser(sql),
});
