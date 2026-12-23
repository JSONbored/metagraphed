// How current the published registry is, against the chain.
//
// The registry is BUILT: a periodic job reads the chain, joins it with the
// curated records and publishes one document per subnet. Between builds the
// chain moves. A subnet registered after the build is missing from it, a
// netuid registered again still shows the previous team, and a changed
// identity shows the old name. None of that was visible: the documents named
// no block, and a new subnet read as "not found".
//
// So each of these documents is compared, as it is served, with the
// registrations and identities the state schema holds, and says which block
// each side was read at. The comparison only adds what the chain states:
//
// - `pending`: registered since the build. Served as a chain-only record.
// - `replaced`: registered again since the build. The build's record
//   describes the previous registration, so none of it is carried over.
// - `identity-changed`: the same registration with a newer declared identity.
// - `removed`: in the build, and not registered now.
// - `unknown`: the chain side was not read, or is older than the build. It is
//   never reported as current.
import { sanitizeIdentityHistoryText } from "./chain-identity-sanitize.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import {
  selectedSubnetStateStore,
  type SubnetRegistryRead,
  type SubnetStateStore,
} from "./subnet-state-store.ts";

type Row = Record<string, unknown>;

export const REGISTRY_STATUSES = [
  "current",
  "identity-changed",
  "pending",
  "replaced",
  "removed",
  "unknown",
] as const;

export type RegistryStatus = (typeof REGISTRY_STATUSES)[number];

/** One artifact read, as the storage tier answers it. */
type ArtifactRead =
  | { ok: true; data: unknown; source: string; storage_tier: string }
  | { ok: false; code: string };

const LIST_PATH = "/metagraph/subnets.json";
const ONE_PATH = /^\/metagraph\/(subnets|overview)\/(\d+)\.json$/;
/** The other per-subnet documents: each describes one registration, and is
 * withheld once the netuid has another. */
const BOUND_PATH =
  /^\/metagraph\/(?:profiles|surfaces|endpoints|candidates|evidence|agent-catalog)\/(\d+)\.json$/;

/** How long one read of the chain side serves every request. */
const HELD_MS = 30_000;

let held = new WeakMap<
  SubnetStateStore,
  { at: number; read: Promise<Chain | null> }
>();
registerModuleStateReset("registry-currency", () => {
  held = new WeakMap();
});

interface Chain {
  block: number;
  ms: number;
  subnets: Map<number, SubnetRegistryRead["subnets"][number]>;
  identities: Map<number, SubnetRegistryRead["identities"][number]>;
}

async function readChain(store: SubnetStateStore): Promise<Chain | null> {
  try {
    const read = await store.registry!();
    return read
      ? {
          block: read.observed_block,
          ms: read.observed_ms,
          subnets: new Map(read.subnets.map((row) => [row.netuid, row])),
          identities: new Map(read.identities.map((row) => [row.netuid, row])),
        }
      : null;
  } catch (error) {
    console.error("registry currency read failed:", error);
    return null;
  }
}

/** The chain side, or undefined where no store answers for it. */
async function chainState(env: unknown): Promise<Chain | null | undefined> {
  const store = selectedSubnetStateStore(env);
  if (!store?.registry) return undefined;
  const now = Date.now();
  const last = held.get(store);
  if (last && now - last.at < HELD_MS) return last.read;
  const read = readChain(store);
  held.set(store, { at: now, read });
  const answer = await read;
  // A failed read is asked again by the next request.
  if (answer === null) held.delete(store);
  return answer;
}

const whole = (value: unknown): number | null =>
  Number.isSafeInteger(value) ? (value as number) : null;

interface Built {
  block: number | null;
  registered: number | null;
  /** The build already lists the subnet as gone from the chain. */
  inactive: boolean;
}

interface Standing {
  status: RegistryStatus;
  registered_at_block: number | null;
  identity_changed_at_block: number | null;
}

