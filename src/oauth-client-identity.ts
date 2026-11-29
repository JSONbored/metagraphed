// A leaf: the rate limiter is bundled into the data API Worker, which must not
// load the client-credentials token code (tests/data-api-bundle-boundary.test.ts).

/** The rate-limit tier and telemetry label of a client-credentials caller. */
export const MCP_OAUTH_CLIENT_TIER = "oauth-client";
/** Namespace of a client's distinct id and limiter bucket: never a person. */
export const MCP_OAUTH_CLIENT_NAMESPACE = "oauth-client:";
