import assert from "node:assert/strict";
import { Metadata, TypeRegistry } from "@polkadot/types";
import { compactFromU8a, hexToU8a } from "@polkadot/util";
import { xxhashAsHex } from "@polkadot/util-crypto";

const endpoint = "https://archive.chain.opentensor.ai";

async function rpc(method: string, params: unknown[]) {
  await new Promise(resolve => setTimeout(resolve, 600));
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  assert(response.ok, `${method} returned HTTP ${response.status}`);
  const body = await response.json();
  assert(!body.error, `${method}: ${body.error?.message}`);
  return body.result;
}

async function snapshot(block: number, spec: number) {
  const hash = await rpc("chain_getBlockHash", [block]);
  const version = await rpc("state_getRuntimeVersion", [hash]);
  assert.equal(version.specVersion, spec);
  assert.equal(version.transactionVersion, 3);
  const encoded = hexToU8a(await rpc("state_call", ["Metadata_metadata_at_version", "0x0f000000", hash]));
  assert.equal(encoded[0], 1, `No v15 metadata for spec ${spec}`);
  const [offset, length] = compactFromU8a(encoded.subarray(1));
  const scale = encoded.subarray(1 + offset, 1 + offset + length.toNumber());
  const registry = new TypeRegistry();
  const metadata = new Metadata(registry, scale);
  assert.equal(metadata.version, 15);
  registry.setMetadata(metadata);
  const lookup = registry.lookup;
  const typeName = (id: number): string => {
    const type = lookup.getSiType(id);
    const path = type.path.map(String).join("::");
    const params = type.params.flatMap(({ type: param }) => param.isSome ? [typeName(param.unwrap().toNumber())] : []);
    if (path) return params.length ? `${path}<${params.join(",")}>` : path;
    const definition = type.def;
    if (definition.isPrimitive) return definition.asPrimitive.toString();
    if (definition.isCompact) return `Compact<${typeName(definition.asCompact.type.toNumber())}>`;
    if (definition.isSequence) return `Vec<${typeName(definition.asSequence.type.toNumber())}>`;
    if (definition.isArray) return `[${typeName(definition.asArray.type.toNumber())};${definition.asArray.len}]`;
    if (definition.isTuple) return `(${definition.asTuple.map((element) => typeName(element.toNumber())).join(",")})`;
    if (definition.isBitSequence) {
      const { bitStoreType, bitOrderType } = definition.asBitSequence;
      return `BitVec<${typeName(bitStoreType.toNumber())},${typeName(bitOrderType.toNumber())}>`;
    }
    return definition.type;
  };
  const shape = new Map<string, unknown>();
  const runtime = metadata.asV15;
  for (const pallet of runtime.pallets) {
    const prefix = pallet.name.toString();
    shape.set(`${prefix}.pallet`, pallet.index.toNumber());
    for (const kind of ["calls", "events", "errors"] as const) {
      const variants = pallet[kind];
      if (variants.isNone) continue;
      const definition = lookup.getSiType(variants.unwrap().type).def;
      for (const { name, fields, index } of definition.asVariant.variants) {
        shape.set(`${prefix}.${kind}.${name}`, [index.toNumber(), fields.map((field) => [field.name.toString(), typeName(field.type.toNumber())])]);
      }
    }
    if (pallet.storage.isSome) {
      const storage = pallet.storage.unwrap();
      shape.set(`${prefix}.storagePrefix`, storage.prefix.toString());
      for (const item of storage.items) {
        const type = item.type;
        const definition = type.isPlain
          ? ["plain", typeName(type.asPlain.toNumber())]
          : ["map", type.asMap.hashers.map(String), typeName(type.asMap.key.toNumber()), typeName(type.asMap.value.toNumber())];
        shape.set(`${prefix}.storage.${item.name}`, [item.modifier.toString(), item.fallback.toHex(), definition]);
      }
    }
    for (const { name, type, value } of pallet.constants) {
      shape.set(`${prefix}.constants.${name}`, [typeName(type.toNumber()), value.toHex()]);
    }
  }
  for (const api of runtime.apis) {
    for (const { name, inputs, output } of api.methods) {
      shape.set(`runtime.${api.name}.${name}`, [inputs.map(({ name, type }) => [name.toString(), typeName(type.toNumber())]), typeName(output.toNumber())]);
    }
  }
  for (const extension of runtime.extrinsic.signedExtensions) {
    shape.set(`signedExtension.${extension.identifier}`, [typeName(extension.type.toNumber()), typeName(extension.additionalSigned.toNumber())]);
  }
  console.log(JSON.stringify({ block, hash, spec, transaction_version: version.transactionVersion, metadata_version: metadata.version, entries: shape.size }));
  return { hash, shape };
}

