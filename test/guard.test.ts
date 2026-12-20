import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { guardMcp, withActor } from "../src/index.ts";
import {
  type Actor,
  auth,
  brokenTools,
  call,
  connect,
  LEGACY,
  MODERN,
  post,
  setup,
} from "./helpers.ts";

const text = (result: unknown) =>
  (result as { content: { text: string }[] }).content[0]?.text ?? "";
const errorCode = (result: unknown) => JSON.parse(text(result)).error.code;

describe.each([LEGACY, MODERN])("protocol %s", (version) => {
  test("lists only what the actor may use", async () => {
    const { handler } = setup();
    const names = async (token: string) => {
      const client = await connect(handler, token, version);
      const { tools } = await client.listTools();
      const { prompts } = await client.listPrompts();
      return {
        tools: tools.map((tool) => tool.name),
        prompts: prompts.map((prompt) => prompt.name),
      };
    };
    expect(await names("reader")).toEqual({
      tools: ["get_note", "fail", "typed", "raw", "slow"],
      prompts: ["summarise"],
    });
    const editor = await names("editor");
    expect(editor.tools).toContain("save_note");
    expect(editor.prompts).toContain("rewrite");
  });

  test("gives instructions for the actor", async () => {
    const { handler } = setup();
    const client = await connect(handler, "reader", version);
    expect(client.getInstructions()).toBe("Acting for u-reader");
  });

  test("runs a tool as the actor and records it", async () => {
    const { handler, finished } = setup();
    const client = await connect(handler, "reader", version);
    const result = await client.callTool({
      name: "get_note",
      arguments: { id: "n1", note: "private" },
    });
    expect(JSON.parse(text(result))).toEqual({ id: "n1", owner: "u-reader" });
    expect(finished()).toEqual([
      expect.objectContaining({
        actor: { id: "u-reader", role: "reader" },
        clientId: "client-1",
        tool: "get_note",
        readOnly: true,
        arguments: {
          fields: ["id", "note"],
          values: { id: "n1" },
          undeclared: 0,
        },
        outcome: "ok",
        errorCode: null,
        delivered: true,
      }),
    ]);
  });

  test("records the start of a write before running it", async () => {
    const { handler, records, events } = setup();
    const client = await connect(handler, "editor", version);
    await client.callTool({ name: "save_note", arguments: { text: "x" } });
    expect(events).toEqual(["started", "run", "finished"]);
    expect(records[0]?.callId).toBe(records[1]?.callId);
  });

  test("does not run a write it cannot record", async () => {
    const { handler, events, errors } = setup({
      audit: {
        write: () => {
          throw new Error("disk full");
        },
      },
    });
    const client = await connect(handler, "editor", version);
    const result = await client.callTool({
      name: "save_note",
      arguments: { text: "x" },
    });
    expect(errorCode(result)).toBe("audit_unavailable");
    expect(events).not.toContain("run");
    expect(errors[0]?.context).toEqual({ source: "audit", name: "save_note" });
  });

  test("still answers a read when the audit log is down", async () => {
    const { handler, errors } = setup({
      audit: { write: () => Promise.reject(new Error("disk full")) },
    });
    const client = await connect(handler, "reader", version);
    const result = await client.callTool({
      name: "get_note",
      arguments: { id: "n1", note: "" },
    });
    expect(result.isError).toBeFalsy();
    expect(errors).toHaveLength(1);
  });

  test("records invalid arguments without their values", async () => {
    const { handler, finished, events } = setup();
    const client = await connect(handler, "reader", version);
    const result = await client.callTool({
      name: "get_note",
      arguments: { id: "Jane Doe is ill", "Jane Doe": true },
    });
    expect(result.isError).toBe(true);
    expect(events).not.toContain("run");
    expect(finished()).toEqual([
      expect.objectContaining({
        outcome: "invalid_arguments",
        arguments: { fields: ["id"], values: {}, undeclared: 1 },
      }),
    ]);
    expect(JSON.stringify(finished())).not.toContain("Jane");
  });

  test("answers a forbidden tool like an unknown one, but records which", async () => {
    const { handler, finished, events } = setup();
    const client = await connect(handler, "reader", version);
    const messageFor = (name: string) =>
      client
        .callTool({ name, arguments: {} })
        .then(() => "no error")
        .catch((error: Error) => error.message.replace(name, "TOOL"));
    const forbidden = await messageFor("save_note");
    expect(forbidden).toContain("TOOL not found");
    expect(await messageFor("Jane Doe")).toBe(forbidden);
    expect(finished()).toEqual([
      expect.objectContaining({ outcome: "forbidden", tool: "save_note" }),
      expect.objectContaining({ outcome: "unknown_tool", tool: null }),
    ]);
    expect(events).not.toContain("run");
  });

  test("treats a broken availability check as no", async () => {
    const { handler, finished, errors } = setup({ tools: brokenTools });
    const client = await connect(handler, "editor", version);
    expect((await client.listTools()).tools).toEqual([]);
    for (const name of ["async_check", "throwing_check"])
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow();
    expect(finished().map((record) => record.outcome)).toEqual([
      "forbidden",
      "forbidden",
    ]);
    expect(errors[0]?.context).toEqual({
      source: "available",
      name: "throwing_check",
    });
  });

  test("explains a refused actor and records what they tried", async () => {
    const { handler, finished } = setup();
    const client = await connect(handler, "blocked", version);
    expect(client.getInstructions()).toContain("This account is turned off.");
    expect((await client.listTools()).tools).toEqual([]);
    await expect(
      client.callTool({ name: "get_note", arguments: {} }),
    ).rejects.toThrow("not found");
    expect(finished()).toEqual([
      expect.objectContaining({
        outcome: "denied",
        actor: null,
        clientId: "client-1",
        tool: "get_note",
      }),
    ]);
  });

  test("shows only safe errors", async () => {
    const { handler, finished, errors } = setup();
    const client = await connect(handler, "reader", version);
    const codes = [];
    for (const how of ["tool", "app", "crash"]) {
      const result = await client.callTool({
        name: "fail",
        arguments: { how },
      });
      expect(result.isError).toBe(true);
      expect(text(result)).not.toContain("hunter2");
      codes.push(errorCode(result));
    }
    expect(codes).toEqual(["not_found", "conflict", "internal"]);
    expect(finished().map((record) => record.errorCode)).toEqual(codes);
    expect(errors.map(({ context }) => context)).toEqual([
      { source: "tool", name: "fail" },
    ]);
  });

  test("sends only what the output schema allows", async () => {
    const { handler, finished } = setup();
    const client = await connect(handler, "reader", version);
    const good = await client.callTool({
      name: "typed",
      arguments: { bad: false },
    });
    expect(good.structuredContent).toEqual({ count: 1 });
    expect(JSON.stringify(good)).not.toContain("secret");
    const bad = await client.callTool({
      name: "typed",
      arguments: { bad: true },
    });
    expect(errorCode(bad)).toBe("internal");
    expect(finished().map((record) => record.outcome)).toEqual(["ok", "error"]);
  });

  test("passes raw results through", async () => {
    const { handler } = setup();
    const client = await connect(handler, "reader", version);
    expect(text(await client.callTool({ name: "raw", arguments: {} }))).toBe(
      "plain",
    );
  });

  test("renders prompts and hides their unexpected errors", async () => {
    const { handler, errors } = setup();
    const client = await connect(handler, "reader", version);
    const prompt = await client.getPrompt({
      name: "summarise",
      arguments: { id: "n1" },
    });
    expect(prompt.messages[0]?.content).toEqual({
      type: "text",
      text: "Summarise n1 for u-reader",
    });
    const failure = client.getPrompt({
      name: "summarise",
      arguments: { id: "broken" },
    });
    await expect(failure).rejects.toThrow("Something went wrong");
    await expect(failure).rejects.not.toThrow("hunter2");
    expect(errors[0]?.context).toEqual({ source: "prompt", name: "summarise" });
  });

  test("reports metrics without waiting for them", async () => {
    const onToolCall = vi.fn(() => new Promise<void>(() => {}));
    const { handler } = setup({ onToolCall });
    const client = await connect(handler, "reader", version);
    await client.callTool({ name: "raw", arguments: {} });
    expect(onToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "finished", tool: "raw" }),
    );
  });

  test("keeps concurrent actors apart", async () => {
    const { handler, finished } = setup();
    const [reader, editor] = await Promise.all([
      connect(handler, "reader", version),
      connect(handler, "editor", version),
    ]);
    const args = { name: "get_note", arguments: { id: "n1", note: "" } };
    const results = await Promise.all([
      reader.callTool(args),
      editor.callTool(args),
      reader.callTool(args),
    ]);
    expect(results.map((result) => JSON.parse(text(result)).owner)).toEqual([
      "u-reader",
      "u-editor",
      "u-reader",
    ]);
    expect(
      finished()
        .map((record) => record.actor?.id)
        .sort(),
    ).toEqual(["u-editor", "u-reader", "u-reader"]);
  });
});

