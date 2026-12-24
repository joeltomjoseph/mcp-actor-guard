import type {
  CallToolResult,
  InputRequiredResult,
} from "@modelcontextprotocol/server";

/**
 * An error whose `code` and `message` are safe to expose to the assistant.
 *
 * Any other error thrown by a tool or prompt is reported to `onError` and
 * replaced with a generic `"internal"` error unless converted by `mapError`.
 * Tools serialize `{ error: { code, message } }` as an error result; prompts
 * surface `message` in an `InvalidParams` protocol error.
 */
export class ToolError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ToolError";
    this.code = code;
  }
}

/** Wrapper returned by `rawResult` so a tool result is sent as-is without JSON serialization. */
export class RawResult {
  readonly result: CallToolResult | InputRequiredResult;

  constructor(result: CallToolResult | InputRequiredResult) {
    this.result = result;
  }
}

/**
 * Returns a raw SDK result from a tool handler—for example, images, resource
 * links, an explicit `isError` response, or an `InputRequiredResult`.
 */
export function rawResult(
  result: CallToolResult | InputRequiredResult,
): RawResult {
  return new RawResult(result);
}
