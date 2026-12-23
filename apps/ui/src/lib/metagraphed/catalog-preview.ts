import { isChecksumValidSs58, isValidH160 } from "./accounts";
import { blockRefPathSegment, isValidBlockRef } from "./blocks";
import { chainHistoryFetch } from "./chain-history-network";

// Each option is a GET request the reader can run. Keep path parameters separate
// from the fixed query string so an input can never change the request shape.
export const previewGroups = {
  Accounts: {
    "Top holders": "/api/v1/accounts/top-holders?limit=20",
    "Identity history": "/api/v1/accounts/{ss58}/identity-history",
    Registrations: "/api/v1/accounts/{ss58}/registrations?window=30d",
    "Stake moves": "/api/v1/accounts/{ss58}/stake-moves",
    Memberships: "/api/v1/accounts/{ss58}/subnets",
    "Axon removals": "/api/v1/accounts/{ss58}/axon-removals?window=30d",
    Deregistrations: "/api/v1/accounts/{ss58}/deregistrations?window=30d",
    "Entity labels": "/api/v1/accounts/{ss58}/entities",
    "Prometheus endpoints": "/api/v1/accounts/{ss58}/prometheus?window=30d",
    "Axon announcements": "/api/v1/accounts/{ss58}/serving?window=30d",
    "Weight setting": "/api/v1/accounts/{ss58}/weight-setters?window=30d",
    "Position history": "/api/v1/accounts/{ss58}/subnets/{netuid}/history?window=30d",
    Transfers: "/api/v1/accounts/{ss58}/transfers?limit=20",
    "Validator history": "/api/v1/validators/{hotkey}/history?window=30d",
    "EVM address mapping": "/api/v1/evm/address/{h160}",
  },
  Chain: {
    "Block events": "/api/v1/blocks/{ref}/events?limit=20",
    "Block extrinsics": "/api/v1/blocks/{ref}/extrinsics?limit=20",
    Burn: "/api/v1/chain/burn",
    "Concentration history": "/api/v1/chain/concentration/history?window=30d",
    "Concentration by subnet": "/api/v1/chain/concentration/subnets?limit=20",
    "Emission changes": "/api/v1/chain/governance/emission-changes?limit=20",
    "Network idle stake": "/api/v1/chain/idle-stake",
    "Indexer lag": "/api/v1/chain/indexer-lag",
    "Network stake moves": "/api/v1/chain/stake-moves?window=7d",
    "Network transfers": "/api/v1/chain/transfers?window=7d&limit=20",
    Turnover: "/api/v1/chain/turnover?window=7d",
    Crowdloans: "/api/v1/crowdloans",
    "Crowdloan detail": "/api/v1/crowdloans/{crowdloan_id}",
    Randomness: "/api/v1/network/randomness",
    "Sudo key": "/api/v1/sudo/key",
    "Network axon removals": "/api/v1/chain/axon-removals?window=7d",
    "Alpha volume": "/api/v1/chain/alpha-volume?limit=20",
    "Deregistration standing": "/api/v1/chain/deregistration-ranking",
    "Network deregistrations": "/api/v1/chain/deregistrations?window=7d",
    "Identity changes": "/api/v1/chain/identity-history?limit=20",
    Performance: "/api/v1/chain/performance",
    "Network Prometheus endpoints": "/api/v1/chain/prometheus?window=7d",
    "Network registrations": "/api/v1/chain/registrations?window=7d",
    "Network axon announcements": "/api/v1/chain/serving?window=7d",
    "Network stake transfers": "/api/v1/chain/stake-transfers?window=7d",
    "Transfer pairs": "/api/v1/chain/transfer-pairs?window=7d",
    "Weight activity": "/api/v1/chain/weights?window=7d",
    "Weight setters": "/api/v1/chain/weights/setters?window=7d",
    "Economics trends": "/api/v1/economics/trends?window=30d",
  },
  Subnets: {
    "Agent catalog": "/api/v1/agent-catalog/{netuid}",
    "Subnet candidates": "/api/v1/subnets/{netuid}/candidates",
    "Deregistration ranking": "/api/v1/subnets/{netuid}/deregistration-ranking/history?window=30d",
    "Subnet endpoints": "/api/v1/subnets/{netuid}/endpoints",
    Gaps: "/api/v1/subnets/{netuid}/gaps",
    Health: "/api/v1/subnets/{netuid}/health",
    Incidents: "/api/v1/subnets/{netuid}/health/incidents?window=7d",
    "Latency percentiles": "/api/v1/subnets/{netuid}/health/percentiles?window=7d",
    "Health trends": "/api/v1/subnets/{netuid}/health/trends",
    "Idle stake": "/api/v1/subnets/{netuid}/idle-stake",
    "Miner fairness": "/api/v1/subnets/{netuid}/miner-fairness?window=30d",
    Neuron: "/api/v1/subnets/{netuid}/neurons/{uid}",
    "Neuron history": "/api/v1/subnets/{netuid}/neurons/{uid}/history?window=30d",
    "Owner capture": "/api/v1/subnets/{netuid}/owner-capture?window=30d",
    "Owner cut": "/api/v1/subnets/{netuid}/owner-cut",
    Recycled: "/api/v1/subnets/{netuid}/recycled",
    "Stake flow": "/api/v1/subnets/{netuid}/stake-flow?window=30d",
    "Surface history": "/api/v1/subnets/{netuid}/surface-history",
    Trajectory: "/api/v1/subnets/{netuid}/trajectory",
    "Validator economics": "/api/v1/subnets/{netuid}/validator-economics",
    Volume: "/api/v1/subnets/{netuid}/volume",
    Wallets: "/api/v1/subnets/{netuid}/wallets",
    "Subnet axon removals": "/api/v1/subnets/{netuid}/axon-removals?window=30d",
    "Subnet identity history": "/api/v1/subnets/{netuid}/identity-history?limit=20",
    Lease: "/api/v1/subnets/{netuid}/lease",
    "Lease history": "/api/v1/subnets/{netuid}/lease/history",
    Lifecycle: "/api/v1/subnets/{netuid}/lifecycle?limit=20",
    Overview: "/api/v1/subnets/{netuid}/overview",
    "Subnet Prometheus endpoints": "/api/v1/subnets/{netuid}/prometheus?window=30d",
    "Subnet axon announcements": "/api/v1/subnets/{netuid}/serving?window=30d",
    "Subnet stake moves": "/api/v1/subnets/{netuid}/stake-moves?window=30d",
    "Subnet stake transfers": "/api/v1/subnets/{netuid}/stake-transfers?window=30d",
    "Subnet turnover": "/api/v1/subnets/{netuid}/turnover?window=30d",
    "Subnet weight activity": "/api/v1/subnets/{netuid}/weights?window=30d",
    "Neuron yield": "/api/v1/subnets/{netuid}/yield",
  },
  Registry: {
    Summary: "/api/v1/registry/summary",
    Leaderboards: "/api/v1/registry/leaderboards",
    "RPC endpoints": "/api/v1/rpc/endpoints?limit=20",
    Adapter: "/api/v1/adapters/{slug}",
    Build: "/api/v1/build",
    Candidates: "/api/v1/candidates?limit=20",
    Changelog: "/api/v1/changelog",
    Contracts: "/api/v1/contracts",
    "Coverage depth": "/api/v1/coverage-depth",
    "Domain summary": "/api/v1/domains/{tag}/summary",
    "Endpoint pools": "/api/v1/endpoint-pools",
    Endpoints: "/api/v1/endpoints?limit=20",
    Evidence: "/api/v1/evidence?limit=20",
    Fixtures: "/api/v1/fixtures",
    "Surface fixture": "/api/v1/fixtures/{surface_id}",
    "Failure reasons": "/api/v1/health/failure-reasons?window=7d",
    "Health by day": "/api/v1/health/history/{date}",
    Lineage: "/api/v1/lineage",
    Profiles: "/api/v1/profiles?limit=20",
    "RPC usage": "/api/v1/rpc/usage?window=7d",
    "Source snapshots": "/api/v1/source-snapshots?limit=20",
    Surfaces: "/api/v1/surfaces?limit=20",
  },
  Review: {
    "Adapter candidates": "/api/v1/review/adapter-candidates",
    "Attribution candidates": "/api/v1/review/attribution-candidates",
    "Enrichment evidence": "/api/v1/review/enrichment-evidence",
    "Enrichment queue": "/api/v1/review/enrichment-queue",
    "Enrichment targets": "/api/v1/review/enrichment-targets",
    "Gap priorities": "/api/v1/review/gaps",
    "Profile completeness": "/api/v1/review/profile-completeness",
  },
};

