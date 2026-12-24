import type {
  GetPromptResult,
  ServerContext,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from "@modelcontextprotocol/server";

export interface CallContext<TActor> {
  actor: TActor;
  /** The SDK's request context (abort signal, notifications, HTTP request, auth info). */
  ctx: ServerContext;
}

interface ToolConfig<TActor> {
  name: string;
  title?: string;
  description: string;
  /**
   * Whether this actor may see and invoke the tool. Only a strict `true`
   * grants access; a promise, any other truthy value, or a thrown error hides
   * the tool.
   */
  available: (actor: TActor) => boolean;
  /**
   * Sets default MCP annotations (`readOnlyHint: readOnly`,
   * `destructiveHint: !readOnly`) and determines whether the tool requires a
   * `started` audit record under `audit.required: "writes"`.
   */
  readOnly: boolean;
  /** Overrides the default MCP annotations derived from `readOnly`. */
  annotations?: ToolAnnotations;
  /**
   * Optional schema used to validate non-raw return values and populate
   * `structuredContent`.
   */
  outputSchema?: StandardSchemaWithJSON;
}

/** A tool definition normalized for `guardMcp`. Create one with `defineTool`. */
export interface ActorTool<TActor> extends ToolConfig<TActor> {
  inputSchema: StandardSchemaWithJSON;
  logArguments: readonly string[];
  run: (input: unknown, context: CallContext<TActor>) => unknown;
}

export interface ToolDefinition<TActor, S extends StandardSchemaWithJSON>
  extends ToolConfig<TActor> {
  inputSchema: S;
  /**
   * Top-level `inputSchema` keys whose validated values may be written to audit
   * records. All other arguments are recorded by name only.
   */
  logArguments?: readonly (keyof StandardSchemaWithJSON.InferOutput<S> &
    string)[];
  /**
   * Executes the tool. Plain return values are serialized as JSON text; return
   * `rawResult(...)` for custom content blocks or `InputRequiredResult`.
   */
  run: (
    input: StandardSchemaWithJSON.InferOutput<S>,
    context: CallContext<TActor>,
  ) => unknown;
}

interface PromptConfig<TActor> {
  name: string;
  title?: string;
  description?: string;
  /** Same rule as for tools: only a strict `true` grants access. */
  available: (actor: TActor) => boolean;
}

/** A prompt definition normalized for `guardMcp`. Create one with `definePrompt`. */
export interface ActorPrompt<TActor> extends PromptConfig<TActor> {
  argsSchema: StandardSchemaWithJSON;
  render: (
    args: unknown,
    context: CallContext<TActor>,
  ) => string | GetPromptResult | Promise<string | GetPromptResult>;
}

export interface PromptDefinition<TActor, S extends StandardSchemaWithJSON>
  extends PromptConfig<TActor> {
  argsSchema: S;
  /** Renders the prompt. A returned string is wrapped as a single user text message. */
  render: (
    args: StandardSchemaWithJSON.InferOutput<S>,
    context: CallContext<TActor>,
  ) => string | GetPromptResult | Promise<string | GetPromptResult>;
}

/**
 * Binds your actor type once so `defineTool` and `definePrompt` can infer
 * handler inputs from each schema.
 *
 * ```ts
 * const { defineTool, definePrompt } = withActor<Actor>();
 * ```
 */
export function withActor<TActor>() {
  return {
    defineTool<S extends StandardSchemaWithJSON>(
      tool: ToolDefinition<TActor, S>,
    ): ActorTool<TActor> {
      // The SDK validates the input against `inputSchema` before `run`.
      return {
        ...tool,
        logArguments: tool.logArguments ?? [],
        run: tool.run as ActorTool<TActor>["run"],
      };
    },
    definePrompt<S extends StandardSchemaWithJSON>(
      prompt: PromptDefinition<TActor, S>,
    ): ActorPrompt<TActor> {
      return {
        ...prompt,
        render: prompt.render as ActorPrompt<TActor>["render"],
      };
    },
  };
}
