/**
 * Example Next.js App Router handler (`app/mcp/route.ts`) using Clerk OAuth.
 *
 * Required environment variables: `MCP_RESOURCE_URL` (the exact public URL of
 * this route), `CLERK_SECRET_KEY`, and `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`.
 * Clients discover the sign-in flow via the two `/.well-known` metadata routes
 * provided by `@clerk/mcp-tools/next`.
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
      return { ok: false, reason: "Sign in to use this server." };
    // Fetch the current user so role changes and bans take effect immediately,
    // even for tokens issued earlier.
    const user = await clerk.users.getUser(userId);
    if (user.banned || user.locked)
      return { ok: false, reason: "This account is disabled." };
    return {
      ok: true,
      actor: { userId, isAdmin: user.publicMetadata.role === "admin" },
    };
  },
  tools: [
    defineTool({
      name: "whoami",
      description: "Return the actor this connection is acting as.",
      inputSchema: z.object({}),
      available: () => true,
      readOnly: true,
      run: (_, { actor }) => actor,
    }),
  ],
  audit: {
    // Replace with a persistent insert into your audit table.
    write: ({ actor, ...record }) =>
      console.log({ ...record, userId: actor?.userId ?? null }),
  },
});

/** Verifies Clerk OAuth bearer tokens issued for this exact resource URL. */
async function authenticate(request: Request): Promise<AuthInfo | null> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return null;
  // Pass only the Authorization header so browser session cookies cannot authenticate here.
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
      new OAuthError(OAuthErrorCode.InvalidToken, "Sign in to connect."),
      { resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) },
    );
  return mcp.fetch(request, { authInfo });
}

export { handle as DELETE, handle as GET, handle as POST };
