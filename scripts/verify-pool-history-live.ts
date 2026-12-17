import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { blake2b } from "@noble/hashes/blake2.js";
import { accountIdFromSs58 } from "../src/finney-ss58.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { storageMapPrefix } from "../src/twox-storage-key.ts";
import { mcpRpc } from "./mcp-catalog.ts";
import { prepareMcpProbe } from "./mcp-probe-request.ts";

const api = "https://api.metagraph.sh";
const mcp = api + "/mcp";
const phase = process.argv[2];
const subjects = [
  {
    "netuid": 7,
    "hotkey": "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
    "epochs": [
      9698272,
      9701152,
      9703672,
      9712312
    ]
  },
  {
    "netuid": 18,
    "hotkey": "5DCSySUE9aubXTpnnwu5hxBUaMJM7G1L2c5yjuSNaTNwoWyG",
    "epochs": [
      9628413
    ]
  },
  {
    "netuid": 72,
    "hotkey": "5GEveqsFY36ZQDAQ9Gx21Q5q7s69TPyNcu2aNZvhkhTZyVXc",
    "epochs": [
      9701315,
      9703475,
      9717875
    ]
  }
];
// The all-zero AccountId has real observations on some subnets.
const zeroKey = encodeAccountId32(new Uint8Array(32))!;
const empty = encodeAccountId32(createHash("sha256").update("absent-pool-probe-v1").digest())!;
type Point = {
  block_number: number;
  epoch_block: number;
  captured_at: string;
  alpha: string | null;
  shares: string | null;
  alpha_per_share: number | null;
};
type Args = { netuid: number; hotkey: string; limit: number; before?: number; include_performance?: boolean };
const fields = `schema_version netuid hotkey limit observed_block oldest_block newest_block
  next_before epoch_count captured_at
  history { block_number epoch_block captured_at alpha shares alpha_per_share }`;
const metrics = `performance {
  registered_at_block
  samples { days_ago block_number epoch_block captured_at alpha shares generation
    spot_block spot_at rao_per_alpha eth_block usd_at usd_per_tao }
  windows { days samples_observed start_block end_block alpha_return alpha_price_return
    tao_return tao_usd_return usd_return excess_usd_return reasons
    daily_tao_risk { max_drawdown volatility downside_deviation } }
}`;

async function request(path: string, query?: string) {
  await delay(1650);
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = performance.now();
    const res = await fetch(api + "/api/v1/" + path, {
      signal: AbortSignal.timeout(20000),
      ...(query ? { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }) } : {}),
    });
    if (phase==="pool-inventory" && [500,502,504,530].includes(res.status)) {
      console.log(JSON.stringify({phase,status:res.status,attempt,retry_seconds:40}));
      await delay(40000);
      continue;
    }
    if (res.status === 429 || res.status === 503) {
      await delay(1000 * Math.min(Number(res.headers.get("retry-after")) || 30, 60));
      continue;
    }
    assert.ok(res.ok, path + " HTTP " + res.status);
    assert.equal(res.headers.get("x-metagraph-degraded"), null);
    const json = await res.json();
    assert.ok(!json.errors && json.data, JSON.stringify(json.errors ?? json.error));
    return { data: json.data, ms: Math.round(performance.now() - start) };
  }
  throw Error(path + " unavailable after bounded retries");
}

async function page(args: Args, compare = false) {
  const { netuid, hotkey, ...params } = args;
  const search = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const path = `subnets/${netuid}/alpha-pools/${hotkey}/history?${search}`;
  for (let attempt = 1; ; attempt++) {
    const { data, ms } = await request(path);
    assert.equal(data.netuid, netuid);
    assert.equal(data.hotkey, hotkey);
    assert.equal(data.limit, args.limit);
    assert.equal(data.epoch_count, data.history.length);
    assert.ok(data.epoch_count <= args.limit);
    const last = data.history.at(-1);
    assert.equal(data.next_before, last && last.block_number > data.oldest_block ? last.block_number : null);
    if (!compare) return data;
    const gqlArgs = Object.entries(args).map(([key, value]) => key + ": " + JSON.stringify(value)).join(", ");
    const gql = await request("graphql", `{ alpha_pool_history(${gqlArgs}) {
      ${fields}
    } }`);
    if (args.include_performance) {
      // Check both parts at the same observed block within the query budget.
      const analytics = await request("graphql", `{ alpha_pool_history(${gqlArgs}) {
        observed_block ${metrics}
      } }`);
      const extra = analytics.data.alpha_pool_history;
      assert.equal(extra.observed_block, gql.data.alpha_pool_history.observed_block);
      gql.data.alpha_pool_history.performance = extra.performance;
      gql.ms += analytics.ms;
    }
    await delay(1650);
    const start = performance.now();
    const reply = await mcpRpc(mcp, "mcp-conformance", "tools/call", {
      name: "invoke_read_tool",
      arguments: { name: "get_alpha_pool_history", arguments: args,
        context: "Check pool history pagination, raw amounts and finalized coverage" },
    });
    assert.ok(!reply.error && !reply.result?.isError);
    const elapsed = Math.round(performance.now() - start);
    const selected = (row: Record<string, unknown>) => {
      const { performance, ...history } = row;
      return args.include_performance ? row : history;
    };
    let mismatch: unknown;
    try {
      assert.deepEqual(gql.data.alpha_pool_history, selected(data));
      assert.deepEqual(selected(reply.result.structuredContent), selected(data));
    } catch (error) {
      mismatch = error;
    }
    if (!mismatch) {
      console.log(JSON.stringify({ netuid, before: args.before, count: data.epoch_count,
        next: data.next_before, rest_graphql_mcp_ms: [ms, gql.ms, elapsed] }));
      return data;
    }
    // A backfill can rewrite stored rows between the three reads. Re-read the
    // REST page to tell a moving store apart from a real surface disagreement.
    const again = await request(path);
    const moved = JSON.stringify(again.data) !== JSON.stringify(data);
    console.log(JSON.stringify({ netuid, before: args.before, attempt, store_under_write: moved,
      observed_block: [data.observed_block, gql.data.alpha_pool_history.observed_block,
        reply.result.structuredContent.observed_block] }));
    if (!moved || attempt >= 3) throw mismatch;
    await delay(5000);
  }
}

