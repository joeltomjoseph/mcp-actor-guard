/**
 * A small notes server with two users. Run it with `bun run example`, then
 * connect as either of them:
 *
 *   claude mcp add --transport http notes http://localhost:3333/mcp \
 *     --header "Authorization: Bearer ada-token"
 *
 * Ada can read and write. Sam (`sam-token`) can only read, so Sam's assistant
 * never sees `save_note`. Audit records are printed to the terminal.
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

// Fixed tokens keep the example self-contained. Verify real ones in production.
const users = new Map<string, Actor>([
  ["ada-token", { id: "u1", name: "Ada", canWrite: true }],
  ["sam-token", { id: "u2", name: "Sam", canWrite: false }],
]);

const notes = new Map([["n1", { id: "n1", text: "Buy oat milk" }]]);

const { defineTool } = withActor<Actor>();

const tools = [
  defineTool({
    name: "get_note",
    description: "Read one note by id.",
    inputSchema: z.object({ id: z.string().max(20) }),
    logArguments: ["id"],
    available: () => true,
    readOnly: true,
    run: ({ id }) => {
      const note = notes.get(id);
      if (!note) throw new ToolError("not_found", `There is no note ${id}`);
      return note;
    },
  }),
  defineTool({
    name: "save_note",
    description: "Add a note. Returns its id.",
    inputSchema: z.object({ text: z.string().min(1).max(500) }),
    available: (actor) => actor.canWrite,
    readOnly: false,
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
      : { ok: false, reason: "Unknown account" };
  },
  instructions: (actor) => `You are reading notes on behalf of ${actor.name}.`,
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
        throw new OAuthError(OAuthErrorCode.InvalidToken, "Unknown token");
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
console.log(`Notes server on http://localhost:${port}/mcp`);
