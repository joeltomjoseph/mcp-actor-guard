import type { AuditedArguments } from "./arguments.ts";

/**
 * Final classification of an attempted `tools/call` request:
 *
 * - `ok`: the tool ran and returned a result accepted by the SDK.
 * - `error`: the tool failed, was blocked by `audit_unavailable`, or produced
 *   an invalid or error result. See `errorCode`.
 * - `input_required`: the tool returned a `rawResult` containing an
 *   `InputRequiredResult`.
 * - `invalid_arguments`: the arguments failed `inputSchema` validation; `run`
 *   did not execute.
 * - `forbidden`: the tool exists, but `available(actor)` did not return `true`.
 * - `unknown_tool`: no registered tool matches the requested name.
 * - `denied`: `resolveActor` returned `{ ok: false, reason }`.
 * - `rejected`: refused by the protocol layer before the tool ran, or
 *   `resolveActor` threw an error (HTTP 500).
 * - `cancelled`: the client disconnected before the tool started running.
 */
export type CallOutcome =
  | "ok"
  | "error"
  | "input_required"
  | "invalid_arguments"
  | "forbidden"
  | "unknown_tool"
  | "denied"
  | "rejected"
  | "cancelled";

interface AuditBase<TActor> {
  /** UUID shared by the `started` and `finished` records of one call. */
  callId: string;
  at: Date;
  /** Resolved actor, or `null` when `resolveActor` denied or threw. */
  actor: TActor | null;
  /** OAuth client ID from `authInfo.clientId`, or `null` if absent or empty. */
  clientId: string | null;
  /** Matched tool name, or `null` when no registered tool has the requested name. */
  tool: string | null;
  /** Whether the matched tool is read-only, or `null` when no tool matched. */
  readOnly: boolean | null;
  arguments: AuditedArguments;
}

/** Written before `run` is invoked, when `audit.required` covers the tool. */
export interface StartedRecord<TActor> extends AuditBase<TActor> {
  phase: "started";
}

/**
 * Written once for every attempted `tools/call` request, before the response is
 * sent (or once execution finishes if the client disconnected mid-call).
 */
export interface FinishedRecord<TActor> extends AuditBase<TActor> {
  phase: "finished";
  outcome: CallOutcome;
  /**
   * Error code when `outcome` is `"error"`: a `ToolError` / `mapError` code,
   * `"internal"`, `"audit_unavailable"`, `"invalid_result"`, or `null` for a
   * `rawResult` with `isError: true`. Always `null` for other outcomes.
   */
  errorCode: string | null;
  /** Elapsed time in milliseconds from receiving the call to recording completion. */
  durationMs: number;
  /** `false` when the client disconnected before the response was sent. */
  delivered: boolean;
}

export type AuditRecord<TActor> =
  StartedRecord<TActor> | FinishedRecord<TActor>;

export interface AuditOptions<TActor> {
  /** Persists one audit record. Awaited; throw or reject to signal failure. */
  write: (record: AuditRecord<TActor>) => void | Promise<void>;
  /**
   * Which tools require a `started` record before `run` executes. If storing
   * that record fails, the tool does not run and returns `audit_unavailable`.
   *
   * - `"writes"`: tools with `readOnly: false` (default)
   * - `"always"`: all tools
   * - `"never"`: no `started` records are written
   *
   * @default "writes"
   */
  required?: "never" | "writes" | "always";
}

export function mustRecordStart(
  required: AuditOptions<unknown>["required"],
  readOnly: boolean,
): boolean {
  if (required === "never") return false;
  return required === "always" || !readOnly;
}