// Inspect the exact public storage at the observation hash. Never assume
// every subnet runs the same clock, or every observed block is an epoch.
async function rpc(method: string, params: unknown[]) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await delay((phase.startsWith("pool-clock")?1100:300)*attempt);
    const res = await fetch("https://archive.chain.opentensor.ai", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(18000),
    });
    if ([429, 502, 503, 504].includes(res.status)) {
      if (phase.startsWith("pool-clock") && attempt < 3) {
        const seconds=Math.min(90,Math.max(15,Number(res.headers.get("retry-after"))||30*attempt));
        console.log(JSON.stringify({method,status:res.status,attempt,retry_seconds:seconds}));
        await delay(seconds*1000);
      }
      continue;
    }
    assert.ok(res.ok, method + " HTTP " + res.status);
    const json = await res.json();
    if (json.error?.code === -32004 && json.error.data?.reason === "budget_exhausted" && attempt < 3) {
      console.log("Historical read budget exhausted. Waiting before retrying the same page.");
      await delay(65_000);
      continue;
    }
    assert.ok(!json.error, JSON.stringify(json.error));
    return json.result;
  }
  throw Error(method + " unavailable after retries");
}

async function verify(netuid: number, hotkey: string, point: Point) {
  const hash = await rpc("chain_getBlockHash", [point.block_number]);
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  const key = accountIdFromSs58(hotkey)!;
  const suffix = Buffer.alloc(2);
  suffix.writeUInt16LE(netuid);
  async function read(item: string, address = true) {
    const prefix = storageMapPrefix("SubtensorModule", item);
    const parts = address ? [prefix, blake2b(key, { dkLen: 16 }), key, suffix] : [prefix, suffix];
    const raw = await rpc("state_getStorage", ["0x" + Buffer.concat(parts).toString("hex"), hash]);
    return raw === null ? null : Buffer.from(raw.slice(2), "hex");
  }
  const clock = await read("LastMechansimStepBlock", false);
  assert.equal(Number(clock!.readBigUInt64LE()), point.epoch_block);
  const alpha = await read("TotalHotkeyAlpha");
  const shares = await read("TotalHotkeySharesV2");
  const value = alpha?.readBigUInt64LE() ?? 0n;
  const mantissa = shares ? shares.readBigUInt64LE() + (shares.readBigUInt64LE(8) << 64n) : 0n;
  const exponent = shares?.readBigInt64LE(16) ?? 0n;
  if (value === 0n && mantissa === 0n) {
    assert.equal(point.alpha, null);
    assert.equal(point.shares, null);
  } else {
    assert.equal(point.alpha, value.toString());
    const [whole, fraction = ""] = point.shares!.split(".");
    const power = BigInt(fraction.length) + exponent;
    assert.equal(BigInt(whole + fraction) * 10n ** (power < 0n ? -power : 0n),
      mantissa * 10n ** (power > 0n ? power : 0n));
  }
  console.log(JSON.stringify({ netuid, block: point.block_number, hash,
    epoch: point.epoch_block, amounts_match: true, pool_present: point.alpha !== null }));
}

