import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { parse } from "yaml";
import { checkFinneyRuntime } from "../scripts/check-finney-runtime.ts";
import {
  directoryHeights,
  finneyRegistrations,
  registrationChanges,
} from "../scripts/lib/finney-registrations.ts";
import { createSubtensorPinnedStorage } from "../src/subtensor-pinned-storage.ts";

const root = { netuid: 0, registered_at_block: 0 };
const sparse = { netuid: 256, registered_at_block: 42 };
const pin = { blockNumber: 64, blockHash: "0x" + "ab".repeat(32) };
const reader = (raw?: string) => ({
  ...createSubtensorPinnedStorage({ rpcUrl: "https://example.test" }),
  async pinHead(finalized?: boolean) {
    assert.equal(finalized, true);
    return { ...pin, parentHash: "0x" + "01".repeat(32) };
  },
  async activeNetuids(hash: string) {
    assert.equal(hash, pin.blockHash);
    return [0, 256];
  },
  async readNetuidMap(_item: string, hash: string, ids: number[]) {
    assert.equal(hash, pin.blockHash);
    assert.deepEqual(ids, [0, 256]);
    return new Map<number, string>(raw ? [[256, raw]] : []);
  },
});

test("registration checks distinguish a stable directory, new, retired and reused IDs", async () => {
  const chain = await finneyRegistrations(
    undefined,
    reader("0x2a00000000000000"),
  );
  const changes = (...rows: (typeof root)[]) =>
    registrationChanges(directoryHeights({ subnets: [root, ...rows] }), chain);
  assert.deepEqual(changes(sparse), []);
  assert.deepEqual(changes(), [256]);
  assert.deepEqual(changes(sparse, { ...sparse, netuid: 7 }), [7]);
  assert.deepEqual(changes({ ...sparse, registered_at_block: 41 }), [256]);
  const staged = await finneyRegistrations(pin, {
    ...reader("0x2a00000000000000"),
    async pinHead() {
      throw new Error("stage must use the captured block");
    },
  });
  assert.deepEqual(staged.heights, chain.heights);
});

test("a missing or malformed answer cannot become a refresh decision", async () => {
  for (const raw of [
    undefined,
    "0x01",
    "0x0000000000000000",
    "0x4100000000000000",
  ]) {
    await assert.rejects(
      finneyRegistrations(pin, reader(raw)),
      /Invalid NetworkRegisteredAt SN256/,
    );
  }
  for (const subnets of [
    [sparse],
    [root, root],
    [root, { ...sparse, registered_at_block: null }],
  ]) {
    assert.throws(() => directoryHeights({ subnets }));
  }
});

test("the runtime check reads the exact observed hash and both versions", async () => {
  const { blockHash } = pin;
  const read = (result: unknown) =>
    checkFinneyRuntime("64", blockHash, async (url, options) => {
      assert.equal(url, "https://archive.chain.opentensor.ai");
      assert.equal(options?.method, "POST");
      assert.deepEqual(JSON.parse(String(options.body)), {
        jsonrpc: "2.0",
        id: 1,
        method: "state_getRuntimeVersion",
        params: [blockHash],
      });
      return Response.json({ jsonrpc: "2.0", id: 1, result });
    });
  const reviewed = {
    specName: "node-subtensor",
    specVersion: 600,
    transactionVersion: 3,
  };
  assert.match(await read(reviewed), /Finney 64 .*spec 600, transaction 3/);
  await assert.rejects(read({ ...reviewed, specVersion: 599 }), /spec 599/);
  await assert.rejects(read({ ...reviewed, specVersion: 601 }), /spec 601/);
  await assert.rejects(
    read({ ...reviewed, transactionVersion: 4 }),
    /transaction 4/,
  );
  for (const result of [null, {}, { ...reviewed, specVersion: "600" }]) {
    await assert.rejects(read(result), /unreadable/i);
  }
});

test("incomplete observations and failed RPCs cannot pass runtime review", async () => {
  const error = async () => Response.json({ id: 1, error: {} });
  await assert.rejects(checkFinneyRuntime("0", pin.blockHash, error));
  await assert.rejects(checkFinneyRuntime("64", "0x12", error), /hash/);
  await assert.rejects(checkFinneyRuntime("64", pin.blockHash, error), /RPC/);
  const offline = async () => new Response(null, { status: 503 });
  await assert.rejects(checkFinneyRuntime("64", pin.blockHash, offline), /503/);
});

test("only the hourly observation can skip the normal publication path", () => {
  const workflow = parse(
    readFileSync(".github/workflows/publish-cloudflare.yml", "utf8"),
  );
  assert.deepEqual(workflow.on.schedule, [
    { cron: "17 7 * * *" },
    { cron: "37 * * * *" },
  ]);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  const { membership, runtime, refresh, publish } = workflow.jobs;
  assert.equal(membership.outputs.hash, "${{ steps.observe.outputs.hash }}");
  assert.equal(runtime.needs, "membership");
  assert.equal(runtime.if, "needs.membership.outputs.block != ''");
  assert.deepEqual(runtime.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(runtime), /secrets\.|id-token/);
  assert.deepEqual(runtime.steps.at(-1).env, {
    OBSERVED_BLOCK: "${{ needs.membership.outputs.block }}",
    OBSERVED_HASH: "${{ needs.membership.outputs.hash }}",
  });
  assert.equal(
    runtime.steps.at(-1).run,
    "node scripts/check-finney-runtime.ts",
  );
  assert.deepEqual(membership.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(membership), /secrets\.|id-token/);
  assert.match(
    membership.steps[0].run,
    /github.event_name == 'schedule' && github.event.schedule == '37 \* \* \* \*'/,
  );
  for (const step of membership.steps.slice(1)) {
    assert.equal(step.if, "steps.trigger.outputs.hourly == 'true'");
  }
  assert.equal(
    membership.outputs.refresh,
    "${{ steps.trigger.outputs.hourly != 'true' || steps.observe.outputs.changed == 'true' }}",
  );
  assert.equal(refresh.needs, "membership");
  assert.equal(refresh.if, "needs.membership.outputs.refresh == 'true'");
  assert.match(JSON.stringify(refresh), /check-finney-registrations.ts stage/);
  assert.equal(publish.needs, "refresh");
  const check = publish.steps.at(-1);
  assert.match(check.if, /dry_run != 'true'/);
  assert.match(check.run, /check-finney-registrations.ts verify/);
  assert.match(check.run, /exit 1\s*$/);
});
