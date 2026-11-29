/**
 * Interruptions are not failures.
 *
 * A record's work is interrupted when the execution stops admitting provider calls (an
 * operator pause, maintenance, a graceful shutdown signal, a supervisor stop, a budget or
 * quota stop, or a stop caused by a failure elsewhere) or when the execution is aborted
 * while the record is in flight. The record itself did nothing wrong: it returns to its
 * earlier resumable state, writes no failure row, uses none of its retry budget and is not
 * counted in failure or diagnosis metrics. The cause of an abort is recorded once, on the
 * execution, never on each record it cut short.
 *
 * Every stage and reporting layer classifies with this module instead of matching error
 * text or codes on its own.
 */

/** Error code of work refused because the execution has stopped admitting it. */
export const INTERRUPTED_CODE = "ingest_paused";

/** Thrown before any provider request is sent, so nothing was billed or attempted. */
export class IngestInterrupted extends Error {
  readonly code = INTERRUPTED_CODE;
  constructor(message = "Ingestion stopped before this work was admitted") {
    super(message);
    this.name = "IngestInterrupted";
  }
}

export type Interruption =
  /** Refused before it started: no provider request was sent for this error. */
  | "stopped"
  /** Cut short in flight because the whole execution aborted for another reason. */
  | "aborted";

function hasInterruptedCode(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ((error as { code?: unknown }).code === INTERRUPTED_CODE) return true;
  return hasInterruptedCode((error as { cause?: unknown }).cause, depth + 1);
}

/**
 * How `error` interrupted a record, or null when the record really failed. `abort` is the
 * owning execution's abort signal: once it has fired, whatever an in-flight record throws
 * is collateral of the abort and says nothing about that record.
 */
export function interruption(
  error: unknown,
  abort?: AbortSignal | null,
): Interruption | null {
  if (hasInterruptedCode(error)) return "stopped";
  if (abort?.aborted) return "aborted";
  return null;
}

export const isInterruption = (error: unknown, abort?: AbortSignal | null) =>
  interruption(error, abort) !== null;

/**
 * Whether an error that ended a whole run leaves it paused rather than failed: only a
 * refused admission, and only while nothing has aborted the execution. An abort (a lost
 * heartbeat, a scheduler or database failure) also stops admission, so a refusal can be the
 * error that surfaces first; the run then still fails for the abort's own cause.
 */
export const pausesRun = (error: unknown, abort?: AbortSignal | null) =>
  !abort?.aborted && interruption(error) === "stopped";

/**
 * Stop reasons of a run or job that ended because someone or something asked it to stop:
 * `ingest:pause`, `ingest:control stop` and maintenance (`pause_requested`), a signal the
 * worker handled gracefully, or a supervisor stop. Such a run is paused and resumes from
 * its checkpoints without diagnosis.
 */
export const INTERRUPTION_STOP_REASONS = [
  "pause_requested",
  "SIGTERM",
  "SIGINT",
  "operator_stop",
  "supervisor_signal",
] as const;

export const isInterruptionStopReason = (reason: string | null | undefined) =>
  (INTERRUPTION_STOP_REASONS as readonly string[]).includes(reason ?? "");
