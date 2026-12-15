import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { blake2b } from "@noble/hashes/blake2.js";
import { accountIdFromSs58 } from "../src/finney-ss58.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { storageMapPrefix, twox64ConcatU16StorageKey } from "../src/twox-storage-key.ts";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const api = "https://api.metagraph.sh";
const endpoint = api + "/mcp";
const phase = process.argv[2];
type Params = Record<string, string | number>;

async function read(path: string, query?: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    await delay(1650);
    const res = await fetch(api + "/api/v1/" + path, {
      signal: AbortSignal.timeout(20000),
      ...(query ? { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }) } : {}),
    });
    if ([429, 502, 503, 504].includes(res.status)) {
      await delay(1000 * Math.min(Number(res.headers.get("retry-after")) || 20, 60));
      continue;
    }
    assert.ok(res.ok, path + " HTTP " + res.status);
    assert.equal(res.headers.get("x-metagraph-degraded"), null);
    const body = await res.json();
    assert.ok(!body.errors && body.data && !body.data.degraded, JSON.stringify(body.errors ?? body.error));
    return body.data;
  }
  throw Error("bounded retries exhausted for " + path);
}

// Compare exactly the selected public fields, including nulls. Some optional
// keys are absent on the wire and become explicit nulls in GraphQL.
function compare(selected: unknown, wire: any, path: string) {
  if (Array.isArray(selected)) {
    assert.ok(Array.isArray(wire), path);
    assert.equal(wire.length, selected.length, path);
    selected.forEach((v, i) => compare(v, wire[i], path + "[" + i + "]"));
  } else if (selected !== null && typeof selected === "object") {
    assert.ok(wire && typeof wire === "object", path);
    for (const [k,v] of Object.entries(selected)) compare(v, wire[k], path + "." + k);
  } else assert.equal(selected, wire ?? null, path);
}

async function check(path: string, field: string, args: Params, fields: string, tool = "get_" + field) {
  const values = Object.entries(args).map(([k,v]) => k + ": " + JSON.stringify(v)).join(", ");
  for (let attempt = 0; attempt < 3; attempt++) {
    const rest = await read(path);
    const gql = (await read("graphql", "{ " + field + "(" + values + ") { " + fields + " } }"))[field];
    await delay(1650);
    const reply = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
      name: "invoke_read_tool", arguments: { name: tool, arguments: args,
        context: "Verify finalized explorer observations and historical page boundaries" },
    });
    assert.ok(!reply.error && !reply.result?.isError, tool);
    const mcp = reply.result.structuredContent;
    assert.ok(mcp && gql && !mcp.degraded && !gql.degraded);
    const block = rest.queried_at_block ?? rest.observed_block;
    if (block != null && [gql,mcp].some(d => (d.queried_at_block ?? d.observed_block) !== block)) {
      console.log(JSON.stringify({ field, changed_block: block, attempt }));
      continue;
    }
    compare(gql, rest, field + ".rest");
    compare(gql, mcp, field + ".mcp");
    console.log(JSON.stringify({ field, netuid: args.netuid, block, parity: true }));
    return rest;
  }
  throw Error("no matching observation for " + field);
}

async function rpc(method: string, params: unknown[]) {
  for (let i = 1; i <= 3; i++) {
    await delay(450 * i);
    const res = await fetch("https://archive.chain.opentensor.ai", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(20000),
    });
    if ([429,502,503,504].includes(res.status)) continue;
    assert.ok(res.ok, method + " HTTP " + res.status);
    const j = await res.json();
    assert.ok(!j.error, JSON.stringify(j.error));
    return j.result;
  }
  throw Error("No archive answer for " + method);
}

