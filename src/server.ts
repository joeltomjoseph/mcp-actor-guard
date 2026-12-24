import {
  type Implementation,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  McpServer,
  type RequestId,
  type ServerOptions,
  type Transport,
} from "@modelcontextprotocol/server";
import type { CallOutcome } from "./audit.ts";

export interface Execution {
  outcome: CallOutcome;
  errorCode: string | null;
}

/** A single `tools/call` request tracked through `ObservedMcpServer`. */
export interface Call {
  callId: string;
  startedAt: number;
  name: unknown;
  supplied: unknown;
  /** Allowlisted argument values, set once the SDK has validated the input. */
  values?: Record<string, unknown>;
  /** Set when the tool callback is entered; resolves when execution ends. */
  execution?: Promise<Execution>;
}

/** Summary of the JSON-RPC response the SDK sent for a `tools/call`. */
export interface Answer {
  isToolResult: boolean;
  isError: boolean;
}

export interface CallObserver {
  received(id: RequestId): void;
  /** Awaited before the response is sent (directly or via `track`). Must not reject. */
  finished(call: Call, answer: Answer | null): Promise<void>;
  /** Registers async work that `fetch` must await before returning the HTTP response. */
  track(work: Promise<void>): void;
}

export function newCall(params: unknown): Call {
  const { name, arguments: supplied } = (params ?? {}) as {
    name?: unknown;
    arguments?: unknown;
  };
  return {
    callId: crypto.randomUUID(),
    startedAt: performance.now(),
    name,
    supplied,
  };
}

/**
 * `McpServer` subclass that observes every `tools/call` and the response the
 * SDK actually sends for it. Intercepting the transport avoids duplicating the
 * SDK's validation and dispatch logic, so rejections cannot slip through if
 * the two diverge.
 */
export class ObservedMcpServer extends McpServer {
  readonly #observer: CallObserver;
  readonly #pending = new Map<RequestId, Call>();

  constructor(
    info: Implementation,
    options: ServerOptions,
    observer: CallObserver,
  ) {
    super(info, options);
    this.#observer = observer;
  }

  /** Returns the pending call for a JSON-RPC request ID, while unanswered. */
  callFor(id: RequestId): Call | undefined {
    return this.#pending.get(id);
  }

  override async connect(transport: Transport): Promise<void> {
    await super.connect(transport);

    const deliver = transport.onmessage;
    const send = transport.send.bind(transport);
    const closed = transport.onclose;
    // The SDK chooses the HTTP status for synchronous rejections during
    // `onmessage`, so defer awaiting audit writes via `track` until delivery returns.
    let delivering = false;

    transport.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message) && message.method === "tools/call") {
        this.#observer.received(message.id);
        const call = newCall(message.params);
        if (this.#pending.has(message.id)) {
          // Duplicate IDs in one batch cannot be matched to responses later; record as rejected.
          this.#observer.track(
            this.#observer.finished(call, {
              isToolResult: false,
              isError: true,
            }),
          );
          return;
        }
        this.#pending.set(message.id, call);
      }
      delivering = true;
      try {
        deliver?.(message, extra);
      } finally {
        delivering = false;
      }
    };

    transport.send = async (message, options) => {
      const answered = this.#take(message);
      if (!answered) return send(message, options);
      const recorded = this.#observer.finished(answered.call, answered.answer);
      if (delivering) this.#observer.track(recorded);
      else await recorded;
      return send(message, options);
    };

    transport.onclose = () => {
      closed?.();
      const unanswered = [...this.#pending.values()];
      this.#pending.clear();
      for (const call of unanswered) {
        // A tool that already started keeps running after disconnect; wait for
        // its execution to settle so we record the real outcome with `delivered: false`.
        this.#observer.track(
          Promise.resolve(call.execution).then(() =>
            this.#observer.finished(call, null),
          ),
        );
      }
    };
  }

  #take(message: JSONRPCMessage): { call: Call; answer: Answer } | undefined {
    const isResult = isJSONRPCResultResponse(message);
    if (!isResult && !isJSONRPCErrorResponse(message)) return undefined;
    if (message.id === undefined) return undefined;
    const call = this.#pending.get(message.id);
    if (!call) return undefined;
    this.#pending.delete(message.id);
    return {
      call,
      answer: {
        isToolResult: isResult,
        isError: !isResult || message.result.isError === true,
      },
    };
  }
}