// Traversal must reproduce the same ordered list at a second page size.
// Repeated requests use an exclusive block bound, even if the head moves.
async function walk(netuid: number, hotkey: string, before: number, limit: number, compare: boolean) {
  const rows: Point[] = [];
  let pages = 0;
  let oldest: number | null = null;
  while (true) {
    assert.ok(++pages <= 125, "page safety limit");
    const result = await page({ netuid, hotkey, before, limit }, compare && pages <= 2);
    oldest ??= result.oldest_block;
    assert.equal(result.oldest_block, oldest);
    for (const point of result.history) {
      assert.ok(point.block_number < before && point.epoch_block <= point.block_number);
      if (rows.length) assert.ok(rows.at(-1)!.epoch_block > point.epoch_block);
      if (point.alpha === null) assert.equal(point.shares, null);
      else {
        assert.match(point.alpha, /^\d+$/);
        assert.match(point.shares, /^\d+(\.\d+)?$/);
      }
      before = point.block_number;
      rows.push(point);
    }
    if (result.next_before === null) break;
    assert.equal(result.history.length, limit);
    assert.equal(result.next_before, before);
  }
  assert.ok(oldest && rows.at(-1)?.block_number === oldest);
  assert.equal(new Set(rows.map((p) => p.block_number)).size, rows.length);
  console.log(JSON.stringify({ netuid, pages, limit, oldest, count: rows.length, newest: rows[0]!.block_number,
    sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") }));
  return rows;
}

// A subnet can have run epochs without holding any positive hotkey pool.
// Both maps are keyed by hotkey first. Walk through an empty page at one
// finalized hash before treating a subnet suffix as absent.
async function poolSources(block:number,expectedRegistration:number,witnessOnly=false) {
  const live=phase==="pool-live-empty";
  const ids=witnessOnly||phase.endsWith("-census")?[109]:block===9732067||live?[7,74,109,134,138,139]:[7,74,109];
  const hash=await rpc("chain_getBlockHash",[block]);
  assert.match(hash,/^0x[0-9a-f]{64}$/);
  const finalized=await rpc("chain_getFinalizedHead",[]);
  assert.ok(Number((await rpc("chain_getHeader",[finalized])).number)>block);
  const stored=(await request("blocks/"+block)).data.block;
  assert.equal(stored.block_hash,hash);
  const prefix=(item:string)=>"0x"+Buffer.from(storageMapPrefix("SubtensorModule",item)).toString("hex");
  const read=async(keys:string[])=>{
    const [page]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const values=new Map<string,string|null>(page.changes);
    assert.equal(values.size,keys.length);
    assert.ok(keys.every(k=>values.has(k)));
    return values;
  };
  const fields=["NetworksAdded","NetworkRegisteredAt","LastMechansimStepBlock","SubnetAlphaOut"];
  const key=(item:string,id:number)=>prefix(item)+Buffer.from([id&255,id>>8]).toString("hex");
  const info=await read(ids.flatMap(i=>fields.map(k=>key(k,i))));
  const registered=info.get(key("NetworkRegisteredAt",109));
  assert.ok(registered);
  assert.equal(Number(Buffer.from(registered.slice(2),"hex").readBigUInt64LE()),expectedRegistration);
  if (phase==="pool-first-census" || phase==="pool-former-census") {
    const expected=block===7257479 ? 7257433 : 9535678;
    const step = async (n:number) => {
      const pin=await rpc("chain_getBlockHash",[n]);
      const asked=["NetworksAdded","NetworkRegisteredAt","LastMechansimStepBlock"].map(item=>key(item,109));
      const [response]=await rpc("state_queryStorageAt",[asked,pin]);
      assert.equal(response.block,pin);
      const values=new Map<string,string>(response.changes);
      assert.equal(values.get(asked[0]!),"0x01");
      const number=(k:string)=>Number(Buffer.from(values.get(k)!.slice(2),"hex").readBigUInt64LE());
      assert.equal(number(asked[1]!),expectedRegistration);
      return number(asked[2]!);
    };
    assert.equal(await step(block),expected);
    assert.equal(await step(expected),expected);
    const prev=await step(expected-1);
    assert.ok(prev>=expectedRegistration && prev<expected);
    console.log(JSON.stringify({block,hash,netuid:109,registered:expectedRegistration,epoch:expected,previous_epoch:prev}));
  }
  if (witnessOnly) {
    // One positive entry at a known active block proves an observation
    // should exist. An inconclusive sample can never establish absence.
    assert.equal(hash,"0xbec4a0514d395e9552e57ed4a8a6ff0d30324ce1fdcdf6520289489b5d9b04de");
    assert.equal(info.get(key("NetworksAdded",109)),"0x01");
    const clock=info.get(key("LastMechansimStepBlock",109));
    assert.ok(clock);
    const epoch=Number(Buffer.from(clock.slice(2),"hex").readBigUInt64LE());
    assert.ok(epoch>=expectedRegistration && epoch<=block);
    const base=prefix("TotalHotkeyAlpha");
    let after:string|null=null;
    for (let pages=1;pages<=12;pages++) {
      const keys:string[]=await rpc("state_getKeysPaged",[base,1000,after,hash]);
      assert.ok(keys.length>0 && keys.length<=1000);
      for (const k of keys) {
        assert.ok(k.startsWith(base) && k.length===base.length+100 && (!after || after<k));
        after=k;
      }
      const matches=keys.filter(k=>k.endsWith("6d00")).slice(0,8);
      if (!matches.length) continue;
      const values=await read(matches);
      for (const [k,v] of values) {
        assert.ok(v && /^0x[0-9a-f]{16}$/.test(v));
        if (!Buffer.from(v.slice(2),"hex").readBigUInt64LE()) continue;
        const address=Buffer.from(k.slice(-68,-4),"hex");
        assert.equal(k,base+Buffer.concat([blake2b(address,{dkLen:16}),address]).toString("hex")+"6d00");
        const data=await page({netuid:109,hotkey:encodeAccountId32(address)!,before:block+1,limit:1});
        console.log(JSON.stringify({block,hash,netuid:109,registered:expectedRegistration,epoch,
          pages,positive_alpha_witness:true,key_sha256:createHash("sha256").update(k).digest("hex"),
          earliest_held:data.oldest_block,latest_observation:data.history[0]?.block_number??null}));
        return;
      }
    }
    throw Error("No positive witness in sample. No absence conclusion.");
  }
  const { Metadata, TypeRegistry }=await import("@polkadot/types");
  const registry=new TypeRegistry();
  const metadata=new Metadata(registry,await rpc("state_getMetadata",[hash]));
  registry.setMetadata(metadata);
  const items=metadata.asLatest.pallets.find(p=>p.name.toString()==="SubtensorModule")!.storage.unwrap().items;
  const names=new Set(items.map(item=>item.name.toString()));
  const shares=names.has("TotalHotkeySharesV2")?"TotalHotkeySharesV2":"TotalHotkeyShares";
  assert.ok(names.has(shares) && names.has("TotalHotkeyAlpha"));
  const pools=new Map(ids.map(i=>[i,new Set<string>()]));
  const rawRows=new Map<string,string>();
  const counts=new Map<number,Record<string,number>>(ids.map(i=>[i,{}]));
  for (const item of ["TotalHotkeyAlpha",shares]) {
    const base=prefix(item);
    let after:string|null=null, pages=0, scanned=0;
    const selected=new Map<string,number>();
    for(;;) {
      assert.ok(++pages<=300,"bounded storage walk");
      const keys:string[]=await rpc("state_getKeysPaged",[base,1000,after,hash]);
      assert.ok(Array.isArray(keys) && keys.length<=1000);
      if (!keys.length) break;
      for (const k of keys) {
        assert.ok(k.startsWith(base) && k.length===base.length+100 && (!after || after<k));
        after=k;
        const netuid=Buffer.from(k.slice(-4),"hex").readUInt16LE();
        if (pools.has(netuid)) selected.set(k,netuid);
      }
      scanned+=keys.length;
      assert.ok(selected.size<=8192);
      if (pages%16===0) console.log(JSON.stringify({block,item,pages,scanned,selected:selected.size}));
    }
    // Preserve all explicit zero rows but request values only for matching keys,
    // grouped across pages at the same hash. Never infer absence on timeout.
    const wanted=[...selected.keys()];
    for(let i=0;i<wanted.length;i+=120) {
      const values=await read(wanted.slice(i,i+120));
      for(const [k,v] of values) {
        const netuid=selected.get(k)!;
        const address=Buffer.from(k.slice(-68,-4),"hex");
        assert.equal(k,base+Buffer.concat([blake2b(address,{dkLen:16}),address]).toString("hex")+k.slice(-4));
        assert.ok(v && /^0x[0-9a-f]+$/.test(v));
        if (netuid===109) rawRows.set(k, v);
        const raw=Buffer.from(v.slice(2),"hex");
        assert.equal(raw.length,item==="TotalHotkeyAlpha"?8:item==="TotalHotkeyShares"?16:24);
        const positive=raw.readBigUInt64LE()>0n || (raw.length>=16 && raw.readBigUInt64LE(8)>0n);
        const c=counts.get(netuid)!;
        c[item]=(c[item]??0)+1;
        if (positive) pools.get(netuid)!.add(address.toString("hex"));
      }
    }
    assert.ok(scanned>10000);
    console.log(JSON.stringify({block,hash,item,scanned,pages,exhausted:true}));
  }
  for(const netuid of ids) {
    const get=(item:string)=>{
      const value=info.get(key(item,netuid));
      return value ? Number(BigInt("0x"+Buffer.from(value.slice(2),"hex").reverse().toString("hex"))) : null;
    };
    const present=pools.get(netuid)!.size;
    if (phase.endsWith("-census")) {
      assert.ok(present>0);
      assert.ok(counts.get(109)!.TotalHotkeyAlpha>0 && counts.get(109)![shares]>0);
      const digest=createHash("sha256");
      for(const k of [...rawRows.keys()].sort()) {
        digest.update(Buffer.from(k.slice(2),"hex"));
        digest.update(Buffer.from(rawRows.get(k)!.slice(2),"hex"));
      }
      console.log(JSON.stringify({block,hash,netuid,shares,raw_rows:rawRows.size,raw_sha256:digest.digest("hex")}));
    }
    if(netuid===7 || netuid===74) assert.ok(present>0);
    const data=await page({netuid,hotkey:empty,before:block+1,limit:1},live);
    if(live && netuid===109){
      assert.equal(get("NetworksAdded"),1);
      assert.equal(get("SubnetAlphaOut"),0);
      assert.equal(present,0);
      assert.deepEqual(counts.get(netuid),{});
      const step=get("LastMechansimStepBlock");
      assert.ok(step && step>=expectedRegistration && step<=block);
      assert.equal(data.epoch_count,1);
      const p=data.history[0];
      assert.equal(p.block_number,block);
      assert.equal(p.epoch_block,step);
      assert.deepEqual([p.alpha,p.shares,p.alpha_per_share],[null,null,null]);
    }
    console.log(JSON.stringify({netuid,block,hash,active:get("NetworksAdded"),registered:get("NetworkRegisteredAt"),
      epoch:get("LastMechansimStepBlock"),positive_supply:get("SubnetAlphaOut")===null?null:get("SubnetAlphaOut")!>0,
      keys:counts.get(netuid),positive_pools:present,earliest_held:data.oldest_block,
      latest_observation:data.history[0]?.block_number??null,latest_epoch:data.history[0]?.epoch_block??null}));
  }
}

async function retiredPool(block:number, registered:number, epoch:number) {
  const netuid=109;
  const hash=await rpc("chain_getBlockHash",[block]);
  assert.equal((await request("blocks/"+block)).data.block.block_hash,hash);
  const base=(name:string)=>"0x"+Buffer.from(storageMapPrefix("SubtensorModule",name)).toString("hex");
  const suffix="6d00";
  const values=async(keys:string[])=>{
    const [page]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const map=new Map<string,string|null>(page.changes);
    assert.ok(map.size===keys.length && keys.every(k=>map.has(k)));
    return keys.map(k=>map.get(k));
  };
  const [active,start,step]=await values(["NetworksAdded","NetworkRegisteredAt","LastMechansimStepBlock"]
    .map(name=>base(name)+suffix));
  const uint=(raw:string)=>Buffer.from(raw.slice(2),"hex").readBigUInt64LE();
  assert.equal(active,"0x01");
  assert.equal(uint(start!),BigInt(registered));
  assert.equal(uint(step!),BigInt(epoch));
  const alpha=base("TotalHotkeyAlpha");
  let after:string|null=null;
  for(let i=0;i<50;i++) {
    const keys:string[]=await rpc("state_getKeysPaged",[alpha,1000,after,hash]);
    assert.ok(keys.length && keys.length<=1000);
    for(const k of keys) {
      assert.ok(k.startsWith(alpha) && k.length===alpha.length+100 && (!after || after<k));
      after=k;
    }
    const selected=keys.filter(k=>k.endsWith(suffix));
    if(!selected.length) continue;
    const amounts=await values(selected);
    for(const [j,key] of selected.entries()) {
      const amount=uint(amounts[j]!);
      if(!amount) continue;
      const id=Buffer.from(key.slice(-68,-4),"hex");
      const tail=Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex")+suffix;
      assert.equal(alpha+tail,key);
      const hotkey=encodeAccountId32(id)!;
      const rows=await page({netuid,hotkey,before:block+1,limit:1},true);
      const point=rows.history[0];
      assert.deepEqual([point.block_number,point.epoch_block,point.alpha],[block,epoch,amount.toString()]);
      const { Metadata, TypeRegistry }=await import("@polkadot/types");
      const registry=new TypeRegistry();
      const metadata=new Metadata(registry,await rpc("state_getMetadata",[hash]));
      registry.setMetadata(metadata);
      const items=metadata.asLatest.pallets.find(p=>p.name.toString()==="SubtensorModule")!.storage.unwrap().items;
      const v2=items.some(item=>item.name.toString()==="TotalHotkeySharesV2");
      const [shares]=await values([base(v2?"TotalHotkeySharesV2":"TotalHotkeyShares")+tail]);
      const raw=shares ? Buffer.from(shares.slice(2),"hex") : Buffer.alloc(v2?24:16);
      assert.equal(raw.length,v2?24:16);
      const bits=raw.readBigUInt64LE()+(raw.readBigUInt64LE(8)<<64n);
      const [whole,fraction=""]=point.shares.split(".");
      const scale=10n**BigInt(fraction.length);
      const coefficient=BigInt(whole+fraction);
      if(v2) {
        const exp=raw.readBigInt64LE(16);
        assert.ok(exp>=-1024n && exp<=1024n);
        assert.equal(coefficient*10n**(exp<0n?-exp:0n),bits*scale*10n**(exp>0n?exp:0n));
      } else assert.equal(coefficient*(1n<<64n),bits*scale);
      const current=await page({netuid,hotkey,before:9733660,limit:1},true);
      const emptyPoint=current.history[0];
      assert.deepEqual([emptyPoint.block_number,emptyPoint.epoch_block,emptyPoint.alpha,
        emptyPoint.shares,emptyPoint.alpha_per_share],[9733659,9733457,null,null,null]);
      console.log(JSON.stringify({netuid,registered,epoch,block,hash,v2,positive_match:true,
        later_empty:emptyPoint.block_number,key_sha256:createHash("sha256").update(key).digest("hex")}));
      return;
    }
  }
  throw Error("No positive pool witness in bounded search");
}

async function currentPools() {
  const args={netuid:109};
  const {data}=await request("subnets/109/alpha-pools");
  assert.ok(data.observed_block>=9733659 && data.epoch_block>=9733457);
  assert.deepEqual([data.pool_count,data.subnet_alpha,data.pools],[0,"0",[]]);
  const gql=await request("graphql",`{subnet_alpha_pools(netuid:109) {
    schema_version netuid observed_block epoch_block captured_at pool_count subnet_alpha
    pools { hotkey alpha shares alpha_per_share share_of_subnet holder_count }
  }}`);
  assert.deepEqual(gql.data.subnet_alpha_pools,data);
  await delay(1650);
  const reply=await mcpRpc(mcp,"mcp-conformance","tools/call",{
    name:"invoke_read_tool",arguments:{name:"get_subnet_alpha_pools",arguments:args,
    context:"Verify current stake remains scoped to the latest registration after historical recovery"}
  });
  assert.ok(!reply.error && !reply.result?.isError);
  assert.deepEqual(reply.result.structuredContent,data);
  console.log(JSON.stringify({netuid:109,observed:data.observed_block,epoch:data.epoch_block,pool_count:data.pool_count}));
  const route=await fetch("https://metagraph.sh/subnets/109",{redirect:"error",signal:AbortSignal.timeout(15000)});
  assert.equal(route.status,200);
  const html=await route.text();
  assert.ok(html.includes('id="alpha-pools"'));
  const scripts=[...new Set([...html.matchAll(/href="(\/assets\/subnets\._netuid-[a-zA-Z0-9._-]+\.js)"/g)].map(m=>m[1]))];
  assert.ok(scripts.length>0 && scripts.length<=4);
  let body="";
  for(const path of scripts) {
    const file=await fetch("https://metagraph.sh"+path,{redirect:"error",signal:AbortSignal.timeout(15000)});
    assert.equal(file.status,200);
    body+=await file.text();
  }
  for(const marker of ["Look up history by hotkey","Older epochs","No pool at this epoch","Gaps may exist"]) {
    assert.ok(body.includes(marker),marker);
  }
  console.log(JSON.stringify({scripts,history_lookup:true}));
}

async function newPoolActivation() {
  const netuid=139, registered=9728335, emission=9737244;
  const before=9736965, observed=9737329;
  const finalized=await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])]);
  assert.ok(Number(finalized.number)>observed);
  const detail=(await request("subnets/"+netuid)).data.economics;
  assert.deepEqual([detail.registered_at_block,detail.first_emission_block],[registered,emission]);
  const suffix=Buffer.alloc(2);
  suffix.writeUInt16LE(netuid);
  for (const [height,epoch] of [[before,9736837],[observed,9737197]] as const) {
    const hash=await rpc("chain_getBlockHash",[height]);
    assert.equal((await request("blocks/"+height)).data.block.block_hash,hash);
    const keys=["NetworkRegisteredAt","LastMechansimStepBlock","FirstEmissionBlockNumber","SubnetAlphaOut"]
      .map(name=>"0x"+Buffer.concat([storageMapPrefix("SubtensorModule",name),suffix]).toString("hex"));
    const [frame]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(frame.block,hash);
    const values=new Map<string,string|null>(frame.changes);
    assert.ok(keys.every(k=>values.has(k)));
    const number=(i:number)=>{
      const raw=values.get(keys[i]!);
      if(raw===null)return null;
      assert.match(raw!,/^0x[0-9a-f]{16}$/);
      return Buffer.from(raw!.slice(2),"hex").readBigUInt64LE();
    };
    assert.equal(number(0),BigInt(registered));
    assert.equal(number(1),BigInt(epoch));
    if(height===observed){
      assert.equal(number(2),BigInt(emission));
      assert.ok(number(3)!>0n);
    }else assert.equal(number(3)??0n,0n);
    console.log(JSON.stringify({netuid,registered,height,hash,epoch,emission,after:height>=emission}));
  }
  // These five keys were published together at the first positive live
  // snapshot. Check the observed state, even when its epoch marker is older.
  const hotkeys=[
    "5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u",
    "5EFjXPm6kJxUx5JB8jdsPGwk6EKP8gyBouMSFTyXrXtj7TrD",
    "5DM7CPqPKtMSADhFKYsstsCS4Tm4Kd6PMXoh6DdqY4MtxmtX",
    "5CszMVts9ueMUSKdAwLFSLT7u4oyxN7fUBpo8Z3ETw1ggMUV",
    "5CAQAgXxoU3NPo1YG5VQKz4Ackh7goNx3TvPD9A6LoqA7FmJ",
  ];
  for (const hotkey of hotkeys) {
    const rows=await page({netuid,hotkey,before:observed+1,limit:2},true);
    const [now,prior]=rows.history;
    assert.deepEqual([now.block_number,now.epoch_block,prior.block_number,prior.epoch_block],
      [observed,9737197,before,9736837]);
    assert.ok(BigInt(now.alpha)>0n && now.shares!==null);
    assert.deepEqual([prior.alpha,prior.shares,prior.alpha_per_share],[null,null,null]);
    await verify(netuid,hotkey,prior);
    await verify(netuid,hotkey,now);
  }
  console.log(JSON.stringify({netuid,observed,before,verified_transitions:hotkeys.length}));
}