describe("requests a normal client would not send", () => {
  const modern = (name: string, headerName = name) =>
    post(
      {
        ...call(1, name),
        params: {
          name,
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-protocol-version": MODERN,
        "mcp-method": "tools/call",
        "mcp-name": headerName,
      },
    );

  test("records a call refused before it reaches a server", async () => {
    const { handler, finished, resolved } = setup();
    const response = await handler.fetch(modern("raw", "other"), {
      authInfo: auth("reader"),
    });
    expect(response.status).toBe(400);
    expect(finished()).toEqual([
      expect.objectContaining({
        outcome: "rejected",
        actor: { id: "u-reader", role: "reader" },
      }),
    ]);
    expect(resolved).toHaveLength(1);
  });

  test("records a call on a protocol version the endpoint refuses", async () => {
    const { handler, finished } = setup({ handler: { legacy: "reject" } });
    const response = await handler.fetch(post(call(1, "raw")), {
      authInfo: auth("reader"),
    });
    expect(response.status).toBe(400);
    expect(finished().map((record) => record.outcome)).toEqual(["rejected"]);
  });

  test("records every call in a batch once, even with repeated ids", async () => {
    const { handler, finished, resolved } = setup();
    const response = await handler.fetch(
      post([call(1, "raw"), call(2, "nope"), call(1, "raw")]),
      { authInfo: auth("reader") },
    );
    await response.text();
    expect(
      finished()
        .map((record) => record.outcome)
        .sort(),
    ).toEqual(["ok", "rejected", "unknown_tool"]);
    expect(resolved).toHaveLength(1);
  });

  test.each([
    ["no name", undefined],
    ["a non-string name", { a: 1 }],
    ["a prototype property", "constructor"],
  ])("records a call with %s", async (_, name) => {
    const { handler, finished } = setup();
    const response = await handler.fetch(post(call(1, name)), {
      authInfo: auth("reader"),
    });
    await response.text();
    expect(finished()).toHaveLength(1);
    expect(finished()[0]?.tool).toBeNull();
    expect(finished()[0]?.outcome).not.toBe("ok");
  });

  test("leaves bad bodies to the SDK", async () => {
    const { handler, records } = setup({
      handler: { maxRequestBodySize: 200 },
    });
    const status = async (request: Request) =>
      (await handler.fetch(request, { authInfo: auth("reader") })).status;
    expect(await status(post("{"))).toBe(400);
    expect(await status(post(call(1, "raw", { a: "x".repeat(300) })))).toBe(
      413,
    );
    expect(
      await status(post(call(1, "raw"), { "content-type": "text/plain" })),
    ).toBe(415);
    expect(await status(new Request("http://localhost/mcp"))).toBe(405);
    expect(records).toEqual([]);
  });

  test("answers 500 when the actor cannot be resolved", async () => {
    const { handler, finished, errors } = setup();
    const response = await handler.fetch(post(call(1, "raw")), {
      authInfo: auth("crash"),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("database");
    expect(finished()).toEqual([
      expect.objectContaining({ outcome: "rejected", actor: null }),
    ]);
    expect(errors.map(({ context }) => context.source)).toEqual(["actor"]);
  });

  test("passes a missing token on to resolveActor", async () => {
    const { handler, resolved, finished } = setup();
    const response = await handler.fetch(post(call(1, "raw")));
    await response.text();
    expect(resolved).toEqual([undefined]);
    expect(finished()[0]?.outcome).toBe("denied");
  });

  test("records a tool that outlives its client", async () => {
    for (const make of [
      (signal: AbortSignal) => post(call(1, "slow"), {}, signal),
      (signal: AbortSignal) => new Request(modern("slow"), { signal }),
    ]) {
      const { handler, events, finished, release } = setup();
      const abort = new AbortController();
      const response = handler.fetch(make(abort.signal), {
        authInfo: auth("reader"),
      });
      await vi.waitFor(() => expect(events).toContain("slow started"));
      abort.abort();
      release();
      await vi.waitFor(() => expect(finished()).toHaveLength(1));
      await response;
      expect(finished()[0]).toMatchObject({ outcome: "ok", delivered: false });
    }
  });
});

describe("configuration", () => {
  const { defineTool } = withActor<Actor>();
  const tool = defineTool({
    name: "a",
    description: "a",
    inputSchema: z.object({ id: z.string() }),
    available: () => true,
    readOnly: true,
    run: () => null,
  });
  const guard = (tools: (typeof tool)[]) =>
    guardMcp<Actor>({
      server: { name: "t", version: "1" },
      resolveActor: () => ({ ok: false, reason: "" }),
      tools,
      audit: false,
    });

  test("rejects duplicate names", () => {
    expect(() => guard([tool, tool])).toThrow('Duplicate tool name "a"');
  });

  test("rejects logArguments the tool does not declare", () => {
    expect(() => guard([{ ...tool, logArguments: ["ID"] }])).toThrow(
      "not in its input schema: ID",
    );
  });

  test("works without an audit trail", async () => {
    const { handler, records } = setup({ audit: false });
    const client = await connect(handler, "editor", MODERN);
    const result = await client.callTool({
      name: "save_note",
      arguments: { text: "x" },
    });
    expect(result.isError).toBeFalsy();
    expect(records).toEqual([]);
  });
});