async function control(netuid: number) {
  const board = await check("subnets/" + netuid + "/conviction", "subnet_conviction", { netuid }, `
    schema_version netuid queried_at_block unlock_rate maturity_rate king owner_hotkey count field_sources
    leaderboard { hotkey is_owner is_subnet_owner_hotkey locked_mass conviction }
    ownership { block_hash spec_version owner_coldkey leader_coldkey registered_at eligible_at
      alpha_out_raw protocol_alpha_raw burned_alpha_raw eligible_alpha_raw threshold_percent
      leader_percent gap_alpha status }`);
  const c = board.ownership;
  const block = board.queried_at_block;
  assert.ok(c && board.king && board.leaderboard.length > 0);
  assert.equal(board.king, board.leaderboard[0].hotkey);
  assert.equal(c.block_hash, await rpc("chain_getBlockHash", [block]));
  assert.equal(c.spec_version, (await rpc("state_getRuntimeVersion", [c.block_hash])).specVersion);
  assert.equal(c.spec_version, 502);
  const suffix = Buffer.alloc(2);
  suffix.writeUInt16LE(netuid);
  const key = accountIdFromSs58(board.king)!;
  const participant = Buffer.concat([blake2b(key, { dkLen: 16 }), key]);
  const sub = (name: string, ...segments: Uint8Array[]) =>
    "0x" + Buffer.concat([storageMapPrefix("SubtensorModule", name), ...segments]).toString("hex");
  const keys = [sub("SubnetOwner", suffix), sub("SubnetOwnerHotkey", suffix),
    sub("NetworkRegisteredAt", suffix), sub("Owner", participant), sub("SubnetAlphaOut", suffix),
    sub("SubnetProtocolAlpha", suffix), twox64ConcatU16StorageKey("AlphaAssets", "AlphaBurned", netuid),
    sub("HotkeyLock", suffix, participant), sub("DecayingHotkeyLock", suffix, participant),
    sub("UnlockRate"), sub("MaturityRate")];
  const [values] = await rpc("state_queryStorageAt", [keys,c.block_hash]);
  assert.equal(values.block, c.block_hash);
  const raw = new Map<string,string|null>(values.changes);
  const buf = (n: number) => {
    assert.ok(raw.has(keys[n]!));
    const s = raw.get(keys[n]!);
    return s == null ? null : Buffer.from(s.slice(2),"hex");
  };
  assert.equal(encodeAccountId32(buf(0)!), c.owner_coldkey);
  assert.equal(encodeAccountId32(buf(1)!), board.owner_hotkey);
  assert.equal(Number(buf(2)!.readBigUInt64LE()), c.registered_at);
  assert.equal(encodeAccountId32(buf(3)!), c.leader_coldkey);
  const out = buf(4)!.readBigUInt64LE();
  const protocol = buf(5)?.readBigUInt64LE() ?? 0n;
  const burned = buf(6)?.readBigUInt64LE() ?? 0n;
  const eligible = out - protocol - burned;
  assert.ok(eligible > 0n);
  assert.deepEqual([c.alpha_out_raw,c.protocol_alpha_raw,c.burned_alpha_raw,c.eligible_alpha_raw],
    [out,protocol,burned,eligible].map(String));
  assert.equal(c.eligible_at, c.registered_at + 2629800);
  assert.equal(c.threshold_percent, 18);
  const rate = (n: number) => Number(buf(n)?.readBigUInt64LE() ?? 934866n);
  const u = rate(9), m = rate(10);
  assert.equal(board.unlock_rate, u);
  assert.equal(board.maturity_rate, m);
  assert.ok(u > 0 && m > 0);
  let mass = 0, score = 0;
  for (const i of [7,8]) {
    const lock = buf(i);
    if (!lock) continue;
    assert.equal(lock.length,32);
    const a = Number(lock.readBigUInt64LE());
    const b = Number(lock.readBigUInt64LE(16)) + Number(lock.readBigUInt64LE(8)) / 2**64;
    const age = block - Number(lock.readBigUInt64LE(24));
    assert.ok(age >= 0);
    const p = Math.exp(-age/u), q = Math.exp(-age/m);
    const remaining = i === 7 ? a : Math.floor(a*p);
    const gain = i === 7 ? 1-q : u === m ? q*age/m : (p-q)*u/(u-m);
    const rolled = board.king === board.owner_hotkey ? remaining : b*q + a*gain;
    if (remaining < 100 && rolled < 100) continue;
    mass += remaining;
    score += rolled;
  }
  const first = board.leaderboard[0];
  assert.ok(Math.abs(mass - first.locked_mass) <= 1 && Math.abs(score - first.conviction) <= 1);
  assert.equal(first.is_subnet_owner_hotkey, board.king === board.owner_hotkey);
  const pct = score * 100 / Number(eligible);
  const gap = (Number(eligible)*0.18 - score)/1e9;
  assert.ok(Math.abs(pct-c.leader_percent) < 1e-10 && Math.abs(gap-c.gap_alpha) < 1e-8);
  const expected = c.owner_coldkey === c.leader_coldkey ? "owner_leads" :
    block < c.eligible_at ? "age_restricted" : Math.abs(gap) <= 1e-9 ? "at_boundary" :
    gap > 0 ? "below_threshold" : "threshold_exceeded";
  assert.equal(c.status, expected);
  console.log(JSON.stringify({netuid,block,hash:c.block_hash,spec:c.spec_version,mass,score,pct,gap,status:c.status}));
}