export function previewFields(template: string) {
  return Array.from(template.matchAll(/\{(\w+)\}/g), (match) => match[1]!);
}

function validField(name: string, value: string): boolean {
  switch (name) {
    case "hotkey":
    case "ss58":
      return isChecksumValidSs58(value);
    case "h160":
      return isValidH160(value);
    case "ref":
      return isValidBlockRef(value) && (!value.startsWith("0x") || value.length === 66);
    case "uid":
    case "netuid":
      return /^(0|[1-9]\d{0,4})$/.test(value) && Number(value) <= 65535;
    case "crowdloan_id":
      return /^(0|[1-9]\d{0,19})$/.test(value);
    case "date":
      return (
        /^\d{4}-\d{2}-\d{2}$/.test(value) &&
        Number.isFinite(Date.parse(value)) &&
        new Date(value).toISOString().slice(0, 10) === value
      );
    default:
      return /^[\w:-][\w.:~-]{0,255}$/.test(value);
  }
}

export function previewPath(template: string, fields: Record<string, string>) {
  let path = template;
  for (const name of previewFields(template)) {
    const value = fields[name]?.trim() ?? "";
    if (!validField(name, value)) return null;
    path = path.replace(`{${name}}`, encodeURIComponent(value));
  }
  return path;
}

export function readPreview(path: string, signal: AbortSignal) {
  const block = /^\/api\/v1\/blocks\/([^/]+)\/(events|extrinsics)\?limit=20$/.exec(path);
  if (block) {
    const ref = blockRefPathSegment(block[1]!);
    const opts = { signal, params: { limit: 20 } };
    return block[2] === "events"
      ? chainHistoryFetch<unknown>(`/api/v1/blocks/${ref}/events`, opts)
      : chainHistoryFetch<unknown>(`/api/v1/blocks/${ref}/extrinsics`, opts);
  }
  const [route, query] = path.split("?");
  return chainHistoryFetch<unknown>(route!, {
    signal,
    params: Object.fromEntries(new URLSearchParams(query)),
  });
}