/** What one built record (null when the build has none) is against the chain. */
function standing(
  chain: Chain | null,
  netuid: number,
  built: Built | null,
): Standing | null {
  const plain = (status: RegistryStatus, registered: number | null) => ({
    status,
    registered_at_block: registered,
    identity_changed_at_block: null,
  });
  const now = chain?.subnets.get(netuid);
  if (!built) return now ? plain("pending", now.registered_at_block) : null;
  // An observation older than the build cannot say what changed since it.
  if (!chain || built.block === null || chain.block < built.block)
    return plain("unknown", built.registered);
  if (!now)
    return plain(built.inactive ? "current" : "removed", built.registered);
  if (built.registered !== now.registered_at_block)
    return plain("replaced", now.registered_at_block);
  const identity = chain.identities.get(netuid);
  return identity && identity.since_block > built.block
    ? {
        status: "identity-changed",
        registered_at_block: now.registered_at_block,
        identity_changed_at_block: identity.since_block,
      }
    : plain("current", now.registered_at_block);
}

/** The registry row a registration has before any build holds it: its chain
 * facts, and nothing of whoever held the netuid before. */
function chainRow(chain: Chain, netuid: number): Row {
  const now = chain.subnets.get(netuid)!;
  const identity = chain.identities.get(netuid);
  // An identity older than the registration belongs to the one before it.
  const name =
    identity && identity.since_block >= now.registered_at_block
      ? sanitizeIdentityHistoryText(identity.name)
      : null;
  return {
    block: chain.block,
    coverage_level: "native-only",
    curation_level: "native",
    name: name ?? `Subnet ${netuid}`,
    native_name: name,
    netuid,
    registered_at_block: now.registered_at_block,
    slug: `sn-${netuid}`,
    status: "active",
    subnet_type: netuid === 0 ? "root" : "application",
    surface_count: 0,
    symbol: sanitizeIdentityHistoryText(now.token_symbol),
  };
}

const builtOf = (row: Row, block: number | null = null): Built => ({
  block: whole(row.block) ?? block,
  registered: whole(row.registered_at_block),
  inactive: row.status === "inactive",
});

const iso = (ms: number) => new Date(ms).toISOString();

function overlayList(data: Row, chain: Chain | null): Row {
  const rows = (Array.isArray(data.subnets) ? data.subnets : []) as Row[];
  const listed = new Set<number>();
  const changes: Record<string, number[]> = {
    pending: [],
    replaced: [],
    "identity-changed": [],
    removed: [],
  };
  let known = chain !== null;
  const blocks = rows.flatMap((row) => whole(row.block) ?? []);
  const builtAt = blocks.length > 0 ? Math.max(...blocks) : null;
  const next = rows.map((row): Row => {
    const netuid = Number(row.netuid);
    listed.add(netuid);
    const { status } = standing(chain, netuid, builtOf(row, builtAt))!;
    if (status === "unknown") known = false;
    changes[status]?.push(netuid);
    if (status === "replaced")
      return { ...chainRow(chain!, netuid), registry_status: status };
    return {
      ...row,
      ...(status === "removed" ? { status: "inactive" } : {}),
      registry_status: status,
    };
  });
  // Births are only claimed from an observation at least as new as the build.
  if (chain && known)
    for (const netuid of chain.subnets.keys()) {
      if (listed.has(netuid)) continue;
      changes.pending!.push(netuid);
      next.push({ ...chainRow(chain, netuid), registry_status: "pending" });
    }
  next.sort((a, b) => Number(a.netuid) - Number(b.netuid));
  const moved = Object.values(changes).some((netuids) => netuids.length > 0);
  return {
    ...data,
    subnets: next,
    registry_state: {
      status: known ? (moved ? "stale" : "current") : "unknown",
      built_at_block: builtAt,
      checked_at_block: chain?.block ?? null,
      checked_at: chain ? iso(chain.ms) : null,
      pending: changes.pending,
      replaced: changes.replaced,
      identity_changed: changes["identity-changed"],
      removed: changes.removed,
    },
  };
}