async function changes(netuid: number, kind: string, heights: number[]) {
  const timeline = await check("subnets/" + netuid + "/timeline", "subnet_timeline", { netuid }, `
    schema_version netuid observed_block captured_at complete_from exact_from walked entry_count
    entries { kind first_observed_block event_method event_index block_number observed_at block_exact
      predates_capture registered_at_block cause owner_coldkey owner_hotkey previous_owner_coldkey
      previous_owner_hotkey token_symbol previous_token_symbol changes { field from to } }`);
  assert.ok(timeline.walked && timeline.exact_from === 0 && timeline.complete_from === 0);
  assert.equal(timeline.entry_count, timeline.entries.length);
  for (const height of heights) {
    assert.ok(timeline.entries.some((e: any) => e.block_number === height && e.kind === kind && e.block_exact));
  }
  const links = await check("subnets/" + netuid + "/owner-links", "subnet_owner_links", { netuid }, `
    schema_version netuid observed_block captured_at owner_coldkey owner_hotkey
    owner_hotkeys { hotkey uids } account_count
    accounts { coldkey verdict evidence { kind source_url extrinsic_hash observed_at }
      hotkeys { hotkey uids } holds_uid holds_stake
      links { relation method block_number event_index last_block transfers amount_rao } }
    owner_child_keys { parent child proportion since_block }
    coverage { relations_from relations_through relations_derived stake_transfers_derived
      transfers_from transfers_through transfers_folded }
    transfers_capped stake_transfers_capped cannot_see`);
  assert.ok(links.owner_coldkey && links.coverage && links.account_count >= links.accounts.length);
  const last = timeline.entries.findLast((e: any) => ["registered","owner_changed"].includes(e.kind));
  assert.equal(links.owner_coldkey,last.owner_coldkey);
  console.log(JSON.stringify({ netuid, events: timeline.entry_count, heights, accounts: links.account_count,
    coverage: links.coverage, exact_from: timeline.exact_from }));
}

function params(args: Params) {
  return new URLSearchParams(Object.entries(args).map(([k,v]) => [k,String(v)] as [string,string]));
}

