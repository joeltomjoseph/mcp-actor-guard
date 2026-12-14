import type {
  GetPromptResult,
  ServerContext,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from "@modelcontextprotocol/server";

export interface CallContext<TActor> {
  actor: TActor;
  /** The SDK's request context: abort signal, progress, HTTP request. */
  ctx: ServerContext;
}

interface ToolConfig<TActor> {
  name: string;
  title?: string;
  description: string;
  /**
   * Whether this actor may use the tool. Only a literal `true` allows it, so a
   * thrown error or a forgotten `await` hides the tool instead of exposing it.
   */
  available: (actor: TActor) => boolean;
  /** Sets the annotation defaults and which calls need an audit record first. */
  readOnly: boolean;
  /** Overrides the annotations derived from `readOnly`. */
  annotations?: ToolAnnotations;
  outputSchema?: StandardSchemaWithJSON;
}

/** A tool as `guardMcp` receives it. Build one with `defineTool`. */
export interface ActorTool<TActor> extends ToolConfig<TActor> {
  inputSchema: StandardSchemaWithJSON;
  logArguments: readonly string[];
  run: (input: unknown, context: CallContext<TActor>) => unknown;
}

export interface ToolDefinition<TActor, S extends StandardSchemaWithJSON>
  extends ToolConfig<TActor> {
  inputSchema: S;
  /**
   * Top-level arguments whose values may be written to the audit log. Every
   * other argument is recorded by name only.
   */
  logArguments?: readonly (keyof StandardSchemaWithJSON.InferOutput<S> &
    string)[];
  /** The return value is sent as JSON. Use `rawResult` for anything else. */
  run: (
    input: StandardSchemaWithJSON.InferOutput<S>,
    context: CallContext<TActor>,
  ) => unknown;
}

interface PromptConfig<TActor> {
  name: string;
  title?: string;
  description?: string;
  /** Same rule as for tools: only a literal `true` allows it. */
  available: (actor: TActor) => boolean;
}

/** A prompt as `guardMcp` receives it. Build one with `definePrompt`. */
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
  /** A string becomes a single user message. */
  render: (
    args: StandardSchemaWithJSON.InferOutput<S>,
    context: CallContext<TActor>,
  ) => string | GetPromptResult | Promise<string | GetPromptResult>;
}

/**
 * Binds the actor type once, so tool inputs can still be inferred from their
 * schemas.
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
