/**
 * `app/mcp/route.ts` in a Next.js app that signs users in with Clerk.
 *
 * Set `MCP_RESOURCE_URL` to the exact public URL of this route. Clients find
 * the sign-in page through the two `/.well-known` routes, which
 * `@clerk/mcp-tools/next` provides.
 */
import { createClerkClient } from "@clerk/backend";
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  originValidationResponse,
} from "@modelcontextprotocol/server";
import { guardMcp, withActor } from "mcp-actor-guard";
import { z } from "zod";

interface Actor {
  userId: string;
  isAdmin: boolean;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const resource = new URL(requireEnv("MCP_RESOURCE_URL"));
const clerk = createClerkClient({
  secretKey: requireEnv("CLERK_SECRET_KEY"),
  publishableKey: requireEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"),
});

const { defineTool } = withActor<Actor>();

const mcp = guardMcp<Actor>({
  server: { name: "my-app", version: "1.0.0" },
  resolveActor: async ({ authInfo }) => {
    const userId = authInfo?.extra?.userId;
    if (typeof userId !== "string")
      return { ok: false, reason: "Sign in first." };
    // Read the role now, so a role change applies to tokens already issued.
    const user = await clerk.users.getUser(userId);
    if (user.banned || user.locked)
      return { ok: false, reason: "This account is turned off." };
    return {
      ok: true,
      actor: { userId, isAdmin: user.publicMetadata.role === "admin" },
    };
  },
  tools: [
    defineTool({
      name: "whoami",
      description: "Show who this connection acts for.",
      inputSchema: z.object({}),
      available: () => true,
      readOnly: true,
      run: (_, { actor }) => actor,
    }),
  ],
  audit: {
    // Replace with an insert into your own table.
    write: ({ actor, ...record }) =>
      console.log({ ...record, userId: actor?.userId ?? null }),
  },
});

/** Accepts only Clerk OAuth tokens issued for this exact resource. */
async function authenticate(request: Request): Promise<AuthInfo | null> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return null;
  // Forward only the bearer token, so a session cookie can never sign in here.
  const state = await clerk.authenticateRequest(
    new Request(request.url, { headers: { authorization } }),
    { acceptsToken: "oauth_token", audience: resource.href },
  );
  const auth = state.isAuthenticated ? state.toAuth() : null;
  if (auth?.tokenType !== "oauth_token" || !auth.userId) return null;
  return {
    token: authorization.slice("Bearer ".length),
    clientId: auth.clientId ?? "",
    scopes: auth.scopes ?? [],
    resource,
    extra: { userId: auth.userId },
  };
}

async function handle(request: Request): Promise<Response> {
  const refused = originValidationResponse(request, [resource.hostname]);
  if (refused) return refused;
  const authInfo = await authenticate(request);
  if (!authInfo)
    return bearerAuthChallengeResponse(
      new OAuthError(OAuthErrorCode.InvalidToken, "Sign in to connect"),
      { resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) },
    );
  return mcp.fetch(request, { authInfo });
}

export { handle as DELETE, handle as GET, handle as POST };
