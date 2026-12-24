# mcp-actor-guard

Per-actor tool and prompt access control with call auditing for the official
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

Use it when an assistant acts on behalf of a signed-in user of your app and
available capabilities depend on who that user is.

- **Per-actor tools and prompts.** Each tool and prompt declares an
  `available(actor)` predicate. Unauthorized actors do not see it in listings
  and receive the same not-found response as for a tool or prompt that does not
  exist.
- **Tool-call audit trail.** Every attempted `tools/call` request is recorded
  (see [Limits](#limits) for unreadable bodies)—including invalid arguments, forbidden or unknown tools, denied
  actors, and protocol rejections before your handler runs.
- **Arguments redacted by default.** Argument values are omitted unless you
  allowlist them in `logArguments` and they pass `inputSchema` validation.
  Unknown tool names and undeclared argument keys are never written to the log.
- **Explicit error boundary.** Of the errors your code throws, only `ToolError`
  instances (and errors mapped by `mapError`) reach the assistant. Everything
  else is reported to `onError` and
  returned as a generic `internal` error.

`guardMcp` wraps `createMcpHandler` from `@modelcontextprotocol/server`
(`^2.6.0`), returning a Web Fetch `McpHttpHandler`. It runs wherever
`createMcpHandler` does (Node `>=22` or Fetch runtimes such as Bun) and serves
both the `2026-07-28` protocol and stateless 2025 clients.

> Early version. This package is not published to npm and its API may change.

## Quick start

```ts
import { guardMcp, ToolError, withActor } from "mcp-actor-guard";
import { z } from "zod";

interface Actor {
  id: string;
  canWrite: boolean;
}

const { defineTool } = withActor<Actor>();

const saveNote = defineTool({
  name: "save_note",
  description: "Update a note.",
  inputSchema: z.object({ id: z.uuid(), text: z.string() }),
  logArguments: ["id"], // `text` is recorded by name only
  available: (actor) => actor.canWrite,
  readOnly: false,
  run: async ({ id, text }, { actor }) => {
    const note = await notes.update(id, text, actor.id);
    if (!note) throw new ToolError("not_found", "Note not found.");
    return note;
  },
});

const mcp = guardMcp<Actor>({
  server: { name: "notes", version: "1.0.0" },
  resolveActor: async ({ authInfo }) => {
    const userId = authInfo?.extra?.userId;
    const user = typeof userId === "string" ? await users.find(userId) : null;
    return user
      ? { ok: true, actor: user }
      : { ok: false, reason: "This account is disabled." };
  },
  tools: [saveNote],
  audit: { write: (record) => auditLog.insert(record) },
});

export default {
  async fetch(request: Request) {
    const authInfo = await authenticate(request);
    if (authInfo instanceof Response) return authInfo;
    return mcp.fetch(request, { authInfo });
  },
};
```

### Authentication is the caller's job

`guardMcp` never reads the `Authorization` header or verifies tokens. It passes through the
`authInfo` object you give to `mcp.fetch(request, { authInfo })`. Validate
tokens and `Origin`/`Host` headers before calling `mcp.fetch` using your auth
layer and `@modelcontextprotocol/server` helpers such as `requireBearerAuth`,
`bearerAuthChallengeResponse`, `originValidationResponse`, and
`hostHeaderValidationResponse`.

### Examples

- [`examples/notes/server.ts`](examples/notes/server.ts): standalone Bun server
  with two demo users (`ada-token` with read/write access and `sam-token` with
  read-only access), using `requireBearerAuth`, `hostHeaderValidationResponse`,
  and `originValidationResponse`. Run it with `bun install && bun run example`.
- [`examples/nextjs-clerk/route.ts`](examples/nextjs-clerk/route.ts): Next.js
  App Router handler verifying Clerk OAuth tokens with `originValidationResponse`
  and `bearerAuthChallengeResponse`. It is type-checked in CI, but not run
  because it requires a Clerk account.

## Defining tools and prompts

Use `withActor<Actor>()` once to get typed `defineTool` and `definePrompt`
helpers that infer input and argument types from each schema:

- **`available(actor)` must return strictly `true`.** A promise, a non-boolean
  truthy value, or a thrown error hides the tool or prompt. Thrown errors are
  reported to `onError` with `{ source: "available", name }`.
- **`readOnly` sets annotations and audit defaults.** It sets
  `readOnlyHint: readOnly` and `destructiveHint: !readOnly` (override either via
  `annotations`), and controls whether calls require a `started` audit record
  under the default `audit.required: "writes"`.
- **Return values and `outputSchema`.** Plain return values are serialized as
  JSON text (`undefined` becomes `null`). Return `rawResult(...)` to send custom
  `CallToolResult` content (such as images or resource links) or an
  `InputRequiredResult`. When `outputSchema` is set on a non-raw result,
  `guardMcp` validates the return value, sends the parsed output as both JSON
  text and `structuredContent` (so schemas like Zod's `z.object()` strip
  undeclared fields), and returns an `internal` error if validation fails.
- **Prompts.** `render` may return a `string` (wrapped as a single user text
  message) or a `GetPromptResult`. Errors thrown in `render` follow the same
  `ToolError` / `mapError` / `internal` boundary.
- **Startup checks.** `guardMcp` throws synchronously if two tools or two
  prompts share a name, or if a tool lists a key in `logArguments` that is not a
  top-level property of its `inputSchema`.

## Audit records

Every audited `tools/call` request produces a `finished` record, written before
the response is sent (or once execution settles if the client disconnects while
the tool is running). Tools covered by `audit.required` also produce a `started`
record before `run` is invoked.

### Fields

| Field                  | Phase      | Meaning                                                                                   |
| ---------------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `phase`                | both       | `"started"` or `"finished"`                                                               |
| `callId`               | both       | UUID shared by the `started` and `finished` records of one call                           |
| `at`                   | both       | `Date` when the record was created                                                        |
| `actor`                | both       | Resolved actor, or `null` when `resolveActor` denied or threw                             |
| `clientId`             | both       | `authInfo.clientId`, or `null` when absent or empty                                       |
| `tool`, `readOnly`     | both       | Matched tool name and `readOnly` flag, or `null` when no registered tool has that name    |
| `arguments.fields`     | both       | Sorted names of supplied top-level arguments declared by `inputSchema`                    |
| `arguments.values`     | both       | Values of supplied `logArguments`, populated only after `inputSchema` validation succeeds |
| `arguments.undeclared` | both       | Count of supplied top-level arguments not declared by `inputSchema`                       |
| `outcome`              | `finished` | Final classification of the call (see below)                                              |
| `errorCode`            | `finished` | Error code when `outcome` is `"error"`, otherwise `null` (see below)                      |
| `durationMs`           | `finished` | Elapsed time in milliseconds                                                              |
| `delivered`            | `finished` | `false` when the client disconnected before the response was sent                         |

### Outcomes

| Outcome             | Meaning                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `ok`                | The tool ran and returned a result accepted by the SDK                                         |
| `error`             | The tool failed, was blocked by `audit_unavailable`, or produced an invalid/error result       |
| `input_required`    | The tool returned a `rawResult` containing an `InputRequiredResult`                            |
| `invalid_arguments` | The arguments failed `inputSchema` validation; `run` did not execute                           |
| `forbidden`         | The tool exists, but `available(actor)` did not return `true`                                  |
| `unknown_tool`      | No registered tool matches the requested name                                                  |
| `denied`            | `resolveActor` returned `{ ok: false, reason }`                                                |
| `rejected`          | Refused by the protocol layer before the tool ran, or `resolveActor` threw an error (HTTP 500) |
| `cancelled`         | The client disconnected before the tool started running                                        |

When `outcome` is `"error"`, `errorCode` is the `ToolError` code (from `run` or
`mapError`), `"internal"` (unexpected error or failed `outputSchema`),
`"audit_unavailable"` (failed required `started` record), `"invalid_result"`
(SDK error while sending a tool's result), or `null` (a `rawResult` with
`isError: true`).

### When the audit log is unavailable

`audit.required` controls which tools must have a `started` record stored before
`run` executes:

- **`"writes"` (default):** tools with `readOnly: false` write a `started`
  record first. If that write fails, the tool does not run and the assistant
  receives an `audit_unavailable` error. Read-only tools (`readOnly: true`) do
  not write a `started` record; if their `finished` write fails, the result is
  still returned and the write error goes to `onError`.
- **`"always"`:** both reads and writes require a `started` record before
  running.
- **`"never"`:** no `started` records are written; audit failures go to
  `onError` and never block tool execution.

If a `finished` record fails to store after a tool has already run, the error is
reported to `onError` and the assistant still receives the real tool result
(returning an error after a completed write would invite the assistant to retry
it). If a `started` record was required, it remains
in the log as evidence that the call was attempted.

## Options

Options passed to `guardMcp<Actor>(options)`:

| Option         | Purpose                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `server`       | Server metadata (`name`, `version`, optional `title`, etc.) forwarded to `McpServer`                        |
| `resolveActor` | Resolves `{ authInfo, request }` to `{ ok: true, actor }` or `{ ok: false, reason }`, once per HTTP request |
| `tools`        | Tools the server can expose, each gated by `available(actor)`                                               |
| `prompts`      | Optional prompts the server can expose, each gated by `available(actor)`                                    |
| `instructions` | Optional server instructions string or `(actor) => string` (when denied, `reason` is sent instead)          |
| `mapError`     | Optional mapper from application errors thrown by tools or prompts to a safe `ToolError`                    |
| `audit`        | `{ write, required? }` audit sink, or `false` to disable auditing                                           |
| `onToolCall`   | Optional fire-and-forget callback receiving each `FinishedRecord` for metrics; not awaited                  |
| `onError`      | Unexpected error handler `(error, { source, name? }) => void`; defaults to `console.error`                  |
| `handler`      | Optional `createMcpHandler` options (`onerror` is wired to `onError`)                                       |

Notes:

- `resolveActor` is memoized per HTTP request (including JSON-RPC batches).
  Returning `{ ok: false, reason }` exposes zero tools and prompts and includes
  `reason` in the server `instructions`. Throwing reports to `onError`, returns
  HTTP 500 without leaking the error message, and logs any `tools/call` in the
  request as `rejected` with `actor: null`.
- `onToolCall` is not awaited before the HTTP response is returned. On
  serverless hosts, wrap slow async work in `waitUntil` or `after`.

## Limits

- **`available` does not filter data.** It only controls whether an actor can
  list and call a tool or prompt. Enforce row-level and tenant-level access
  inside `run` and `render` using `actor`.
- **Prompts are not audited.** Prompts are filtered per actor, but only
  `tools/call` requests produce audit records.
- **No resources.** MCP resources and resource templates are not supported.
- **HTTP only.** Built on `createMcpHandler`; stdio transport is not supported.
- **Unparseable or oversized bodies leave no audit record.** Requests
  without a JSON `Content-Type`, with malformed JSON, or larger than
  `handler.maxRequestBodySize` (default 4 MiB) are rejected by the SDK and
  produce no audit record.

## Development

```sh
bun install
bun run check    # lint, typecheck, and tests
bun run build    # emit dist/
bun run example  # run examples/notes/server.ts
```

[MIT](LICENSE)