if (phase === "pool-activation") {
  await prepareMcpProbe(mcp);
  await newPoolActivation();
} else if (phase === "pool-retired") {
  await prepareMcpProbe(mcp);
  await currentPools();
  await retiredPool(7257479,5598862,7257433);
  await retiredPool(9535897,7257480,9535678);
} else if (phase === "pool-live-empty") {
  await prepareMcpProbe(mcp);
  const current=await page({netuid:109,hotkey:empty,limit:1});
  const point=current.history[0];
  assert.ok(point && point.block_number>9733502,"no new SN109 epoch has been stored");
  assert.equal(current.newest_block,point.block_number);
  await poolSources(point.block_number,9535926);
} else if (phase === "pool-sources") {
  await poolSources(9732067,9535926);
} else if (phase === "pool-first-census") {
  await poolSources(7257479,5598862);
} else if (phase === "pool-former" || phase === "pool-former-census") {
  // Give each registration its own bounded archive walk and receipt.
  await poolSources(9535897,7257480);
} else if (phase === "pool-first") {
  await poolSources(7257479,5598862,true);
} else if (phase === "pool-inventory") {
  // The census includes all IDs 0..139 as of this finalized block, even
  // if a slot has since retired. Hold the upper bound across every page.
  const through = 9734846;
  const block = (await request("blocks/"+through)).data.block;
  assert.equal(block.block_hash,await rpc("chain_getBlockHash",[through]));
  const finalized = await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])]);
  assert.ok(Number(finalized.number)>=through);
  let observations=0, multiplePages=0;
  for (let netuid=0;netuid<=139;netuid++) {
    const rows = await walk(netuid,empty,through+1,240,false);
    const steps: Record<string, number> = {};
    for (let i=1;i<rows.length;i++) {
      const delta=rows[i-1]!.epoch_block-rows[i]!.epoch_block;
      steps[delta]=(steps[delta]??0)+1;
    }
    observations+=rows.length;
    if (rows.length>240) multiplePages++;
    console.log(JSON.stringify({netuid,through,oldest_epoch:rows.at(-1)!.epoch_block,
      newest_epoch:rows[0]!.epoch_block,observations:rows.length,steps,exhausted:true}));
  }
  assert.ok(multiplePages>0);
  console.log(JSON.stringify({inventoried_subnets:140,through,hash:block.block_hash,observations,multiplePages}));
} else if (["pool-clock","pool-clock-recovery","pool-clock-census"].includes(phase)) {
  await prepareMcpProbe(mcp);
  const census = phase === "pool-clock-census";
  const netuid=1;
  const hotkey="5HbNZ77cXQXbUjXG3YLVBGk6N4WbtKtGQYAWLXd2aWa8fqGe";
  const id=accountIdFromSs58(hotkey)!;
  // Follow the stored clock backwards in a bounded finalized interval.
  // Never infer an epoch by subtracting an assumed tempo.
  const key=(name:string,pool=false)=>"0x"+Buffer.concat([
    storageMapPrefix("SubtensorModule",name),
    ...(pool?[blake2b(id,{dkLen:16}),id]:[]),Buffer.from([1,0])
  ]).toString("hex");
  const keys=[key("NetworkRegisteredAt"),key("LastMechansimStepBlock"),key("TotalHotkeyAlpha",true)];
  let registration: number|undefined;
  const readClock=async(n:number)=>{
    const hash=await rpc("chain_getBlockHash",[n]);
    const [page]=await rpc("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const values=new Map<string,string>(page.changes);
    const u64=(k:string)=>{
      const v=values.get(k)!;
      assert.match(v,/^0x[0-9a-f]{16}$/);
      return Buffer.from(v.slice(2),"hex").readBigUInt64LE();
    };
    const start=Number(u64(keys[0]!));
    registration??=start;
    assert.equal(start,registration);
    assert.ok(u64(keys[2]!)>0n);
    const epoch=Number(u64(keys[1]!));
    assert.ok(start>0 && start<=epoch && epoch<=n);
    return {epoch,hash};
  };
  // Subdivide long clock walks at the last proven epoch. Never infer
  // coverage from a partially completed job or consume its range twice.
  const start = process.env.POOL_START || "9724500";
  assert.match(start,census ? /^[1-9][0-9]{6,7}:[1-9][0-9]{6,7}$/ : /^[1-9][0-9]{6,7}$/);
  const [first,last]=start.split(":");
  const low=Number(first),top=census ? Number(last) : low+2999;
  assert.ok(top>=low && top-low<7200,"use a bounded inclusive interval");
  // SN1's first observed block was 9,620,100. Its actual epoch began at
  // 9,620,049. Keep the lower bound in epoch units throughout the walk.
  assert.ok(low>=9620049,"choose a range inside the stored observations");
  const finalized=await rpc("chain_getHeader",[await rpc("chain_getFinalizedHead",[])]);
  assert.ok(Number(finalized.number)>top);
  const history: Point[]=[];
  let before=top+(census?901:301);
  for(let pages=0; ; pages++){
    assert.ok(pages<(census?5:1),"pool page bound reached");
    const data=await page({netuid,hotkey,before,limit:64},true);
    for (const point of data.history) {
      assert.ok(point.block_number<before && point.epoch_block<=point.block_number);
      if(history.length)assert.ok(history.at(-1)!.epoch_block>point.epoch_block);
      before=point.block_number;
      history.push(point);
    }
    if(history.at(-1)!.epoch_block<low)break;
    if(data.next_before===null){
      assert.equal(history.at(-1)!.epoch_block,9620049);
      assert.equal(history.at(-1)!.block_number,9620100);
      break;
    }
    assert.equal(data.next_before,before);
  }
  if(census)assert.ok(history[0]!.epoch_block>top,"need a newer epoch to bracket the census");
  else assert.ok(history[0]!.epoch_block>=top-300);
  const held=new Map<number,Point>(history.map((p:Point)=>[p.epoch_block,p]));
  assert.equal(held.size,history.length);
  const missing:number[]=[];
  let cursor=top,count=0;
  while (cursor>=low) {
    assert.ok(count<(census?96:48));
    const {epoch,hash}=await readClock(cursor);
    if(epoch<low)break;
    // The census walks the finalized clock backwards from each prior
    // boundary. Recovery additionally checks every epoch hash and amount.
    const at=census ? undefined : await readClock(epoch);
    if(at)assert.equal(at.epoch,epoch);
    const point=held.get(epoch);
    if (point) {
      assert.ok(point.alpha && point.shares);
      if (!census) await verify(netuid,hotkey,point);
    } else missing.push(epoch);
    console.log(JSON.stringify({netuid,registration,epoch,epoch_hash:at?.hash,through:cursor,hash,
      held:point?.block_number??null,positive:true}));
    count++;
    cursor=epoch-1;
  }
  assert.ok(count>0);
  assert.equal(history.filter((p:Point)=>p.epoch_block>=low && p.epoch_block<=top).length,count-missing.length);
  console.log(JSON.stringify({netuid,low,top,registration,count,missing}));
  if(phase==="pool-clock-recovery")assert.deepEqual(missing,[]);
} else if (phase === "short-epochs") {
  await prepareMcpProbe(mcp);
  const netuid = 1;
  const hotkey = "5HbNZ77cXQXbUjXG3YLVBGk6N4WbtKtGQYAWLXd2aWa8fqGe";
  const data = await page({ netuid, hotkey, before:9729053, limit:32 }, true);
  const rows = data.history.filter((point: Point) =>
    point.epoch_block >= 9727568 && point.epoch_block <= 9728954);
  // Compare each expected close with its actual on-chain epoch clock and
  // nonempty pool at the recorded block. The spacing alone is not evidence.
  assert.equal(rows.length,15);
  for (const [i,point] of rows.entries()) {
    assert.equal(point.epoch_block,9728954-99*i);
    assert.ok(point.alpha && point.shares);
    await verify(netuid,hotkey,point);
  }
  console.log(JSON.stringify({ netuid, consecutive_verified_epochs:rows.length }));
} else {
  assert.ok(["pool-pages", "pool-recovery", "pool-performance"].includes(phase));
  await prepareMcpProbe(mcp);
  for (const { netuid, hotkey, epochs } of subjects) {
    const first = await page({ netuid, hotkey, limit: 1 }, true);
    assert.ok(first.newest_block <= first.observed_block);
    assert.equal(first.history[0].block_number, first.newest_block);
    const before = first.newest_block + 1;
    if (phase === "pool-performance") {
      const result = await page({ netuid, hotkey, before, limit: 1, include_performance: true }, true);
      const { samples, windows } = result.performance;
      const end = samples[0];
      assert.equal(end.block_number, first.newest_block);
      assert.equal(end.days_ago, 0);
      assert.equal(end.alpha, first.history[0].alpha);
      assert.equal(end.shares, first.history[0].shares);
      const week = windows.find((w: { days: number }) => w.days === 7);
      const start = samples.find((s: { days_ago: number }) => s.days_ago === 7);
      assert.ok(start && end && week.alpha_return !== null && week.tao_return !== null);
      assert.equal(start.generation, end.generation);
      assert.ok(start.generation !== null);
      for (const sample of [start, end]) {
        await verify(netuid, hotkey, sample);
        assert.ok(sample.spot_block <= sample.block_number);
        assert.ok(Date.parse(sample.spot_at) <= Date.parse(sample.captured_at));
        if (sample.usd_at) assert.ok(Date.parse(sample.usd_at) <= Date.parse(sample.captured_at));
      }
      const growth = (Number(end.alpha) / Number(end.shares)) / (Number(start.alpha) / Number(start.shares));
      assert.ok(Math.abs(growth - 1 - week.alpha_return) < 1e-12);
      const tao = growth * Number(end.rao_per_alpha) / Number(start.rao_per_alpha);
      assert.ok(Math.abs(tao - 1 - week.tao_return) < 1e-12);
      if (end.usd_per_tao && start.usd_per_tao) {
        const usd = tao * Number(end.usd_per_tao) / Number(start.usd_per_tao);
        assert.ok(week.usd_return !== null && Math.abs(usd - 1 - week.usd_return) < 1e-12);
      } else assert.equal(week.usd_return, null);
      console.log(JSON.stringify({ netuid, windows }));
      continue;
    }
    const records = await walk(netuid, hotkey, before, 113, true);
    const repeated = await walk(netuid, hotkey, before, 240, false);
    assert.deepEqual(records, repeated);
    const oldest = records.at(-1)!;
    const final = await page({ netuid, hotkey, before: oldest.block_number + 1, limit: 1 }, true);
    assert.deepEqual(final.history, [oldest]);
    const exhausted = await page({ netuid, hotkey, before: oldest.block_number, limit: 1 }, true);
    assert.equal(exhausted.epoch_count, 0);
    const absent = await page({ netuid, hotkey: empty, before, limit: 1 }, true);
    assert.equal(absent.history[0].alpha, null);
    assert.equal(absent.history[0].shares, null);
    await verify(netuid, empty, absent.history[0]);
    if (netuid === 18) {
      const observed = await page({ netuid, hotkey: zeroKey, before: 9725807, limit: 1 }, true);
      assert.equal(observed.history[0].block_number, 9725806);
      assert.equal(observed.history[0].alpha, "294212376907");
      await verify(netuid, zeroKey, observed.history[0]);
    }
    await verify(netuid, hotkey, records[0]!);
    await verify(netuid, hotkey, oldest);
    for (const epoch of epochs) {
      const recovered = records.find((p) => p.epoch_block === epoch);
      console.log(JSON.stringify({ netuid, epoch, observed_at: recovered?.block_number ?? null }));
      if (phase === "pool-recovery") {
        assert.ok(recovered, "missing expected epoch " + epoch);
        await verify(netuid, hotkey, recovered);
      }
    }
  }
  if (phase === "pool-recovery") {
    const netuid = 74;
    const hotkey = "5GTWwu3NCbYmVFzwfrXa1sx8y4UNLR3padWfVZwjNnDmySXP";
    const data = await page({ netuid, hotkey, before: 9704100, limit: 15 }, true);
    for (const epoch of [9701313,9703473]) {
      const row = data.history.find((p: Point) => p.epoch_block === epoch);
      assert.ok(row && row.alpha && row.shares, "missing SN74 pool at " + epoch);
      await verify(netuid, hotkey, row);
    }
  }
}
