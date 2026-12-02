// The private state of owner-approved Auth.md registration
// (migrations/postgres/0097_agent_auth.sql): the contract every caller uses,
// its limits, and the selection of the capability the native application
// binds as AGENT_AUTH_STORE (src/agent-auth-store-pg.ts). Callers hash every
// secret before it reaches the store; the store never sees one.

export interface AgentAuthRegistration {
  id: string;
  agentName: string;
  emailHint: string;
  permissions: string[];
  claimVersion: number;
  createdAt: number;
  expiresAt: number;
  approvedAt: number | null;
  ownerKind: "github" | null;
  ownerId: string | null;
  ownerEmail: string | null;
  revokedAt: number | null;
}

export interface AgentAuthOwner {
  kind: "github";
  id: string;
  email: string;
}

export interface AgentAuthCeremony {
  stateHash: string;
  registrationId: string;
  claimVersion: number;
  createdAt: number;
  expiresAt: number;
  oauthConsumedAt: number | null;
  ownerKind: "github" | null;
  ownerId: string | null;
  ownerEmail: string | null;
  attempts: number;
}

export type AgentAuthPollResult =
  | { status: "missing" | "expired" | "revoked" }
  | { status: "rate_limited"; retryAfter: number }
  | { status: "pending"; registration: AgentAuthRegistration }
  | {
      status: "approved";
      registration: AgentAuthRegistration;
      issuedAt: number;
      assertionExpiresAt: number;
    };

export interface AgentAuthPruned {
  tokens: number;
  ceremonies: number;
  registrations: number;
}

export interface AgentAuthStore {
  /** Whether every relation the flow needs answers. */
  ready(): Promise<boolean>;
  createRegistration(input: {
    id: string;
    agentName: string;
    emailHint: string;
    permissions: readonly string[];
    claimTokenHash: string;
    userCodeHash: string;
    createdAt: number;
    expiresAt: number;
  }): Promise<AgentAuthRegistration | null>;
  getRegistration(id: string): Promise<AgentAuthRegistration | null>;
  readClaim(
    claimTokenHash: string,
    now: number,
  ): Promise<AgentAuthRegistration | null>;
  createCeremony(input: {
    stateHash: string;
    registrationId: string;
    claimVersion: number;
    cookieHash: string;
    csrfHash: string;
    createdAt: number;
    expiresAt: number;
  }): Promise<AgentAuthCeremony | null>;
  getCeremony(input: {
    stateHash: string;
    cookieHash: string;
    now: number;
  }): Promise<AgentAuthCeremony | null>;
  consumeOAuthState(input: {
    stateHash: string;
    cookieHash: string;
    now: number;
  }): Promise<AgentAuthCeremony | null>;
  finishOAuth(input: {
    stateHash: string;
    cookieHash: string;
    owner: AgentAuthOwner;
    now: number;
  }): Promise<AgentAuthCeremony | null>;
  consumeCeremony(input: {
    stateHash: string;
    cookieHash: string;
    csrfHash: string;
    userCodeHash: string;
    now: number;
  }): Promise<AgentAuthRegistration | null>;
  pollClaim(claimTokenHash: string, now: number): Promise<AgentAuthPollResult>;
  rotateClaim(input: {
    registrationId: string;
    claimTokenHash: string;
    nextClaimTokenHash: string;
    nextUserCodeHash: string;
    now: number;
  }): Promise<AgentAuthRegistration | null>;
  issueToken(input: {
    registrationId: string;
    issuedAt: number;
    assertionExpiresAt: number;
    tokenHash: string;
    resource?: string;
    now: number;
    expiresAt: number;
  }): Promise<boolean>;
  resolveToken(
    tokenHash: string,
    now: number,
  ): Promise<
    | (AgentAuthRegistration & { tokenExpiresAt: number; resource: string })
    | null
  >;
  revokeToken(tokenHash: string): Promise<void>;
  revokeRegistration(input: {
    registrationId: string;
    ownerId: string;
    now: number;
  }): Promise<boolean>;
  /** Delete a bounded batch of expired state; the counts deleted. */
  prune(now: number): Promise<AgentAuthPruned>;
}

export const AGENT_AUTH_TOKEN_RESOURCES: readonly string[] = [
  "https://api.metagraph.sh/mcp",
  "https://api.metagraph.sh/mcp/core",
];
export const AGENT_AUTH_DEFAULT_RESOURCE = AGENT_AUTH_TOKEN_RESOURCES[0]!;
export const AGENT_AUTH_ASSERTION_SECONDS = 3600;
export const AGENT_AUTH_POLL_SECONDS = 5;
export const AGENT_AUTH_MAX_POLLS = 120;
export const AGENT_AUTH_MAX_APPROVAL_ATTEMPTS = 5;
// Counts include expired rows and earlier claim versions until they are pruned.
// Admission, rather than cleanup throughput or caller IPs, bounds durable state.
export const AGENT_AUTH_MAX_REGISTRATIONS = 10_000;
export const AGENT_AUTH_MAX_TOKENS = 20_000;
// Ceremonies have no global cap of their own: the per-registration cap bounds
// them at registrations x 8, so unauthenticated traffic that fills the
// registration cap can never starve an admitted registration's approval.
export const AGENT_AUTH_MAX_CEREMONIES_PER_REGISTRATION = 8;
// Live pending registrations naming one address: no caller can flood one
// owner's approvals or hold their address's share of the registration cap.
export const AGENT_AUTH_MAX_PENDING_PER_EMAIL = 5;
export const AGENT_AUTH_MAX_TOKENS_PER_REGISTRATION = 128;
export const AGENT_AUTH_RECLAIM_MAX_CHILDREN = 16;
export const AGENT_AUTH_RECLAIM_MAX_REGISTRATIONS = 16;
// The hourly prune's budgets exceed what the per-IP admission rate can create
// in an hour; the global admission caps bound distributed traffic and a
// delayed prune.
export const AGENT_AUTH_PRUNE_MAX_CHILDREN = 5000;
export const AGENT_AUTH_PRUNE_MAX_REGISTRATIONS = 2000;

export class AgentAuthCapacityError extends Error {
  constructor() {
    super("Agent authentication storage admission is temporarily full.");
    this.name = "AgentAuthCapacityError";
  }
}

const METHODS = [
  "ready",
  "createRegistration",
  "getRegistration",
  "readClaim",
  "createCeremony",
  "getCeremony",
  "consumeOAuthState",
  "finishOAuth",
  "consumeCeremony",
  "pollClaim",
  "rotateClaim",
  "issueToken",
  "resolveToken",
  "revokeToken",
  "revokeRegistration",
  "prune",
] as const satisfies readonly (keyof AgentAuthStore)[];

/** The bound store, or null where none is bound (the flow is then
 * unavailable). A binding missing any capability is no store at all. */
export function selectedAgentAuthStore(env: unknown): AgentAuthStore | null {
  if (!env || typeof env !== "object") return null;
  const store: unknown = Reflect.get(env, "AGENT_AUTH_STORE");
  if (!store || typeof store !== "object") return null;
  return METHODS.every(
    (method) => typeof Reflect.get(store, method) === "function",
  )
    ? (store as AgentAuthStore)
    : null;
}
