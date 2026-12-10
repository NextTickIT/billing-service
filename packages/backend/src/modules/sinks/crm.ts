import type { StoredEvent } from '@billing-service/shared';
import { Duration, Effect, Either, Schema } from 'effect';

import { isTransientStatus } from '@/infra/http/retry.js';
import type { RateLimiter } from '@/infra/rate-limiter.js';
import { SinkError, type SinkConnector } from '@/infra/sinks.js';
import {
  type CrmStandardName,
  crmStandardEvent,
  isStandardSource,
  type StandardSourceName,
} from '@/modules/sinks/crm-standard.js';
import type { FetchLike } from '@/modules/sinks/sendpulse.js';
import { snakeCaseKeys } from '@/modules/sinks/snake-case.js';

/**
 * CRM connector (docs/21 §14, which records the wire dialect). Runs ALONGSIDE the SendPulse sink, not instead of it: the
 * outbox fans each event out to one delivery per sink, so the two retry and fail
 * independently and a CRM outage cannot stop a customer message going out.
 *
 * Posts the whole envelope — not just the payload — because the CRM is the system of
 * record: it needs `id` to reference an event (and dedupes on it: `id` is the natural key
 * of a stored event), and `occurred_at` to order a history. Keys are snake_case, its chosen
 * dialect (see `snake-case.ts`), applied here and nowhere upstream.
 *
 * `aggregate_id` and `correlation_id` ride INSIDE the payload as well as at the top level.
 * The CRM's door keeps only `id, name, occurred_at, external_user_id, payload` of the
 * envelope and drops the rest, while its registry requires both subject fields in every
 * billing kind's payload — so a body with them only at the top level is stored
 * `rejected`. The top-level copies, and `idempotency_key`, stay for any reader that keys
 * on the envelope; the CRM ignores them.
 *
 * A fact the CRM's standard catalog names goes out under that name and its fields
 * (`crm-standard.ts`, docs/21 §14.3); any other kind keeps billing's own name.
 *
 * No `*_formatted` twins. Those exist because a SendPulse flow drops a value straight
 * into a sentence; the CRM renders its own UI from the canonical instant and duration, and
 * a pre-rendered Russian date string in a record would be wrong for any other reader.
 */
const SINK_NAME = 'crm';

export interface CrmClient {
  readonly token: string;
  /** Full ingest endpoint. Empty means "not configured": every delivery fails and waits
   * for the operator, never a silent success. */
  readonly url: string;
  readonly fetch: FetchLike;
  readonly rateLimiter: RateLimiter;
  /** One deadline per POST, covering connect, headers and the body read. */
  readonly timeoutMillis: number;
}

/**
 * How a failed POST is retried. There is no retry inside the call: the worker dispatches
 * one message at a time, so in-call backoff (and a deadline per retry) against a CRM that
 * is down held every other delivery behind it for about a minute per message. Each
 * delivery attempt is one bounded POST; the queue's ladder does the retrying.
 * - `queue`: worth asking again — a blip (network, 429, 5xx), a timeout, a 401 or 408, an
 *   unreadable 2xx, a missing URL or token.
 * - `never`: the CRM refused the event; re-sending the same body cannot change that, so it
 *   dead-letters on this attempt.
 */
type Retry = 'queue' | 'never';

interface CrmFail {
  readonly retry: Retry;
  readonly message: string;
  readonly cause?: unknown;
}

const failWith = (
  retry: Retry,
  message: string,
): Effect.Effect<never, CrmFail> => Effect.fail({ retry, message });