if (/^runtime-(506|507|508)$/.test(process.argv[2])) {
  const expected = Number(process.argv[2].slice(8));
  const next = expected > 506;
  const head = await rpc("chain_getFinalizedHead", []);
  const newest = Number((await rpc("chain_getHeader", [head])).number);
  const current = (await rpc("state_getRuntimeVersion", [head])).specVersion;
  console.log(JSON.stringify({head,newest,current}));
  const at = async (block: number) => {
    const hash = await rpc("chain_getBlockHash", [block]);
    return (await rpc("state_getRuntimeVersion", [hash])).specVersion;
  };
  let base = next ? 9729425 : 9695242;
  let spec = next ? 506 : 502;
  let previous = await snapshot(base,spec);
  for (let i=0; spec < current && i<8; i++) {
    let low = base, high = newest;
    while (high > low + 1) {
      const mid = Math.floor((high+low)/2);
      if (await at(mid) === spec) low = mid;
      else high = mid;
    }
    assert.equal(await at(low),spec);
    const version = await at(high);
    assert.ok(version>spec);
    const target = await snapshot(high,version);
    console.log(JSON.stringify({previous:spec, version,last:low,first:high,hash:target.hash}));
    for (const name of new Set([...previous.shape.keys(),...target.shape.keys()])) {
      const before = previous.shape.get(name);
      const after = target.shape.get(name);
      if (JSON.stringify(before) !== JSON.stringify(after))
        console.log(JSON.stringify({name,before:before??null,after:after??null}));
    }
    for (const name of ["EmissionBarRank","EmissionBarQuantile","EmissionGateExponent","SubnetLimit","NetworkImmunityPeriod","MinerBurned","HotkeyLock","DecayingHotkeyLock"]) {
      const key = xxhashAsHex("SubtensorModule",128)+xxhashAsHex(name,128).slice(2);
      console.log(JSON.stringify({name,key,metadata:target.shape.get("SubtensorModule.storage."+name),
        value:await rpc("state_getStorage",[key,head])}));
    }
    base = high;
    spec = version;
    previous = target;
  }
  assert.equal(spec,current);
  assert.equal(current,expected);
} else {
const before = await snapshot(9695240, 501);
const after = await snapshot(9695242, 502);
const expected = new Set(["Crowdloan.errors.CallWeightExceeded", "MevShield.storage.LastAnnouncedBlock"]);
for (const name of new Set([...before.shape.keys(), ...after.shape.keys()])) {
  const previous = before.shape.get(name);
  const current = after.shape.get(name);
  if (JSON.stringify(previous) !== JSON.stringify(current)) {
    console.log(JSON.stringify({ name, before: previous ?? null, after: current ?? null }));
    expected.delete(name);
  }
}
assert.equal(expected.size, 0, `Expected metadata changes absent: ${[...expected].join(", ")}`);

const storageKey = xxhashAsHex("MevShield", 128) + xxhashAsHex("LastAnnouncedBlock", 128).slice(2);
assert.equal(await rpc("state_getStorage", [storageKey, before.hash]), null);
const finalizedHash = await rpc("chain_getFinalizedHead", []);
const header = await rpc("chain_getHeader", [finalizedHash]);
const raw = await rpc("state_getStorage", [storageKey, finalizedHash]);
assert.match(raw, /^0x[0-9a-f]{8}$/);
const last = Buffer.from(raw.slice(2), "hex").readUInt32LE();
assert(last >= 9695241 && last <= Number(header.number));
console.log(JSON.stringify({ storage: "MevShield.LastAnnouncedBlock", block: Number(header.number), block_hash: finalizedHash, last_announced_block: last }));
}
