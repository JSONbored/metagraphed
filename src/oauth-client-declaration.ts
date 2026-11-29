// The client-credentials declaration: its shape, its parser and its start-up
// check (src/oauth-client-credentials.ts holds the grant itself).
//
// A LEAF, importing nothing, on purpose: src/native-runtime-settings.ts calls
// assertClientCredentialsConfig, and the native image validates its
// configuration against that module before any package is installed. A runtime
// import that reaches a package (the grant's logging and digest helpers reach
// `pg`) fails that build (tests/native-runtime-settings-imports.test.ts).

/** The deployment setting that declares the clients. */
export const MCP_OAUTH_CLIENTS_ENV = "MCP_OAUTH_CLIENTS";
/** Every MCP tool annotated readOnlyHint. */
export const CLIENT_READ_SCOPE = "mcp:read";
/** One explicitly configured write tool: `mcp:tool:<name>`. */
export const CLIENT_TOOL_SCOPE_PREFIX = "mcp:tool:";
/** The token secret is a key, so it must carry at least a key's worth of text. */
export const MIN_TOKEN_SECRET_LENGTH = 32;

const MAX_CLIENTS = 32;
const MAX_WRITE_TOOLS = 64;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DECLARATION_FIELDS = new Set([
  "client_id",
  "secret_sha256",
  "write_tools",
]);

export interface DeclaredOAuthClient {
  readonly clientId: string;
  /** Lower-case hex SHA-256 of the client's secret. */
  readonly secretSha256: string;
  /** `mcp:read` first, then one `mcp:tool:<name>` per configured write tool. */
  readonly scopes: readonly string[];
}

export interface ClientCredentialsEnv {
  MCP_OAUTH_CLIENTS?: string;
  MCP_OAUTH_TOKEN_SECRET?: string;
  METAGRAPH_DISABLE_REQUEST_LOGS?: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the client declaration. Throws on anything malformed: a declaration is
 * either exactly right or refused whole, never partially honoured.
 *
 * Shape: a JSON array of
 * `{ "client_id": string, "secret_sha256": hex, "write_tools"?: string[] }`.
 * Absent or blank means no clients.
 */
export function parseOAuthClients(
  raw: string | undefined | null,
): readonly DeclaredOAuthClient[] {
  if (raw === undefined || raw === null || raw.trim() === "")
    return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError(`${MCP_OAUTH_CLIENTS_ENV} is not valid JSON`);
  }
  if (!Array.isArray(parsed))
    throw new TypeError(`${MCP_OAUTH_CLIENTS_ENV} must be a JSON array`);
  if (parsed.length > MAX_CLIENTS)
    throw new RangeError(
      `${MCP_OAUTH_CLIENTS_ENV} declares more than ${MAX_CLIENTS} clients`,
    );
  const seen = new Set<string>();
  const clients = parsed.map((entry, index) => {
    const where = `${MCP_OAUTH_CLIENTS_ENV}[${index}]`;
    if (!isRecord(entry)) throw new TypeError(`${where} must be an object`);
    for (const key of Object.keys(entry))
      if (!DECLARATION_FIELDS.has(key))
        throw new TypeError(`${where} has an unsupported field: ${key}`);
    const clientId = entry.client_id;
    if (typeof clientId !== "string" || !CLIENT_ID_PATTERN.test(clientId))
      throw new TypeError(`${where}.client_id is invalid`);
    if (seen.has(clientId))
      throw new TypeError(`${where}.client_id is declared twice`);
    seen.add(clientId);
    const digest = entry.secret_sha256;
    if (typeof digest !== "string" || !SHA256_HEX_PATTERN.test(digest))
      throw new TypeError(
        `${where}.secret_sha256 must be 64 lower-case hex characters`,
      );
    const writeTools = entry.write_tools ?? [];
    if (
      !Array.isArray(writeTools) ||
      writeTools.length > MAX_WRITE_TOOLS ||
      writeTools.some(
        (tool) => typeof tool !== "string" || !TOOL_NAME_PATTERN.test(tool),
      ) ||
      new Set(writeTools).size !== writeTools.length
    )
      throw new TypeError(
        `${where}.write_tools must be a list of distinct tool names`,
      );
    return Object.freeze({
      clientId,
      secretSha256: digest,
      scopes: Object.freeze([
        CLIENT_READ_SCOPE,
        ...(writeTools as string[]).map(
          (tool) => `${CLIENT_TOOL_SCOPE_PREFIX}${tool}`,
        ),
      ]),
    });
  });
  return Object.freeze(clients);
}

/**
 * Validate the whole grant configuration, throwing on anything unusable: the
 * declaration, and -- whenever it declares a client -- the token secret.
 * The native runtime calls this at start.
 */
export function assertClientCredentialsConfig(env: ClientCredentialsEnv): void {
  if (
    parseOAuthClients(env.MCP_OAUTH_CLIENTS).length > 0 &&
    !tokenSecretUsable(env.MCP_OAUTH_TOKEN_SECRET)
  )
    throw new TypeError(
      `MCP_OAUTH_TOKEN_SECRET must be at least ${MIN_TOKEN_SECRET_LENGTH} characters when ${MCP_OAUTH_CLIENTS_ENV} declares clients`,
    );
}

export function tokenSecretUsable(
  secret: string | undefined,
): secret is string {
  return (secret?.trim().length ?? 0) >= MIN_TOKEN_SECRET_LENGTH;
}