/** What billing POSTs: the stored envelope in snake_case, under the name the CRM files it. */
export interface CrmBody {
  readonly id: string;
  readonly idempotency_key: string;
  readonly name: string;
  readonly occurred_at: string;
  readonly correlation_id: string;
  readonly external_user_id: string | null;
  readonly aggregate_id: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

const envelopeOf = (
  event: StoredEvent,
  name: string,
  payload: Readonly<Record<string, unknown>>,
): CrmBody => ({
  id: event.id,
  idempotency_key: event.idempotencyKey,
  name,
  occurred_at: event.occurredAt.toISOString(),
  correlation_id: event.correlationId,
  external_user_id: event.externalUserId,
  aggregate_id: event.aggregateId,
  // The subject fields are spread LAST, so a payload key of the same name can never
  // replace the envelope's subject: the CRM files the event under these two.
  payload: {
    ...payload,
    aggregate_id: event.aggregateId,
    correlation_id: event.correlationId,
  },
});

/**
 * An event with a standard name is read for what that name requires. A stored row that
 * lacks it is a billing defect the operator must see: re-sending it cannot fix it. The
 * message names the failing paths, never the values.
 */
const standardBody = (
  event: StoredEvent & { readonly name: StandardSourceName },
): Either.Either<CrmBody, string> =>
  Either.match(crmStandardEvent(event), {
    onLeft: (paths) =>
      Either.left(
        `stored ${event.name} ${event.id} lacks what its standard name requires: ${paths}`,
      ),
    onRight: (standard) =>
      Either.right(envelopeOf(event, standard.name, standard.payload)),
  });

/** The wire body. Exported so a test asserts the contract. */
export const crmBody = (event: StoredEvent): Either.Either<CrmBody, string> =>
  isStandardSource(event)
    ? standardBody(event)
    : Either.right(
        envelopeOf(
          event,
          event.name,
          snakeCaseKeys(event.payload) as Record<string, unknown>,
        ),
      );

/** The CRM's 2xx answer (guildmaster `CrmEventAccepted`). */
const CrmAccepted = Schema.parseJson(
  Schema.Struct({
    status: Schema.Literal('ok'),
    event_id: Schema.String,
    schema_status: Schema.Literal('validated', 'unregistered', 'rejected'),
  }),
);

type SchemaStatus = Schema.Schema.Type<typeof CrmAccepted>['schema_status'];

/**
 * The names that move money. The CRM pays and attributes only on a `validated` row: one
 * stored `unregistered` or `rejected` is acknowledged and then never acted on. So for these
 * nothing but `validated` counts as delivered. A refund moves money back, and the reports
 * exclude a purchase only on a `validated` refund (docs/34).
 */
const MONEY_NAMES: ReadonlySet<CrmStandardName> = new Set<CrmStandardName>([
  'payment_succeeded',
  'payment_refunded',
]);

/**
 * The facts the CRM acts on only once its catalog checks them: the card-check outcomes
 * (activate a migration, close an attempt, open a case, show support a verify charge to
 * refund by hand), and `payment_failed` (a renewal's lapse retires a handover; the profile
 * reads renewal and retry failures), plus the handover defer it keys its handover date on.
 * Like the money names, only `validated` counts. Unlike them, `unregistered` is retried: it
 * means the CRM has not switched the name to its catalog yet, and the fact must reach it
 * once it does.
 */
const AWAITING_NAMES: ReadonlySet<CrmStandardName> = new Set<CrmStandardName>([
  'payment_failed',
  'card_checked',
  'card_check_declined',
  'card_check_unclear',
  'card_check_unrefunded',
]);

/** Whether `name`, any posted name, is one of `names`. */
const isOneOf = (names: ReadonlySet<CrmStandardName>, name: string): boolean =>
  (names as ReadonlySet<string>).has(name);

const isHandoverDefer = (body: CrmBody): boolean =>
  body.name === 'subscription_deferred' &&
  body.payload['reason'] === 'handover';

/** A name that waits for an upgraded CRM rather than dead-lettering as `unregistered`. */
const awaitsRegistration = (body: CrmBody): boolean =>
  isOneOf(AWAITING_NAMES, body.name) || isHandoverDefer(body);

/** Is a stored `schema_status` a delivery, for this body? */
const accepts = (body: CrmBody, status: SchemaStatus): boolean =>
  isOneOf(MONEY_NAMES, body.name) || awaitsRegistration(body)
    ? status === 'validated'
    : status !== 'rejected';

/** A 2xx the CRM stored as something other than a delivery: how it is retried. */
const refusedAck = (
  body: CrmBody,
  ack: { readonly event_id: string; readonly schema_status: SchemaStatus },
): Effect.Effect<void, CrmFail> => {
  const message = `crm stored ${body.name} as ${ack.schema_status} (event ${ack.event_id})`;
  if (!awaitsRegistration(body)) {
    return failWith('never', message);
  }
  return ack.schema_status === 'unregistered'
    ? failWith('queue', message)
    : Effect.logError(`CRM_REJECTED ${message}`).pipe(
        Effect.andThen(failWith('never', message)),
      );
};

/**
 * A non-2xx status → how it is retried. A 401 is a token the operator has not fixed yet,
 * the same configuration gap as an empty token, so it waits on the queue rather than
 * dead-lettering every event until the fix. A 408 is a request timeout, a "send it again"
 * by definition. Any other 4xx is the CRM refusing the event.
 */
const RETRYABLE_4XX: ReadonlySet<number> = new Set([401, 408]);

const retryForStatus = (status: number): Retry =>
  isTransientStatus(status) ||
  RETRYABLE_4XX.has(status) ||
  status < 400 ||
  status >= 500
    ? 'queue'
    : 'never';

/** Judge a 2xx answer against the body it acknowledges. */
const judgeAck = (body: CrmBody, raw: string): Effect.Effect<void, CrmFail> =>
  Either.match(Schema.decodeUnknownEither(CrmAccepted)(raw), {
    // A proxy page or a truncated body says nothing about whether the CRM kept the
    // event; asking again is safe because the CRM dedupes on `id`.
    onLeft: () => failWith('queue', 'crm 2xx with an unreadable body'),
    onRight: (ack) =>
      accepts(body, ack.schema_status) ? Effect.void : refusedAck(body, ack),
  });

/**
 * Kinds the CRM never receives (owner decision 2026-10-21). A quarantined payment is
 * unfixed: billing could not tell whose it is, and the CRM must not record a payment
 * before it is attributed. When an operator binds it, the bind emits an ordinary
 * `recurring_payment_succeeded` (`boundPaymentSucceeded`), and that goes to the CRM. It
 * is the only unfixed-payment kind billing emits; a refused settlement quarantines through
 * the same event.
 */
export const CRM_SKIPPED_KINDS: ReadonlySet<StoredEvent['name']> = new Set([
  'unknown_payment_quarantined',
]);

/** What the sink row lacks for a delivery to be attempted at all. */
const missingConfig = (client: CrmClient): readonly string[] =>
  [
    client.url.length === 0 ? 'url' : null,
    client.token.length === 0 ? 'token' : null,
  ].filter((v): v is string => v !== null);

const post = (
  client: CrmClient,
  body: CrmBody,
): Effect.Effect<
  { readonly ok: boolean; readonly status: number; readonly raw: string },
  CrmFail
> =>
  Effect.tryPromise({
    try: (signal) =>
      client
        .fetch(client.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${client.token}`,
            // The CRM dedupes on the body's `id`, never on this header. It stays so a
            // proxy or gateway in front of the CRM can collapse a retry without
            // parsing the body.
            'Idempotency-Key': body.idempotency_key,
          },
          body: JSON.stringify(body),
          signal,
        })
        // The body is read inside the same promise, so it is under the same deadline: a
        // CRM that sends headers and then stalls must not hold the dispatcher.
        .then(async (r) => ({
          ok: r.ok,
          status: r.status,
          raw: await r.text(),
        })),
    catch: (cause): CrmFail => ({
      retry: 'queue',
      message: 'crm network error',
      cause,
    }),
  }).pipe(
    // On the deadline the fiber is interrupted, which aborts `signal` and so the request.
    Effect.timeoutFail({
      duration: Duration.millis(client.timeoutMillis),
      onTimeout: (): CrmFail => ({
        retry: 'queue',
        message: `crm POST timed out after ${client.timeoutMillis.toString()}ms`,
      }),
    }),
  );

const attempt = (
  client: CrmClient,
  body: CrmBody,
): Effect.Effect<void, CrmFail> =>
  Effect.gen(function* () {
    const res = yield* post(client, body);
    if (!res.ok) {
      return yield* failWith(
        retryForStatus(res.status),
        `crm POST -> HTTP ${res.status.toString()}`,
      );
    }
    yield* judgeAck(body, res.raw);
  });

const toSinkError = (f: CrmFail): SinkError =>
  new SinkError({
    sink: SINK_NAME,
    reason: f.message,
    message: `${SINK_NAME}: ${f.message}`,
    cause: f.cause,
    permanent: f.retry === 'never',
  });

export const makeCrmConnector = (client: CrmClient): SinkConnector => ({
  name: SINK_NAME,
  deliver: (event: StoredEvent) => {
    if (CRM_SKIPPED_KINDS.has(event.name)) {
      // Like an unmapped event on the SendPulse sink: nothing to send, so the delivery
      // succeeds without a request and is marked delivered.
      return Effect.void;
    }
    const missing = missingConfig(client);
    if (missing.length > 0) {
      // Enabled without an endpoint or a token (the console refuses that state, but the
      // seeded row or a hand edit can reach it). A failed delivery the queue retries:
      // marking it delivered would lose the event without a trace.
      return Effect.fail(
        toSinkError({
          retry: 'queue',
          message: `crm sink enabled without ${missing.join(', ')}`,
        }),
      );
    }
    return Either.match(crmBody(event), {
      onLeft: (message) =>
        Effect.fail(
          toSinkError({ retry: 'never', message: `crm: ${message}` }),
        ),
      onRight: (body) =>
        client.rateLimiter
          .limit(attempt(client, body))
          .pipe(Effect.mapError(toSinkError)),
    });
  },
});