async function action(netuid: number, block: number, index: number, kind: string, requireIndex: boolean) {
  const rawArgs = { pallet:"SubtensorModule", method:kind, block, limit:5 };
  const raw = await check("chain-events?" + params(rawArgs), "chain_events", rawArgs,
    "count next_before next_cursor events { block_number event_index pallet method args phase extrinsic_index observed_at summary }",
    "list_chain_events");
  const event = raw.events.find((e: any) => e.event_index === index);
  assert.ok(event && event.block_number === block && event.method === kind);
  const args = event.args;
  assert.equal(args.netuid[0], netuid);
  assert.ok(accountIdFromSs58(args.coldkey));
  if (kind === "LockMoved") {
    assert.ok(accountIdFromSs58(args.origin_hotkey) && accountIdFromSs58(args.destination_hotkey));
    assert.notEqual(args.origin_hotkey, args.destination_hotkey);
  }
  if (kind === "PerpetualLockUpdated") assert.equal(args.enabled,false);
  const filter = { kind, block_start:block, block_end:block, limit:5 };
  const rows = `schema_version event_count limit offset next_cursor
    events { block_number event_index event_kind hotkey coldkey netuid uid amount_tao alpha_amount
       observed_at extrinsic_index price_at_tx price_basis usd_at_tx usd_basis }`;
  const details = await check("subnets/" + netuid + "/events?" + params(filter), "subnet_events",
    { netuid, ...filter }, "netuid degraded { reason } " + rows);
  const item = details.events.find((e: any) => e.event_index === index);
  console.log(JSON.stringify({netuid,block,index,kind,raw:true,indexed:Boolean(item)}));
  if (!requireIndex && item == null) return;
  assert.ok(item && item.event_kind === kind && item.netuid === netuid && item.block_number === block);
  assert.equal(item.coldkey,args.coldkey);
  assert.equal(item.hotkey,args.destination_hotkey ?? args.hotkey ?? null);
  assert.equal(item.extrinsic_index,event.extrinsic_index);
  assert.equal(item.alpha_amount,args.amount ? args.amount[0]/1e9 : null);
  assert.equal(item.amount_tao,null);
  for (const k of ["price_at_tx","price_basis","usd_at_tx","usd_basis"]) assert.equal(item[k] ?? null,null);
  const byAccount = await check("accounts/" + args.coldkey + "/events?" + params({netuid,...filter}),
    "account_events", {ss58:args.coldkey,netuid,...filter}, "ss58 " + rows);
  const matching = byAccount.events.filter((e:any)=>e.event_index === index && e.block_number === block);
  assert.equal(matching.length,1);
  compare(item,matching[0],"subnet and supporter index");
  console.log(JSON.stringify({netuid,block,index,kind,account_index:true}));
}

async function cursors() {
  // Replay the two production continuations. Anchor the lock interval so a
  // new lock or a newly indexed prior registration cannot change its bounds.
  const cases = [
    { path:"events", field:"subnet_events", key:"events", count:"event_count",
      args:{kind:"StakeLocked", limit:3, block_start:9568319, block_end:9635632},
      cursor:"1796223012000.9634912.157",
      fields:"degraded { reason } events { block_number event_index event_kind netuid hotkey coldkey alpha_amount observed_at }",
      blocks:[9634552,9634192,9633832,9633472,9633112,9632752,9632392,9632032,9631672] },
    { path:"identity-history", field:"subnet_identity_history", key:"entries", count:"entry_count",
      args:{limit:2}, cursor:"9588596.7",
      fields:"entries { block_number observed_at subnet_name identity_hash }",
      blocks:[9569370,9568341,7825582,5968713,5078510] },
  ];
  for (const test of cases) {
    let cursor = test.cursor;
    const seen: number[] = [];
    for (let i=0; i<6; i++) {
      const filter: Params = { ...test.args, cursor };
      const page = await check("subnets/7/" + test.path + "?" + params(filter), test.field,
        {netuid:7,...filter}, "schema_version netuid limit offset next_cursor " + test.count + " " + test.fields);
      assert.equal(page[test.count],page[test.key].length);
      const blocks = page[test.key].map((e:any)=>e.block_number);
      assert.deepEqual(blocks,test.blocks.slice(seen.length,seen.length + test.args.limit));
      seen.push(...blocks);
      console.log(JSON.stringify({field:test.field,cursor,blocks,next:page.next_cursor}));
      if (page.next_cursor == null) {
        assert.ok(blocks.length < test.args.limit);
        cursor = "";
        break;
      }
      assert.notEqual(page.next_cursor,cursor);
      cursor = page.next_cursor;
    }
    assert.equal(cursor,"");
    assert.deepEqual(seen,test.blocks);
  }
}

