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

/** One `tools/call` request on its way through the server. */
export interface Call {
  callId: string;
  startedAt: number;
  name: unknown;
  supplied: unknown;
  /** Loggable argument values, set once the SDK has validated the input. */
  values?: Record<string, unknown>;
  /** Set when the tool is entered; resolves when it ends. */
  execution?: Promise<Execution>;
}

/** What the SDK answered, when it answered. */
export interface Answer {
  isToolResult: boolean;
  isError: boolean;
}

export interface CallObserver {
  received(id: RequestId): void;
  /** The response is held back until this settles. It must not reject. */
  finished(call: Call, answer: Answer | null): Promise<void>;
  /** Work the HTTP response must wait for. */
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
 * An `McpServer` that reports every `tools/call` it receives together with the
 * response the SDK actually sends. Watching the transport, rather than
 * repeating the SDK's checks, means a rejection cannot go unnoticed because
 * the two disagree.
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

  /** The call being served for a request id, while it is unanswered. */
  callFor(id: RequestId): Call | undefined {
    return this.#pending.get(id);
  }

  override async connect(transport: Transport): Promise<void> {
    await super.connect(transport);

    const deliver = transport.onmessage;
    const send = transport.send.bind(transport);
    const closed = transport.onclose;
    // The SDK picks the HTTP status of an early rejection while the message is
    // still being delivered, so those responses must not be held back.
    let delivering = false;

    transport.onmessage = (message, extra) => {
      if (isJSONRPCRequest(message) && message.method === "tools/call") {
        this.#observer.received(message.id);
        const call = newCall(message.params);
        if (this.#pending.has(message.id)) {
          // Two calls in a batch with one id could not be told apart later.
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
        // A tool that already started keeps running, so record how it ends.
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
