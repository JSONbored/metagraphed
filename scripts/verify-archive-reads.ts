import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { storageMapPrefix } from "../src/twox-storage-key.ts";
import { blake2b } from "@noble/hashes/blake2.js";
import { accountIdFromSs58 } from "../src/finney-ss58.ts";

const url = "https://archive.chain.opentensor.ai";
const prefix = (pallet: string, item: string) =>
  "0x" + Buffer.from(storageMapPrefix(pallet, item)).toString("hex");

async function get(method: string, params: unknown[]) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await wait(450 * 3 ** attempt);
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(20000),
    });
    if ([429, 502, 503, 504].includes(response.status)) continue;
    assert.equal(response.status, 200);
    const reply = await response.json();
    if(reply.error?.code===-32004 && attempt<3) {
      console.log(JSON.stringify({method,attempt,archive_throttle:true}));
      await wait(30000);
      continue;
    }
    assert.equal(reply.error, undefined);
    assert.ok(Object.hasOwn(reply, "result"));
    if (method !== "state_getStorage") assert.notEqual(reply.result, null);
    return reply.result;
  }
  throw Error("No archive answer for " + method);
}

async function rankSamples() {
  const sub = (name:string) => prefix("SubtensorModule",name);
  const added=sub("NetworksAdded");
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  for(const block of [9385700,9623200,9724027,9155387,8466102,6800000,5300000,4922000]) {
    const hash=await get("chain_getBlockHash",[block]);
    const v=await get("state_getRuntimeVersion",[hash]);
    const fields=["SubnetMovingPrice","NetworkRegisteredAt","SubnetMechanism"];
    const read=async(keys:string[])=>{
      const [r]=await get("state_queryStorageAt",[keys,hash]);
      assert.equal(r.block,hash);
      const m=new Map<string,string|null>(r.changes);
      assert.equal(m.size,keys.length);
      assert.ok(keys.every(k=>m.has(k)));
      return m;
    };
    const number=(hex:string|null|undefined)=>{
      if(!hex) return null;
      return Number(BigInt("0x"+Buffer.from(hex.slice(2),"hex").reverse().toString("hex")));
    };
    const time=prefix("Timestamp","Now");
    const keys=await get("state_getKeysPaged",[added,256,null,hash]);
    assert.ok(keys.length<256);
    const flags=await read([...keys,sub("TotalNetworks"),sub("NetworkImmunityPeriod"),time]);
    const ids=keys.filter((k:string)=>flags.get(k)==="0x01").map((k:string)=>k.slice(added.length));
    const total=number(flags.get(sub("TotalNetworks")));
    const immunity=number(flags.get(sub("NetworkImmunityPeriod")));
    const date=new Date(number(flags.get(time))!).toISOString();
    const rows:any={};
    for(const field of fields){
      const indices=ids.filter((id:string)=>id!=="0000").map((id:string)=>sub(field)+id);
      if(!indices.length) continue;
      const records=await read(indices);
      const values=Array.from(records.values());
      rows[field]={absent:values.filter(x=>x===null).length,widths:[...new Set(values.filter(Boolean).map(x=>(x!.length-2)/2))],
        sn74:records.get(sub(field)+"4a00")};
    }
    const reg=new TypeRegistry();
    const meta=new Metadata(reg,await get("state_getMetadata",[hash]));
    reg.setMetadata(meta);
    const submodule=meta.asLatest.pallets.find(p=>p.name.toString()==="SubtensorModule")!;
    const defaults=Object.fromEntries(submodule.storage.unwrap().items.filter(item=>
      [...fields,"NetworkImmunityPeriod","TotalNetworks","NetworksAdded"].includes(item.name.toString()))
      .map(item=>[item.name.toString(),[item.modifier.toString(),item.fallback.toHex(),
        item.type.isMap?item.type.asMap.hashers.map(String):"plain"]]));
    const res=await fetch("https://api.metagraph.sh/api/v1/blocks/"+block,{signal:AbortSignal.timeout(20000)});
    const b=res.ok?(await res.json()).data.block:null;
    console.log(JSON.stringify({block,hash,spec:v.specVersion,date,ids:ids.length,root:ids.includes("0000"),total,immunity,rows,defaults,
      core_status:res.status,core_matches:b?.block_hash===hash && b?.observed_at===date}));
  }
}

