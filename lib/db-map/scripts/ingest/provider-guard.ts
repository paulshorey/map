/**
 * Runaway guard for paid provider requests (LLM, embeddings, geocoder).
 *
 * It is not a spending allowance: a healthy import of any size never reaches it. It stops a
 * process that keeps paying for requests without getting anywhere, which is what a retry
 * storm or a loop looks like from here. Every adapter asks for admission immediately before
 * each HTTP request and reports how the request ended. Three rules, all per process:
 *
 * - `failure_streak`: this many requests in a row to one provider ended without a usable
 *   answer. Any usable answer resets the count to zero, so it only grows while nothing works.
 * - `repeated_request`: one record of a managed run has already had this identical request
 *   answered this many times. Bounded recovery reruns a record at most six times; more than
 *   that is a loop.
 * - `record_requests`: one record-stage attempt of a managed run has sent this many requests.
 *
 * The last two need to know which record a request serves, so they apply only inside a
 * claimed task of a managed run. Requests are deliberately not compared across records:
 * different records legitimately send identical requests (same-named places embed the same
 * text; every member joining a canonical re-fuses the same descriptions).
 *
 * A trip throws `ProviderRunawayError` before the request is sent, and the guard then stays
 * tripped: every later request in the process is refused with the same error. It is not a
 * provider outage, not a record failure and not an interruption, so it is never retried,
 * quarantined or resumed automatically; the run stops and waits for a person. Counters live
 * in memory, so a restarted or resumed process starts from zero. A limit of 0 disables a rule.
 */
import { createHash } from "node:crypto";
import { currentAttempt } from "./execution.js";

export type ProviderGuardRule =
  | "failure_streak"
  | "repeated_request"
  | "record_requests";

export interface ProviderGuardLimits {
  /** Requests in a row, per provider, that ended without a usable answer. */
  failureStreak: number;
  /** Times one record may have the identical request answered. */
  repeatedRequest: number;
  /** Requests by one record-stage attempt. */
  recordRequests: number;
}

const ENVIRONMENT: Record<keyof ProviderGuardLimits, [string, number]> = {
  failureStreak: ["INGEST_PROVIDER_GUARD_FAILURE_STREAK", 500],
  repeatedRequest: ["INGEST_PROVIDER_GUARD_REPEATED_REQUEST", 10],
  recordRequests: ["INGEST_PROVIDER_GUARD_RECORD_REQUESTS", 200],
};
const RULE_LIMIT: Record<ProviderGuardRule, keyof ProviderGuardLimits> = {
  failure_streak: "failureStreak",
  repeated_request: "repeatedRequest",
  record_requests: "recordRequests",
};

export function readProviderGuardLimits(
  variables: NodeJS.ProcessEnv = process.env,
): ProviderGuardLimits {
  const read = (key: keyof ProviderGuardLimits) => {
    const [name, fallback] = ENVIRONMENT[key];
    const raw = variables[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`${name} must be a non-negative integer (0 disables the rule)`);
    return value;
  };
  return {
    failureStreak: read("failureStreak"),
    repeatedRequest: read("repeatedRequest"),
    recordRequests: read("recordRequests"),
  };
}

export const PROVIDER_RUNAWAY_CODE = "provider_runaway_guard";

export class ProviderRunawayError extends Error {
  readonly code = PROVIDER_RUNAWAY_CODE;
  readonly retryable = false;
  constructor(
    readonly provider: string,
    readonly rule: ProviderGuardRule,
    readonly count: number,
    readonly limit: number,
  ) {
    const what =
      rule === "failure_streak"
        ? `${count} ${provider} requests in a row ended without a usable answer`
        : rule === "repeated_request"
          ? `one record already had the same ${provider} request answered ${count} times`
          : `one record attempt sent ${count} ${provider} requests`;
    super(
      `Provider runaway guard stopped this process before another paid request: ${what} ` +
        `(limit ${limit}, ${ENVIRONMENT[RULE_LIMIT[rule]][0]}). Nothing was sent, and no further ` +
        `provider request will be sent by this process. Find out why requests are failing or ` +
        `repeating before resuming; the counters start from zero in a new process.`,
    );
    this.name = "ProviderRunawayError";
  }
  toJSON() {
    return {
      code: this.code,
      provider: this.provider,
      rule: this.rule,
      count: this.count,
      limit: this.limit,
      message: this.message,
    };
  }
}

/**
 * True for a guard stop, however it was wrapped: as a `cause`, or as the `provider_error`
 * that provider telemetry attaches when recording the refused call itself fails. That
 * bookkeeping error then replaces the guard's, and must not hide the stop.
 */
