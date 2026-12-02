// Put Auth.md registration (src/agent-auth.ts) in front of an OAuth provider.
// Both runtimes wrap their own provider with this (src/native-application.ts,
// workers/api.entry.ts), outside the client-credentials grant, so:
//
//   - /agent/*, /oauth/jwks, /oauth/revoke and the two Auth.md grants on
//     POST /oauth/token answer here; every other grant, revocation and route is
//     handed to the provider untouched;
//   - the authorization-server metadata the provider (and the grant) produced
//     gains the `agent_auth` block only while the flow can complete a claim.
//
// An agent's opaque access token reaches the provider's external-token resolver
// (src/github-oauth.ts), never this wrapper.
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { augmentAgentAuthDiscovery } from "./agent-auth-discovery.ts";
import { handleAgentAuthRequest, type AgentAuthEnv } from "./agent-auth.ts";

const METADATA_PATH = "/.well-known/oauth-authorization-server";

interface FetchHandler<Environment, Context> {
  fetch(
    request: Request,
    env: Environment,
    ctx: Context,
  ): Promise<Response> | Response;
}

/** Whether this request may be Auth.md's: the handler still declines (null)
 * whatever it does not own. */
export function mayBeAgentAuthRequest(request: Request): boolean {
  const { pathname } = new URL(request.url);
  return (
    pathname.startsWith("/agent/") ||
    pathname === "/oauth/jwks" ||
    pathname === "/oauth/revoke" ||
    (pathname === "/oauth/token" && request.method === "POST")
  );
}

export function withAgentAuth<Environment extends object, Context>(
  provider: FetchHandler<Environment, Context>,
  options: {
    /** The provider's helpers, where they are not reachable from the
     * environment outside the provider's own dispatch. */
    ownerHelpers?: (env: Environment) => Pick<OAuthHelpers, "unwrapToken">;
  } = {},
): FetchHandler<Environment, Context> & {
  fetch(request: Request, env: Environment, ctx: Context): Promise<Response>;
} {
  const ownerHelpers = options.ownerHelpers;
  return {
    async fetch(request, env, ctx) {
      const agentEnv = env as AgentAuthEnv;
      if (mayBeAgentAuthRequest(request)) {
        const answered = await handleAgentAuthRequest(
          request,
          agentEnv,
          ctx,
          ownerHelpers
            ? { ownerHelpers: () => ownerHelpers(env) }
            : {},
        );
        if (answered) return answered;
      }
      const response = await provider.fetch(request, env, ctx);
      return new URL(request.url).pathname === METADATA_PATH
        ? augmentAgentAuthDiscovery(request, response, agentEnv)
        : response;
    },
  };
}
