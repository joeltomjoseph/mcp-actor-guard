/**
 * Standalone notes server with two demo users. Run it with `bun run example`,
 * then connect as either user:
 *
 *   claude mcp add --transport http notes http://localhost:3333/mcp \
 *     --header "Authorization: Bearer ada-token"
 *
 * Ada (`ada-token`) can read and write. Sam (`sam-token`) can only read, so
 * Sam's assistant never sees `save_note`. Audit records are logged as JSON to
 * stdout.
 */
import {
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  OAuthError,
  OAuthErrorCode,
  originValidationResponse,
  requireBearerAuth,
} from "@modelcontextprotocol/server";
import { guardMcp, ToolError, withActor } from "mcp-actor-guard";
import { z } from "zod";

interface Actor {
  id: string;
  name: string;
  canWrite: boolean;
}

// Hardcoded tokens keep the example self-contained; verify real tokens in production.
const users = new Map<string, Actor>([
  ["ada-token", { id: "u1", name: "Ada", canWrite: true }],
  ["sam-token", { id: "u2", name: "Sam", canWrite: false }],
]);

const notes = new Map([["n1", { id: "n1", text: "Buy oat milk" }]]);

const { defineTool } = withActor<Actor>();

const tools = [
  defineTool({
    name: "get_note",
    description: "Read a note by ID.",
    inputSchema: z.object({ id: z.string().max(20) }),
    logArguments: ["id"],
    available: () => true,
    readOnly: true,
    run: ({ id }) => {
      const note = notes.get(id);
      if (!note)
        throw new ToolError("not_found", `Note "${id}" was not found.`);
      return note;
    },
  }),
  defineTool({
    name: "save_note",
    description: "Create a note and return its ID.",
    inputSchema: z.object({ text: z.string().min(1).max(500) }),
    available: (actor) => actor.canWrite,
    readOnly: false,
    // `readOnly: false` defaults `destructiveHint` to `true`, so override it for append-only writes.
    annotations: { destructiveHint: false },
    run: ({ text }) => {
      const id = `n${notes.size + 1}`;
      notes.set(id, { id, text });
      return { id };
    },
  }),
];

const mcp = guardMcp<Actor>({
  server: { name: "notes", version: "1.0.0" },
  resolveActor: ({ authInfo }) => {
    const actor = authInfo && users.get(authInfo.token);
    return actor
      ? { ok: true, actor }
      : { ok: false, reason: "Unknown account." };
  },
  instructions: (actor) =>
    `You are accessing notes on behalf of ${actor.name}.`,
  tools,
  audit: {
    write: ({ actor, ...record }) =>
      console.log(JSON.stringify({ ...record, actor: actor?.id ?? null })),
  },
});

const authenticate = requireBearerAuth({
  verifier: {
    verifyAccessToken: async (token) => {
      if (!users.has(token))
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          "Invalid or unknown bearer token.",
        );
      return {
        token,
        clientId: "example",
        scopes: [],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  },
});

async function serve(request: Request): Promise<Response> {
  if (new URL(request.url).pathname !== "/mcp")
    return new Response("Not found", { status: 404 });
  const refused =
    hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
    originValidationResponse(request, localhostAllowedOrigins());
  if (refused) return refused;
  const authInfo = await authenticate(request);
  if (authInfo instanceof Response) return authInfo;
  return mcp.fetch(request, { authInfo });
}

const port = 3333;
Bun.serve({ hostname: "127.0.0.1", port, fetch: serve });
console.log(`Notes server listening on http://localhost:${port}/mcp`);