export function isProviderRunaway(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  const { code, cause, provider_error } = error as {
    code?: unknown;
    cause?: unknown;
    provider_error?: unknown;
  };
  if (code === PROVIDER_RUNAWAY_CODE) return true;
  return (
    isProviderRunaway(cause, depth + 1) ||
    isProviderRunaway(provider_error, depth + 1)
  );
}

type AttemptContext = NonNullable<ReturnType<typeof currentAttempt>>;

/** One piece of work a request serves: the payload for one record. */
export interface ProviderWork {
  request: unknown;
  /**
   * The attempt this work belongs to. Omit to use the current attempt; pass null when the
   * caller knows there is none. A batching adapter passes each item's own attempt, because
   * the batch may be flushed from another record's async context.
   */
  context?: AttemptContext | null;
}

export interface ProviderRequestTicket {
  /** The provider returned a usable answer (a geocoder "no match" is one). */
  answered(): void;
  /** The request was sent and ended without a usable answer. */
  failed(): void;
}

/**
 * Remembered answers and attempts are bounded; the oldest are forgotten first. A loop whose
 * cycle is longer than this many distinct answered requests is therefore not detected.
 */
const MAX_ANSWERS = 100_000;
const MAX_ATTEMPTS = 10_000;

function remember<K>(map: Map<K, number>, key: K, value: number, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as K);
}

export class ProviderGuard {
  private readonly failures = new Map<string, number>();
  private readonly answers = new Map<string, number>();
  private readonly attemptRequests = new Map<string, number>();
  private tripped: ProviderRunawayError | null = null;

  constructor(private limits: ProviderGuardLimits = readProviderGuardLimits()) {}

  /**
   * Call immediately before each HTTP request, including retries, with the work it serves
   * (one item, or one per record of a batch). Throws instead of sending. Settle the returned
   * ticket with `answered()` or `failed()`; leave it unsettled when the request was never
   * sent or was aborted.
   */
  admit(provider: string, work: ProviderWork[]): ProviderRequestTicket {
    if (this.tripped) throw this.tripped;
    const { failureStreak, repeatedRequest, recordRequests } = this.limits;
    const trip = (rule: ProviderGuardRule, count: number): never => {
      this.tripped = new ProviderRunawayError(provider, rule, count, this.limits[RULE_LIMIT[rule]]);
      throw this.tripped;
    };

    const failed = this.failures.get(provider) ?? 0;
    if (failureStreak > 0 && failed >= failureStreak) trip("failure_streak", failed);

    // Only a claimed task is one record in one stage; a global stage attempt has no such bound.
    const claimed = work.flatMap((item) => {
      const context = item.context === undefined ? currentAttempt() : item.context;
      const record = context?.claim?.source_record_id;
      if (!context || !record) return [];
      const key = createHash("sha256")
        .update(`${provider}\0${record}\0`)
        .update(typeof item.request === "string" ? item.request : JSON.stringify(item.request))
        .digest("base64")
        .slice(0, 22);
      return [{ attempt: context.attemptId, key }];
    });
    for (const { key } of claimed) {
      const answered = this.answers.get(key) ?? 0;
      if (repeatedRequest > 0 && answered >= repeatedRequest) trip("repeated_request", answered);
    }
    const attempts = [...new Set(claimed.map((item) => item.attempt))];
    for (const attempt of attempts) {
      const sent = this.attemptRequests.get(attempt) ?? 0;
      if (recordRequests > 0 && sent >= recordRequests) trip("record_requests", sent);
    }
    for (const attempt of attempts)
      remember(this.attemptRequests, attempt, (this.attemptRequests.get(attempt) ?? 0) + 1, MAX_ATTEMPTS);

    let settled = false;
    const settle = (fn: () => void) => () => {
      if (settled) return;
      settled = true;
      fn();
    };
    return {
      // Things are working: any usable answer ends the streak.
      answered: settle(() => {
        this.failures.set(provider, 0);
        for (const { key } of claimed)
          remember(this.answers, key, (this.answers.get(key) ?? 0) + 1, MAX_ANSWERS);
      }),
      failed: settle(() => {
        this.failures.set(provider, (this.failures.get(provider) ?? 0) + 1);
      }),
    };
  }

  snapshot() {
    return {
      limits: { ...this.limits },
      failure_streak: Object.fromEntries(this.failures),
      tripped: this.tripped?.toJSON() ?? null,
    };
  }

  /** Test hook, and for a long-lived process that deliberately starts unrelated work. */
  reset(limits: ProviderGuardLimits = readProviderGuardLimits()) {
    this.limits = limits;
    this.failures.clear();
    this.answers.clear();
    this.attemptRequests.clear();
    this.tripped = null;
  }
}

/** One guard per process, shared by every provider adapter. */
export const providerGuard = new ProviderGuard();
