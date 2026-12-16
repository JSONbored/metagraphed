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

async function check(path: string, field: string, args: Params, fields: string, tool = "get_" + field, graphqlArgs = args) {
  const values = Object.entries(graphqlArgs).map(([k,v]) => k + ": " + JSON.stringify(v)).join(", ");
  for (let attempt = 0; attempt < (field === "subnet_owner_links" ? 6 : 3); attempt++) {
    const rest = await read(path);
    const argumentsText = values ? "(" + values + ")" : "";
    // Keep every selection within the public query budget. Compare both
    // parts with the very same REST and MCP answer, including the pin.
    const parts = await Promise.all(fields.split("|").map(async selection =>
      (await read("graphql", "{ " + field + argumentsText + " { " + selection + " } }"))[field]));
    await delay(1650);
    const reply = await mcpRpc(endpoint, "mcp-conformance", "tools/call", {
      name: "invoke_read_tool", arguments: { name: tool, arguments: args,
        context: "Verify finalized explorer observations and historical page boundaries" },
    });
    assert.ok(!reply.error && !reply.result?.isError, tool);
    const mcp = reply.result.structuredContent;
    assert.ok(mcp && !mcp.degraded && parts.every(p => p && !p.degraded));
    const pin = (v: any) => v.observation?.block_hash ?? v.queried_at_block ?? v.observed_block ?? v.chain_state?.block ?? v.queried_at ?? (phase === "economics" ? v.block : undefined);
    const block = pin(rest);
    const changed = [...parts,mcp].some(d => pin(d) !== block ||
      (field === "account_balance_history" && d.captured_from !== rest.captured_from) ||
      d.coverage?.relations_through !== rest.coverage?.relations_through ||
      d.coverage?.transfers_through !== rest.coverage?.transfers_through);
    if (changed) {
      console.log(JSON.stringify({ field, changed_block: block, coverage:rest.coverage, attempt }));
      await delay(1200 * (attempt + 1));
      continue;
    }
    for (const gql of parts) {
      if (field === "subnet_owner_cut" && gql.disposition) {
        const {held_as_stake,transferred_out,...other}=gql.disposition.buckets;
        assert.ok(held_as_stake!==undefined && transferred_out!==undefined);
        gql.disposition.buckets={...other,"held-as-stake":held_as_stake,"transferred-out":transferred_out};
      }
      compare(gql, rest, field + ".rest");
      compare(gql, mcp, field + ".mcp");
    }
    console.log(JSON.stringify({ field, netuid: args.netuid, block, parity: true }));
    return rest;
  }
  throw Error("no matching observation for " + field);
}

async function rpc(method: string, params: unknown[]) {
  for (let i = 1; i <= 3; i++) {
    await delay((phase==="candle-source"?1550:phase==="stake-layouts"?1100:450) * i);
    const res = await fetch("https://archive.chain.opentensor.ai", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(20000),
    });
    if ([429,502,503,504].includes(res.status)) continue;
    assert.ok(res.ok, method + " HTTP " + res.status);
    const j = await res.json();
    if (["candle-source","stake-layouts"].includes(phase) && j.error?.code===-32004 &&
        j.error.data?.policy==="historical_work" && i<3) {
      console.log("Historical read budget exhausted, pausing for one minute");
      await delay(61000);
      continue;
    }
    assert.ok(!j.error, JSON.stringify(j.error));
    return j.result;
  }
  throw Error("No archive answer for " + method);
}

async function stakeLayouts() {
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  const runtime=await read("runtime");
  assert.ok(runtime.coverage_complete && runtime.coverage_from_block===0);
  const versions=runtime.transitions;
  assert.ok(versions.length>100 && versions.length<=512);
  const boundary=process.env.LAYOUT_START==="boundary";
  const from=boundary?versions.findIndex((v:any)=>v.spec_version===219):Number(process.env.LAYOUT_START || 0);
  assert.ok(Number.isInteger(from) && from>=0 && from<versions.length);
  const end=Math.min(versions.length,from+(boundary?3:12));
  for(let i=from;i<end;++i) {
    const {block_number:n,spec_version:version}=versions[i];
    if(i>0) assert.ok(n>versions[i-1].block_number);
    const hash=await rpc("chain_getBlockHash",[n]);
    const actual=await rpc("state_getRuntimeVersion",[hash]);
    assert.equal(actual.specVersion,version,"post state at "+n);
    if(boundary) {
      for(const check of [n-2,n-1,n,n+1]){
        const h=await rpc("chain_getBlockHash",[check]);
        const spec=(await rpc("state_getRuntimeVersion",[h])).specVersion;
        console.log(JSON.stringify({check,h,post:spec,executes:check+1}));
      }
    }
    const reg=new TypeRegistry();
    const meta=new Metadata(reg,await rpc("state_getMetadata",[hash]));
    reg.setMetadata(meta);
    const pallet=meta.asLatest.pallets.find(p=>p.name.toString()==="SubtensorModule");
    assert.ok(pallet?.events.isSome,"subtensor events at "+n);
    const variants=reg.lookup.getSiType(pallet.events.unwrap().type).def.asVariant.variants;
    const events=variants.filter(v=>["StakeAdded","StakeRemoved"].includes(v.name.toString())).map(v=>({
      name:v.name.toString(),fields:v.fields.map(f=>[f.name.toString(),f.typeName.toString(),
        reg.lookup.getTypeDef(f.type).type]),docs:v.docs.join(" ").slice(0,240)
    }));
    assert.equal(events.length,2);
    console.log(JSON.stringify({index:i,n,hash,version,events}));
  }
  console.log(JSON.stringify({from,through:end-1,checked:end-from}));
}

async function decodedUpgrade() {
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  const { hexToU8a } = await import("@polkadot/util");
  const metadata = new Map<number,InstanceType<typeof TypeRegistry>>();
  const eventKey="0x"+Buffer.from(storageMapPrefix("System","Events")).toString("hex");
  const normalized=(v:string)=>v.replaceAll("_","").toLowerCase();
  for(const height of [9730746,9730747,9730748,9730808]) {
    const ref=String(height);
    const hash=await rpc("chain_getBlockHash",[height]);
    const {block}=await rpc("chain_getBlock",[hash]);
    const parent=block.header.parentHash;
    const before=await rpc("state_getRuntimeVersion",[parent]);
    const after=await rpc("state_getRuntimeVersion",[hash]);
    assert.deepEqual([before.specVersion,after.specVersion,before.transactionVersion,after.transactionVersion],
      [height<9730748?506:507,height<9730747?506:507,3,3]);
    const detail=await check("blocks/"+ref,"block",{ref},
      "block { block_number block_hash parent_hash spec_version decode_status extrinsic_count event_count }");
    const b=detail.block;
    assert.deepEqual([b.block_number,b.block_hash,b.parent_hash,b.spec_version,b.decode_status],
      [height,hash,parent,after.specVersion,"complete"]);
    assert.equal(b.extrinsic_count,block.extrinsics.length);
    // Decode records with the runtime which executed them, including the upgrade block.
    if(!metadata.has(before.specVersion)){
      const reg=new TypeRegistry();
      reg.setMetadata(new Metadata(reg,await rpc("state_getMetadata",[parent])));
      metadata.set(before.specVersion,reg);
    }
    const reg=metadata.get(before.specVersion)!;
    const records=reg.createType("Vec<EventRecord>",await rpc("state_getStorage",[eventKey,hash]));
    assert.equal(records.length,b.event_count);
    const calls=await check("blocks/"+ref+"/extrinsics?limit=50","block_extrinsics",{ref,limit:50},
      "block_number extrinsic_count extrinsics { extrinsic_index extrinsic_hash call_module call_function success }","list_block_extrinsics");
    assert.equal(calls.extrinsics.length,b.extrinsic_count);
    for(const [index,bytes] of block.extrinsics.entries()) {
      const ext=calls.extrinsics.find((row:any)=>row.extrinsic_index===index);
      const raw=hexToU8a(bytes);
      assert.equal(ext.extrinsic_hash,"0x"+Buffer.from(blake2b(raw,{dkLen:32})).toString("hex"));
      const tx=reg.createType("Extrinsic",raw);
      assert.equal(normalized(ext.call_module),normalized(tx.method.section));
      assert.equal(normalized(ext.call_function),normalized(tx.method.method));
    }
    const events=await check("blocks/"+ref+"/chain-events","block_chain_events",{block_number:height},
      "block_number events { event_index pallet method phase extrinsic_index }");
    assert.equal(events.count,b.event_count);
    assert.equal(events.events.length,b.event_count);
    for(const [i,record] of records.entries()) {
      const e=events.events[i];
      assert.deepEqual([e.event_index,normalized(e.pallet),normalized(e.method),e.phase,e.extrinsic_index],
        [i,normalized(record.event.section),normalized(record.event.method),record.phase.type,
        record.phase.isApplyExtrinsic?record.phase.asApplyExtrinsic.toNumber():null]);
    }
    console.log(JSON.stringify({height,hash,executed_by:before.specVersion,spec:after.specVersion,
      calls:b.extrinsic_count,events:b.event_count,archive:true,parity:true}));
  }
}

