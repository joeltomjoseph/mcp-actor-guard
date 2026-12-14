import type {
  CallToolResult,
  InputRequiredResult,
} from "@modelcontextprotocol/server";

/**
 * An error whose code and message are safe to show the assistant.
 * Anything else a tool throws is reported to `onError` and reaches the
 * assistant only as a generic "internal" error.
 */
export class ToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ToolError";
    this.code = code;
  }
}

/** A result that is sent as is instead of being serialised to JSON text. */
export class RawResult {
  readonly result: CallToolResult | InputRequiredResult;

  constructor(result: CallToolResult | InputRequiredResult) {
    this.result = result;
  }
}

/** Return this from a tool to send images, links or an input request. */
export function rawResult(
  result: CallToolResult | InputRequiredResult,
): RawResult {
  return new RawResult(result);
}
