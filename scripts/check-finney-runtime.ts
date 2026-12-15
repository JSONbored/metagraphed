import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

// The finalized version is independent of release tags and candidates.
// A new activation needs its own review, even for a spec-only upgrade.
const reviewedSpec = 506;
const reviewedTransaction = 3;

export async function checkFinneyRuntime(
  block: string,
  hash: string,
  request: typeof fetch = fetch,
) {
  assert(/^[1-9]\d*$/.test(block) && Number.isSafeInteger(Number(block)));
  assert(/^0x[0-9a-f]{64}$/i.test(hash), "Invalid finalized block hash");
  const pin = `Finalized Finney ${block} (${hash})`;
  const response = await request("https://archive.chain.opentensor.ai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "state_getRuntimeVersion",
      params: [hash],
    }),
  });
  assert(response.ok, `${pin} HTTP ${response.status}`);
  const body = await response.json();
  assert(
    body &&
      typeof body === "object" &&
      "jsonrpc" in body &&
      body.jsonrpc === "2.0" &&
      "id" in body &&
      body.id === 1 &&
      !("error" in body) &&
      "result" in body,
    `${pin} invalid runtime RPC response`,
  );
  const result = body.result;
  assert(
    result &&
      typeof result === "object" &&
      "specVersion" in result &&
      "transactionVersion" in result,
    `${pin} unreadable runtime versions`,
  );
  const { specVersion, transactionVersion } = result;
  assert(
    Number.isSafeInteger(specVersion) &&
      Number.isSafeInteger(transactionVersion),
    `${pin} unreadable runtime versions`,
  );
  const observed = `${pin} spec ${specVersion}, transaction ${transactionVersion}`;
  assert(
    specVersion === reviewedSpec && transactionVersion === reviewedTransaction,
    `${observed}. Review changes since spec ${reviewedSpec}, transaction ${reviewedTransaction}.`,
  );
  return observed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const block = process.env.OBSERVED_BLOCK ?? "";
  const hash = process.env.OBSERVED_HASH ?? "";
  console.log(await checkFinneyRuntime(block, hash));
}
