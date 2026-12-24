# mcp-actor-guard

Per-user tools and a trustworthy audit trail for servers built on the official
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).

Use it when an assistant acts for a signed-in user of your app, and what it can
do depends on who that user is.

- **Tools and prompts per actor.** Each one says who may use it. Everyone else
  gets the same answer as for a tool that does not exist.
- **Every attempted call is recorded**, including the ones the SDK refuses
  before your code runs.
- **Private by default.** Argument values stay out of the audit log unless you
  name them. Text the client made up never gets in.
- **Safe errors.** The assistant sees the errors you chose to show and a generic
  message for the rest.

It wraps the SDK's `createMcpHandler`, so it runs wherever that does and serves
both the 2026-07-28 protocol and stateless 2025 clients.

> Early version. It is not published to npm and the API may change.

## Example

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
  description: "Change a note.",
  inputSchema: z.object({ id: z.uuid(), text: z.string() }),
  logArguments: ["id"], // `text` is recorded by name only
  available: (actor) => actor.canWrite,
  readOnly: false,
  run: async ({ id, text }, { actor }) => {
    const note = await notes.update(id, text, actor.id);
    if (!note) throw new ToolError("not_found", "There is no such note");
    return note;
  },
});

const mcp = guardMcp<Actor>({
  server: { name: "notes", version: "1.0.0" },
  resolveActor: async ({ authInfo }) => {
    const user = authInfo && (await users.find(authInfo.extra?.userId));
    return user
      ? { ok: true, actor: user }
      : { ok: false, reason: "This account is turned off." };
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

**Checking the token is your job.** `guardMcp` passes on the `authInfo` you give
it and never reads request headers. The SDK's `requireBearerAuth`,
`originValidationResponse` and `hostHeaderValidationResponse` cover this; both
examples show them in place.

Run the complete one with `bun install && bun run example`:

- [`examples/notes`](examples/notes/server.ts): two users with different access,
  no accounts needed.
- [`examples/nextjs-clerk`](examples/nextjs-clerk/route.ts): a Next.js route with
  Clerk sign-in. It is type-checked, but not run in CI because it needs a Clerk
  account.

## Audit records

Every `tools/call` request produces one `finished` record, stored before the
response is sent.

| Field                     | Meaning                                           |
| ------------------------- | ------------------------------------------------- |
| `callId`                  | Shared by both records of one call                |
| `actor`, `clientId`       | Who it was for, and through which OAuth client    |
| `tool`, `readOnly`        | Null when no tool has that name                   |
| `arguments.fields`        | Names of the declared arguments supplied          |
| `arguments.values`        | Values of `logArguments`, once the input is valid |
| `arguments.undeclared`    | How many other arguments were supplied            |
| `outcome`, `errorCode`    | See below                                         |
| `durationMs`, `delivered` | `delivered` is false if the client had gone       |

| Outcome             | Meaning                                 |
| ------------------- | --------------------------------------- |
| `ok`                | The tool returned a result              |
| `error`             | The tool failed; `errorCode` says how   |
| `input_required`    | The tool asked for more input           |
| `invalid_arguments` | The arguments did not match the schema  |
| `forbidden`         | The tool exists, but not for this actor |
| `unknown_tool`      | There is no such tool                   |
| `denied`            | `resolveActor` refused the caller       |
| `rejected`          | The protocol layer refused the request  |
| `cancelled`         | The client left before the tool started |

### When the audit log is down

A tool with `readOnly: false` also gets a `started` record before it runs. If
that cannot be stored, the tool does not run. A read still answers, and the
failure goes to `onError`.

Change this with `audit.required`: `"writes"` (the default), `"always"` or
`"never"`. If the `finished` record fails after a write, the assistant still gets
the real result, because an error would invite it to repeat the write. The
`started` record is left as evidence.

## Options

| Option             | Purpose                                                               |
| ------------------ | --------------------------------------------------------------------- |
| `resolveActor`     | Turns the verified token into an actor or a refusal, once per request |
| `tools`, `prompts` | What to serve, each with `available(actor)`                           |
| `instructions`     | Text for the assistant, optionally per actor                          |
| `mapError`         | Turns your app's errors into a `ToolError`                            |
| `audit`            | Where records go, or `false` for none                                 |
| `onToolCall`       | Metrics; not awaited                                                  |
| `onError`          | Unexpected errors; defaults to `console.error`                        |
| `handler`          | Options for the SDK's `createMcpHandler`                              |

`available` must return exactly `true`. A promise, a truthy value or a thrown
error hides the tool. Tools return plain values, which are sent as JSON; use
`rawResult` for images and other content. With an `outputSchema`, fields the
schema leaves out are removed before sending.

## Limits

- `available` decides who can use a tool, not which rows it returns. Check that
  in `run`, where you have the actor.
- Only tool calls are audited. Prompts are filtered but not recorded, and
  resources are not supported yet.
- A body that is not JSON, or is too large, is refused by the SDK and leaves no
  record.
- HTTP only. There is no stdio support.

## Development

```sh
bun install
bun run check   # lint, types and tests
bun run build
```

[MIT](LICENSE)
