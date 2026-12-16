import { bytesToHex, storageMapPrefix } from "../../src/twox-storage-key.ts";

export const DELEGATION_HASH = "0x" + "ab".repeat(32);
export const NETWORKS =
  "0x658faa385070e074c85bf6b568cf05550e30450fc4d507a846032a7fa65d9a43";
export const PENDING_PREFIX = bytesToHex(
  storageMapPrefix("SubtensorModule", "PendingChildKeys"),
);

export function delegationRpc(
  ids = [0, 7],
  read: (key: string) => string | null = () => null,
  specVersion = 507,
): typeof fetch {
  const suffix = (n: number) => bytesToHex(Uint8Array.of(n, n >> 8)).slice(2);
  const members = ids.map((n) => NETWORKS + suffix(n));
  const account =
    "5410ca7d17d5c641ea125657e96aa6c9b4c087119097fbe3985298eef52f35ef6271c48322a8c2d430902a9cc38d9473";
  return async (_url, init) => {
    const { method, params } = JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ result });
    if (method === "chain_getFinalizedHead") return reply(DELEGATION_HASH);
    if (params.at(-1) !== DELEGATION_HASH) throw new Error("Unpinned RPC");
    if (method === "chain_getHeader") return reply({ number: "0x94814c" });
    if (method === "state_getRuntimeVersion") return reply({ specVersion });
    if (method === "state_getStorage") return reply("0x" + suffix(ids.length));
    if (method === "state_getKeysPaged" && params[0] === NETWORKS) {
      const start = members.indexOf(params[2]) + 1;
      return reply(members.slice(start, start + params[1]));
    }
    if (method === "state_getKeysPaged") {
      const keys = ids
        .map((id) =>
          params[0] === PENDING_PREFIX
            ? PENDING_PREFIX + suffix(id) + account
            : params[0] + suffix(id),
        )
        .filter((key) => read(key) !== null)
        .sort();
      const start = keys.indexOf(params[2]) + 1;
      return reply(keys.slice(start, start + params[1]));
    }
    if (method === "state_queryStorageAt") {
      const changes = params[0].map((key: string) => [
        key,
        key.startsWith(NETWORKS) ? "0x01" : read(key),
      ]);
      return reply([{ block: DELEGATION_HASH, changes: changes.reverse() }]);
    }
    throw new Error(method);
  };
}