async function closes() {
  const head = await get("chain_getFinalizedHead", []);
  const finalized = Number((await get("chain_getHeader", [head])).number);
  // A signer can be unfunded after the extrinsic. Check the post-state
  // independently at each first close before using it as a balance witness.
  for (const [height,expectedHash,ss58] of [
    [8243011,"0xd69e0361ba4cec2d1bb12e61ad0eb85dda287954e731f90c8376f565c508eaa3","5D5dh62LVrVDWKVkLVg5DpHnnkkwDHUSVP8pPvEt68fTWeJS"],
    [8013179,"0x1fe980e68966e8a79c7aa356edc349ff132d1d6ff3ad4ba281d483b5bf1a4781","5ELawaebd8udManREFQMdyUqnst7sR8DFtTQHrEMKcr6cHeG"],
  ] as const) {
    assert.ok(height<finalized);
    const account=accountIdFromSs58(ss58)!;
    const key=prefix("System","Account")+Buffer.concat([blake2b(account,{dkLen:16}),account]).toString("hex");
    const hash=await get("chain_getBlockHash",[height]);
    assert.equal(hash,expectedHash);
    const value=await get("state_getStorage",[key,hash]);
    if(value!==null) assert.match(value,/^0x[0-9a-f]{112}$/);
    const funded=value!==null && [16,24,32].some(i=>Buffer.from(value.slice(2),"hex").readBigUInt64LE(i)>0n);
    console.log(JSON.stringify({height,hash,funded}));
  }
  const timestamps = new Map<number, {hash: string; ms: number}>();
  async function timestamp(block: number) {
    assert.ok(block >= 7750000 && block <= 8005980 && block <= finalized);
    const cached = timestamps.get(block);
    if (cached) return cached;
    const hash = await get("chain_getBlockHash", [block]);
    assert.match(hash, /^0x[0-9a-f]{64}$/);
    const value = await get("state_getStorage", [prefix("Timestamp","Now"), hash]);
    assert.match(value, /^0x[0-9a-f]{16}$/);
    const ms = Number(Buffer.from(value.slice(2), "hex").readBigUInt64LE());
    assert.ok(Number.isSafeInteger(ms));
    timestamps.set(block, {hash, ms});
    return {hash, ms};
  }
  const plan: number[] = [];
  let guess = 8005979;
  for (let day = 0; day < 33; day++) {
    const midnight = Date.UTC(2026, 3, 21) - (day + 1) * 86400000;
    let lo = guess - 1500, hi = Math.min(guess + 1500, 8005980);
    let found = false;
    for (let i = 0; i < 16; i++) {
      const current = await timestamp(guess);
      if (current.ms >= midnight) {
        hi = guess;
      } else {
        const next = await timestamp(guess + 1);
        if (next.ms >= midnight) {
          assert.ok(current.ms >= midnight - 86400000 && next.ms < midnight + 86400000);
          assert.ok(!day ? guess === 8005979 : guess < plan[0]!);
          if (!day) assert.equal(current.hash,"0x3a7f4c2c2ee039d2976b2ddc60b0bc5c3fdaff3907c280433487cf74a0af222b");
          console.log(JSON.stringify({block: guess, hash: current.hash,
            close: new Date(current.ms).toISOString(), next: new Date(next.ms).toISOString(), next_hash: next.hash}));
          plan.unshift(guess);
          guess -= 7200;
          found = true;
          break;
        }
        lo = guess + 1;
      }
      assert.ok(lo < hi);
      const estimate = guess + Math.floor((midnight - current.ms - 1) / 12000);
      guess = estimate >= lo && estimate < hi && i < 4 ? estimate : Math.floor((lo + hi) / 2);
    }
    assert.ok(found, "no consecutive blocks proved for " + new Date(midnight).toISOString());
  }
  assert.equal(new Set(plan).size,33);
  console.log(JSON.stringify({finalized, closes: plan, first_live: []}));
}

