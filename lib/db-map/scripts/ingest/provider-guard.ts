/**
 * Runaway guard for paid provider requests (LLM, embeddings, geocoder).
 *
 * It is not a spending allowance: a healthy import of any size never reaches it. It stops a
 * process whose requests have stopped buying anything new, which is what a loop, a retry
 * storm or a broken cache looks like from here. Every adapter asks for admission immediately
 * before each HTTP request and reports each usable answer. Three rules, all per process:
 *
 * - `no_new_results`: this many requests in a row to one provider without a single answer the
 *   process had not already received. The counter resets to zero on every new answer, so it
 *   only grows while nothing is working.
 * - `repeated_request`: the identical request has already been answered this many times.
 *   Stage caches and artifacts make a correct pipeline ask once.
 * - `record_requests`: one managed record-stage attempt has sent this many requests.
 *
 * A trip throws `ProviderRunawayError` before the request is sent. It is not a provider
 * outage and not a record failure: it is never retried or quarantined, so a managed run stops
 * and waits for a person. Counters live in memory, so a restarted or resumed process starts
 * from zero. Set a limit to 0 to disable that rule.
 */
import { createHash } from "node:crypto";
import { currentAttempt } from "./execution.js";

export type ProviderGuardRule =
  | "no_new_results"
  | "repeated_request"
  | "record_requests";

export interface ProviderGuardLimits {
  /** Requests in a row, per provider, without a new answer. */
  noNewResults: number;
  /** Times one identical request may be answered. */
  repeatedRequest: number;
  /** Requests by one record-stage attempt. */
  recordRequests: number;
}

const ENVIRONMENT: Record<keyof ProviderGuardLimits, [string, number]> = {
  noNewResults: ["INGEST_PROVIDER_GUARD_NO_NEW_RESULTS", 200],
  repeatedRequest: ["INGEST_PROVIDER_GUARD_REPEATED_REQUEST", 5],
  recordRequests: ["INGEST_PROVIDER_GUARD_RECORD_REQUESTS", 100],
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
    noNewResults: read("noNewResults"),
    repeatedRequest: read("repeatedRequest"),
    recordRequests: read("recordRequests"),
  };
}

export class ProviderRunawayError extends Error {
  readonly code = "provider_runaway_guard";
  readonly retryable = false;
  constructor(
    readonly provider: string,
    readonly rule: ProviderGuardRule,
    readonly count: number,
    readonly limit: number,
  ) {
    const [variable] =
      ENVIRONMENT[
        rule === "no_new_results"
          ? "noNewResults"
          : rule === "repeated_request"
            ? "repeatedRequest"
            : "recordRequests"
      ];
    const what =
      rule === "no_new_results"
        ? `${count} ${provider} requests in a row produced no new result`
        : rule === "repeated_request"
          ? `the same ${provider} request was already answered ${count} times in this process`
          : `one record attempt sent ${count} ${provider} requests`;
    super(
      `Provider runaway guard stopped this process before another paid request: ${what} ` +
        `(limit ${limit}, ${variable}). Nothing was sent. Find out why requests are repeating ` +
        `or failing before resuming; the counters start from zero in a new process.`,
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

/** Remembered request fingerprints and attempts are bounded; the oldest are forgotten first. */
const MAX_FINGERPRINTS = 100_000;
const MAX_ATTEMPTS = 10_000;

function remember<K>(map: Map<K, number>, key: K, value: number, max: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value as K);
}

export interface ProviderRequestTicket {
  /** The provider returned a usable answer (a geocoder "no match" is one). */
  answered(): void;
}

export class ProviderGuard {
  private readonly sinceNewResult = new Map<string, number>();
  private readonly answers = new Map<string, number>();
  private readonly attemptRequests = new Map<string, number>();

  constructor(private limits: ProviderGuardLimits = readProviderGuardLimits()) {}

  /** Call immediately before each HTTP request, including retries. Throws instead of sending. */
  admit(provider: string, request: unknown): ProviderRequestTicket {
    const fingerprint = createHash("sha256")
      .update(provider)
      .update("\0")
      .update(typeof request === "string" ? request : JSON.stringify(request))
      .digest("base64")
      .slice(0, 22);
    const { noNewResults, repeatedRequest, recordRequests } = this.limits;

    const answered = this.answers.get(fingerprint) ?? 0;
    if (repeatedRequest > 0 && answered >= repeatedRequest)
      throw new ProviderRunawayError(provider, "repeated_request", answered, repeatedRequest);

    const stalled = this.sinceNewResult.get(provider) ?? 0;
    if (noNewResults > 0 && stalled >= noNewResults)
      throw new ProviderRunawayError(provider, "no_new_results", stalled, noNewResults);

    // Only a claimed task is one record in one stage; a global stage attempt has no such bound.
    const context = currentAttempt();
    const attempt = context?.claim ? context.attemptId : null;
    if (attempt) {
      const sent = this.attemptRequests.get(attempt) ?? 0;
      if (recordRequests > 0 && sent >= recordRequests)
        throw new ProviderRunawayError(provider, "record_requests", sent, recordRequests);
      remember(this.attemptRequests, attempt, sent + 1, MAX_ATTEMPTS);
    }

    this.sinceNewResult.set(provider, stalled + 1);
    let reported = false;
    return {
      answered: () => {
        if (reported) return;
        reported = true;
        const before = this.answers.get(fingerprint) ?? 0;
        remember(this.answers, fingerprint, before + 1, MAX_FINGERPRINTS);
        // Things are working: a result this process did not have yet resets the count.
        if (before === 0) this.sinceNewResult.set(provider, 0);
      },
    };
  }

  snapshot() {
    return {
      limits: { ...this.limits },
      since_new_result: Object.fromEntries(this.sinceNewResult),
    };
  }

  /** Test hook, and for a long-lived process that deliberately starts unrelated work. */
  reset(limits: ProviderGuardLimits = readProviderGuardLimits()) {
    this.limits = limits;
    this.sinceNewResult.clear();
    this.answers.clear();
    this.attemptRequests.clear();
  }
}

/** One guard per process, shared by every provider adapter. */
export const providerGuard = new ProviderGuard();