/** A detail or overview document holding only what the chain states. */
function chainDocument(kind: string, chain: Chain, netuid: number): Row {
  const row = chainRow(chain, netuid);
  const gaps = { gap_notes: [], missing_kinds: [], supported_kinds: [] };
  const base = { schema_version: 1, generated_at: iso(chain.ms) };
  if (kind === "overview")
    return {
      ...base,
      netuid,
      slug: row.slug,
      name: row.name,
      status: row.status,
      profile: null,
      health: null,
      counts: { surfaces: 0, endpoints: 0, candidates: 0 },
    };
  return {
    ...base,
    candidate_surfaces: [],
    surfaces: [],
    gaps,
    subnet: {
      ...row,
      curation: {
        level: "native",
        review_state: "unreviewed",
        reviewed_at: null,
        source_count: 0,
        verified_at: null,
      },
      gaps,
      links: [],
      provenance: {
        existence: {
          authority: "native-chain",
          captured_at: iso(chain.ms),
          method: "SubtensorModule.NetworkRegisteredAt",
          network: "finney",
          source_kind: "chain-state",
        },
      },
    },
  };
}

/**
 * An artifact read with the registry's standing attached: the list, a
 * subnet's detail and its overview carry it, and a document of a replaced
 * registration is not served as the new one's. Every other path, and every
 * read where no store answers for the chain side, comes back as it was.
 */
export async function withRegistryState<T extends ArtifactRead>(
  env: unknown,
  path: string,
  result: T,
  readList: () => Promise<ArtifactRead>,
): Promise<T> {
  const one = ONE_PATH.exec(path);
  const bound = BOUND_PATH.exec(path);
  if (path !== LIST_PATH && !one && !bound) return result;
  // A failure that is not an absence says nothing about the subnet.
  if (!result.ok && (!one || result.code !== "artifact_not_found"))
    return result;
  const chain = await chainState(env);
  if (chain === undefined) return result;

  /** The subnet's row in the built list, which names the block and the
   * registration the per-subnet documents do not. */
  const builtRow = async (netuid: number): Promise<Built> => {
    const list = await readList();
    const rows = list.ok ? (list.data as Row).subnets : null;
    const row = ((Array.isArray(rows) ? rows : []) as Row[]).find(
      (entry) => entry.netuid === netuid,
    );
    return builtOf(row ?? {});
  };

  if (bound) {
    const netuid = Number(bound[1]);
    const now = standing(chain, netuid, await builtRow(netuid))!;
    return now.status === "replaced"
      ? ({
          ok: false,
          status: 404,
          code: "artifact_not_found",
          message: `Subnet ${netuid} was registered again at block ${now.registered_at_block}. The registry holds no record of this registration yet.`,
        } as unknown as T)
      : result;
  }
  if (!one)
    return {
      ...result,
      data: overlayList((result as { data: Row }).data, chain),
    };

  const kind = one[1]!;
  const netuid = Number(one[2]);
  const data = result.ok ? (result.data as Row) : null;
  const built = !data
    ? null
    : kind === "overview"
      ? await builtRow(netuid)
      : builtOf((data.subnet as Row | undefined) ?? {});
  const now = standing(chain, netuid, built);
  if (!now) return result;
  const chainOnly = now.status === "pending" || now.status === "replaced";
  return {
    ...(result.ok
      ? result
      : { ok: true, source: "chain-state", storage_tier: "chain-state" }),
    data: {
      ...(chainOnly ? chainDocument(kind, chain!, netuid) : data),
      registry_state: {
        ...now,
        built_at_block: built?.block ?? null,
        checked_at_block: chain?.block ?? null,
        checked_at: chain ? iso(chain.ms) : null,
      },
    },
  } as unknown as T;
}