async function emission(height?: number) {
  const {checkEmissionDrift} = await import(pathToFileURL(join(process.argv[3]!, "src/emission-drift-check.ts")).href);
  const hash = height ? await get("chain_getBlockHash", [height]) : await get("chain_getFinalizedHead", []);
  const header = await get("chain_getHeader", [hash]);
  const parent = header.parentHash;
  const runtime = await get("state_getRuntimeVersion",[parent]);
  const number = Number(header.number);
  assert.deepEqual([runtime.specName,runtime.specVersion,runtime.transactionVersion],
    ["node-subtensor",number >= 9730748 ? 507 : number >= 9729426 ? 506 : 502,3]);
  if (height) assert.equal(number,height);
  const active = new Set<string>();
  const maps = new Map<string, string>();
  const added = prefix("SubtensorModule", "NetworksAdded");
  const childMaps = new Set(["SubnetTaoInEmission", "SubnetExcessTao"].map(item => prefix("SubtensorModule",item)));
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input),url);
    const {method, params, id} = JSON.parse(String(init?.body));
    // Fix the sample to an already finalized block, retaining all original storage reads.
    const result = method === "chain_getBlockHash" && !params.length ? hash : await get(method, params);
    if (method === "state_queryStorageAt") {
      const [keys, pin] = params;
      assert.equal(result.length,1);
      assert.equal(result[0].block,pin);
      assert.equal(result[0].changes.length,keys.length);
      const name = keys[0].slice(0,-4);
      if (name === added) {
        assert.equal(pin,parent);
        for (const [k,v] of result[0].changes) if (v === "0x01") active.add(k.slice(-4));
      } else {
        assert.ok(!maps.has(name));
        maps.set(name,pin);
        assert.equal(keys.length,active.size);
        assert.deepEqual(new Set(keys.map((k:string) => k.slice(-4))),active);
        assert.ok(keys.every((k:string) => k.slice(0,-4)===name));
        assert.equal(pin,childMaps.has(name) ? hash : parent);
      }
    }
    return Response.json({jsonrpc:"2.0",id,result});
  };
  const {summary,reasons} = await checkEmissionDrift({rpcUrl:url,fetchImpl});
  console.log(JSON.stringify({hash,parent,executed_by:runtime.specVersion,active:active.size,child:[...maps.values()].filter(h=>h===hash).length,maps:maps.size,summary,reasons}));
  assert.equal(summary.block_number,Number(header.number));
  assert.equal(summary.rank,48);
  if (number%360===0) assert.ok(Math.abs(summary.theta-summary.theta_recomputed) < 1e-8);
  if (!height) {
    const requested = ["IsShortingEnabled","IsLongingEnabled","IsBuyLongingEnabled","TotalPositions","ShortFunding","ShortYieldPerRootProportion","LongYieldPerRootProportion"];
    const keys = requested.map(k=>prefix("Lending",k));
    const [page] = await get("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const values = new Map(page.changes);
    assert.equal(values.size,keys.length);
    console.log(JSON.stringify({block:number,hash,lending:Object.fromEntries(requested.map((k,i)=>[k,values.get(keys[i])]))}));
  }
  assert.equal([...maps.values()].filter(h=>h===hash).length,2);
  assert.equal(maps.size,8);
  assert.ok(active.has("0000") && active.has("8b00"));
  assert.deepEqual(reasons,[]);
}

