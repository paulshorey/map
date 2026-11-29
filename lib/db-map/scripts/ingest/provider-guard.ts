/**
 * Runaway guard for paid provider requests (LLM, embeddings, geocoder).
 *
 * It is not a spending allowance: a healthy import of any size never reaches it. One rule:
 * when this many requests in a row to one provider have ended without a usable answer, the
 * process stops sending. Any usable answer resets the count to zero, so it only grows while
 * nothing is working, which is what a retry storm or a failing loop looks like from here.
 *
 * Every adapter asks for admission immediately before each HTTP request and reports how the
 * request ended. A trip throws `ProviderRunawayError` before the request is sent, and the
 * guard then stays tripped: every later provider request in the process is refused. It is not
 * a provider outage, not a record failure and not an interruption, so it is never retried,
 * quarantined or resumed automatically; the run stops and waits for a person. The count lives
 * in memory, so a restarted or resumed process starts from zero.
 */

const LIMIT_VARIABLE = "INGEST_PROVIDER_GUARD_FAILURE_STREAK";
const DEFAULT_LIMIT = 500;

/** Requests in a row, per provider, that may end without a usable answer. 0 disables the guard. */
export function readFailureStreakLimit(variables: NodeJS.ProcessEnv = process.env): number {
  const raw = variables[LIMIT_VARIABLE];
  if (raw === undefined || raw === "") return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error(`${LIMIT_VARIABLE} must be a non-negative integer (0 disables the guard)`);
  return value;
}

export const PROVIDER_RUNAWAY_CODE = "provider_runaway_guard";

export class ProviderRunawayError extends Error {
  readonly code = PROVIDER_RUNAWAY_CODE;
  readonly retryable = false;
  constructor(
    readonly provider: string,
    readonly count: number,
    readonly limit: number,
  ) {
    super(
      `Provider runaway guard stopped this process before another paid request: ${count} ` +
        `${provider} requests in a row ended without a usable answer (limit ${limit}, ` +
        `${LIMIT_VARIABLE}). Nothing was sent, and no further provider request will be sent by ` +
        `this process. Find out why requests are failing before resuming; the count starts ` +
        `from zero in a new process.`,
    );
    this.name = "ProviderRunawayError";
  }
  toJSON() {
    return {
      code: this.code,
      provider: this.provider,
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

export interface ProviderRequestTicket {
  /** The provider returned a usable answer (a geocoder "no match" is one). */
  answered(): void;
  /** The request was sent and ended without a usable answer. */
  failed(): void;
}

export class ProviderGuard {
  private readonly failures = new Map<string, number>();
  private tripped: ProviderRunawayError | null = null;

  constructor(private limit: number = readFailureStreakLimit()) {}

  /**
   * Call immediately before each HTTP request, including retries. Throws instead of sending.
   * Settle the returned ticket with `answered()` or `failed()`; leave it unsettled when the
   * request was never sent or was aborted.
   */
  admit(provider: string): ProviderRequestTicket {
    if (this.tripped) throw this.tripped;
    const failed = this.failures.get(provider) ?? 0;
    if (this.limit > 0 && failed >= this.limit) {
      this.tripped = new ProviderRunawayError(provider, failed, this.limit);
      throw this.tripped;
    }
    let settled = false;
    const settle = (count: (previous: number) => number) => () => {
      if (settled) return;
      settled = true;
      this.failures.set(provider, count(this.failures.get(provider) ?? 0));
    };
    return {
      // Things are working: any usable answer ends the streak.
      answered: settle(() => 0),
      failed: settle((previous) => previous + 1),
    };
  }

  snapshot() {
    return {
      limit: this.limit,
      failure_streak: Object.fromEntries(this.failures),
      tripped: this.tripped?.toJSON() ?? null,
    };
  }

  /** Test hook, and for a long-lived process that deliberately starts unrelated work. */
  reset(limit: number = readFailureStreakLimit()) {
    this.limit = limit;
    this.failures.clear();
    this.tripped = null;
  }
}

/** One guard per process, shared by every provider adapter. */
export const providerGuard = new ProviderGuard();
