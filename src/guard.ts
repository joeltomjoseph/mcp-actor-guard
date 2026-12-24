import {
  type AuthInfo,
  type CallToolResult,
  type CreateMcpHandlerOptions,
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  type Implementation,
  type InputRequiredResult,
  isInputRequiredResult,
  isJsonContentType,
  type McpHandlerRequestOptions,
  type McpHttpHandler,
  ProtocolError,
  ProtocolErrorCode,
  type RequestId,
  readRequestBody,
  type ServerContext,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { auditArguments, declaredFields, pickValues } from "./arguments.ts";
import {
  type AuditOptions,
  type AuditRecord,
  type FinishedRecord,
  mustRecordStart,
} from "./audit.ts";
import type { ActorPrompt, ActorTool } from "./define.ts";
import { RawResult, ToolError } from "./errors.ts";
import {
  type Answer,
  type Call,
  type Execution,
  newCall,
  ObservedMcpServer,
} from "./server.ts";

export type ActorResult<TActor> =
  | { ok: true; actor: TActor }
  /** Denied actor; `reason` is included in the server instructions shown to the assistant. */
  | { ok: false; reason: string };

export interface ActorRequest {
  /** Verified token info passed to `fetch`, or `undefined` if none was supplied. */
  authInfo: AuthInfo | undefined;
  request: Request | undefined;
}

export interface ErrorContext {
  source:
    | "actor"
    | "available"
    | "tool"
    | "prompt"
    | "audit"
    | "onToolCall"
    | "protocol";
  /** Tool or prompt name, when the error relates to a specific one. */
  name?: string;
}

export interface GuardOptions<TActor> {
  /** Server metadata (`name`, `version`, optional `title`, etc.) forwarded to `McpServer`. */
  server: Implementation;
  /**
   * Resolves the actor once per HTTP request. Returning `{ ok: false, reason }`
   * denies all tools and prompts and surfaces `reason` in server instructions;
   * throwing reports to `onError` and answers with HTTP 500.
   */
  resolveActor: (
    request: ActorRequest,
  ) => ActorResult<TActor> | Promise<ActorResult<TActor>>;
  /** Tools this server can expose, each gated by its `available` predicate. */
  tools: readonly ActorTool<TActor>[];
  /** Prompts this server can expose, each gated by its `available` predicate. */
  prompts?: readonly ActorPrompt<TActor>[];
  /**
   * Server instructions shown to the assistant when the actor is allowed. When
   * `resolveActor` denies the caller, its `reason` is sent instead.
   */
  instructions?: string | ((actor: TActor) => string);
  /** Converts an application error thrown by a tool or prompt into a safe `ToolError`. */
  mapError?: (error: unknown) => ToolError | undefined;
  /** Audit log sink, or `false` to disable auditing. */
  audit: AuditOptions<TActor> | false;
  /**
   * Fire-and-forget callback invoked after each finished tool call (for
   * metrics or telemetry). Not awaited before returning the HTTP response; on
   * serverless runtimes, wrap slow async work in `waitUntil` or `after`.
   */
  onToolCall?: (record: FinishedRecord<TActor>) => void | Promise<void>;
  /** Handler for unexpected errors across all subsystems. Defaults to `console.error`. */
  onError?: (error: unknown, context: ErrorContext) => void;
  /** Additional options forwarded to `createMcpHandler` (`onerror` is wired to `onError`). */
  handler?: Omit<CreateMcpHandlerOptions, "onerror">;
}

const INTERNAL = new ToolError(
  "internal",
  "Something went wrong. Try again, or narrow the request.",
);
const AUDIT_UNAVAILABLE = new ToolError(
  "audit_unavailable",
  "This call could not be recorded, so it was not run. Try again later.",
);

const errorResult = (error: ToolError): CallToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        error: { code: error.code, message: error.message },
      }),
    },
  ],
  isError: true,
});

function uniqueByName<T extends { name: string }>(kind: string, items: T[]) {
  const map = new Map<string, T>();
  for (const item of items) {
    if (map.has(item.name))
      throw new Error(`Duplicate ${kind} name "${item.name}"`);
    map.set(item.name, item);
  }
  return map;
}

/** Per-HTTP-request state shared by `fetch`, `recordRefused`, and `ObservedMcpServer`. */
interface Exchange<TActor> {
  authInfo: AuthInfo | undefined;
  /** Memoized so `resolveActor` runs at most once per HTTP request. */
  resolve: () => Promise<ActorResult<TActor>>;
  received: RequestId[];
  tracked: Promise<void>[];
}