async function balances() {
  const ss58 = "5D9jTyxtJNjKyNFfgaS5BRqQ4medQHA2F77merBjq82xX3Az";
  const path = "accounts/" + ss58 + "/balance/history";
  async function days(filter: Params) {
    const data = await check(path + "?" + params(filter), "account_balance_history", { ss58, ...filter }, `
      schema_version ss58 window since through next_before account_first_day account_last_day captured_from
      window_truncated point_count oldest_day newest_day points { day source_day free_rao reserved_rao
      frozen_rao total_rao free_tao reserved_tao frozen_tao total_tao block_number carried }`);
    assert.equal(data.ss58,ss58);
    assert.equal(data.window,filter.window ?? "90d");
    assert.equal(data.point_count,data.points.length);
    if (filter.before) assert.equal(Date.parse(data.through)+86400000,Date.parse(String(filter.before)));
    let last = "";
    for (const p of data.points) {
      assert.ok(p.day > last && p.day >= data.since && p.day <= data.through);
      assert.ok(p.source_day >= data.captured_from);
      assert.ok(p.carried ? !last && p.day === data.since && p.source_day < p.day : p.day === p.source_day);
      assert.equal(BigInt(p.free_rao) + BigInt(p.reserved_rao),BigInt(p.total_rao));
      for (const k of ["free","reserved","frozen","total"]) {
        assert.match(p[k+"_rao"],/^\d+$/);
        assert.ok(Math.abs(Number(p[k+"_rao"])/1e9 - p[k+"_tao"]) < 1e-8);
      }
      last=p.day;
    }
    if (data.account_first_day && data.account_first_day < data.since) {
      assert.ok(data.next_before && data.next_before <= data.since);
      assert.ok(data.next_before > data.account_first_day);
      if (data.points[0]?.carried) {
        assert.equal(Date.parse(data.next_before), Date.parse(data.points[0].source_day) + 86400000);
      }
    } else assert.equal(data.next_before,null);
    console.log(JSON.stringify({ window:data.window, since:data.since, through:data.through, count:data.point_count,
      next:data.next_before, oldest:data.account_first_day, captured_from:data.captured_from, truncated:data.window_truncated }));
    return data;
  }
  const current = await days({});
  assert.ok(current.point_count && current.captured_from);
  const page = await days({window:"30d"});
  await days({window:"180d"});
  await days({window:"365d"});
  const before = page.next_before ?? page.since;
  const earlier = await days({window:"30d",before});
  assert.ok(earlier.through < page.since);
  if (page.next_before) {
    const last = earlier.points.at(-1);
    assert.ok(last && last.day === earlier.through && !last.carried);
    if (page.points[0]?.carried) assert.equal(last.total_rao,page.points[0].total_rao);
  }
  const exhausted = await days({window:"30d",before:current.captured_from});
  assert.ok(!exhausted.points.length && exhausted.window_truncated && !exhausted.next_before);
}

await prepareMcpProbe(endpoint);
if (phase === "balance-pages") {
  await balances();
} else if (phase === "cursor") {
  await cursors();
} else if (phase === "control") {
  await control(7);
  await control(74);
  await action(7,9635632,157,"StakeLocked",true);
  await action(74,9665407,216,"PerpetualLockUpdated",true);
  await action(74,9433907,199,"LockMoved",false);
} else if (phase === "links") {
  await changes(7,"registered",[1470064,2627691,9568319]);
  await changes(18,"owner_changed",[8724813]);
  await changes(72,"owner_changed",[8786915]);
  await changes(74,"owner_changed",[6704265]);
} else if (phase === "lock-recovery") {
  await action(74,9427464,146,"StakeLocked",true);
  await action(74,9433907,199,"LockMoved",true);
} else throw Error("unknown verification phase");