async function markets() {
  const reader = (name:string) => import(pathToFileURL(join(process.argv[3]!, "src",name+".ts")).href);
  const {createSubtensorPinnedStorage} = await reader("subtensor-pinned-storage");
  const {readFinneyMarkets} = await reader("finney-markets");
  const {MARKET_FIELDS} = await reader("finney-market-fields");
  let pageCount = 0;
  let pin = "";
  const records = new Map<string,string|null>();
  const fetchImpl = async (_url:string, init:RequestInit) => {
    const {id,method,params} = JSON.parse(String(init.body));
    const result = await get(method,params);
    if (method==="state_queryStorageAt") {
      assert.equal(params[1],pin);
      assert.equal(result.length,1);
      assert.equal(result[0].block,pin);
      assert.ok(params[0].length<=384);
      for (const [k,v] of result[0].changes) records.set(k,v);
      pageCount++;
    }
    return Response.json({jsonrpc:"2.0",id,result});
  };
  const storage = createSubtensorPinnedStorage({rpcUrl:url,fetchImpl});
  const latest = await storage.pinHead(true);
  for (const n of [9729424,9729425,9729849,9729868,9730746,9730747,9730748,latest.blockNumber]) {
    const hash = n===latest.blockNumber ? latest.blockHash : await get("chain_getBlockHash",[n]);
    pin=hash; records.clear(); pageCount=0;
    const ids = await storage.activeNetuids(pin);
    assert.ok(ids.includes(0) && ids.includes(139));
    const market = await readFinneyMarkets(storage,n,hash,ids);
    if(n===9729424){assert.equal(market,null); continue;}
    const runtime=await get("state_getRuntimeVersion",[hash]);
    assert.deepEqual([runtime.specName,runtime.specVersion,runtime.transactionVersion],
      ["node-subtensor",n >= 9730747 ? 507 : 506,3]);
    assert.equal(market.rows.size,ids.length-1);
    assert.equal(market.rows.has(0),false);
    assert.ok(market.lending);
    const raw = (key:string) => {
      assert.ok(records.has(key));
      const hex=records.get(key);
      return hex===null ? null : BigInt("0x"+Buffer.from(hex!.slice(2),"hex").reverse().toString("hex"));
    };
    for (const [field,name,defaultVal] of [
      ["total_positions","TotalPositions",0],["short_yield_multiplier","ShortYieldPerRootProportion",2],
      ["long_yield_multiplier","LongYieldPerRootProportion",2],["shorting_enabled","IsShortingEnabled",0],
      ["longing_enabled","IsLongingEnabled",0],["buy_longing_enabled","IsBuyLongingEnabled",0]
    ] as const) assert.equal(Number(market.lending[field]),Number(raw(prefix("Lending",name))??defaultVal));
    assert.equal(market.lending.short_funding,raw(prefix("Lending","ShortFunding"))===1n?"mint":"lift");
    let nonzero=0, verified=0;
    for(const id of ids.filter((id:number)=>id!==0)) {
      const row=market.rows.get(id);
      const suffix=Buffer.alloc(2);suffix.writeUInt16LE(id);
      for(const [field,item] of Object.entries(MARKET_FIELDS) as [string,string][]) {
        const [pallet,name]=item.split(".");
        const v=raw(prefix(pallet,name)+suffix.toString("hex"))??0n;
        assert.equal(row[field],v.toString()); verified++;
        if (v>0n) nonzero++;
      }
    }
    if (n===9729849) assert.ok(BigInt(market.rows.get(77).short_outstanding_alpha_rao)>0n);
    console.log(JSON.stringify({block:n,hash,spec:runtime.specVersion,ids:ids.length,verified,nonzero,pageCount,lending:market.lending}));
  }
}
if (process.argv[2] === "market-inputs") await markets();
else if (process.argv[2] === "rank-samples") await rankSamples();
else if (process.argv[2] === "balance-closes") await closes();
else if (process.argv[2] === "emission-inputs") {
  for (const block of [9729425,9729426,9729612,9729720,9730746,9730747,9730748,undefined]) await emission(block);
}
else throw Error("unknown archive probe");