/**
 * Wraps the SDK's `createMcpHandler` to serve tools and prompts per actor and
 * record every attempted `tools/call` request. Token verification and
 * `Origin`/`Host` checks remain the caller's responsibility; pass verified
 * `authInfo` to `handler.fetch(request, { authInfo })`.
 */
export function guardMcp<TActor>(
  options: GuardOptions<TActor>,
): McpHttpHandler {
  const { audit, mapError, onToolCall } = options;
  const prompts = uniqueByName("prompt", [...(options.prompts ?? [])]);
  const tools = uniqueByName(
    "tool",
    options.tools.map((tool) => {
      const fields = declaredFields(tool.inputSchema);
      const unknown = tool.logArguments.filter(
        (name) => !fields.includes(name),
      );
      if (unknown.length > 0)
        throw new Error(
          `Tool "${tool.name}" has logArguments that are not in its input schema: ${unknown.join(", ")}`,
        );
      return { ...tool, fields };
    }),
  );
  type GuardedTool = ActorTool<TActor> & { fields: string[] };

  const exchanges = new WeakMap<Request, Exchange<TActor>>();
  const actorErrors = new WeakSet<object>();

  function report(error: unknown, context: ErrorContext) {
    try {
      if (options.onError) options.onError(error, context);
      else console.error(`[mcp-actor-guard] ${context.source}`, error);
    } catch {
      // Reporting errors must never alter how a request is answered.
    }
  }

  function isAvailable(
    item: { name: string; available: (actor: TActor) => boolean },
    actor: TActor,
  ) {
    try {
      return item.available(actor) === true;
    } catch (error) {
      report(error, { source: "available", name: item.name });
      return false;
    }
  }

  function toSafeError(error: unknown, context: ErrorContext): ToolError {
    if (error instanceof ToolError) return error;
    try {
      const mapped = mapError?.(error);
      if (mapped) return mapped;
    } catch (mappingError) {
      report(mappingError, context);
    }
    report(error, context);
    return INTERNAL;
  }

  /** Persists an audit record and returns whether the write succeeded. */
  async function store(record: AuditRecord<TActor>): Promise<boolean> {
    if (!audit) return true;
    try {
      await audit.write(record);
      return true;
    } catch (error) {
      report(error, {
        source: "audit",
        ...(record.tool !== null && { name: record.tool }),
      });
      return false;
    }
  }

  function describe(
    call: Call,
    tool: GuardedTool | undefined,
    actor: TActor | null,
    authInfo: AuthInfo | undefined,
  ) {
    return {
      callId: call.callId,
      at: new Date(),
      actor,
      clientId: authInfo?.clientId || null,
      tool: tool?.name ?? null,
      readOnly: tool?.readOnly ?? null,
      arguments: auditArguments(call.supplied, tool?.fields ?? [], call.values),
    };
  }

  const findTool = (name: unknown): GuardedTool | undefined =>
    typeof name === "string" ? tools.get(name) : undefined;

  async function finish(
    call: Call,
    result: Execution,
    actor: TActor | null,
    authInfo: AuthInfo | undefined,
    delivered: boolean,
  ) {
    const record: FinishedRecord<TActor> = {
      phase: "finished",
      ...describe(call, findTool(call.name), actor, authInfo),
      ...result,
      durationMs: Math.round(performance.now() - call.startedAt),
      delivered,
    };
    await store(record);
    if (!onToolCall) return;
    const failed = (error: unknown) => report(error, { source: "onToolCall" });
    try {
      Promise.resolve(onToolCall(record)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  /** Classifies the outcome of a `tools/call` from its execution state and SDK response. */
  async function outcomeOf(
    call: Call,
    answer: Answer | null,
    denied: boolean,
    served: ReadonlySet<string>,
  ): Promise<Execution> {
    const outcome = (value: Execution["outcome"]): Execution => ({
      outcome: value,
      errorCode: null,
    });
    if (call.execution) {
      const execution = await call.execution;
      // The tool succeeded, but the SDK returned an error while sending its result.
      if (answer?.isError && execution.outcome !== "error")
        return { outcome: "error", errorCode: "invalid_result" };
      return execution;
    }
    if (denied) return outcome("denied");
    const tool = findTool(call.name);
    if (!tool) return outcome("unknown_tool");
    if (!served.has(tool.name)) return outcome("forbidden");
    if (!answer) return outcome("cancelled");
    // Between matching an available tool and invoking `run`, the SDK only runs
    // schema validation and reports failures as a tool result rather than a JSON-RPC error.
    return outcome(answer.isToolResult ? "invalid_arguments" : "rejected");
  }

  async function runTool(
    tool: GuardedTool,
    input: unknown,
    actor: TActor,
    ctx: ServerContext,
  ): Promise<[CallToolResult | InputRequiredResult, Execution]> {
    try {
      const value = await tool.run(input, { actor, ctx });
      if (value instanceof RawResult) {
        const { result } = value;
        if (isInputRequiredResult(result))
          return [result, { outcome: "input_required", errorCode: null }];
        return [
          result,
          { outcome: result.isError ? "error" : "ok", errorCode: null },
        ];
      }
      // Validate against `outputSchema` and send the parsed value so schemas
      // like Zod's `z.object()` strip undeclared fields.
      const output = tool.outputSchema
        ? await parseOutput(tool.outputSchema, value)
        : value;
      return [
        {
          content: [{ type: "text", text: JSON.stringify(output ?? null) }],
          ...(tool.outputSchema && {
            structuredContent: output as Record<string, unknown>,
          }),
        },
        { outcome: "ok", errorCode: null },
      ];
    } catch (thrown) {
      const error = toSafeError(thrown, { source: "tool", name: tool.name });
      return [errorResult(error), { outcome: "error", errorCode: error.code }];
    }
  }

  function createServer(
    resolved: ActorResult<TActor>,
    exchange: Exchange<TActor>,
  ) {
    const { authInfo } = exchange;
    const actor = resolved.ok ? resolved.actor : null;
    const served = new Set<string>();
    const server = new ObservedMcpServer(
      options.server,
      {
        // Always declare `tools` (and `prompts` when configured) so listing
        // returns an empty array instead of a method-not-found error.
        capabilities: {
          tools: {},
          ...(prompts.size > 0 && { prompts: {} }),
        },
        ...instructionsFor(resolved),
      },
      {
        received: (id) => exchange.received.push(id),
        track: (work) => exchange.tracked.push(work),
        finished: async (call, answer) =>
          finish(
            call,
            await outcomeOf(call, answer, !resolved.ok, served),
            actor,
            authInfo,
            answer !== null,
          ),
      },
    );
    if (!resolved.ok) return server;

    for (const tool of tools.values()) {
      if (!isAvailable(tool, resolved.actor)) continue;
      served.add(tool.name);
      server.registerTool(
        tool.name,
        {
          ...(tool.title !== undefined && { title: tool.title }),
          description: tool.description,
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema && { outputSchema: tool.outputSchema }),
          annotations: {
            readOnlyHint: tool.readOnly,
            destructiveHint: !tool.readOnly,
            ...tool.annotations,
          },
        },
        async (input: unknown, ctx: ServerContext) => {
          const call = server.callFor(ctx.mcpReq.id);
          // Refuse to execute a tool whose call is no longer tracked for auditing.
          if (!call) throw new Error("This call is no longer being served");
          call.values = pickValues(input, tool.logArguments);
          const { promise, resolve } = Promise.withResolvers<Execution>();
          call.execution = promise;
          if (audit && mustRecordStart(audit.required, tool.readOnly)) {
            const started = await store({
              phase: "started",
              ...describe(call, tool, resolved.actor, authInfo),
            });
            if (!started) {
              resolve({ outcome: "error", errorCode: AUDIT_UNAVAILABLE.code });
              return errorResult(AUDIT_UNAVAILABLE);
            }
          }
          const [result, execution] = await runTool(
            tool,
            input,
            resolved.actor,
            ctx,
          );
          resolve(execution);
          return result;
        },
      );
    }

    for (const prompt of prompts.values()) {
      if (!isAvailable(prompt, resolved.actor)) continue;
      server.registerPrompt(
        prompt.name,
        {
          ...(prompt.title !== undefined && { title: prompt.title }),
          ...(prompt.description !== undefined && {
            description: prompt.description,
          }),
          argsSchema: prompt.argsSchema,
        },
        async (args: unknown, ctx: ServerContext) => {
          try {
            const rendered = await prompt.render(args, {
              actor: resolved.actor,
              ctx,
            });
            if (typeof rendered !== "string") return rendered;
            return {
              messages: [
                {
                  role: "user" as const,
                  content: { type: "text" as const, text: rendered },
                },
              ],
            };
          } catch (thrown) {
            const error = toSafeError(thrown, {
              source: "prompt",
              name: prompt.name,
            });
            throw new ProtocolError(
              error === INTERNAL
                ? ProtocolErrorCode.InternalError
                : ProtocolErrorCode.InvalidParams,
              error.message,
            );
          }
        },
      );
    }
    return server;
  }

  function instructionsFor(resolved: ActorResult<TActor>) {
    if (!resolved.ok)
      return {
        instructions: `${options.server.title ?? options.server.name} is not available on this connection: ${resolved.reason}`,
      };
    const { instructions } = options;
    if (instructions === undefined) return {};
    return {
      instructions:
        typeof instructions === "string"
          ? instructions
          : instructions(resolved.actor),
    };
  }

  function newExchange(
    authInfo: AuthInfo | undefined,
    request: Request | undefined,
  ): Exchange<TActor> {
    let resolved: Promise<ActorResult<TActor>> | undefined;
    return {
      authInfo,
      resolve: () => {
        resolved ??= (async () => {
          try {
            return await options.resolveActor({ authInfo, request });
          } catch (error) {
            report(error, { source: "actor" });
            const failure = new Error("The actor could not be resolved");
            actorErrors.add(failure);
            throw failure;
          }
        })();
        return resolved;
      },
      received: [],
      tracked: [],
    };
  }

  const handler = createMcpHandler(
    async ({ authInfo, requestInfo }) => {
      const exchange =
        (requestInfo && exchanges.get(requestInfo)) ??
        newExchange(authInfo, requestInfo);
      return createServer(await exchange.resolve(), exchange);
    },
    {
      ...options.handler,
      onerror: (error) => {
        // Actor errors were already reported with their original cause when caught.
        if (!actorErrors.has(error)) report(error, { source: "protocol" });
      },
    },
  );

  /** Records `tools/call` requests that the SDK rejected before reaching `ObservedMcpServer`. */
  async function recordRefused(body: unknown, exchange: Exchange<TActor>) {
    const received = [...exchange.received];
    for (const message of Array.isArray(body) ? body : [body]) {
      if (message?.method !== "tools/call" || message.id === undefined)
        continue;
      const index = received.indexOf(message.id);
      if (index !== -1) {
        received.splice(index, 1);
        continue;
      }
      const resolved = await exchange.resolve().catch(() => null);
      await finish(
        newCall(message.params),
        {
          outcome: resolved?.ok === false ? "denied" : "rejected",
          errorCode: null,
        },
        resolved?.ok ? resolved.actor : null,
        exchange.authInfo,
        true,
      );
    }
  }

  return {
    ...handler,
    fetch: async (request, requestOptions = {}) => {
      const body =
        requestOptions.parsedBody ??
        (await readJson(request, options.handler?.maxRequestBodySize));
      const exchange = newExchange(requestOptions.authInfo, request);
      exchanges.set(request, exchange);
      const forwarded: McpHandlerRequestOptions = { ...requestOptions };
      if (body !== undefined) forwarded.parsedBody = body;
      const response = await handler.fetch(request, forwarded);
      await recordRefused(body, exchange);
      await Promise.all(exchange.tracked);
      return response;
    },
  };
}

/**
 * Reads and parses a JSON POST body within `limit` bytes, or returns
 * `undefined` if the request is not JSON, is malformed, or exceeds `limit`.
 * Reads from a clone so the SDK still handles malformed or oversized bodies.
 */
async function readJson(
  request: Request,
  limit = DEFAULT_MAX_REQUEST_BODY_SIZE,
): Promise<unknown> {
  if (
    request.method.toUpperCase() !== "POST" ||
    !isJsonContentType(request.headers.get("content-type"))
  )
    return undefined;
  try {
    const read = await readRequestBody(request.clone(), limit);
    return read.tooLarge ? undefined : JSON.parse(read.text);
  } catch {
    return undefined;
  }
}

async function parseOutput(schema: StandardSchemaWithJSON, value: unknown) {
  const result = await schema["~standard"].validate(value);
  if (result.issues)
    throw new Error(
      `The result does not match the output schema: ${result.issues.map((issue) => issue.message).join("; ")}`,
    );
  return result.value;
}
