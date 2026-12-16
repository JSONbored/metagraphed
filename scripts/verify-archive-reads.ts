import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { storageMapPrefix } from "../src/twox-storage-key.ts";
import { blake2b } from "@noble/hashes/blake2.js";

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

async function genesisBalances() {
  const genesis = await get("chain_getBlockHash", [0]);
  assert.equal(genesis, "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03");
  assert.equal(await get("state_getStorage", [prefix("Timestamp","Now"), genesis]), null);
  const base = prefix("System", "Account");
  const { createHash } = await import("node:crypto");
  async function enumerate(size: number) {
    const keys: string[] = [];
    for (;;) {
      const page: string[] = await get("state_getKeysPaged", [base, size, keys.at(-1) ?? null, genesis]);
      assert.ok(page.length <= size);
      if (!page.length) return keys;
      for (const k of page) {
        const id = Buffer.from(k.slice(-64), "hex");
        assert.equal(k, base + Buffer.concat([blake2b(id,{dkLen:16}),id]).toString("hex"));
        assert.ok(!keys.length || keys.at(-1)! < k);
        keys.push(k);
      }
      assert.ok(keys.length <= 64000, "exceeded hosted census bound");
    }
  }
  const keys = await enumerate(768);
  assert.ok(keys.length > 0);
  console.log(JSON.stringify({genesis, accounts:keys.length}));
  const again = await enumerate(512);
  assert.ok(again.length===keys.length && again.every((k,i)=>keys[i]===k));
  const rows = new Map<string,Buffer>();
  let funded=0, locked=0, reserved=0;
  let supply = 0n;
  for (let i=0; i<keys.length; i+=256) {
    const batch = keys.slice(i,i+256);
    const pages = await get("state_queryStorageAt",[batch,genesis]);
    assert.equal(pages.length,1);
    assert.equal(pages[0].block,genesis);
    assert.equal(pages[0].changes.length,batch.length);
    const values = new Map<string,string>(pages[0].changes);
    for (const k of batch) {
      const v = values.get(k);
      assert.ok(v && /^0x[0-9a-f]{96}$/.test(v));
      const data = Buffer.from(v.slice(2),"hex").subarray(16);
      const total = data.readBigUInt64LE(0)+data.readBigUInt64LE(8);
      supply+=total;
      if (total) funded++;
      if (data.readBigUInt64LE(8)) reserved++;
      if (data.readBigUInt64LE(16) || data.readBigUInt64LE(24)) locked++;
      rows.set(k.slice(-64),data);
    }
  }
  assert.equal(rows.size,keys.length);
  const digest = createHash("sha256");
  for (const account of [...rows.keys()].sort()) {
    digest.update(Buffer.from(account,"hex"));
    digest.update(rows.get(account)!);
  }
  const issued = await get("state_getStorage",[prefix("Balances","TotalIssuance"),genesis]);
  assert.match(issued,/^0x[0-9a-f]{16}$/);
  console.log(JSON.stringify({genesis,accounts:rows.size,funded,reserved,locked,
    same_keys:true,sha256:digest.digest("hex"),issuance_matches:supply===Buffer.from(issued.slice(2),"hex").readBigUInt64LE()}));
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

// Read the actual runtime and an independent core header. Presence at a
// sampled height is not a claim about when a storage item was introduced.
async function stateOrigins() {
  const { Metadata, TypeRegistry } = await import("@polkadot/types");
  const head = await get("chain_getFinalizedHead", []);
  const finalized = Number((await get("chain_getHeader", [head])).number);
  const wanted = ["NetworksAdded","TotalHotkeyAlpha","TotalHotkeyShares","TotalHotkeySharesV2",
    "LastMechansimStepBlock","SubnetMovingPrice","NetworkRegisteredAt","SubnetTAO","SubnetOwner"];
  const accountPrefix=prefix("System","Account");
  async function width(height:number) {
    const hash=await get("chain_getBlockHash",[height]);
    const keys=await get("state_getKeysPaged",[accountPrefix,4,null,hash]);
    assert.ok(keys.length===4 && keys.every((k:string)=>k.startsWith(accountPrefix)));
    const [page]=await get("state_queryStorageAt",[keys,hash]);
    assert.equal(page.block,hash);
    const records=new Map<string,string>(page.changes);
    const widths=keys.map((k:string)=>{
      const v=records.get(k);
      assert.ok(v && /^0x(?:[a-f0-9]{2})+$/.test(v));
      return (v.length-2)/2;
    });
    console.log(JSON.stringify({height,hash,sample_widths:widths}));
    assert.ok(widths.every((n:number)=>n===widths[0] && (n===48||n===56)));
    return widths[0];
  }
  // Runtime changes can appear one block before their migration executes.
  // Narrow the observed encoding boundary, then inspect metadata on both
  // sides and the preceding block. This does not certify every account.
  let lo=3000000,hi=3420472;
  assert.equal(await width(lo),48);
  assert.equal(await width(hi),56);
  while (hi-lo>1) {
    const mid=Math.floor((hi+lo)/2);
    if(await width(mid)===48) lo=mid;
    else hi=mid;
  }
  for (const height of [lo-1,lo,hi,hi+1]) {
    assert.ok(height<finalized);
    const hash=await get("chain_getBlockHash",[height]);
    assert.match(hash,/^0x[0-9a-f]{64}$/);
    if (!height) assert.equal(hash,"0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03");
    const response=await fetch("https://api.metagraph.sh/api/v1/blocks/"+height,{signal:AbortSignal.timeout(20000)});
    assert.equal(response.status,200);
    const core=(await response.json()).data.block;
    assert.equal(core.block_hash,hash);
    const runtime=await get("state_getRuntimeVersion",[hash]);
    const time=await get("state_getStorage",[prefix("Timestamp","Now"),hash]);
    if (time!==null) assert.match(time,/^0x[0-9a-f]{16}$/);
    const day=time===null?null:new Date(Number(Buffer.from(time.slice(2),"hex").readBigUInt64LE())).toISOString();
    const registry=new TypeRegistry();
    const meta=new Metadata(registry,await get("state_getMetadata",[hash]));
    registry.setMetadata(meta);
    const storage=(name:string)=>meta.asLatest.pallets.find(p=>p.name.toString()===name)?.storage;
    const system=storage("System")!.unwrap();
    const info=system.items.find(v=>v.name.toString()==="Account")!.type.asMap;
    const fields=registry.lookup.getSiType(info.value).def.asComposite.fields;
    const data=fields.find(f=>f.name.unwrapOrDefault().toString()==="data")!;
    const balances=registry.lookup.getSiType(data.type).def.asComposite.fields.map(f=>{
      const t=registry.lookup.getSiType(f.type);
      return [f.name.unwrapOrDefault().toString(),t.def.isPrimitive?t.def.asPrimitive.toString():t.path.join("::")];
    });
    const subnet=storage("SubtensorModule");
    const present=subnet?.isSome ? subnet.unwrap().items.map(i=>i.name.toString()).filter(n=>wanted.includes(n)) : [];
    const account=prefix(system.prefix.toString(),"Account");
    const keys=await get("state_getKeysPaged",[account,2,null,hash]);
    assert.ok(keys.length<=2 && keys.every((k:string)=>k.startsWith(account)));
    const widths=[];
    for (const key of keys) {
      const raw=await get("state_getStorage",[key,hash]);
      assert.match(raw,/^0x(?:[a-f0-9]{2})+$/);
      widths.push((raw.length-2)/2);
    }
    console.log(JSON.stringify({height,hash,day,core_timestamp:core.observed_at,decode:core.decode_status,
      spec:runtime.specVersion,metadata:meta.version,hashers:info.hashers.map(String),balances,widths,present}));
  }
}

async function closes() {
  const anchor = process.env.CLOSE_ANCHOR || "2026-02-14/7545610/0xe5c3e4a1519d341826fa8443817adef53333678c56ab9d8f1ff3a780eaa389e1";
  assert.match(anchor,/^\d{4}-\d{2}-\d{2}\/\d{1,9}\/0x[0-9a-f]{64}$/);
  const [date,number,expected] = anchor.split("/");
  const latest = Number(number);
  const end = Date.parse(date+"T00:00:00Z");
  assert.equal(new Date(end).toISOString().slice(0,10),date);
  const dayMs = 86400000;
  const firstDay=Date.UTC(2023,2,20);
  const count=Math.min(33,1+(end-firstDay)/dayMs);
  assert.ok(Number.isInteger(count) && count>1);
  const head = await get("chain_getFinalizedHead", []);
  const finalized = Number((await get("chain_getHeader", [head])).number);
  assert.ok(latest > 0 && latest < finalized);
  const timestamps = new Map<number, {hash: string; ms: number}>();
  async function timestamp(block: number) {
    assert.ok(block >= Math.max(1,latest-256000) && block <= latest+1 && block <= finalized);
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
  let guess = latest;
  for (let day = 0; day < count; day++) {
    const midnight = end + (1-day)*dayMs;
    // Keep each search inside its proven upper bound. Even a day with a
    // long pause in production can have many fewer than 7,200 blocks.
    let lo = Math.max(1,guess-1500), hi = plan[0] ?? latest+1;
    guess = Math.max(lo,guess);
    let found = false;
    for (let i = 0; i < 16; i++) {
      const current = await timestamp(guess);
      if (current.ms >= midnight) {
        hi = guess;
      } else {
        const next = await timestamp(guess + 1);
        if (next.ms >= midnight) {
          assert.ok(current.ms >= midnight - 86400000 && next.ms < midnight + 86400000);
          assert.ok(!day ? guess === latest : guess < plan[0]!);
          if (!day) assert.equal(current.hash,expected);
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
  assert.equal(new Set(plan).size,count);
  // Block zero has a post-state but no UTC close. Prove it independently
  // of the first calendar day, which starts with the timestamp at block 1.
  const atOrigin = end-(count-1)*dayMs===firstDay;
  if (atOrigin) {
    const genesis=await get("chain_getBlockHash",[0]);
    assert.equal(genesis,"0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03");
    assert.equal(await get("state_getStorage",[prefix("Timestamp","Now"),genesis]),null);
    const first=await timestamp(1);
    assert.equal(new Date(first.ms).toISOString(),"2023-03-20T18:48:00.009Z");
    assert.ok(first.ms <= (await timestamp(plan[0]!)).ms);
    console.log(JSON.stringify({genesis,genesis_time:null,first_hash:first.hash,first_time:new Date(first.ms).toISOString()}));
    await fundedAt(0,genesis);
    await fundedAt(plan[0]!, (await timestamp(plan[0]!)).hash);
  }
  await fundedAt(plan[1]!, (await timestamp(plan[1]!)).hash);
  console.log(JSON.stringify({finalized, closes: plan, first_live: []}));
}

async function fundedAt(seed:number,hash:string) {
  // A signer can be unfunded. Choose a witness directly from the seed
  // post-state, and leave the public key out of the report.
  const accountPrefix=prefix("System","Account");
  const keys:string[]=await get("state_getKeysPaged",[accountPrefix,16,null,hash]);
  assert.ok(keys.length>0 && keys.length<=16 && keys.every(k=>k.startsWith(accountPrefix)));
  const [page]=await get("state_queryStorageAt",[keys,hash]);
  assert.equal(page.block,hash);
  const values = new Map<string,string>(page.changes);
  const width = seed<3014340?48:56;
  const witness = keys.findIndex(k=>{
    const raw=values.get(k);
    assert.ok(raw && raw.length===2+width*2 && /^0x[0-9a-f]+$/.test(raw));
    const buf=Buffer.from(raw.slice(2),"hex");
    return [16,24].some(i=>buf.readBigUInt64LE(i)>0n);
  });
  assert.ok(witness>=0,"no funded witness among sampled accounts");
  const key=keys[witness]!;
  const account=Buffer.from(key.slice(-64),"hex");
  assert.equal(key,accountPrefix+Buffer.concat([blake2b(account,{dkLen:16}),account]).toString("hex"));
  console.log(JSON.stringify({seed,hash,width,witness,funded:true}));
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
else if (process.argv[2] === "genesis-balances") await genesisBalances();
else if (process.argv[2] === "state-origins") await stateOrigins();
else if (process.argv[2] === "emission-inputs") {
  for (const block of [9729425,9729426,9729612,9729720,9730746,9730747,9730748,undefined]) await emission(block);
}
else throw Error("unknown archive probe");
