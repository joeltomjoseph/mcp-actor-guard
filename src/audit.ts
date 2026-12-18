import type { AuditedArguments } from "./arguments.ts";

/**
 * How a call ended:
 *
 * - `ok`: the tool ran and returned a result.
 * - `error`: the tool ran, or was about to, and failed. See `errorCode`.
 * - `input_required`: the tool asked the client for more input.
 * - `invalid_arguments`: the arguments failed the tool's schema.
 * - `forbidden`: the tool exists but this actor may not use it.
 * - `unknown_tool`: no tool has that name.
 * - `denied`: `resolveActor` refused the caller.
 * - `rejected`: refused by the protocol layer, before any tool was looked up.
 * - `cancelled`: the client went away before the tool started.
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
  /** Shared by the `started` and `finished` records of one call. */
  callId: string;
  at: Date;
  /** Null when the caller was refused or could not be resolved. */
  actor: TActor | null;
  /** OAuth client id from the verified token. */
  clientId: string | null;
  /** Null when no tool has the requested name, which is client-supplied text. */
  tool: string | null;
  readOnly: boolean | null;
  arguments: AuditedArguments;
}

/** Written before a tool runs, when `audit.required` covers it. */
export interface StartedRecord<TActor> extends AuditBase<TActor> {
  phase: "started";
}

/** Written once for every attempted call, before its response is sent. */
export interface FinishedRecord<TActor> extends AuditBase<TActor> {
  phase: "finished";
  outcome: CallOutcome;
  /** The `ToolError` code when `outcome` is `error`. */
  errorCode: string | null;
  durationMs: number;
  /** False when the client disconnected before the response. */
  delivered: boolean;
}

export type AuditRecord<TActor> =
  StartedRecord<TActor> | FinishedRecord<TActor>;

export interface AuditOptions<TActor> {
  /** Stores one record. It is awaited; throw or reject when storing fails. */
  write: (record: AuditRecord<TActor>) => void | Promise<void>;
  /**
   * Which tools must have a `started` record stored before they run. If that
   * write fails the tool does not run.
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