async function liveRuntime(block:number, hash:string) {
  assert.ok(Number.isInteger(block) && block >= 9730747);
  const v=await rpc("state_getRuntimeVersion",[hash]);
  assert.deepEqual([v.specName,v.specVersion,v.transactionVersion],["node-subtensor",507,3]);
  return v;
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
  assert.equal(c.spec_version, (await liveRuntime(block,c.block_hash)).specVersion);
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
    accounts { coldkey verdict hotkeys { hotkey uids } holds_uid holds_stake }
    owner_child_keys { parent child proportion since_block }
    coverage { relations_from relations_through relations_derived stake_transfers_derived
      transfers_from transfers_through transfers_folded }
    transfers_capped stake_transfers_capped cannot_see
    | netuid observed_block account_count
    accounts { coldkey verdict evidence { kind source_url extrinsic_hash observed_at }
      links { relation method block_number event_index last_block transfers amount_rao } }
    coverage { relations_through transfers_through }`);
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

async function lending() {
  const marketFields = {
    cumulative_tao_emission_rao:"SubtensorModule.SubnetCumulativeTaoEmission",
    basket_live_alpha_rao:"SubtensorModule.SubnetBasketLiveAlpha",
    basket_sell_rate_u64f64:"SubtensorModule.SubnetBasketSellRate",
    historical_auto_burn_parts:"SubtensorModule.MinerBurnedAutoBurn",
    historical_auto_recycle_parts:"SubtensorModule.MinerBurnedAutoRecycle",
    short_outstanding_alpha_rao:"Lending.SyntheticOutstanding",
    residual_alpha_rao:"Lending.ResidualAlpha",
    short_proceeds_rao:"Lending.ShortProceedsTotal",
    short_cap_principal_rao:"Lending.ShortCapPrincipalTotal",
    short_lift_rao:"Lending.ShortLiftTotal",
    long_lift_rao:"Lending.LongLiftTotal",
    long_collateral_alpha_rao:"Lending.LongCollateralTotal",
  };
  const globals = ["IsShortingEnabled","IsLongingEnabled","IsBuyLongingEnabled","ShortFunding",
    "TotalPositions","ShortYieldPerRootProportion","LongYieldPerRootProportion"];
  const prefix = (name:string) => {
    const [p,i] = name.split(".");
    return "0x"+Buffer.from(storageMapPrefix(p!,i!)).toString("hex");
  };
  for (const netuid of [28,77]) {
    const data = await check("economics?netuid="+netuid,"economics",{netuid},
      "chain_state { block block_hash emission_bar_rank lending { shorting_enabled longing_enabled buy_longing_enabled short_funding total_positions short_yield_multiplier long_yield_multiplier } } subnets { netuid block "+Object.keys(marketFields).join(" ")+" }");
    const state = data.chain_state;
    assert.ok(state.lending);
    assert.equal(state.block_hash,await rpc("chain_getBlockHash",[state.block]));
    await liveRuntime(state.block,state.block_hash);
    assert.equal(data.subnets.length,1);
    const row = data.subnets[0];
    assert.equal(row.netuid,netuid);
    assert.equal(row.block,state.block);
    const suffix=Buffer.alloc(2);
    suffix.writeUInt16LE(netuid);
    const keys = [...globals.map(n=>prefix("Lending."+n)),
      ...Object.values(marketFields).map(n=>prefix(n)+suffix.toString("hex"))];
    const [page] = await rpc("state_queryStorageAt",[keys,state.block_hash]);
    assert.equal(page.block,state.block_hash);
    const m = new Map<string,string|null>(page.changes);
    assert.equal(m.size,keys.length);
    const word = (i:number, fallback = 0n) => {
      const value=m.get(keys[i]!);
      if (value===null) return fallback;
      assert.ok(value && /^0x([0-9a-f]{2})+$/.test(value));
      return BigInt("0x"+Buffer.from(value.slice(2),"hex").reverse().toString("hex"));
    };
    for(let i=0;i<4;i++) assert.ok(word(i)<=1n);
    const {terms, ...settings} = state.lending;
    if (terms !== undefined) assert.ok(terms && typeof terms === "object");
    assert.deepEqual(settings,{
      shorting_enabled:word(0)===1n, longing_enabled:word(1)===1n, buy_longing_enabled:word(2)===1n,
      short_funding:word(3)===1n?"mint":"lift", total_positions:Number(word(4)),
      short_yield_multiplier:Number(word(5,2n)),long_yield_multiplier:Number(word(6,2n)),
    });
    Object.keys(marketFields).forEach((field,i)=>assert.equal(row[field],String(word(i+globals.length)),field));
    console.log(JSON.stringify({block:state.block,hash:state.block_hash,netuid,positions:state.lending.total_positions,words:keys.length}));
  }
  const rawSelection="block_number event_index pallet method args phase extrinsic_index observed_at summary";
  const indexed="event_count events { block_number event_index event_kind hotkey coldkey netuid uid amount_tao alpha_amount extrinsic_index }";
  for (const [block, x, netuid, call, witnesses] of [
    [9729686,4,0,"as_multi",[[193,"IsShortingEnabledSet"],[195,"ShortParamsSet"]]],
    [9729849,5,28,"open_short",[[202,"ShortLifted"],[203,"PositionOpened"]]],
    [9729868,6,77,"close_short",[[204,"InterestCharged"],[210,"ShortLiftReturned"],[212,"ShortSqueezeBurned"],[213,"PositionClosed"]]],
    [9729871,21,77,"open_short",[[246,"ShortLifted"],[247,"PositionOpened"]]],
  ] as const) {
    const ref=block+"-"+x;
    const detail=await check("extrinsics/"+ref,"extrinsic",{ref},
      "ref extrinsic { block_number extrinsic_index signer call_module call_function success summary } chain_events_truncated chain_events { "+rawSelection+" }");
    const ext=detail.extrinsic;
    assert.equal(ext.call_function,call);
    assert.ok(ext.success && !detail.chain_events_truncated);
    if(netuid) {
      assert.equal(ext.call_module,"Lending");
      assert.ok(ext.summary.includes("requested to "+(call==="close_short"?"close":"open")+" a short on SN"+netuid+"."));
    }
    const args={pallet:"Lending",block,limit:20};
    const raw=await check("chain-events?"+params(args),"chain_events",args,"events { "+rawSelection+" }","list_chain_events");
    const selected=detail.chain_events.filter((e:any)=>e.pallet==="Lending");
    assert.deepEqual(selected.map((e:any)=>[e.event_index,e.method]),witnesses);
    for(const e of selected) {
      assert.equal(e.block_number,block);
      assert.equal(e.extrinsic_index,x);
      assert.ok(e.summary);
      const event=raw.events.find((r:any)=>r.event_index===e.event_index);
      assert.deepEqual(event,e);
      if(!netuid) continue;
      assert.equal(e.args.netuid[0],netuid);
      assert.ok(e.summary.includes("SN"+netuid+".") && accountIdFromSs58(e.args.who));
      const filter={kind:e.method,block_start:block,block_end:block,limit:10};
      const subnet=await check("subnets/"+netuid+"/events?"+params(filter),"subnet_events",{netuid,...filter},"netuid "+indexed);
      const byHolder=await check("accounts/"+e.args.who+"/events?"+params({netuid,...filter}),"account_events",
        {ss58:e.args.who,netuid,...filter},"ss58 "+indexed.replace("extrinsic_index","extrinsic_index usd_at_tx usd_basis"));
      const hit=(r:any)=>r.events.filter((v:any)=>v.block_number===block && v.event_index===e.event_index);
      const items=hit(subnet);
      assert.equal(items.length,1);
      const holderItems=hit(byHolder);
      assert.equal(holderItems.length,1);
      // The account route alone attaches USD display fields. A lending
      // projection carries no TAO payment, so neither field may be populated.
      const {usd_at_tx,usd_basis,...shared}=holderItems[0];
      assert.deepEqual([usd_at_tx,usd_basis],[null,null]);
      assert.deepEqual(items,[shared]);
      const item=items[0];
      assert.deepEqual([item.event_kind,item.netuid,item.coldkey,item.extrinsic_index],[e.method,netuid,e.args.who,x]);
      assert.equal(item.amount_tao,null);
      assert.equal(item.alpha_amount,null);
    }
    if (netuid) {
      const response=await fetch("https://metagraph.sh/extrinsics/"+ref,{signal:AbortSignal.timeout(20000)});
      assert.equal(response.status,200);
      const html=await response.text();
      assert.ok(html.includes("Lending."+call) && html.includes("requested to ") && html.includes("SN"+netuid));
    }
    console.log(JSON.stringify({ref,netuid,call,witnesses,parity:true}));
  }
}

async function lendingTerms() {
  const fields = ["short_cover_bps","max_short_share_bps","max_short_duration_blocks",
    "long_dump_cover_bps","max_long_share_bps","max_long_duration_blocks","long_apr_bps","long_rate_cap_bps",
    "min_notional_rao","short_apr_bps","deprecated_yield_margin_bps","short_rate_cap_bps","charge_interval_blocks"];
  // These two independent responses can cross an economics refresh.
  // Never compare terms across heights, or retry a mismatch at one height.
  const pair = async () => {
    for (let attempt=0;attempt<3;attempt++) {
      const [data,feed] = await Promise.all([
        check("economics?netuid=77","economics",{netuid:77},
          "chain_state { block block_hash lending { terms { "+fields.join(" ")+" } } }"),
        check("chain/emission-pipeline?limit=1","emission_pipeline",{limit:1},
          "chain_state { block block_hash lending { shorting_enabled longing_enabled buy_longing_enabled short_funding total_positions terms { "+fields.join(" ")+" } } }"),
      ]);
      if (data.chain_state.block===feed.chain_state.block) return {data,feed};
      console.log(JSON.stringify({attempt,economics:data.chain_state.block,emission:feed.chain_state.block}));
      await delay(1500*(attempt+1));
    }
    throw new Error("No common finalized block for lending terms");
  };
  const {data,feed} = await pair();
  const {block, block_hash:hash, lending} = data.chain_state;
  assert.ok(lending?.terms);
  assert.equal(await rpc("chain_getBlockHash",[block]),hash);
  const names=["ShortParamsStore","LongParamsStore","LendingParamsStore"];
  const keys=names.map(name=>"0x"+Buffer.from(storageMapPrefix("Lending",name)).toString("hex"));
  const [values]=await rpc("state_queryStorageAt",[keys,hash]);
  assert.equal(values.block,hash);
  await liveRuntime(block,hash);
  // Explicit absence applies the 507 v15 metadata defaults. A missing
  // key in the response is a read error and never takes the default.
  const defaults=["0x409c000064000000e0c40000","0x1027000064000000e0c4000008070000204e0000",
    "0x00e40b540200000008070000f4010000204e000008070000"];
  const words=new Map<string,string|null>(values.changes);
  assert.equal(words.size,3);
  assert.equal(values.changes.length,3);
  const [shorts,longs,shared]=keys.map((k,i)=>{
    assert.ok(words.has(k),names[i]);
    const word=words.get(k) ?? defaults[i];
    assert.ok(word && /^0x([0-9a-f]{2})+$/.test(word),names[i]);
    const raw=Buffer.from(word.slice(2),"hex");
    assert.equal(raw.length,[12,20,24][i]);
    return raw;
  });
  const sequence=[...Array.from({length:3},(_,i)=>shorts.readUInt32LE(4*i)),
    ...Array.from({length:5},(_,i)=>longs.readUInt32LE(4*i)),String(shared.readBigUInt64LE(0)),
    ...Array.from({length:4},(_,i)=>shared.readUInt32LE(8+4*i))];
  assert.deepEqual(fields.map(k=>lending.terms[k]),sequence);
  console.log(JSON.stringify({block,hash,checked_terms:fields.length,
    metadata_defaults:names.filter((_,i)=>words.get(keys[i]!)===null)}));
  assert.ok(feed.verification.verified && feed.verification.checks.every((v:any)=>v.ok));
  assert.equal(feed.chain_state.block_hash,hash);
  assert.deepEqual(feed.chain_state.lending,lending);
  await surface("/chain","chain.index-",["Which positions can open on Finney?",
    "Short funding for new positions","Rates, borrowing limits and duration","Base APR setting"]);
}

async function runtimeHealth() {
  const health=await read("self-health");
  const record=health.lanes.find((x:any)=>x.lane==="finney-runtime");
  assert.equal(record?.verdict,"ok");
  const m=record.detail.match(/^Finalized Finney (\d+) \((0x[0-9a-f]{64})\) spec (\d+), transaction (\d+)$/);
  assert.ok(m);
  const height=Number(m[1]);
  assert.equal(await rpc("chain_getBlockHash",[height]),m[2]);
  const head=await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])]);
  const age=Number(head.number)-height;
  assert.ok(age>=0 && age<180);
  const version=await liveRuntime(height,m[2]!);
  assert.equal(version.specName,"node-subtensor");
  assert.equal(version.specVersion,Number(m[3]));
  assert.equal(version.transactionVersion,Number(m[4]));
  console.log(JSON.stringify({record,age}));
}

async function pricePages() {
  const netuid = 74;
  const path = "subnets/"+netuid+"/burn/history?";
  const fields = "schema_version netuid window series point_count next_before captured_from captured_to window_truncated current_burn_tao change_tao change_pct points { observed_at block_number epoch_block registered_at_block burn_tao }";
  const hashKey = "0x"+Buffer.concat([storageMapPrefix("SubtensorModule","Burn"),Buffer.from([netuid,0])]).toString("hex");
  for (const series of ["metagraph","timed"]) {
    const upper = new Date(Date.now()-3600000).toISOString();
    const page = async (before:string, limit:number, parity:boolean) => {
      const query = {window:"all",series,before,limit};
      const route = path+params(query);
      const data = parity ? await check(route,"subnet_burn_history",{netuid,...query},fields) : await read(route);
      assert.equal(data.series,series);
      assert.equal(data.point_count,data.points.length);
      assert.ok(data.points.length<=limit);
      let cursor=before;
      for (const p of data.points) {
        assert.ok(p.observed_at < cursor && new Date(p.observed_at).toISOString()===p.observed_at);
        cursor=p.observed_at;
        assert.ok(Number.isFinite(p.burn_tao) && p.burn_tao>=0);
        if (series==="timed") {
          assert.deepEqual([p.block_number,p.epoch_block,p.registered_at_block],[null,null,null]);
        } else {
          assert.ok(p.block_number > 0 && p.epoch_block <= p.block_number);
          assert.ok(p.registered_at_block===null || p.registered_at_block<=p.block_number);
        }
      }
      assert.equal(data.captured_to,data.points[0]?.observed_at??null);
      assert.equal(data.captured_from,data.points.at(-1)?.observed_at??null);
      if (data.next_before) {
        assert.equal(data.point_count,limit);
        assert.equal(data.next_before,cursor);
        assert.equal(data.window_truncated,true);
      }
      return data;
    };
    const rows:any[]=[];
    let cursor = upper;
    for (let i=0;i<64 && cursor;i++) {
      const item=await page(cursor,1000,false);
      rows.push(...item.points);
      cursor=item.next_before;
    }
    assert.equal(cursor,null);
    assert.ok(rows.length>10);
    assert.equal(new Set(rows.map(p=>p.observed_at)).size,rows.length);
    for(const start of [0,Math.floor(rows.length/2),Math.max(0,rows.length-5),rows.length]) {
      const probe = await page(start ? rows[start-1].observed_at : upper,9,true);
      assert.deepEqual(probe.points,rows.slice(start,start+9));
      assert.equal(probe.next_before,start+9<rows.length ? rows[start+8].observed_at : null);
      if(series==="metagraph" && probe.points.length) {
        const p=probe.points[0];
        const hash=await rpc("chain_getBlockHash",[p.block_number]);
        const price=await rpc("state_getStorage",[hashKey,hash]);
        assert.match(price,/^0x[0-9a-f]{16}$/);
        assert.equal(Number(Buffer.from(price.slice(2),"hex").readBigUInt64LE())/1e9,p.burn_tao);
        console.log(JSON.stringify({block:p.block_number,hash,price_verified:true}));
      }
    }
    console.log(JSON.stringify({netuid,series,observations:rows.length,newest:rows[0].observed_at,
      earliest:rows.at(-1).observed_at,exhausted:true,parity:true}));
  }
}

// A migration can generate enough events to split a block across ingestion
// requests. Check the original vector count without fetching an unbounded
// event list from each of the public readers.
async function accountTransition() {
  const { compactFromU8a, hexToU8a } = await import("@polkadot/util");
  const eventKey="0x"+Buffer.from(storageMapPrefix("System","Events")).toString("hex");
  const finalized=Number((await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])])).number);
  assert.ok(finalized>3014341);
  const migration = ["account-transition","summary-source","migration-recovery"].includes(phase);
  // 336 and 347 carry stake in the final 0..350 transaction of the
  // descending historical repair. Both execute the genesis runtime.
  const heights = phase==="stake-recovery" ? [336,347,3014339,3014341,4920346,4920348,4920399] :
    phase === "summary-source" ? [3014340] : migration ? [3014338,3014339,3014340,3014341] :
    [9601446,9601447,9601448,9601880,9602313,9602314,9602315];
  assert.ok(finalized > heights.at(-1)!);
  let previous: { hash: string; height: number } | undefined;
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  const registries = new Map<number,InstanceType<typeof TypeRegistry>>();
  const mismatches: string[] = [];
  for (const height of heights) {
    const ref=String(height);
    const hash=await rpc("chain_getBlockHash",[height]);
    const {block}=await rpc("chain_getBlock",[hash]);
    assert.equal(Number(block.header.number),height);
    if(previous && previous.height + 1 === height) assert.equal(block.header.parentHash,previous.hash);
    previous={ hash, height };
    const raw=await rpc("state_getStorage",[eventKey,hash]);
    assert.ok(typeof raw==="string" && raw.startsWith("0x") && raw.length>=4);
    const count=compactFromU8a(hexToU8a(raw.slice(0,12)))[1].toNumber();
    const blockFields="block_number block_hash parent_hash spec_version observed_at decode_status extrinsic_count event_count native_transfer_tao stake_flow_tao economic_activity_tao issuance_tao fee_tao tip_tao";
    const {block:b}=await check("blocks/"+ref,"block",{ref},"block { "+blockFields+" }");
    if(phase==="stake-recovery"){
      const byHash=await check("blocks/"+hash,"block",{ref:hash},"block { "+blockFields+" }");
      const args={block_start:height,block_end:height,limit:1};
      const page=await check("blocks?"+params(args),"blocks",args,
        "block_count: total blocks: items { "+blockFields+" }","list_blocks");
      assert.equal(page.blocks.length,1);
      for(const field of blockFields.split(" ")){
        assert.deepEqual(byHash.block[field],b[field],field);
        assert.deepEqual(page.blocks[0][field],b[field],field);
      }
    }
    // The historical index labels this upgrade by its executing runtime.
    // Keep both versions explicit to expose differing head conventions.
    const [executed,post] = [await rpc("state_getRuntimeVersion",[block.header.parentHash]),
      await rpc("state_getRuntimeVersion",[hash])].map(v=>v.specVersion);
    if (migration) assert.deepEqual([executed,post],[height<3014340?148:149,height<3014339?148:149]);
    assert.deepEqual([b.block_number,b.block_hash,b.parent_hash,b.spec_version,b.extrinsic_count,b.event_count],
      [height,hash,block.header.parentHash,executed,block.extrinsics.length,count]);
    const missing=["native_transfer_tao","stake_flow_tao","issuance_tao","fee_tao","tip_tao"].filter(k=>b[k]===null);
    console.log(JSON.stringify({height,hash,finalized,extrinsics:b.extrinsic_count,events:count,
      bytes:(raw.length-2)/2,executed,post,stored:b.spec_version,decode:b.decode_status,missing,parity:true}));
    if (phase==="summary-source" || phase==="summary-boundaries" || phase.endsWith("-recovery")) {
      if (!registries.has(executed)) {
        const reg=new TypeRegistry();
        reg.setMetadata(new Metadata(reg,await rpc("state_getMetadata",[block.header.parentHash])));
        registries.set(executed,reg);
      }
      const reg=registries.get(executed)!;
      const bytes=hexToU8a(raw);
      let [offset]=compactFromU8a(bytes);
      const totals: Record<string,bigint> = {native_transfer_tao:0n,stake_flow_tao:0n,issuance_tao:0n};
      const counts:Record<string,number>={};
      assert.ok(count<=144163 && bytes.length<6000000);
      for (let i=0;i<count;++i) {
        // A 144k-entry Vec would retain every decoded event. Decode one
        // SCALE record at a time and require an exact byte-for-byte match.
        const record=reg.createType("EventRecord",bytes.subarray(offset,offset+65536));
        const encoded=record.toU8a();
        assert.ok(encoded.length && Buffer.from(encoded).equals(bytes.subarray(offset,offset+encoded.length)));
        offset+=encoded.length;
        const {section,method,data}=record.event;
        const name=section+"."+method;
        counts[name]=(counts[name]??0)+1;
        if (name==="balances.Transfer") totals.native_transfer_tao+=BigInt(data[2].toString());
        if (name==="balances.Issued") totals.issuance_tao+=BigInt(data[0].toString());
        if (name==="subtensorModule.StakeAdded" || name==="subtensorModule.StakeRemoved") {
          const types=Array.from(data,(field:any)=>field.toRawType());
          if (counts[name]===1) console.log(JSON.stringify({height,name,types}));
          if(executed<=219) assert.deepEqual(types,["AccountId","u64"]);
          const idx=executed<=219 ? 1 : 2;
          assert.ok(idx<data.length && data[idx].toU8a().length===8,JSON.stringify({height,name,types}));
          const amount=Buffer.from(data[idx].toU8a()).readBigUInt64LE();
          assert.equal(BigInt(data[idx].toString()),amount);
          totals.stake_flow_tao+=amount;
        }
      }
      assert.equal(offset,bytes.length);
      totals.economic_activity_tao=totals.native_transfer_tao+totals.stake_flow_tao;
      if(phase==="stake-recovery") assert.ok(totals.stake_flow_tao>0n);
      console.log(JSON.stringify({height,counts,decoded:count,exact_bytes:offset}));
      if (phase.endsWith("-recovery") || b.decode_status==="complete") {
        assert.equal(b.decode_status,"complete");
        for(const [key,rao] of Object.entries(totals)) {
          // Sum exact rao before a single conversion to the published JSON
          // number. Reject null even when the expected category is zero.
          const whole=rao/1000000000n;
          const fraction=(rao%1000000000n).toString().padStart(9,"0");
          if(typeof b[key]!=="number"||b[key]!==Number(String(whole)+"."+fraction))
            mismatches.push(height+" "+key+" archive_rao="+rao+" served_tao="+b[key]);
        }
        console.log(JSON.stringify({height,totals_match:!mismatches.some(s=>s.startsWith(height+" "))}));
      }
    }
    if (height!==3014340 && height!==9601447 && height!==9602314) continue;
    const args={block:height,limit:5};
    const page=await check("chain-events?"+params(args),"chain_events",args,
      "count next_cursor events { block_number event_index pallet method phase extrinsic_index }","list_chain_events");
    assert.equal(page.events.length,Math.min(count,args.limit));
    for (const event of page.events) {
      assert.equal(event.block_number,height);
      assert.ok(event.event_index>=0 && event.event_index<count && event.pallet && event.method);
    }
    console.log(JSON.stringify({height,sample:page.events.map((e:any)=>[e.event_index,e.pallet,e.method])}));
  }
  assert.deepEqual(mismatches,[]);
}

// Rebuild one historical quarter-hour from the archive, including its
// empty five-minute bins. Check the linked blocks and both time boundaries.
async function candleSource() {
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  const { hexToU8a } = await import("@polkadot/util");
  const sample=await read("subnets/7/ohlc?"+params({interval:"15m",days:7,limit:672,before:"2025-11-20T00:00:00.000Z"}));
  const window=sample.candles.find((c:any)=>c.event_count>=3 && c.event_count<=6 && c.open!==c.close);
  assert.ok(window,"no bounded multi-trade interval");
  const start=window.bucket_start, end=start+900000;
  const [stamp,events]=[["Timestamp","Now"],["System","Events"]].map(([p,k])=>
    "0x"+Buffer.from(storageMapPrefix(p,k)).toString("hex"));
  const millis=(v:string)=>{
    assert.match(v,/^0x[0-9a-f]{16}$/);
    return Number(Buffer.from(v.slice(2),"hex").readBigUInt64LE());
  };
  const finalHeight=Number((await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])])).number);
  // Obtain contiguous public headers with both bounding blocks in one page.
  // Reconcile every raw event index against the header, independently of
  // the account events table that supplies candles. Check both boundaries
  // and every SN7 trade block against the archive at its finalized hash.
  const feed=await read("blocks?"+params({from:start-60000,to:end+60000,limit:100}));
  const blocks=feed.blocks.reverse();
  const first=blocks.findIndex((b:any)=>Date.parse(b.observed_at)>=start);
  const last=blocks.findIndex((b:any)=>Date.parse(b.observed_at)>=end);
  assert.ok(first>0 && last>first && last-first<=90);
  const before=blocks[first-1].block_number, high=blocks[last].block_number;
  const after=blocks[last].block_hash;
  assert.ok(finalHeight>high && high===before+last-first+1);
  assert.equal(await rpc("chain_getBlockHash",[high]),after);
  const trades:{time:number,height:number,index:number,tao:bigint,alpha:bigint}[]=[];
  const registry=new TypeRegistry();
  const base=blocks[first-1].block_hash;
  const spec=(await rpc("state_getRuntimeVersion",[base])).specVersion;
  registry.setMetadata(new Metadata(registry,await rpc("state_getMetadata",[base])));
  console.log(JSON.stringify({before,high,after,base,spec}));
  for(let i=first-1;i<=last;i++) {
    const {block_number:height,block_hash:hash,observed_at,spec_version,parent_hash}=blocks[i];
    assert.equal(height,before+i-first+1);
    assert.equal(spec_version,spec);
    if(i>=first) assert.equal(parent_hash,blocks[i-1].block_hash);
    const candidates:number[]=[];
    if(i>=first && i<last){
      const observed=Date.parse(observed_at);
      assert.ok(observed>=start && observed<end);
      const stored=await read("blocks/"+height+"/chain-events");
      assert.equal(stored.block_number,height);
      assert.equal(stored.count,blocks[i].event_count);
      assert.equal(stored.events.length,stored.count);
      for (const [j,e] of stored.events.entries()) {
        assert.equal(e.event_index,j);
        assert.ok(e.pallet && e.method);
        if(e.pallet!=="SubtensorModule" || !["StakeAdded","StakeRemoved"].includes(e.method)) continue;
        assert.ok(Array.isArray(e.args) && e.args.length>=5);
        const netuid=Number(e.args[4]);
        assert.ok(e.args[4]!=null && Number.isSafeInteger(netuid));
        if(netuid===7) candidates.push(j);
      }
      if(!candidates.length) continue;
    }
    const [page]=await rpc("state_queryStorageAt",[[stamp,events],hash]);
    assert.equal(page.block,hash);
    const data=new Map<string,string>(page.changes);
    const time=millis(data.get(stamp)!);
    assert.equal(time,Date.parse(observed_at));
    if(i===first-1){assert.ok(time<start);continue;}
    if(i===last){assert.ok(time>=end);continue;}
    assert.ok(time>=start && time<end);
    const raw=hexToU8a(data.get(events)!);
    assert.ok(raw.length>0 && raw.length<2000000);
    const records=registry.createType("Vec<EventRecord>",raw);
    assert.equal(records.length,blocks[i].event_count);
    assert.deepEqual(Buffer.from(records.toU8a()),Buffer.from(raw));
    const archiveIndexes:number[]=[];
    for (const [index,record] of records.entries()) {
      const {section,method,data:args}=record.event;
      if(section!=="subtensorModule" || !["StakeAdded","StakeRemoved"].includes(method)) continue;
      assert.ok(args.length>=5);
      if(Number(args[4].toString())!==7) continue;
      archiveIndexes.push(index);
      const tao=BigInt(args[2].toString()),alpha=BigInt(args[3].toString());
      if(alpha>0n && tao>=0n) trades.push({time,height,index,tao,alpha});
    }
    assert.deepEqual(archiveIndexes,candidates);
  }
  assert.ok(before && trades.length>=3);
  assert.equal(trades.length,window.event_count);
  trades.sort((a,b)=>a.height-b.height||a.index-b.index);
  console.log(JSON.stringify({start,end,before,after,first_block:before+1,last_block:high-1,spec,
    trades:trades.map(t=>[t.height,t.index])}));
  const round=(n:number)=>Math.round(n*1e9)/1e9;
  for (const [interval,width] of [["5m",300000],["15m",900000]] as const) {
    const q={interval,days:1,limit:4,before:new Date(end).toISOString()};
    const data=await check("subnets/7/ohlc?"+params(q),"subnet_ohlc",{netuid:7,...q},
      "window_truncated coverage_from coverage_until candles { bucket_start open high low close event_count volume_tao volume_alpha }");
    assert.equal(data.window_truncated,false);
    const rows=data.candles.filter((c:any)=>c.bucket_start>=start);
    for(let t=start;t<end;t+=width) {
      const source=trades.filter(r=>r.time>=t && r.time<t+width);
      const matches=rows.filter((c:any)=>c.bucket_start===t);
      assert.equal(matches.length,source.length?1:0);
      if(!source.length) continue;
      const prices=source.map(s=>Number(s.tao)/Number(s.alpha));
      const sum=(k:"tao"|"alpha")=>Number(source.reduce((a,s)=>a+s[k],0n))/1e9;
      const c=matches[0];
      assert.deepEqual([c.open,c.high,c.low,c.close,c.volume_tao,c.volume_alpha,c.event_count],
        [prices[0],Math.max(...prices),Math.min(...prices),prices.at(-1)!,sum("tao"),sum("alpha")].map(round).concat(source.length));
    }
    assert.equal(rows.reduce((a:number,c:any)=>a+c.event_count,0),trades.length);
    console.log(JSON.stringify({interval,archive_events:trades.length,candles:rows.length,matched:true}));
  }
}

async function candleCoverage() {
  const released = phase === "candle-pages";
  const page = async (netuid:number,interval:string,days:number,limit:number,before?:string) => {
    const query = {interval,days,limit,...(before?{before}:{})};
    const fields = "netuid interval root_excluded window_truncated candle_count "+
      (released?"coverage_from coverage_until next_before ":"")+
      "candles { bucket_start bucket_start_iso open high low close event_count volume_tao volume_alpha }";
    const data=await check("subnets/"+netuid+"/ohlc?"+params(query),"subnet_ohlc",{netuid,...query},fields);
    assert.deepEqual([data.netuid,data.interval,data.root_excluded],[netuid,interval,false]);
    assert.ok(Number.isInteger(data.candle_count) && data.candle_count>=data.candles.length);
    assert.equal(data.candles.length,Math.min(limit,data.candle_count));
    const width=({"5m":300,"15m":900,"1h":3600,"1d":86400} as Record<string,number>)[interval]!*1000;
    for (const [i,c] of data.candles.entries()) {
      assert.equal(c.bucket_start%width,0);
      assert.equal(c.bucket_start_iso,new Date(c.bucket_start).toISOString());
      assert.ok(!i || c.bucket_start > data.candles[i-1].bucket_start);
      assert.ok(!before || c.bucket_start < Date.parse(before));
      assert.ok(c.event_count>0 && c.volume_alpha>0 && c.volume_tao>=0);
      assert.ok(c.high>=Math.max(c.open,c.close) && c.low<=Math.min(c.open,c.close));
    }
    console.log(JSON.stringify({netuid,...query,window_truncated:data.window_truncated,candles:data.candle_count,
      oldest:data.candles[0]?.bucket_start_iso,latest:data.candles.at(-1)?.bucket_start_iso,
      coverage_from:data.coverage_from,coverage_until:data.coverage_until,next:data.next_before}));
    if(released){
      assert.ok(Date.parse(data.coverage_from)<Date.parse(data.coverage_until));
      assert.ok(Date.now()-Date.parse(data.coverage_until)<2*3600000);
      if (data.next_before) assert.ok(!before || data.next_before<before);
    }
    return data;
  };
  if(!released){
    // A lightly traded subnet avoids the 2,000-bucket cutoff. Turning
    // off truncation here proves a lower bound, never a first trade.
    for(const days of [30,31,32,45,90,365]) {
      const d=await page(139,"5m",days,3);
      if(d.window_truncated || d.candle_count>=2000) break;
    }
    await page(139,"15m",31,3);
    await page(139,"1h",365,3);
    await page(7,"5m",1,3);
    return;
  }
  for (const width of ["5m","15m","1h","1d"]) {
    const end="2026-12-10T00:00:00.000Z";
    const recent=await page(7,width,24,4,end);
    // Genesis is untimed. The first timestamp is 18:48 UTC. Both short
    // charts use the five-minute source and both long charts use hours.
    const short=width==="5m" || width==="15m";
    assert.equal(recent.coverage_from,short?"2023-03-20T18:50:00.000Z":"2023-03-20T19:00:00.000Z");
    if(short) assert.ok(Date.parse(recent.coverage_until)>=Date.parse("2026-12-16T09:00:00.000Z"));
    assert.equal(recent.candles.length,4);
    assert.equal(recent.next_before,recent.candles[0].bucket_start_iso);
    const previous=await page(7,width,24,4,recent.next_before);
    const overlap=await page(7,width,24,8,end);
    assert.deepEqual([...previous.candles,...recent.candles],overlap.candles);
    const boundary=await page(139,width,1,2,recent.coverage_from);
    assert.deepEqual([boundary.next_before,boundary.window_truncated,boundary.candles],[null,true,[]]);
    if (recent.coverage_from < "2025-11-01") {
      const older=await page(7,width,15,4,"2025-11-20T00:00:00.000Z");
      assert.ok(older.candles.length>0);
      if(short) assert.equal(older.candle_count,width==="5m"?911:603);
    }
  }
  await surface("/subnets/7/chart","subnets._netuid_.chart-",["Older candles","Source coverage from"]);
}

async function legacyCloses() {
  const base="0x"+Buffer.from(storageMapPrefix("System","Account")).toString("hex");
  const stamp="0x"+Buffer.from(storageMapPrefix("Timestamp","Now")).toString("hex");
  const first=process.env.BALANCE_START==="2023-03-20";
  assert.ok(first || process.env.BALANCE_START==="2024-05-21");
  const closes:[string,number][]=[["2024-05-21",3008749],["2024-05-22",3015236]];
  if(first) closes.unshift(["2023-03-20",1554]);
  for(const [day,n] of closes){
    const shift=(i:number)=>new Date(Date.parse(day)+i*86400000).toISOString().slice(0,10);
    const hash=await rpc("chain_getBlockHash",[n]);
    for(const i of [0,1]){
      const raw=await rpc("state_getStorage",[stamp,i?await rpc("chain_getBlockHash",[n+1]):hash]);
      assert.equal(new Date(Number(Buffer.from(raw.slice(2),"hex").readBigUInt64LE())).toISOString().slice(0,10),shift(i));
    }
    const keys:string[]=await rpc("state_getKeysPaged",[base,16,null,hash]);
    const [page]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    assert.equal(new Set(keys).size,keys.length);
    const values=new Map<string,string>(page.changes);
    const legacy=n<3014340;
    const key=keys.find(k=>{
      const v=values.get(k);
      assert.ok(v && v.length===(legacy?98:114));
      return [16,24].some(i=>Buffer.from(v.slice(2),"hex").readBigUInt64LE(i)>0n);
    });
    assert.ok(key);
    const id=Buffer.from(key.slice(-64),"hex");
    assert.equal(key,base+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
    const ss58=encodeAccountId32(id)!;
    const raw=Buffer.from(values.get(key)!.slice(2),"hex");
    const amount=(i:number)=>String(raw.readBigUInt64LE(i));
    for (const offset of [1,31]){
      const before=shift(offset);
      const data=await check("accounts/"+ss58+"/balance/history?window=30d&before="+before,
        "account_balance_history",{ss58,window:"30d",before},
        `captured_from since through window_truncated point_count next_before points { day source_day
        block_number carried free_rao reserved_rao total_rao frozen_rao misc_frozen_rao fee_frozen_rao }`);
      if(first) assert.equal(data.captured_from,"2023-03-20");
      if(offset===31) assert.equal(data.window_truncated,false);
      const p=data.points.filter((p:any)=>p.day<=day).at(-1);
      assert.ok(p && p.block_number>0 && p.block_number<=n);
      assert.deepEqual([p.free_rao,p.reserved_rao,p.frozen_rao,p.misc_frozen_rao??null,p.fee_frozen_rao??null],
        [amount(16),amount(24),legacy?null:amount(32),legacy?amount(32):null,legacy?amount(40):null]);
      if(n===1554) assert.deepEqual([p.block_number,p.day,p.carried],[1554,day,false]);
    }
    console.log(JSON.stringify({n,day,hash,legacy,matching_closes:true}));
  }
}

async function genesisRecovery() {
  const genesis = "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03";
  assert.equal(await rpc("chain_getBlockHash",[0]),genesis);
  assert.equal(await rpc("state_getStorage",["0x"+Buffer.from(storageMapPrefix("Timestamp","Now")).toString("hex"),genesis]),null);
  const base = "0x"+Buffer.from(storageMapPrefix("System","Account")).toString("hex");
  const keys:string[] = await rpc("state_getKeysPaged",[base,2,null,genesis]);
  assert.equal(new Set(keys).size,2);
  // The all-zero AccountId actually had a funded entry at genesis.
  // Check that boundary and independently prove absence for another key.
  for(const id of [Buffer.alloc(32),Buffer.from(blake2b(Buffer.from("Finney genesis absence witness"),{dkLen:32}))])
    keys.push(base+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
  assert.equal(new Set(keys).size,4);
  for (const [index,key] of keys.entries()) {
    const id=Buffer.from(key.slice(-64),"hex");
    assert.equal(key,base+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
    const ss58=encodeAccountId32(id)!;
    const raw=await rpc("state_getStorage",[key,genesis]);
    let balance=null;
    if(index===3) assert.equal(raw,null);
    else {
      assert.match(raw,/^0x[0-9a-f]{96}$/);
      const data=Buffer.from(raw.slice(2),"hex");
      const [free,reserved,misc,fee]=[16,24,32,40].map(n=>data.readBigUInt64LE(n));
      assert.ok(free+reserved>0n);
      balance={free_rao:String(free),reserved_rao:String(reserved),misc_frozen_rao:String(misc),
        fee_frozen_rao:String(fee),total_rao:String(free+reserved)};
    }
    for (const before of ["2023-03-20","2026-12-01"]) {
      const args={ss58,window:"30d",before};
      const response=await check("accounts/"+ss58+"/balance/history?window=30d&before="+before,
        "account_balance_history",args,`ss58 through captured_from point_count next_before
        genesis { block_number block_hash balance { free_rao reserved_rao total_rao misc_frozen_rao fee_frozen_rao } }`);
      assert.deepEqual(response.genesis,{block_number:0,block_hash:genesis,balance});
      assert.ok(response.points.every((p:any)=>p.block_number>0));
      if(before==="2023-03-20") assert.deepEqual([response.point_count,response.next_before],[0,null]);
    }
    if(!index) await surface("/accounts/"+ss58,"accounts._ss58-",["Balance at genesis","has no timestamp","This account had no entry at genesis."]);
    console.log(JSON.stringify({genesis,index,entry:raw!==null,pages:2,matched:true}));
  }
}

async function genesisTime() {
  const genesis="0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03";
  const first="0xa97f42f48fddd14f4c7443b46f9961a227c9a699e60f74dd08346713ba5dcd4c";
  const stamp="0x"+Buffer.from(storageMapPrefix("Timestamp","Now")).toString("hex");
  assert.equal(await rpc("chain_getBlockHash",[0]),genesis);
  assert.equal(await rpc("state_getStorage",[stamp,genesis]),null);
  const raw=await rpc("state_getStorage",[stamp,first]);
  const time=Number(Buffer.from(raw.slice(2),"hex").readBigUInt64LE());
  const iso=new Date(time).toISOString();
  assert.equal(iso,"2023-03-20T18:48:00.009Z");
  const fields="block_number block_hash spec_version observed_at extrinsic_count";
  for (const ref of ["0",genesis,"1"]) {
    const b=await check("blocks/"+ref,"block",{ref},"prev_block_number next_block_number block { "+fields+" }");
    const n=ref==="1"?1:0;
    assert.deepEqual([b.block.block_number,b.block.block_hash,b.block.spec_version,b.block.observed_at,
      b.block.extrinsic_count,b.prev_block_number,b.next_block_number],[n,n?first:genesis,101,n?iso:null,n,n?0:null,n+1]);
  }
  for (const timed of [false,true]) {
    const args:Params={block_start:0,block_end:1,limit:2};
    if(timed) args.to=time+120000;
    const p=await check("blocks?"+params(args),"blocks",args,
      "block_count: total blocks: items { "+fields+" }","list_blocks",timed?{...args,to:String(args.to)}:args);
    assert.deepEqual(p.blocks.map((r:any)=>[r.block_number,r.observed_at]),timed?[[1,iso]]:[[1,iso],[0,null]]);
  }
  const runtime=await check("runtime","runtime",{},
    "coverage_from_block coverage_from_at coverage_complete transition_count transitions { block_number spec_version observed_at }");
  assert.deepEqual([runtime.coverage_from_block,runtime.coverage_from_at,runtime.coverage_complete],[0,null,true]);
  assert.deepEqual(runtime.transitions[0],{block_number:0,spec_version:101,observed_at:null});
  assert.ok(runtime.transitions.length>100 && runtime.transitions[1].observed_at);
  console.log(JSON.stringify({genesis,first,iso,genesis_timestamp:null,parity:true,transitions:runtime.transition_count}));
}

async function balances() {
  const owner = "5CzMcP1mkTSbQezt3XzWcqseWcyNCkXZNnchrTE2d72KviEX";
  const hotkey = "5D9jTyxtJNjKyNFfgaS5BRqQ4medQHA2F77merBjq82xX3Az";
  async function days(filter: Params, ss58 = owner) {
    const path = "accounts/" + ss58 + "/balance/history";
    const data = await check(path + "?" + params(filter), "account_balance_history", { ss58, ...filter }, `
      schema_version ss58 window since through next_before account_first_day account_last_day captured_from
      window_truncated point_count oldest_day newest_day points { day source_day free_rao reserved_rao
      frozen_rao misc_frozen_rao fee_frozen_rao total_rao free_tao reserved_tao frozen_tao total_tao block_number carried }`);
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
      const legacy = p.block_number < 3014340;
      assert.ok(p.block_number > 0);
      if (legacy) {
        assert.equal(p.frozen_rao,null);
        assert.equal(p.frozen_tao,null);
        for (const value of [p.misc_frozen_rao,p.fee_frozen_rao]) {
          assert.match(value,/^[0-9]+$/);
          assert.ok(BigInt(value) <= 18446744073709551615n);
        }
      } else {
        assert.ok(p.misc_frozen_rao == null && p.fee_frozen_rao == null);
      }
      for (const k of legacy ? ["free","reserved","total"] : ["free","reserved","frozen","total"]) {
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
  const absent = await days({window:"30d",before:"2026-12-15"},hotkey);
  assert.equal(absent.point_count,0);
  assert.equal(absent.account_first_day,null);
  const current = await days({});
  assert.ok(current.point_count && current.captured_from);
  const checks = [current.points[0],current.points.at(-1)].map(p => ({ p, ss58:owner }));
  if (phase === "balance-receipts") {
    await surface("/accounts/"+owner,"accounts._ss58-",["Miscellaneous lock","Fee lock","Older balances"]);
    const from = process.env.BALANCE_START;
    const windows = [
      ["2025-11-11",6862527],
      ["2025-10-10",6632184],
      ["2025-09-08",6401795],
      ["2025-08-07",6171395],
      ["2025-07-06",5941006],
      ["2025-06-04",5710616],
      ["2025-05-03",5489831],
      ["2025-04-01",5259431],
      ["2025-02-28",5029031],
      ["2025-01-27",4799822],
      ["2024-12-26",4569428],
      ["2024-11-24",4339077],
      ["2024-10-23",4109471],
      ["2024-09-21",3879254],
      ["2024-08-20",3650536],
      ["2024-07-19",3422802],
      ["2024-06-17",3201704],
      ["2024-05-16",2972856],
      ["2024-04-14",2762719],
      ["2024-03-13",2559541],
      ["2024-02-10",2336627],
      ["2024-01-09",2112555],
      ["2023-12-08",1887430],
      ["2023-11-06",1657996],
      ["2023-10-05",1427668],
      ["2023-09-03",1203886],
      ["2023-08-02",973520],
      ["2023-07-01",743138],
      ["2023-05-30",512753],
      ["2023-04-28",282354],
      ["2023-03-27",51954],
      ["2023-03-21",8754],
      ["2023-03-20",1554],
    ] as const;
    assert.ok(from && windows.some(([day])=>day===from));
    for (const [day,n] of windows) {
      if(day<from!) continue;
      const hash=await rpc("chain_getBlockHash",[n]);
      const prefix="0x"+Buffer.from(storageMapPrefix("System","Account")).toString("hex");
      const [key]=await rpc("state_getKeysPaged",[prefix,1,null,hash]);
      const id=Buffer.from(key.slice(-64),"hex");
      assert.equal(key,prefix+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
      const address=encodeAccountId32(id)!;
      const raw=await rpc("state_getStorage",[key,hash]);
      const legacy=n<3014340;
      assert.match(raw,legacy?/^0x[0-9a-f]{96}$/:/^0x[0-9a-f]{112}$/);
      const bytes=Buffer.from(raw.slice(2),"hex");
      const amounts=(legacy?[16,24,32,40]:[16,24,32]).map(i=>String(bytes.readBigUInt64LE(i)));
      assert.ok(amounts.slice(0,2).some(a=>BigInt(a)>0n));
      const after=(offset:number)=>new Date(Date.parse(day)+offset*86400000).toISOString().slice(0,10);
      // The 30d preset includes both endpoints. These two pages taken
      // together require the terminal receipt of every one of the 32 days.
      const first=await days({window:"30d",before:after(31)},address);
      const last=await days({window:"30d",before:after(32)},address);
      assert.deepEqual([first.since,last.since],[day,after(1)]);
      assert.equal(first.window_truncated,false);
      assert.equal(last.window_truncated,false);
      const opening=first.points[0];
      assert.deepEqual([opening.day,opening.block_number,opening.carried],[day,n,false]);
      const locks=legacy?[opening.misc_frozen_rao,opening.fee_frozen_rao]:[opening.frozen_rao];
      assert.deepEqual([opening.free_rao,opening.reserved_rao,...locks],amounts);
      assert.deepEqual(first.points.filter((p:any)=>p.day>day),
        last.points.filter((p:any)=>!p.carried && p.day<=first.through));
      if(day==="2025-11-11") {
        const edge=await days({window:"30d",before:after(33)},address);
        assert.equal(edge.through,"2025-12-13");
        assert.equal(edge.window_truncated,null,"an untagged day cannot be certified");
      }
      console.log(JSON.stringify({seed:n,day,hash,complete_days:32,archive_match:true}));
    }
    return;
  }
  if (phase === "balance-progress") {
    const seed = "5G9Ke7iXnauGb7xfvhvxgcCGVeJSc93Crw6MfUsmXiVDHR1m";
    const close = await days({window:"30d",before:"2026-03-20"},seed);
    const wider = await days({window:"90d",before:"2026-04-21"},seed);
    const p = close.points.at(-1);
    assert.ok(p && !p.carried && p.source_day === "2026-03-19" && p.block_number === 7783014);
    assert.deepEqual(wider.points.filter((q:any)=>q.day===p.day),[p]);
    assert.equal(await rpc("chain_getBlockHash",[p.block_number]),"0xa6d299ec44d9804b828e4866a98d0ce31c1a556345ae78c0049ab3da28f4b700");
    checks.push({p,ss58:seed});
    const hash="0x8a492c6dc3091f322625934224632fe2901108e06ab76060bddaeafb65e2d7c9";
    assert.equal(await rpc("chain_getBlockHash",[7567208]),hash);
    const prefix="0x"+Buffer.from(storageMapPrefix("System","Account")).toString("hex");
    const keys:string[]=await rpc("state_getKeysPaged",[prefix,16,null,hash]);
    assert.ok(keys.length>0 && keys.length<=16);
    const [page]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const values=new Map<string,string>(page.changes);
    assert.equal(new Set(keys).size,keys.length);
    let funded=0;
    for (const key of keys) {
      const id=Buffer.from(key.slice(-64),"hex");
      assert.equal(key,prefix+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
      const v=values.get(key);
      assert.ok(v && v.length===114);
      const raw=Buffer.from(v.slice(2),"hex");
      if (![16,24].some(i=>raw.readBigUInt64LE(i)>0n)) continue;
      const result=await days({window:"30d",before:"2026-03-20"},encodeAccountId32(id)!);
      assert.equal(result.since,"2026-02-17");
      const held=result.points.find((q:any)=>q.day===result.since);
      assert.ok(held,"funded February 17 opening balance still unavailable");
      assert.deepEqual([16,24,32].map(i=>String(raw.readBigUInt64LE(i))),[held.free_rao,held.reserved_rao,held.frozen_rao]);
      const overlap=await days({window:"90d",before:"2026-03-20"},encodeAccountId32(id)!);
      const source=overlap.points.filter((q:any)=>q.day<=result.since).at(-1);
      assert.ok(source,"missing source on overlapping account page");
      assert.equal(source.source_day,held.source_day);
      assert.equal(source.block_number,held.block_number);
      assert.deepEqual([source.free_rao,source.reserved_rao,source.frozen_rao],
        [held.free_rao,held.reserved_rao,held.frozen_rao]);
      checks.push({p:held,ss58:encodeAccountId32(id)!});
      console.log(JSON.stringify({block:7567208,archive_funded:true,point_present:!!held,
        captured_from:result.captured_from,truncated:result.window_truncated,first:result.points[0]?.day}));
      await surface("/accounts/"+encodeAccountId32(id),"accounts._ss58-",[
        "Balance by day","Older balances","balance unknown before","Exact balances and source blocks"]);
      if (++funded===2) break;
    }
    assert.equal(funded,2);
  }
  if (phase === "balance-recovery") {
    const expected = process.env.BALANCE_START ?? "";
    assert.match(expected,/^\d{4}-\d{2}-\d{2}$/,"expected earliest UTC day required");
    assert.equal(current.captured_from,expected);
    const older = await days({window:"30d",before:"2026-12-01"});
    const close = older.points.at(-1);
    assert.ok(close && !close.carried && close.source_day === "2026-11-30");
    assert.equal(close.block_number,9623260);
    assert.ok(current.captured_from <= "2026-10-29");
    const seedAccount = "5HEUrASyVnoFY9C5sb4uTqjhtFLRwvL4YhgFgtaUFtMEocqS";
    const seedPage = await days({window:"30d",before:"2026-10-30"},seedAccount);
    const seed = seedPage.points.at(-1);
    assert.ok(seed && !seed.carried && seed.source_day === "2026-10-29");
    assert.equal(seed.block_number,9392900);
    checks.push({ p:seed, ss58:seedAccount });
    assert.ok(current.captured_from <= "2026-09-27");
    const september = await days({window:"30d",before:"2026-09-28"},seedAccount);
    const first = september.points.at(-1);
    assert.ok(first && !first.carried && first.source_day === "2026-09-27");
    assert.equal(first.block_number,9162586);
    checks.push({p:first, ss58:seedAccount});
    assert.ok(current.captured_from <= "2026-08-26");
    // The later seed account first appears in September. Check the August
    // seed against a successful signer at the close itself (extrinsic 14).
    const augustSigner = "5Fjn67RPHY1XEP3G5GpkvoDm9rdDg7YUcXEAZQioA99Dr4TD";
    const august = await days({window:"30d",before:"2026-08-27"},augustSigner);
    const augustSeed = august.points.at(-1);
    assert.ok(augustSeed && !augustSeed.carried && augustSeed.source_day==="2026-08-26");
    assert.equal(augustSeed.block_number,8932668);
    checks.push({p:augustSeed, ss58:augustSigner});
    // A weights signer may have a nonce with no native balance. Verify
    // extrinsic 7's signer against the archive before accepting an empty
    // result, and require a funded account at the very same UTC close.
    const weightsSigner = "5FLoWCDovMPeH3Gv4syQSZ8TuKcMv6N27g8diDU8zJSeRv8m";
    const signerPage = await days({window:"30d",before:"2026-07-26"},weightsSigner);
    const id = accountIdFromSs58(weightsSigner)!;
    const key = "0x"+Buffer.concat([storageMapPrefix("System","Account"),blake2b(id,{dkLen:16}),id]).toString("hex");
    const julyHash = await rpc("chain_getBlockHash",[8702316]);
    const account = await rpc("state_getStorage",[key,julyHash]);
    if (account !== null) {
      assert.match(account,/^0x[0-9a-f]{112}$/);
      const raw = Buffer.from(account.slice(2),"hex");
      assert.deepEqual([16,24,32].map(i=>raw.readBigUInt64LE(i)),[0n,0n,0n]);
    }
    // Older closes can add rows to this page. Only the balance at this
    // close is constrained by the archive read above.
    const atClose = signerPage.points.at(-1);
    if (atClose) {
      assert.ok(atClose.block_number <= 8702316);
      assert.deepEqual([atClose.free_rao,atClose.reserved_rao,atClose.frozen_rao],["0","0","0"]);
    }
    console.log(JSON.stringify({block:8702316,julyHash,signer_unfunded:true,account_present:account!==null}));
    const july = await days({window:"30d",before:"2026-07-26"},augustSigner);
    const julySeed = july.points.at(-1);
    assert.ok(julySeed && !julySeed.carried && julySeed.source_day==="2026-07-25");
    assert.equal(julySeed.block_number,8702316);
    checks.push({p:julySeed,ss58:augustSigner});
    const june = await days({window:"30d",before:"2026-06-24"},augustSigner);
    const juneSeed = june.points.at(-1);
    assert.ok(juneSeed && !juneSeed.carried && juneSeed.source_day==="2026-06-23");
    assert.equal(juneSeed.block_number,8473263);
    checks.push({p:juneSeed,ss58:augustSigner});
    const juneRange = await days({window:"90d",before:"2026-08-27"},augustSigner);
    assert.deepEqual(juneRange.points.filter((v:any)=>v.day==="2026-06-23"),[juneSeed]);
    assert.deepEqual(juneRange.points.filter((v:any)=>v.day==="2026-07-25"),[julySeed]);
    // Each witness was independently funded at the pinned post-state.
    // Compare overlapping pages across the seed and the following batch.
    const seeds = [
      ["2026-05-22",8243011,"5D5dh62LVrVDWKVkLVg5DpHnnkkwDHUSVP8pPvEt68fTWeJS"],
      ["2026-04-20",8013179,"5ELawaebd8udManREFQMdyUqnst7sR8DFtTQHrEMKcr6cHeG"],
      ["2026-03-19",7783014,"5G9Ke7iXnauGb7xfvhvxgcCGVeJSc93Crw6MfUsmXiVDHR1m"],
      ["2026-02-15",7552809,"5FjNkuM5XEumd2rrzGBJpUJ2hv6dyqtNJ2jj3y5JtDvZoaZx",
        "0x6f27d25514f4be6a6c999e2809cf7ca8709f2487cf34ac75ed879b1911a73226"],
      ["2026-01-14",7323031,0,"0x4f421314fee164d2a3e3e20ca0ffc836dacb8d55fb8ef1ac81c9dd064ae96977"],
      ["2025-12-13",7092717,0,"0x8f8bee8596470b093af822752508530aa8a85b5c337df1d9bb3f95250f7af90d"],
      ["2025-11-11",6862527,0,"0xf0b9016fb1a601a5d3194484e7ab25bcbb81733c12a265336ccf07ffe56db5c6"],
      ["2025-10-10",6632184,0,"0x9395a5c404f4d7ef73d1f3802ce388875f98d8ad7e09aa39fdba13cd73db28e3"],
      ["2025-09-08",6401795,0,"0x3bf1616215dc4ad63b03a36f68bf8b529716a28c56134e2454ecc499548aef3b"],
      ["2025-08-07",6171395,0,"0x6e55d23c29aeb8b3b1979b1cf1704d6c6bbc9fd2127844ece50658b8d3033075"],
      ["2025-07-06",5941006,0,"0xcc7923a033c556e42b5abf825e976a94c98b4668ef48c96cf0124108b7bd182f"],
      ["2025-06-04",5710616,0,"0x9d93e75402c673e92c50444a29cba4616186090949a47b6d92dd09bef8a150ab"],
      ["2025-05-03",5489831,0,"0xd2cb050107bd5fef6ca4826befcbf52ed4650a566212fb16652ff1b2de35153b"],
      ["2025-04-01",5259431,0,"0xd5f35f912e2c2cb15d5dbeb10ef47172f096345b4a64bb401a57359b96ee1e8d"],
      ["2025-02-28",5029031,0,"0xa4f5337f2fc0cef2ceaee94f4c735028285871870c9e7afc836d64a294c382b7"],
      ["2025-01-27",4799822,0,"0xa695f0d3bbedf011d6b4bf145af8941506314d8fa5832c3d81e808e7536e0f92"],
      ["2024-12-26",4569428,0,"0xd223a6e4106d1ceae19db35a0423fa5ebfb354f67bb7de4fa9456ce9ff14ec9a"],
      ["2024-11-24",4339077,0,"0xc79a6ca1d0f6c65ae1fc8c453b1f6e3be0c0a7ec524db44dcfb40bb8f69db550"],
      ["2024-10-23",4109471,0,"0x890e97aa5ba83eabb5ae3e3e76cabcd6a666b95a6f8d5fc0bcbadd29fe5c74ea"],
      ["2024-09-21",3879254,0,"0x88a7cd20482c95ac44ca83df4f04b41fb5c383b055e938f5d8ee7fe1ebe90cdb"],
      ["2024-08-20",3650536,0,"0x9262e14fec7861ce17e4b195afc6678d6b87fdfabc6fadd8ab3ce8d9f6e37f53"],
      ["2024-07-19",3422802,0,"0x016f5ef3643e7cf0e58a867c60ae48171fce03b7bb0e1290e6da6d603931d6ef"],
      ["2024-06-17",3201704,0,"0xd55b725aa4010e55e74f69fdf461491b9a1f6fad4b91a0b27cf7057026b5b7d8"],
      ["2024-05-16",2972856,0,"0x6a6d2b35815bc2ae0c5dd7af6b9d5b0a6e79fea958f6d13e559b28f15a53ae1e"],
      ["2024-04-14",2762719,0,"0xea31bc074ead20e1a579ad62ea1e8da10b517fc42398b2824869e591d5e240fc"],
      ["2024-03-13",2559541,0,"0x779bad35a1bf8e44e9e2a8ead852cc3dac38e8e06e1f24d198362da47918da0b"],
      ["2024-02-10",2336627,0,"0x1be35ecdb755432f54bb517569f63ca1053acd2a98f8601716a1e72ade8a48ce"],
      ["2024-01-09",2112555,0,"0x40e16d16b91c694f30b4c3b621b4b57bce8c503739d1829dabd7ad13be0381a6"],
      ["2023-12-08",1887430,0,"0x3fab18a799a845c025a1381908aead5aac8ae2a2497cfd6d31b6f663cf881935"],
      ["2023-11-06",1657996,0,"0x07a1cb96d9bebffb1a37b0ae885a645ebfd8f2cb14adca9f717b8f9b5cdb1994"],
      ["2023-10-05",1427668,0,"0xf6bb7c7fb0f3ac952a836d8627e6c062684aed6b43c8d3e62dafc0669daa023b"],
      ["2023-09-03",1203886,0,"0xa37577633ee7f9018334a3466da0c65a371d7549c04750b1ce8fc87ae6173824"],
      ["2023-08-02",973520,0,"0xdb6696016f2a716242dc5fb8c55303e1c271fcbc8d606967e4d4c2af63eb3a76"],
      ["2023-07-01",743138,0,"0xb17e3ff405d06a8d0606bd6ca8c5bd5129a95e9d71eeec07b39537855b7d1b26"],
      ["2023-05-30",512753,0,"0x9c5aa10d8cc250c9e16e2ecbc5bbcee6329e1b392759ae2bffb0b704f19c944a"],
      ["2023-04-28",282354,0,"0x9df31b1d3a849c5b69966fcdc221e2cab8cdc06d87a91f4a1b69743ad0af2de7"],
      ["2023-03-27",51954,0,"0x2e5b908dea083a125883298627592784aa06d1c15fd58b135a44e4b5def9a5e8"],
      ["2023-03-21",8754,0,"0xcece9f40fa23bf3428b71b9353ae4aaed9b4f085ee250de00886f31dadfa6acd"],
      ["2023-03-20",1554,0,"0xc955dc3c820e18f0eef4801e6655798c7563a62de60dd5deef6794054bebdd73"],
    ] as const;
    assert.ok(seeds.some(([day])=>day===expected),"missing first-day witness");
    for (const [day,n,witness,hash] of seeds) {
      if (current.captured_from > day) continue;
      if (hash) assert.equal(await rpc("chain_getBlockHash",[n]),hash);
      let ss58: string;
      if (typeof witness==="string") {
        ss58=witness;
      } else {
        // Use the same ordinal in the same finalized keyspace as the
        // independent close qualification, including the complete map key.
        const prefix="0x"+Buffer.from(storageMapPrefix("System","Account")).toString("hex");
        const keys:string[]=await rpc("state_getKeysPaged",[prefix,16,null,hash]);
        assert.ok(keys.length>witness && keys.length<=16);
        const key=keys[witness]!;
        const id=Buffer.from(key.slice(-64),"hex");
        assert.equal(id.length,32);
        assert.equal(key,prefix+Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
        ss58=encodeAccountId32(id)!;
        assert.ok(ss58);
      }
      const after = (offset: number) => new Date(Date.parse(day)+offset*86400000).toISOString().slice(0,10);
      const narrow = await days({window:"30d",before:after(1)},ss58);
      const across = await days({window:"90d",before:after(33)},ss58);
      assert.equal(narrow.captured_from,current.captured_from);
      assert.equal(across.captured_from,current.captured_from);
      const p = narrow.points.at(-1);
      assert.ok(p && !p.carried && p.day===day && p.source_day===day);
      assert.equal(p.block_number,n);
      const locks = n<3014340 ? [p.misc_frozen_rao,p.fee_frozen_rao] : [p.frozen_rao];
      assert.ok([p.free_rao,p.reserved_rao,...locks].some(v=>BigInt(v)>0n));
      assert.deepEqual(across.points.filter((v:any)=>v.day===day),[p]);
      checks.push({p,ss58});
    }
    const julyRange = await days({window:"90d",before:"2026-09-28"},augustSigner);
    assert.deepEqual(julyRange.points.filter((v:any)=>v.day==="2026-07-25"),[julySeed]);
    for (const page of [absent,current,older,seedPage,september,august,signerPage,july,julyRange,june,juneRange]) {
      assert.equal(page.captured_from,current.captured_from);
      assert.ok(page.captured_from <= "2026-06-23");
      if (page.account_first_day) assert.ok(page.account_first_day >= page.captured_from);
    }
    const augustRange = await days({window:"90d",before:"2026-10-30"},augustSigner);
    assert.deepEqual(augustRange.points.filter((v:any)=>v.day === "2026-08-26"),[augustSeed]);
    const range = await days({window:"90d",before:"2026-10-30"},seedAccount);
    assert.ok(!range.points.some((v:any)=>v.day === "2026-08-26"));
    assert.deepEqual(range.points.filter((v:any)=>v.day === "2026-09-27"),[first]);
    assert.deepEqual(range.points.filter((v:any)=>v.day === "2026-10-29"),[seed]);
    for (const [day,n] of [["2026-11-29",9616060],["2026-11-30",9623260],
        ["2026-12-02",9636321],["2026-12-14",9723730]] as const) {
      const row = current.points.find((p: any) => p.block_number === n);
      assert.ok(row && !row.carried && row.source_day === day,day);
      checks.push({p:row,ss58:owner});
    }
    const prefix = "0x"+Buffer.from(storageMapPrefix("Timestamp","Now")).toString("hex");
    const readDay = async (block: number) => {
      const hash = await rpc("chain_getBlockHash",[block]);
      if (block === close.block_number) {
        assert.equal(hash,"0xe2a9d62e9b547e299fe359cce071f594151d2c4491b59fa8715f444065559aec");
      }
      const stamp = await rpc("state_getStorage",[prefix,hash]);
      const ms = Buffer.from(stamp.slice(2),"hex").readBigUInt64LE();
      return new Date(Number(ms)).toISOString().slice(0,10);
    };
    assert.equal(await readDay(close.block_number),"2026-11-30");
    assert.equal(await readDay(close.block_number+1),"2026-12-01");
    for (const [n,day] of [
        [1554,"2023-03-20"],
        [8754,"2023-03-21"],[44754,"2023-03-26"],
        [51954,"2023-03-27"],[275154,"2023-04-27"],
        [282354,"2023-04-28"],[505553,"2023-05-29"],
        [512753,"2023-05-30"],[735939,"2023-06-30"],
        [743138,"2023-07-01"],[966320,"2023-08-01"],
        [973520,"2023-08-02"],[1196690,"2023-09-02"],
        [1203886,"2023-09-03"],[1420469,"2023-10-04"],
        [1427668,"2023-10-05"],[1650831,"2023-11-05"],
        [1657996,"2023-11-06"],[1880236,"2023-12-07"],
        [1887430,"2023-12-08"],[2105729,"2024-01-08"],
        [2112555,"2024-01-09"],[2329547,"2024-02-09"],
        [2336627,"2024-02-10"],[2552691,"2024-03-12"],
        [2559541,"2024-03-13"],[2756743,"2024-04-13"],
        [2762719,"2024-04-14"],[2965667,"2024-05-15"],
        [2972856,"2024-05-16"],[3194525,"2024-06-16"],
        [3201704,"2024-06-17"],[3415744,"2024-07-18"],
        [3422802,"2024-07-19"],[3643382,"2024-08-19"],[3650536,"2024-08-20"],[3872054,"2024-09-20"],
        [3879254,"2024-09-21"],[4102273,"2024-10-22"],[4109471,"2024-10-23"],[4331877,"2024-11-23"],
        [4339077,"2024-11-24"],[4562228,"2024-12-25"],[4569428,"2024-12-26"],[4792622,"2025-01-26"],
        [4799822,"2025-01-27"],[5021831,"2025-02-27"],[5029031,"2025-02-28"],[5252231,"2025-03-31"],
        [5259431,"2025-04-01"],[5482631,"2025-05-02"],[5489831,"2025-05-03"],[5703424,"2025-06-03"],
        [5710616,"2025-06-04"],[5933806,"2025-07-05"],[5941006,"2025-07-06"],[6164195,"2025-08-06"],
        [6171395,"2025-08-07"],[6394595,"2025-09-07"],[6401795,"2025-09-08"],[6624984,"2025-10-09"],
        [6632184,"2025-10-10"],[6855327,"2025-11-10"],[6862527,"2025-11-11"],[7085517,"2025-12-12"],
        [7092717,"2025-12-13"],[7315831,"2026-01-13"],[7323031,"2026-01-14"],[7545610,"2026-02-14"],
        [7552809,"2026-02-15"],[7775819,"2026-03-18"],[7783014,"2026-03-19"],[8005979,"2026-04-19"],[8013179,"2026-04-20"],[8235814,"2026-05-21"],
        [8243011,"2026-05-22"],[8466102,"2026-06-22"]] as const) {
      if (day<current.captured_from) continue;
      assert.equal(await readDay(n),day);
      assert.equal(await readDay(n+1),new Date(Date.parse(day)+86400000).toISOString().slice(0,10));
    }
    assert.equal(await readDay(8473263),"2026-06-23");
    assert.equal(await readDay(8473264),"2026-06-24");
    assert.equal(await readDay(8695117),"2026-07-24");
    assert.equal(await readDay(8695118),"2026-07-25");
    assert.equal(await readDay(8702316),"2026-07-25");
    assert.equal(await readDay(8702317),"2026-07-26");
    assert.equal(await readDay(8925468),"2026-08-25");
    assert.equal(await readDay(8925469),"2026-08-26");
    assert.equal(await readDay(8932668),"2026-08-26");
    assert.equal(await readDay(8932669),"2026-08-27");
    assert.equal(await readDay(9155387),"2026-09-26");
    assert.equal(await readDay(9155388),"2026-09-27");
    assert.equal(await readDay(9162586),"2026-09-27");
    assert.equal(await readDay(9162587),"2026-09-28");
    assert.equal(await readDay(9385700),"2026-10-28");
    assert.equal(await readDay(9385701),"2026-10-29");
  }
  for (const {p,ss58} of new Map(checks.map(entry => [entry.ss58 + "/" + entry.p.block_number,entry])).values()) {
    const id = accountIdFromSs58(ss58)!;
    const storage = "0x"+Buffer.concat([storageMapPrefix("System","Account"),blake2b(id,{dkLen:16}),id]).toString("hex");
    const hash = await rpc("chain_getBlockHash",[p.block_number]);
    const v = await rpc("state_getStorage",[storage,hash]);
    const legacy = p.block_number < 3014340;
    assert.match(v,legacy ? /^0x[0-9a-f]{96}$/ : /^0x[0-9a-f]{112}$/);
    const raw = Buffer.from(v.slice(2),"hex");
    const locks = legacy ? [p.misc_frozen_rao,p.fee_frozen_rao] : [p.frozen_rao];
    assert.deepEqual((legacy?[16,24,32,40]:[16,24,32]).map(i => String(raw.readBigUInt64LE(i))),
      [p.free_rao,p.reserved_rao,...locks]);
    console.log(JSON.stringify({block:p.block_number,hash,day:p.source_day,account_balance_verified:true}));
  }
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
  // The global minimum can move between requests during live recovery.
  // Use the minimum from the same observation as the exhausted page.
  let exhausted = await days({window:"30d",before:earlier.captured_from});
  for (let i=0;i<2 && exhausted.through>=exhausted.captured_from;i++) {
    exhausted = await days({window:"30d",before:exhausted.captured_from});
  }
  assert.ok(exhausted.captured_from && exhausted.through < exhausted.captured_from);
  assert.ok(!exhausted.points.length && exhausted.window_truncated && !exhausted.next_before);
}

async function rankInputs(netuid: number, block: number, row: any, immunity: number) {
  const hash = await rpc("chain_getBlockHash", [block]);
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  const suffix = Buffer.alloc(2);
  suffix.writeUInt16LE(netuid);
  const key = (name: string, map = true) => "0x" +
    Buffer.concat([storageMapPrefix("SubtensorModule",name), map ? suffix : Buffer.alloc(0)]).toString("hex");
  const keys = [key("SubnetMovingPrice"), key("NetworkRegisteredAt"),
    key("SubnetMechanism"), key("NetworkImmunityPeriod", false)];
  const [values] = await rpc("state_queryStorageAt", [keys,hash]);
  assert.equal(values.block,hash);
  const raw = new Map<string,string>(values.changes);
  const num = (i: number, width: number) => {
    const v = raw.get(keys[i]!);
    assert.ok(v && v.length === width * 2 + 2);
    return Number(BigInt("0x"+Buffer.from(v.slice(2),"hex").reverse().toString("hex")));
  };
  assert.equal(row.moving_price,num(0,16)/2**32);
  assert.equal(row.registered_at_block,num(1,8));
  assert.equal(row.subnet_mechanism,num(2,2));
  assert.equal(immunity,num(3,8));
  assert.equal(row.comparison_price,row.subnet_mechanism === 0 ? 1 : row.moving_price);
  assert.equal(row.immune,row.rank === null);
  console.log(JSON.stringify({netuid,block,hash,price:row.moving_price,registration:row.registered_at_block,
    day:row.day,rank:row.rank,immunity,archive:true}));
}

async function compareCapacity(ranking: any, rows: any[]) {
  const state = ranking.chain_state;
  const hash = await rpc("chain_getBlockHash",[ranking.block]);
  assert.equal(hash,state.block_hash);
  const key = (name: string) => "0x"+Buffer.from(storageMapPrefix("SubtensorModule",name)).toString("hex");
  const added = key("NetworksAdded");
  const keys: string[] = [];
  for (;;) {
    const page = await rpc("state_getKeysPaged",[added,256,keys.at(-1) ?? null,hash]);
    assert.ok(page.length <= 256 && keys.length < 4096);
    keys.push(...page);
    if (page.length < 256) break;
  }
  assert.equal(keys.length,new Set(keys).size);
  const scalars = ["TotalNetworks","SubnetLimit","DissolveCleanupQueue","NetworkRegistrationQueue"].map(key);
  const [values] = await rpc("state_queryStorageAt",[[...keys,...scalars],hash]);
  assert.equal(values.block,hash);
  const raw = new Map<string,string>(values.changes);
  assert.equal(raw.size,keys.length+scalars.length);
  const u16 = (v: string) => Buffer.from(v.slice(2),"hex").readUInt16LE();
  const ids = keys.filter(k=>{
    assert.ok(k.startsWith(added) && k.length === added.length+4);
    const flag = raw.get(k);
    assert.ok(flag === "0x00" || flag === "0x01");
    return flag === "0x01";
  }).map(k=>u16("0x"+k.slice(-4)));
  assert.ok(ids.includes(0));
  assert.equal(ids.length,u16(raw.get(scalars[0]!)!));
  assert.deepEqual(new Set(rows.map(r=>r.netuid)),new Set(ids.filter(id=>id!==0)));
  assert.equal(state.active_subnets,ids.length-1);
  assert.equal(state.subnet_limit,u16(raw.get(scalars[1]!)!));
  const count = (k: string) => {
    const buf = Buffer.from((raw.get(k) ?? "0x00").slice(2),"hex");
    const mode = buf[0]! & 3;
    assert.ok(mode<3);
    return buf.readUIntLE(0,1<<mode)>>>2;
  };
  assert.equal(state.subnets_in_cleanup,count(scalars[2]!));
  assert.equal(state.queued_registrations,count(scalars[3]!));
  assert.equal(state.available_slots,Math.max(0,state.subnet_limit-state.active_subnets-state.subnets_in_cleanup));
  assert.equal(state.pruning_required,state.available_slots===0 && state.queued_registrations>=state.subnets_in_cleanup);
  assert.equal(rows.find(r=>r.netuid===139)?.registered_at_block,9728335);
  console.log(JSON.stringify({finalized_networks:ids.length,verified_capacity:state}));
}

async function economics() {
  const entry = "netuid rank comparison_price moving_price registered_at_block subnet_mechanism immune immune_until_block blocks_until_prunable";
  const ranking = await check("chain/deregistration-ranking","deregistration_ranking",{},`
    schema_version block network_immunity_period ranked_count immune_count
    chain_state { block block_hash total_issuance_tao network_immunity_period active_subnets
      subnet_limit subnets_in_cleanup queued_registrations available_slots pruning_required }
    next_to_deregister field_sources | block ranked { ${entry} } | block immune { ${entry} }`);
  assert.equal(ranking.block, ranking.chain_state.block);
  assert.equal(ranking.ranked.length,ranking.ranked_count);
  assert.equal(ranking.immune.length,ranking.immune_count);
  const all = [...ranking.ranked,...ranking.immune];
  assert.ok(all.length > 100 && !all.some(r => !r.netuid));
  assert.equal(new Set(all.map(r => r.netuid)).size,all.length);
  await compareCapacity(ranking,all);
  assert.equal(ranking.ranked[0].netuid,ranking.next_to_deregister);
  ranking.ranked.forEach((v: any,i: number) => {
    assert.equal(v.rank,i+1);
    if (i) assert.ok(v.comparison_price >= ranking.ranked[i-1].comparison_price);
  });
  for (const n of [7,74]) await rankInputs(n,ranking.block,all.find(r => r.netuid === n),ranking.network_immunity_period);
  const token = await check("chain/tokenomics","chain_tokenomics",{},`
    schema_version block captured_at max_supply_tao total_issuance_tao
    unissued_tao issued_fraction halvings block_emission_tao daily_emission_tao
    next_halving { halving starts_at_issuance_tao remaining_tao blocks_at_current_rate earliest_at }
    schedule { halving starts_at_issuance_tao block_emission_tao daily_emission_tao reached }
    holdings { subnet_reserves_tao root_reserve_tao outside_reserves_tao subnet_count }
    root_stake_tao usd_per_tao issued_value_usd`);
  const hash = await rpc("chain_getBlockHash",[token.block]);
  const raw = await rpc("state_getStorage",["0x"+Buffer.from(storageMapPrefix("SubtensorModule","TotalIssuance")).toString("hex"),hash]);
  const expected = Number(Buffer.from(raw.slice(2),"hex").readBigUInt64LE())/1e9;
  assert.ok(Math.abs(token.total_issuance_tao - expected) < 1e-8);
  assert.ok(Math.abs(token.max_supply_tao-token.unissued_tao-expected) < 1e-8);
  assert.equal(token.daily_emission_tao,token.block_emission_tao*7200);
  console.log(JSON.stringify({block:token.block,hash,issuance:expected,ranked:ranking.ranked_count,immune:ranking.immune_count}));
}

async function ranks() {
  const netuid = 74;
  async function page(window: string,before: string) {
    const p = await check("subnets/74/deregistration-ranking/history?window="+window+"&before="+before,
      "subnet_deregistration_ranking_history",{netuid,window,before},`
      schema_version netuid window point_count distinct_observations since through next_before network_day_count
      oldest_day newest_day first_captured_day captured_from window_truncated
      points { day pinned_block repeats_previous_observation captured_at rank immune
        immune_until_block blocks_until_prunable comparison_price moving_price
        registered_at_block subnet_mechanism network_immunity_period ranked_count
        immune_count next_to_deregister next_to_deregister_comparison_price }`,"get_deregistration_ranking_history");
    assert.equal(p.point_count,p.points.length);
    assert.ok(p.network_day_count >= p.point_count);
    assert.equal(Date.parse(p.through)+86400000,Date.parse(before));
    assert.ok(p.next_before == null || p.next_before <= p.since);
    let last = "",pin = -1;
    for (const v of p.points) {
      assert.ok(v.day > last && v.day >= p.since && v.day <= p.through);
      assert.equal(v.repeats_previous_observation,pin === v.pinned_block);
      last = v.day;
      pin = v.pinned_block;
    }
    console.log(JSON.stringify({window,before,first:p.oldest_day,last:p.newest_day,count:p.point_count,days:p.network_day_count,next:p.next_before}));
    return p;
  }
  const boundary = new Date().toISOString().slice(0,10);
  const wide = await page("180d",boundary);
  assert.ok(wide.point_count > 0);
  const points = [];
  let before = boundary;
  for (let i=0;i<32 && before;i++) {
    const p = await page("30d",before);
    points.unshift(...p.points);
    before = p.next_before;
  }
  assert.equal(before,null);
  assert.equal(points.length,new Set(points.map(v=>v.day)).size);
  const shape = ({repeats_previous_observation,...rest}: any) => rest;
  assert.deepEqual(points.filter(v => v.day >= wide.since).map(shape),wide.points.map(shape));
  const witnesses = [points[0],points[Math.floor(points.length/2)],points.find(v=>v.day==="2026-12-14")];
  for (const v of witnesses) {
    assert.ok(v,"missing daily observation");
    await rankInputs(netuid,v.pinned_block,v,v.network_immunity_period);
  }
  const empty = await page("7d","2022-01-01");
  assert.equal(empty.point_count,0);
  assert.equal(empty.next_before,null);
  console.log(JSON.stringify({exhausted:true,dates:points.length,first:points[0].day,last:points.at(-1).day}));
}

async function activeIds() {
  const emission = await check("chain/emission-pipeline?limit=512","emission_pipeline",{limit:512},`
    chain_state { block block_hash active_subnets subnet_limit available_slots pruning_required emission_bar_rank }
    verification { verified checks { name ok } }
    subnets { netuid emission_enabled ineligible_reason emission_share miner_burned weighted_share final_share tao_total }`);
  await liveRuntime(emission.chain_state.block,emission.chain_state.block_hash);
  assert.ok(emission.verification.checks.some((v:any)=>v.name==="individual_shares_match_tao_channels" && v.ok));
  assert.ok(emission.subnets.some((r:any)=>r.miner_burned>0 && r.emission_share>0));
  const total = emission.subnets.reduce((sum:number,r:any)=>sum+(r.tao_total??0),0);
  assert.ok(total>0);
  for (const r of emission.subnets) {
    assert.equal(r.weighted_share,r.emission_share);
    assert.ok(Math.abs((r.final_share??0)-(r.tao_total??0)/total)<=0.0002);
  }
  assert.equal(emission.verification.verified,true);
  assert.ok(emission.verification.checks.length >= 4 && emission.verification.checks.every((v:any)=>v.ok));
  const hash = await rpc("chain_getBlockHash",[emission.chain_state.block]);
  assert.equal(hash,emission.chain_state.block_hash);
  const prefix = (item:string) => "0x"+Buffer.from(storageMapPrefix("SubtensorModule",item)).toString("hex");
  const added = prefix("NetworksAdded");
  const keys:string[] = [];
  for (;;) {
    const page = await rpc("state_getKeysPaged",[added,256,keys.at(-1) ?? null,hash]);
    assert.ok(page.length <= 256 && keys.length < 4096);
    keys.push(...page);
    if (page.length < 256) break;
  }
  const [values] = await rpc("state_queryStorageAt",[keys,hash]);
  assert.equal(values.block,hash);
  const flags = new Map<string,string>(values.changes);
  assert.equal(flags.size,keys.length);
  const ids = keys.filter(k=>{
    assert.ok(k.startsWith(added) && k.length===added.length+4);
    assert.ok(["0x00","0x01"].includes(flags.get(k)!));
    return flags.get(k)==="0x01";
  }).map(k=>Buffer.from(k.slice(-4),"hex").readUInt16LE());
  assert.ok(ids.includes(0) && ids.includes(139));
  assert.equal(ids.length,emission.chain_state.active_subnets+1);
  const same = (rows:any[]) => {
    assert.equal(rows.length,ids.length);
    assert.deepEqual(new Set(rows.map(r=>r.netuid)),new Set(ids));
  };
  same(emission.subnets);
  same((await read("subnets")).subnets);
  if(phase==="emission-507") {
    console.log(JSON.stringify({emission_block:emission.chain_state.block,hash,active:ids.length,
      emission_checks:emission.verification.checks.length,verified:true}));
    return;
  }
  const burn = await check("chain/burn","chain_burn",{},`
    schema_version queried_at block_number block_hash subnet_count read_count subnets { netuid burn_tao }`);
  same(burn.subnets);
  assert.equal(burn.subnet_count,ids.length);
  assert.equal(burn.read_count,ids.length);
  const burnHash = burn.block_hash;
  assert.match(burnHash,/^0x[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(burn.block_number) && burn.block_number>=9729425);
  assert.equal(await rpc("chain_getBlockHash",[burn.block_number]),burnHash);
  const recent = [137,138,139];
  const burnIds = burn.subnets.map((s:any)=>s.netuid);
  const memberKeys = burnIds.map((id:number)=>{
    const suffix=Buffer.alloc(2);
    suffix.writeUInt16LE(id);
    return prefix("NetworksAdded")+suffix.toString("hex");
  });
  const [present]=await rpc("state_queryStorageAt",[
    [...memberKeys,prefix("TotalNetworks")],burnHash]);
  assert.equal(present.block,burnHash);
  const members=new Map<string,string>(present.changes);
  assert.equal(members.size,memberKeys.length+1);
  assert.equal(present.changes.length,members.size);
  assert.ok(memberKeys.every((k:string)=>members.get(k)==="0x01"));
  assert.equal(Buffer.from(members.get(prefix("TotalNetworks"))!.slice(2),"hex").readUInt16LE(),burnIds.length);
  const costKeys = burnIds.map((id:number)=>{
    const suffix=Buffer.alloc(2);
    suffix.writeUInt16LE(id);
    return prefix("Burn")+suffix.toString("hex");
  });
  const [prices] = await rpc("state_queryStorageAt",[costKeys,burnHash]);
  assert.equal(prices.block,burnHash);
  const amounts = new Map<string,string>(prices.changes);
  assert.equal(amounts.size,costKeys.length);
  assert.equal(prices.changes.length,costKeys.length);
  for (const [i,id] of burnIds.entries()) {
    const value = amounts.get(costKeys[i]!);
    assert.match(value!,/^0x[0-9a-f]{16}$/);
    assert.equal(burn.subnets.find((s:any)=>s.netuid===id).burn_tao,
      Number(Buffer.from(value!.slice(2),"hex").readBigUInt64LE())/1e9);
  }
  const health = await read("self-health");
  const lane = (name:string)=>health.lanes.find((x:any)=>x.lane===name);
  const coverage = lane("neurons-staleness");
  const lifecycle = lane("subnet-lifecycle");
  console.log(JSON.stringify({emission_block:emission.chain_state.block,hash,active:ids.length,
    emission_checks:emission.verification.checks.length,verified_burn:recent,
    prices_checked:amounts.size,burn_block:burn.block_number,burnHash,coverage,lifecycle}));
  assert.equal(coverage.verdict,"ok");
  assert.equal(coverage.detail,`covered=${ids.length}, total=${ids.length}, floor=${Math.round(ids.length*0.8)}`);
  assert.equal(lifecycle.verdict,"ok");
  assert.ok(lifecycle.detail.includes(String(ids.length)+" subnet(s)"));
}

async function funding() {
  const height = 9540738;
  const page = await read("blocks/"+height+"/events?limit=200");
  assert.equal(page.event_count,page.events.length);
  const events = page.events.filter((e:any)=>e.event_kind==="Transfer" && e.coldkey && e.hotkey);
  const candidates = [...new Set<string>(events.map((e:any)=>e.coldkey))];
  assert.ok(candidates.length>0 && candidates.length<=20);
  let matches = 0;
  for (const ss58 of candidates) {
    const path = "accounts/"+ss58+"/funding";
    const detail = await read(path);
    if (!detail.first_funders.some((f:any)=>f.first_block===height)) continue;
    const found = await check(path,"account_funding",{ss58},`
      schema_version address first_seen_block coverage_limited
      coverage { transfers_from transfers_through transfers_folded }
      first_funders { address first_block last_block transfers amount_rao event_index source_url observed_at }
      window_blocks window_from_block recipient_count recipients_capped hub cannot_see
      recipients { address first_block last_block transfers amount_rao }`);
    assert.ok(found.first_seen_block!=null && found.first_seen_block <= height);
    assert.equal(found.coverage_limited,found.first_seen_block<=found.coverage.transfers_from);
    for (const f of found.first_funders) {
      assert.ok(f.first_block>=found.first_seen_block);
      if (f.first_block !== height) continue;
      const event = events.find((e:any)=>e.event_index===f.event_index);
      assert.ok(event && event.coldkey===ss58 && event.hotkey===f.address);
      assert.equal(f.observed_at,event.observed_at);
      assert.equal(f.source_url,"https://metagraph.sh/events/"+height+"/"+f.event_index);
      console.log(JSON.stringify({height,event:f.event_index,time:f.observed_at,first:found.first_seen_block,limited:found.coverage_limited}));
      matches++;
    }
  }
  assert.ok(matches>0);
  console.log(JSON.stringify({checked_recipients:candidates.length,verified_first_transfers:matches}));
}

async function newSubnet() {
  const netuid = 139;
  const block = 9728335;
  const name = "Tisney";
  const directory = await read("subnets");
  assert.equal(new Set(directory.subnets.map((s:any)=>s.netuid)).size,directory.subnets.length);
  const item = directory.subnets.find((s:any)=>s.netuid===netuid);
  const detail = await read("subnets/139");
  const profile = await read("subnets/139/profile?sections=profile,subnet");
  const search = await read("search?q=Tisney");
  assert.ok(search.documents.some((s:any)=>s.netuid===netuid && s.type==="subnet" && s.title===name));
  const gql = await read("graphql","{subnets(netuid:139){total items{netuid name slug}} subnet(netuid:139){netuid name slug}}");
  assert.equal(gql.subnets.total,1);
  async function tool(name: string,args: Params) {
    await delay(1650);
    const reply = await mcpRpc(endpoint,"mcp-conformance","tools/call",{
      name:"invoke_read_tool", arguments:{name,arguments:args,context:"Check discovery of a new finalized subnet registration"},
    });
    assert.ok(!reply.error && !reply.result?.isError,name);
    return reply.result.structuredContent;
  }
  const listing = await tool("list_subnets",{netuid});
  const m = await tool("get_subnet_detail",{netuid});
  const found = await tool("search_subnets",{q:name});
  assert.equal(listing.total,1);
  assert.equal(listing.subnets[0].title,name);
  assert.ok(found.results.some((s:any)=>s.netuid===netuid && s.title===name));
  for (const row of [item,detail.subnet,profile.subnet,m.subnet]) assert.equal(row.registered_at_block,block);
  for (const row of [item,detail.subnet,profile.subnet,m.subnet,gql.subnets.items[0],gql.subnet]) {
    assert.equal(row.netuid,netuid);
    assert.equal(row.name,name);
  }
  const html = await fetch("https://metagraph.sh/subnets/139",{signal:AbortSignal.timeout(20000)});
  assert.equal(html.status,200);
  const page = await html.text();
  assert.match(page,/<title>SN139 .*Tisney/);
  assert.ok(page.includes(String(block)));
  const hash = await rpc("chain_getBlockHash",[item.block]);
  const suffix = Buffer.alloc(2);
  suffix.writeUInt16LE(netuid);
  const key = "0x"+Buffer.concat([storageMapPrefix("SubtensorModule","NetworkRegisteredAt"),suffix]).toString("hex");
  const raw = await rpc("state_getStorage",[key,hash]);
  assert.equal(Number(Buffer.from(raw.slice(2),"hex").readBigUInt64LE()),block);
  console.log(JSON.stringify({netuid,block,name,hash,directory_count:directory.subnets.length,publication:directory.generated_at,
    snapshot_block:item.block,rest:true,graphql:true,mcp:true,search:true,website:html.status}));
}

// Check only the delivered documents and the route assets they actually
// preload. Viewport activation and interactions belong to hosted UI tests.
async function ownerProjection(netuid: number, registration: number) {
  const card = await check("subnets/"+netuid+"/owner-cut","subnet_owner_cut",{netuid},`
    schema_version netuid window_days owner_coldkey owner_hotkey registered_at_block field_sources
    owner_activity { staked_alpha unstaked_alpha }
    accrual { basis nominal_blocks owner_cut alpha tao usd accrues reason }
    disposition { accrued_alpha residual_alpha reconciles notes
      buckets { held_as_stake unstaked transferred_out burned unresolved } }`);
  assert.equal(card.netuid,netuid);
  assert.equal(card.registered_at_block,registration);
  assert.ok(accountIdFromSs58(card.owner_coldkey));
  assert.equal(card.window_days,30);
  assert.equal(card.accrual.basis,"current_rate_projection");
  assert.equal(card.accrual.nominal_blocks,7200*card.window_days);
  assert.equal(card.field_sources["accrual.alpha"].kind,"reconstructed");
  assert.equal(card.field_sources.registered_at_block.storage,"SubtensorModule.NetworkRegisteredAt");
  const d=card.disposition;
  assert.deepEqual([d.accrued_alpha,d.residual_alpha,d.reconciles],[null,null,false]);
  for(const key of ["held-as-stake","transferred-out","burned","unresolved"]) assert.equal(d.buckets[key],null);
  assert.equal(d.buckets.unstaked,card.owner_activity?.unstaked_alpha ?? null);
  if(card.owner_activity!==null) {
    for(const key of ["staked_alpha","unstaked_alpha"]) {
      const n=card.owner_activity[key];
      assert.ok(Number.isFinite(n) && n>=0);
    }
  }
  const economics=await read("economics?netuid="+netuid);
  const row=economics.subnets.find((s:any)=>s.netuid===netuid);
  assert.equal(row.registered_at_block,registration);
  assert.equal(row.owner_coldkey,card.owner_coldkey);
  assert.equal(row.owner_hotkey,card.owner_hotkey);
  console.log(JSON.stringify({netuid,registration,basis:card.accrual.basis,nominal_blocks:card.accrual.nominal_blocks,
    activity_observed:card.owner_activity!==null,historical_receipts_known:false,parity:true}));
}

function childStorage(account: Uint8Array, netuid: number, pending: boolean) {
  const prefix=storageMapPrefix("SubtensorModule",pending?"PendingChildKeys":"ChildKeys");
  const id=Buffer.alloc(2);
  id.writeUInt16LE(netuid);
  const hotkey=Buffer.concat([blake2b(account,{dkLen:16}),account]);
  return "0x"+Buffer.concat(pending?[prefix,id,hotkey]:[prefix,hotkey,id]).toString("hex");
}

function childVector(raw:string, pending:boolean) {
  assert.match(raw,/^0x(?:[a-f0-9]{2})+$/);
  const v=Buffer.from(raw.slice(2),"hex");
  const count=v[0]/4;
  assert.ok(Number.isInteger(count) && count<=5);
  assert.equal(v.length,1+40*count+(pending?8:0));
  return {
    cooldown:pending?Number(v.readBigUInt64LE(v.length-8)):null,
    children:Array.from({length:count},(_,i)=>[String(v.readBigUInt64LE(1+40*i)),
      "0x"+v.subarray(9+40*i,41+40*i).toString("hex")]),
  };
}

async function verifyChildGraph(account:Buffer) {
  const ss58=encodeAccountId32(account)!;
  const graph=await check("accounts/"+ss58+"/children","account_children",{ss58},`
    schema_version account observation { block_number block_hash spec_version checked_netuids }
    pending_updates { netuid kind cool_down_block entries { child proportion proportion_fraction } }
    subnets { netuid entries { child proportion proportion_fraction } } field_sources`);
  assert.equal(graph.account,ss58);
  assert.ok(Array.isArray(graph.pending_updates) && Array.isArray(graph.subnets));
  const {block_hash:hash,block_number:height,checked_netuids:ids,spec_version:version}=graph.observation;
  assert.equal(await rpc("chain_getBlockHash",[height]),hash);
  assert.equal((await liveRuntime(height,hash)).specVersion,version);
  const storage=(item:string)=>"0x"+Buffer.from(storageMapPrefix("SubtensorModule",item)).toString("hex");
  const total=await rpc("state_getStorage",[storage("TotalNetworks"),hash]);
  assert.equal(Buffer.from(total.slice(2),"hex").readUInt16LE(),ids.length+1);
  assert.ok(ids.includes(137) && ids.includes(43) && !ids.includes(0));
  assert.equal(new Set(ids).size,ids.length);
  const member=(id:number)=>storage("NetworksAdded")+Buffer.from([id&255,id>>8]).toString("hex");
  const keys=[member(0),...ids.flatMap((id:number)=>[member(id),childStorage(account,id,true),childStorage(account,id,false)])];
  const values=new Map<string,string|null>();
  for(let i=0;i<keys.length;i+=120) {
    const batch=keys.slice(i,i+120);
    const [page]=await rpc("state_queryStorageAt",[batch,hash]);
    assert.equal(page.block,hash);
    assert.equal(page.changes.length,batch.length);
    for(const [key,value] of page.changes) {
      assert.ok(batch.includes(key) && !values.has(key));
      values.set(key,value);
    }
  }
  assert.equal(values.get(member(0)),"0x01");
  const current=[],scheduled=[];
  for(const netuid of ids) {
    assert.equal(values.get(member(netuid)),"0x01");
    for(const pending of [true,false]) {
      const value=values.get(childStorage(account,netuid,pending));
      if(value===null) continue;
      assert.ok(value);
      const {children,cooldown}=childVector(value,pending);
      const entries=children.map(([proportion,child])=>({
        child:encodeAccountId32(Buffer.from(child.slice(2),"hex")),proportion,
        proportion_fraction:Number(BigInt(proportion))/2**64,
      }));
      if(pending) scheduled.push({netuid,kind:entries.length?"replace":"clear",cool_down_block:cooldown,entries});
      else if(entries.length) current.push({netuid,entries});
    }
  }
  assert.deepEqual(graph.subnets,current);
  assert.deepEqual(graph.pending_updates,scheduled);
  console.log(JSON.stringify({height,hash,checked:ids.length,active:current.length,pending:scheduled.length,
    clears:scheduled.filter(e=>e.kind==="clear").length,archive:true,parity:true}));
  return ss58;
}

async function childkeyEvidence() {
  const observed:Buffer[]=[];
  for(const [ref,index,netuid,cooldown,clear,method] of [
    ["9727797-8",182,137,9734997,true,"set_children"],
    ["9728359-25",259,43,9735559,true,"proxy"],
    ["9731142-4",206,72,9731502,false,"force_batch"],
  ] as const) {
    const detail=await check("extrinsics/"+ref,"extrinsic",{ref},`
      ref extrinsic { block_number call_function success summary } chain_events_truncated
      chain_events { event_index pallet method args summary }`);
    assert.equal(detail.extrinsic.call_function,method);
    assert.equal(detail.chain_events_truncated,false);
    if(method==="set_children") assert.equal(detail.extrinsic.summary,"Requested a childkey clear on SN137.");
    const e=detail.chain_events.find((v:any)=>v.event_index===index);
    assert.equal(e.method,"SetChildrenScheduled");
    assert.equal(e.args[1][0],netuid);
    assert.equal(e.args[2],cooldown);
    assert.ok(e.summary.includes("Childkey "+(clear?"clear":"update")+" scheduled on SN"+netuid));
    assert.ok(e.summary.replaceAll(",","").includes(String(cooldown)));
    const hash=await rpc("chain_getBlockHash",[detail.extrinsic.block_number]);
    const parent=Buffer.from(e.args[0].slice(2),"hex");
    const raw=await rpc("state_getStorage",[childStorage(parent,netuid,true),hash]);
    const decoded=childVector(raw,true);
    assert.equal(decoded.cooldown,cooldown);
    assert.equal(decoded.children.length===0,clear);
    assert.deepEqual(decoded.children,e.args[3].map(([p,c]:any)=>[String(p),c]));
    observed.push(parent);
    console.log(JSON.stringify({ref,index,netuid,cooldown,clear,hash,scheduled:true}));
  }
  for(const [block,index,netuid,clear] of [[9697760,160,27,true],[9731555,183,72,false]] as const) {
    const filter={pallet:"SubtensorModule",method:"SetChildren",block,limit:100};
    const data=await check("chain-events?"+params(filter),"chain_events",filter,
      "count events { block_number event_index method args summary }","list_chain_events");
    const e=data.events.find((v:any)=>v.event_index===index);
    assert.equal(e.args[1][0],netuid);
    assert.equal(e.summary,"Childkeys "+(clear?"cleared":"updated")+" on SN"+netuid+".");
    const hash=await rpc("chain_getBlockHash",[block]);
    const parent=Buffer.from(e.args[0].slice(2),"hex");
    const raw=await rpc("state_getStorage",[childStorage(parent,netuid,false),hash]);
    const actual=raw===null?[]:childVector(raw,false).children;
    assert.equal(actual.length===0,clear);
    assert.deepEqual(actual,e.args[2].map(([p,c]:any)=>[String(p),c]));
    console.log(JSON.stringify({block,index,netuid,clear,hash,applied:true}));
  }
  const address=await verifyChildGraph(observed[0]);
  await verifyChildGraph(observed[1]);
  await verifyChildGraph(observed[2]);
  await surface("/accounts/"+address,"accounts._ss58-",[
    "Pending childkey changes","Cooldown ends at block","An empty pending entry counts"]);
}

async function surface(path: string, prefix: string, markers: string[]) {
  const document = new URL(path,"https://metagraph.sh");
  const source = async (url:URL,content:RegExp) => {
    assert.equal(url.origin,document.origin);
    const r=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(15000)});
    assert.equal(r.status,200);
    assert.match(r.headers.get("content-type")??"",content);
    const body=await r.text();
    assert.ok(body.length > 0 && body.length < 3000000);
    return body;
  };
  const page = await source(document,/text\/html/);
  if (prefix==="subnets._netuid-") assert.ok(page.includes('id="ownership"'));
  const scripts = [...new Set([...page.matchAll(/href="(\/assets\/[a-zA-Z0-9._-]+\.js)"/g)]
    .map(m=>m[1]).filter(x=>x.startsWith("/assets/"+prefix)))];
  assert.ok(scripts.length && scripts.length<=4);
  let body="";
  for (const asset of scripts) body+=await source(new URL(asset,document),/javascript/);
  for (const marker of markers) assert.ok(body.includes(marker),marker);
  console.log(JSON.stringify({path:path.startsWith("/accounts/")?"/accounts/{ss58}":path,scripts,markers}));
}

if (phase==="stake-layouts") {
  await stakeLayouts();
} else if (phase==="preview-cards") {
  const {createHash}=await import("node:crypto");
  const card=async(title:string)=>{
    const url=new URL("https://metagraph.sh/og");
    url.searchParams.set("title",title);
    const res=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(20000)});
    assert.equal(res.status,200);
    assert.equal(res.headers.get("content-type")?.split(";")[0],"image/png");
    const cache=res.headers.get("cache-control");
    const bytes=Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.length>=24 && bytes.length<5_000_000);
    assert.equal(bytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
    const digest=createHash("sha256").update(bytes).digest("hex");
    console.log(JSON.stringify({title,cache,digest,bytes:bytes.length,edge:res.headers.get("cf-cache-status")}));
    assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[1200,630]);
    assert.match(cache??"",/\bmax-age=86400\b/);
    return digest;
  };
  const a=await card("Subnet 7"), b=await card("Subnet 74");
  const [repeat,c]=await Promise.all([card("Subnet 7"),card("Subnet 109")]);
  assert.equal(repeat,a);
  assert.equal(new Set([a,b,c]).size,3);
  process.exitCode=0;
} else {
await prepareMcpProbe(endpoint);
if (["account-transition","summary-boundaries","summary-source","summary-recovery","migration-recovery","stake-recovery"].includes(phase)) {
  await accountTransition();
} else if (phase === "legacy-closes") {
  await legacyCloses();
} else if (phase === "genesis-recovery") {
  await genesisRecovery();
} else if (phase === "genesis-time") {
  await genesisTime();
} else if (phase === "candle-source") {
  await candleSource();
} else if (phase === "candle-coverage" || phase === "candle-pages") {
  await candleCoverage();
} else if (phase === "owner-projection") {
  await ownerProjection(7,9568319);
  await ownerProjection(74,5086205);
} else if (phase === "childkeys") {
  await childkeyEvidence();
} else if (phase === "decode-507") {
  await decodedUpgrade();
} else if (phase === "lending-terms") {
  await lendingTerms();
} else if (phase === "runtime-health") {
  await runtimeHealth();
} else if (phase === "price-pages") {
  await pricePages();
  await surface("/subnets/74/registrations","subnets._netuid_.registrations-",[
    "Registration price history","Older prices","Timed samples have no verified block"]);
} else if (phase === "lending") {
  await lending();
} else if (phase === "active-ids" || phase === "emission-507") {
  await activeIds();
  await surface("/chain","chain.index-",["No verified emission shares to display",
    "Rankings are withheld","Gate rank ","Cumulative share "]);
} else if (phase === "funding") {
  await funding();
} else if (phase === "new-subnet") {
  await newSubnet();
} else if (phase === "economics") {
  await economics();
} else if (phase === "ranks") {
  await ranks();
} else if (["balance-pages","balance-recovery","balance-progress","balance-receipts"].includes(phase)) {
  await balances();
} else if (phase === "cursor") {
  await cursors();
} else if (phase === "control") {
  await control(7);
  await control(74);
  for (const id of [7,74]) await surface("/subnets/"+id,"subnets._netuid-",[
    "Challenger below the threshold","Matured conviction","See recorded ownership changes","/conviction"]);
  await action(7,9635632,157,"StakeLocked",true);
  await action(74,9665407,216,"PerpetualLockUpdated",true);
  await action(74,9433907,199,"LockMoved",true);
} else if (phase === "links") {
  // Check every ID with an observed empty alpha pool. Retired
  // registrations need their own archive comparisons.
  for (const [netuid,expected] of [
    [109,[5598862,7257480,9535926]], [134,[9660010]], [138,[9714795]], [139,[9728335]],
  ] as const) {
    const t=await check("subnets/"+netuid+"/timeline","subnet_timeline",{netuid},
      "observed_block walked complete_from exact_from entry_count entries { kind block_number block_exact }");
    assert.deepEqual([t.walked,t.complete_from,t.exact_from,t.entry_count],[true,0,0,t.entries.length]);
    const registrations=t.entries.filter((e:any)=>e.kind==="registered");
    assert.ok(registrations.every((e:any)=>e.block_exact===true));
    const heights=registrations.map((e:any)=>e.block_number).sort((a:number,b:number)=>a-b);
    console.log(JSON.stringify({netuid,heights,retired:heights.length-1,exact_from:t.exact_from}));
    assert.deepEqual(heights,expected);
  }
  await changes(139,"registered",[9728335]);
  await changes(7,"registered",[1470064,2627691,9568319]);
  await changes(18,"owner_changed",[8724813]);
  await changes(72,"owner_changed",[8786915]);
  await changes(74,"owner_changed",[6704265]);
} else if (phase === "lock-recovery") {
  await action(74,9427464,146,"StakeLocked",true);
  await action(74,9433907,199,"LockMoved",true);
} else throw Error("unknown verification phase");

}
