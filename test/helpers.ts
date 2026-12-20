import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { AuthInfo, McpHttpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type AuditRecord,
  type ErrorContext,
  type FinishedRecord,
  type GuardOptions,
  guardMcp,
  rawResult,
  ToolError,
  withActor,
} from "../src/index.ts";

export interface Actor {
  id: string;
  role: "reader" | "editor";
}

export class AppError extends Error {}

const { defineTool, definePrompt } = withActor<Actor>();
const canEdit = (actor: Actor) => actor.role === "editor";

/** Tools whose availability check does not answer with a boolean. */
export const brokenTools = [
  defineTool({
    name: "async_check",
    description: "Has a broken availability check",
    inputSchema: z.object({}),
    available: (async () => false) as unknown as () => boolean,
    readOnly: true,
    run: () => "should never run",
  }),
  defineTool({
    name: "throwing_check",
    description: "Has a throwing availability check",
    inputSchema: z.object({}),
    available: () => {
      throw new Error("check failed");
    },
    readOnly: true,
    run: () => "should never run",
  }),
];

export const LEGACY = "2025-11-25";
export const MODERN = "2026-07-28";
export const URL_ = "http://localhost/mcp";

export function setup(overrides: Partial<GuardOptions<Actor>> = {}) {
  const records: AuditRecord<Actor>[] = [];
  const errors: { error: unknown; context: ErrorContext }[] = [];
  const events: string[] = [];
  const resolved: (AuthInfo | undefined)[] = [];
  const gate = Promise.withResolvers<void>();

  const tools = [
    defineTool({
      name: "get_note",
      description: "Read a note",
      inputSchema: z.object({ id: z.string().max(5), note: z.string() }),
      logArguments: ["id"],
      available: () => true,
      readOnly: true,
      run: ({ id }, { actor }) => {
        events.push("run");
        return { id, owner: actor.id };
      },
    }),
    defineTool({
      name: "save_note",
      description: "Write a note",
      inputSchema: z.object({ text: z.string() }),
      available: canEdit,
      readOnly: false,
      run: () => {
        events.push("run");
        return { saved: true };
      },
    }),
    defineTool({
      name: "fail",
      description: "Fail in a chosen way",
      inputSchema: z.object({ how: z.string() }),
      available: () => true,
      readOnly: true,
      run: ({ how }) => {
        if (how === "tool") throw new ToolError("not_found", "No such note");
        if (how === "app") throw new AppError("Already archived");
        throw new Error("password=hunter2");
      },
    }),
    defineTool({
      name: "typed",
      description: "Return structured output",
      inputSchema: z.object({ bad: z.boolean() }),
      outputSchema: z.object({ count: z.number() }),
      available: () => true,
      readOnly: true,
      run: ({ bad }) => (bad ? { count: "x" } : { count: 1, secret: "s" }),
    }),
    defineTool({
      name: "raw",
      description: "Return a raw result",
      inputSchema: z.object({}),
      available: () => true,
      readOnly: true,
      run: () => rawResult({ content: [{ type: "text", text: "plain" }] }),
    }),
    defineTool({
      name: "slow",
      description: "Wait for the test",
      inputSchema: z.object({}),
      available: () => true,
      readOnly: true,
      run: async () => {
        events.push("slow started");
        await gate.promise;
        return "done";
      },
    }),
  ];

  const prompts = [
    definePrompt({
      name: "summarise",
      argsSchema: z.object({ id: z.string() }),
      available: () => true,
      render: ({ id }, { actor }) => {
        if (id === "broken") throw new Error("password=hunter2");
        return `Summarise ${id} for ${actor.id}`;
      },
    }),
    definePrompt({
      name: "rewrite",
      argsSchema: z.object({}),
      available: canEdit,
      render: () => "Rewrite it",
    }),
  ];

  const handler = guardMcp<Actor>({
    server: { name: "notes", version: "1.0.0" },
    resolveActor: ({ authInfo }) => {
      resolved.push(authInfo);
      if (authInfo?.token === "crash") throw new Error("database down");
      if (authInfo?.token === "reader" || authInfo?.token === "editor")
        return {
          ok: true,
          actor: { id: `u-${authInfo.token}`, role: authInfo.token },
        };
      return { ok: false, reason: "This account is turned off." };
    },
    instructions: (actor) => `Acting for ${actor.id}`,
    tools,
    prompts,
    mapError: (error) =>
      error instanceof AppError
        ? new ToolError("conflict", error.message)
        : undefined,
    audit: {
      write: async (record) => {
        await Promise.resolve();
        events.push(record.phase);
        records.push(record);
      },
    },
    onError: (error, context) => errors.push({ error, context }),
    ...overrides,
  });

  return {
    handler,
    records,
    errors,
    events,
    resolved,
    release: () => gate.resolve(),
    finished: () =>
      records.filter(
        (record): record is FinishedRecord<Actor> =>
          record.phase === "finished",
      ),
  };
}

export const auth = (token: string): AuthInfo => ({
  token,
  clientId: "client-1",
  scopes: [],
});

/** Connects the real SDK client to a handler, without a network. */
export async function connect(
  handler: McpHttpHandler,
  token: string,
  version: string,
) {
  const client = new Client(
    { name: "test", version: "1.0.0" },
    {
      versionNegotiation: {
        mode: version === MODERN ? { pin: MODERN } : "legacy",
      },
    },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_), {
      fetch: (url, init) =>
        handler.fetch(new Request(url, init), { authInfo: auth(token) }),
    }),
  );
  return client;
}

/** A hand-built request, for what a well-behaved client never sends. */
export function post(
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
) {
  return new Request(URL_, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...(signal && { signal }),
  });
}

export const call = (
  id: number | string,
  name: unknown,
  args: unknown = {},
) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
