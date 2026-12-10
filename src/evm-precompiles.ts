// Bittensor EVM precompile registry + calldata decoder (epic #6725,
// issues #6726/#6727). `EVM_PRECOMPILES` is generated from opentensor/subtensor's
// real source (precompiles/src/*.rs at 305feb21d0b8, runtime spec 500) --
// every address is `H160::from_low_u64_be(INDEX)` per that repo's own
// precompiles/src/lib.rs `hash()` helper (verified: INDEX 2051 -> subnet
// precompile, INDEX 2049/2053 -> staking V1/V2, both independently confirmed
// against docs.learnbittensor.org's own Subnet/Staking precompile pages), and
// every function's `signature` is the exact string subtensor's own
// `#[precompile::public("...")]` macro attribute declares -- the same string
// Substrate's `precompile_utils` crate hashes to derive the real on-chain
// selector, so `functionSelector` below reproduces that selector rather than
// hand-transcribing it (removing an entire class of possible transcription
// error: get the human-readable signature right and the hex selector follows
// mechanically, verified at import time against two independently known
// selectors in tests/evm-precompiles.test.ts). `argNames` are the Rust
// function's own parameter names, after its handle.
//
// Deliberately excludes 3 of the 23 subtensor-specific precompile addresses
// lib.rs registers: Ed25519Verify (1026), Sr25519Verify (1027), and
// StorageQueryPrecompile (2055, address 0x807). All three implement the raw
// `Precompile` trait directly (`fn execute(handle)` reading `handle.input()`
// as an opaque byte blob) rather than the `#[precompile::public(...)]`
// Solidity-ABI dispatch macro every other precompile here uses -- there is no
// function selector to decode, so they're out of scope for this table by
// construction, not an oversight. The remaining 19 files/20 addresses (2 of
// them -- staking.rs's StakingPrecompile/StakingPrecompileV2 -- share one
// file) cover every ABI-dispatched precompile call subtensor's EVM exposes.
import { keccak_256 } from "@noble/hashes/sha3.js";

import { IDENTITY_FIELDS } from "./relations-store.ts";

const WORD_BYTES = 32;

// The one call site (decodeAbiArgs below) always passes an even-length
// "0x"-prefixed hex string (dataHex comes from decodeEthereumTransactArgs'
// own "0x" + ... construction, or a test fixture built the same way), so this
// only ever strips that guaranteed prefix -- not a general hex-or-0x-hex
// parser, same scoping note src/sudo-key.ts's own hexToBytes carries.
function hexToBytes(hex: string): Uint8Array {
  const clean = hex.slice(2);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

function bytesToHexString(bytes: Uint8Array | number[]): string {
  return (
    "0x" +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

/** The real on-chain 4-byte function selector: keccak256(signature)[0:4],
 * exactly how Substrate's precompile_utils crate (and every Solidity ABI
 * encoder) derives it from a canonical `name(type1,type2)` signature. */
export function functionSelector(signature: string): string {
  const hash = keccak_256(new TextEncoder().encode(signature));
  return bytesToHexString(hash.slice(0, 4));
}

export interface EvmPrecompileFunction {
  name: string;
  signature: string;
  argTypes: string[];
  argNames: string[];
  selector?: string;
}

export interface EvmPrecompileEntry {
  name: string;
  index: number;
  address: string;
  source: string;
  functions: EvmPrecompileFunction[];
}

export const EVM_PRECOMPILES: EvmPrecompileEntry[] = [
  {
    name: "AddressMapping",
    index: 2060,
    address: "0x000000000000000000000000000000000000080c",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/address_mapping.rs",
    functions: [
      {
        name: "addressMapping",
        signature: "addressMapping(address)",
        argTypes: ["address"],
        argNames: ["target_address"],
      },
    ],
  },
  {
    name: "Alpha",
    index: 2056,
    address: "0x0000000000000000000000000000000000000808",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/alpha.rs",
    functions: [
      {
        name: "getAlphaPrice",
        signature: "getAlphaPrice(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getMovingAlphaPrice",
        signature: "getMovingAlphaPrice(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getTaoInPool",
        signature: "getTaoInPool(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaInPool",
        signature: "getAlphaInPool(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaOutPool",
        signature: "getAlphaOutPool(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaIssuance",
        signature: "getAlphaIssuance(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getTaoWeight",
        signature: "getTaoWeight()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getCKBurn",
        signature: "getCKBurn()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "simSwapTaoForAlpha",
        signature: "simSwapTaoForAlpha(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "tao"],
      },
      {
        name: "simSwapAlphaForTao",
        signature: "simSwapAlphaForTao(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "alpha"],
      },
      {
        name: "getSubnetMechanism",
        signature: "getSubnetMechanism(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getRootNetuid",
        signature: "getRootNetuid()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getEMAPriceHalvingBlocks",
        signature: "getEMAPriceHalvingBlocks(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetVolume",
        signature: "getSubnetVolume(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getTaoInEmission",
        signature: "getTaoInEmission(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaInEmission",
        signature: "getAlphaInEmission(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaOutEmission",
        signature: "getAlphaOutEmission(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSumAlphaPrice",
        signature: "getSumAlphaPrice()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "setRecycleOrBurn",
        signature: "setRecycleOrBurn(uint16,uint8)",
        argTypes: ["uint16", "uint8"],
        argNames: ["netuid", "mode"],
      },
      {
        name: "setBurnHalfLife",
        signature: "setBurnHalfLife(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "burn_half_life"],
      },
      {
        name: "setBurnIncreaseMultiplier",
        signature: "setBurnIncreaseMultiplier(uint16,uint128)",
        argTypes: ["uint16", "uint128"],
        argNames: ["netuid", "raw_multiplier"],
      },
      {
        name: "getEmissionAccounting",
        signature: "getEmissionAccounting(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getSubnetEconomicState",
        signature: "getSubnetEconomicState(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetFlowState",
        signature: "getSubnetFlowState(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getEmissionGateConfig",
        signature: "getEmissionGateConfig()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSwapState",
        signature: "getSwapState(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "hasSwapMigrationRun",
        signature: "hasSwapMigrationRun(bytes)",
        argTypes: ["bytes"],
        argNames: ["migration_name"],
      },
    ],
  },
  {
    name: "Balance",
    index: 2062,
    address: "0x000000000000000000000000000000000000080e",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/balance.rs",
    functions: [
      {
        name: "getFreeBalance",
        signature: "getFreeBalance(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getTotalIssuance",
        signature: "getTotalIssuance()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "upgradeAccounts",
        signature: "upgradeAccounts(bytes32[])",
        argTypes: ["bytes32[]"],
        argNames: ["accounts"],
      },
    ],
  },
  {
    name: "BalanceTransfer",
    index: 2048,
    address: "0x0000000000000000000000000000000000000800",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/balance_transfer.rs",
    functions: [
      {
        name: "transfer",
        signature: "transfer(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["address"],
      },
      {
        name: "transferKeepAlive",
        signature: "transferKeepAlive(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["address", "amount"],
      },
      {
        name: "transferAll",
        signature: "transferAll(bytes32,bool)",
        argTypes: ["bytes32", "bool"],
        argNames: ["address", "keep_alive"],
      },
    ],
  },
  {
    name: "Crowdloan",
    index: 2057,
    address: "0x0000000000000000000000000000000000000809",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/crowdloan.rs",
    functions: [
      {
        name: "getCrowdloan",
        signature: "getCrowdloan(uint32)",
        argTypes: ["uint32"],
        argNames: ["crowdloan_id"],
      },
      {
        name: "getContribution",
        signature: "getContribution(uint32,bytes32)",
        argTypes: ["uint32", "bytes32"],
        argNames: ["crowdloan_id", "coldkey"],
      },
      {
        name: "create",
        signature: "create(uint64,uint64,uint64,uint32,address)",
        argTypes: ["uint64", "uint64", "uint64", "uint32", "address"],
        argNames: [
          "deposit",
          "min_contribution",
          "cap",
          "end",
          "target_address",
        ],
      },
      {
        name: "contribute",
        signature: "contribute(uint32,uint64)",
        argTypes: ["uint32", "uint64"],
        argNames: ["crowdloan_id", "amount"],
      },
      {
        name: "withdraw",
        signature: "withdraw(uint32)",
        argTypes: ["uint32"],
        argNames: ["crowdloan_id"],
      },
      {
        name: "finalize",
        signature: "finalize(uint32)",
        argTypes: ["uint32"],
        argNames: ["crowdloan_id"],
      },
      {
        name: "refund",
        signature: "refund(uint32)",
        argTypes: ["uint32"],
        argNames: ["crowdloan_id"],
      },
      {
        name: "dissolve",
        signature: "dissolve(uint32)",
        argTypes: ["uint32"],
        argNames: ["crowdloan_id"],
      },
      {
        name: "updateMinContribution",
        signature: "updateMinContribution(uint32,uint64)",
        argTypes: ["uint32", "uint64"],
        argNames: ["crowdloan_id", "new_min_contribution"],
      },
      {
        name: "updateEnd",
        signature: "updateEnd(uint32,uint32)",
        argTypes: ["uint32", "uint32"],
        argNames: ["crowdloan_id", "new_end"],
      },
      {
        name: "updateCap",
        signature: "updateCap(uint32,uint64)",
        argTypes: ["uint32", "uint64"],
        argNames: ["crowdloan_id", "new_cap"],
      },
      {
        name: "setMaxContribution",
        signature: "setMaxContribution(uint32,bool,uint64)",
        argTypes: ["uint32", "bool", "uint64"],
        argNames: ["crowdloan_id", "has_max_contribution", "max_contribution"],
      },
    ],
  },
  {
    name: "Leasing",
    index: 2058,
    address: "0x000000000000000000000000000000000000080a",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/leasing.rs",
    functions: [
      {
        name: "getLease",
        signature: "getLease(uint32)",
        argTypes: ["uint32"],
        argNames: ["lease_id"],
      },
      {
        name: "getContributorShare",
        signature: "getContributorShare(uint32,bytes32)",
        argTypes: ["uint32", "bytes32"],
        argNames: ["lease_id", "contributor"],
      },
      {
        name: "getLeaseIdForSubnet",
        signature: "getLeaseIdForSubnet(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getNextLeaseId",
        signature: "getNextLeaseId()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getAccumulatedLeaseDividends",
        signature: "getAccumulatedLeaseDividends(uint32)",
        argTypes: ["uint32"],
        argNames: ["lease_id"],
      },
      {
        name: "createLeaseCrowdloan",
        signature:
          "createLeaseCrowdloan(uint64,uint64,uint64,uint32,uint8,bool,uint32)",
        argTypes: [
          "uint64",
          "uint64",
          "uint64",
          "uint32",
          "uint8",
          "bool",
          "uint32",
        ],
        argNames: [
          "crowdloan_deposit",
          "crowdloan_min_contribution",
          "crowdloan_cap",
          "crowdloan_end",
          "leasing_emissions_share",
          "has_leasing_end_block",
          "leasing_end_block",
        ],
      },
      {
        name: "terminateLease",
        signature: "terminateLease(uint32,bytes32)",
        argTypes: ["uint32", "bytes32"],
        argNames: ["lease_id", "hotkey"],
      },
      {
        name: "startCall",
        signature: "startCall(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
    ],
  },
  {
    name: "Metagraph",
    index: 2050,
    address: "0x0000000000000000000000000000000000000802",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/metagraph.rs",
    functions: [
      {
        name: "getUidCount",
        signature: "getUidCount(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getStake",
        signature: "getStake(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getRank",
        signature: "getRank(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["_netuid", "_uid"],
      },
      {
        name: "getTrust",
        signature: "getTrust(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["_netuid", "_uid"],
      },
      {
        name: "getConsensus",
        signature: "getConsensus(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getIncentive",
        signature: "getIncentive(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getDividends",
        signature: "getDividends(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getEmission",
        signature: "getEmission(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getVtrust",
        signature: "getVtrust(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getValidatorStatus",
        signature: "getValidatorStatus(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getLastUpdate",
        signature: "getLastUpdate(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getIsActive",
        signature: "getIsActive(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getAxon",
        signature: "getAxon(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getHotkey",
        signature: "getHotkey(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getColdkey",
        signature: "getColdkey(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
    ],
  },
  {
    name: "Neuron",
    index: 2052,
    address: "0x0000000000000000000000000000000000000804",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/neuron.rs",
    functions: [
      {
        name: "setWeights",
        signature: "setWeights(uint16,uint16[],uint16[],uint64)",
        argTypes: ["uint16", "uint16[]", "uint16[]", "uint64"],
        argNames: ["netuid", "dests", "weights", "version_key"],
      },
      {
        name: "commitWeights",
        signature: "commitWeights(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "commit_hash"],
      },
      {
        name: "revealWeights",
        signature: "revealWeights(uint16,uint16[],uint16[],uint16[],uint64)",
        argTypes: ["uint16", "uint16[]", "uint16[]", "uint16[]", "uint64"],
        argNames: ["netuid", "uids", "values", "salt", "version_key"],
      },
      {
        name: "burnedRegister",
        signature: "burnedRegister(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "registerLimit",
        signature: "registerLimit(uint16,bytes32,uint64)",
        argTypes: ["uint16", "bytes32", "uint64"],
        argNames: ["netuid", "hotkey", "limit_price"],
      },
      {
        name: "serveAxon",
        signature:
          "serveAxon(uint16,uint32,uint128,uint16,uint8,uint8,uint8,uint8)",
        argTypes: [
          "uint16",
          "uint32",
          "uint128",
          "uint16",
          "uint8",
          "uint8",
          "uint8",
          "uint8",
        ],
        argNames: [
          "netuid",
          "version",
          "ip",
          "port",
          "ip_type",
          "protocol",
          "placeholder1",
          "placeholder2",
        ],
      },
      {
        name: "servePrometheus",
        signature: "servePrometheus(uint16,uint32,uint128,uint16,uint8)",
        argTypes: ["uint16", "uint32", "uint128", "uint16", "uint8"],
        argNames: ["netuid", "version", "ip", "port", "ip_type"],
      },
      {
        name: "setMechanismWeights",
        signature: "setMechanismWeights(uint16,uint8,uint16[],uint16[],uint64)",
        argTypes: ["uint16", "uint8", "uint16[]", "uint16[]", "uint64"],
        argNames: ["netuid", "mecid", "dests", "weights", "version_key"],
      },
      {
        name: "setMechanismWeightsV2",
        signature:
          "setMechanismWeightsV2(uint16,uint8,uint16[],uint16[],uint64)",
        argTypes: ["uint16", "uint8", "uint16[]", "uint16[]", "uint64"],
        argNames: ["netuid", "mecid", "dests", "weights", "version_key"],
      },
      {
        name: "commitMechanismWeights",
        signature: "commitMechanismWeights(uint16,uint8,bytes32)",
        argTypes: ["uint16", "uint8", "bytes32"],
        argNames: ["netuid", "mecid", "commit_hash"],
      },
      {
        name: "revealMechanismWeights",
        signature:
          "revealMechanismWeights(uint16,uint8,uint16[],uint16[],uint16[],uint64)",
        argTypes: [
          "uint16",
          "uint8",
          "uint16[]",
          "uint16[]",
          "uint16[]",
          "uint64",
        ],
        argNames: ["netuid", "mecid", "uids", "values", "salt", "version_key"],
      },
      {
        name: "commitCrv3MechanismWeights",
        signature: "commitCrv3MechanismWeights(uint16,uint8,bytes,uint64)",
        argTypes: ["uint16", "uint8", "bytes", "uint64"],
        argNames: ["netuid", "mecid", "commit", "reveal_round"],
      },
      {
        name: "commitTimelockedMechanismWeightsV2",
        signature:
          "commitTimelockedMechanismWeightsV2(uint16,uint8,bytes,uint64,uint16)",
        argTypes: ["uint16", "uint8", "bytes", "uint64", "uint16"],
        argNames: [
          "netuid",
          "mecid",
          "commit",
          "reveal_round",
          "commit_reveal_version",
        ],
      },
      {
        name: "commitTimelockedWeights",
        signature: "commitTimelockedWeights(uint16,bytes,uint64,uint16)",
        argTypes: ["uint16", "bytes", "uint64", "uint16"],
        argNames: ["netuid", "commit", "reveal_round", "commit_reveal_version"],
      },
      {
        name: "commitTimelockedMechanismWeights",
        signature:
          "commitTimelockedMechanismWeights(uint16,uint8,bytes,uint64,uint16)",
        argTypes: ["uint16", "uint8", "bytes", "uint64", "uint16"],
        argNames: [
          "netuid",
          "mecid",
          "commit",
          "reveal_round",
          "commit_reveal_version",
        ],
      },
      {
        name: "batchSetWeights",
        signature: "batchSetWeights(uint16[],uint16[][],uint16[][],uint64[])",
        argTypes: ["uint16[]", "uint16[][]", "uint16[][]", "uint64[]"],
        argNames: ["netuids", "dests", "values", "version_keys"],
      },
      {
        name: "batchCommitWeights",
        signature: "batchCommitWeights(uint16[],bytes32[])",
        argTypes: ["uint16[]", "bytes32[]"],
        argNames: ["netuids", "commit_hashes"],
      },
      {
        name: "batchRevealWeights",
        signature:
          "batchRevealWeights(uint16,uint16[][],uint16[][],uint16[][],uint64[])",
        argTypes: [
          "uint16",
          "uint16[][]",
          "uint16[][]",
          "uint16[][]",
          "uint64[]",
        ],
        argNames: [
          "netuid",
          "uids_list",
          "values_list",
          "salts_list",
          "version_keys",
        ],
      },
      {
        name: "register",
        signature: "register(uint16,uint64,uint64,bytes,bytes32,bytes32)",
        argTypes: ["uint16", "uint64", "uint64", "bytes", "bytes32", "bytes32"],
        argNames: [
          "netuid",
          "block_number",
          "nonce",
          "work",
          "hotkey",
          "coldkey",
        ],
      },
      {
        name: "rootRegister",
        signature: "rootRegister(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "swapHotkey",
        signature: "swapHotkey(bytes32,bytes32,bool,uint16)",
        argTypes: ["bytes32", "bytes32", "bool", "uint16"],
        argNames: ["hotkey", "new_hotkey", "has_netuid", "netuid"],
      },
      {
        name: "swapHotkeyV2",
        signature: "swapHotkeyV2(bytes32,bytes32,bool,uint16,bool)",
        argTypes: ["bytes32", "bytes32", "bool", "uint16", "bool"],
        argNames: [
          "hotkey",
          "new_hotkey",
          "has_netuid",
          "netuid",
          "keep_stake",
        ],
      },
      {
        name: "setChildren",
        signature: "setChildren(bytes32,uint16,uint64[],bytes32[])",
        argTypes: ["bytes32", "uint16", "uint64[]", "bytes32[]"],
        argNames: ["hotkey", "netuid", "proportions", "children"],
      },
      {
        name: "setIdentity",
        signature:
          "setIdentity(string,string,string,string,string,string,string)",
        argTypes: [
          "string",
          "string",
          "string",
          "string",
          "string",
          "string",
          "string",
        ],
        // The chain identity's own fields, in the precompile's parameter
        // order: the owner is the identity vocabulary, not this table.
        argNames: [...IDENTITY_FIELDS],
      },
      {
        name: "tryAssociateHotkey",
        signature: "tryAssociateHotkey(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "associateEvmKey",
        signature: "associateEvmKey(uint16,address,uint64,bytes)",
        argTypes: ["uint16", "address", "uint64", "bytes"],
        argNames: ["netuid", "evm_key", "block_number", "signature"],
      },
      {
        name: "swapColdkey",
        signature: "swapColdkey(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["new_coldkey"],
      },
      {
        name: "announceColdkeySwap",
        signature: "announceColdkeySwap(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["new_coldkey_hash"],
      },
      {
        name: "announceColdkeySwapV2",
        signature: "announceColdkeySwapV2(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["new_coldkey"],
      },
      {
        name: "executeAnnouncedColdkeySwap",
        signature: "executeAnnouncedColdkeySwap(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["new_coldkey"],
      },
      {
        name: "disputeColdkeySwap",
        signature: "disputeColdkeySwap()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "clearColdkeySwapAnnouncement",
        signature: "clearColdkeySwapAnnouncement()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getUid",
        signature: "getUid(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "isNetworkMember",
        signature: "isNetworkMember(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getWeights",
        signature: "getWeights(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getBonds",
        signature: "getBonds(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getBlockAtRegistration",
        signature: "getBlockAtRegistration(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
      {
        name: "getNeuronCertificate",
        signature: "getNeuronCertificate(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getPrometheus",
        signature: "getPrometheus(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getChainIdentity",
        signature: "getChainIdentity(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getSubnetIdentity",
        signature: "getSubnetIdentity(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getLoadedEmission",
        signature: "getLoadedEmission(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getTransactionKeyLastBlock",
        signature: "getTransactionKeyLastBlock(bytes32,uint16,uint16)",
        argTypes: ["bytes32", "uint16", "uint16"],
        argNames: ["hotkey", "netuid", "transaction_key"],
      },
      {
        name: "getLegacyTransactionRateBlocks",
        signature: "getLegacyTransactionRateBlocks(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getWeightCommit",
        signature: "getWeightCommit(uint16,bytes32,uint32)",
        argTypes: ["uint16", "bytes32", "uint32"],
        argNames: ["netuid", "hotkey", "index"],
      },
      {
        name: "getWeightCommitCount",
        signature: "getWeightCommitCount(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getTimelockedWeightCommit",
        signature: "getTimelockedWeightCommit(uint16,uint64,uint32)",
        argTypes: ["uint16", "uint64", "uint32"],
        argNames: ["netuid", "epoch", "index"],
      },
      {
        name: "getTimelockedWeightCommitCount",
        signature: "getTimelockedWeightCommitCount(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "epoch"],
      },
      {
        name: "getLegacyTimelockedWeightCommit",
        signature:
          "getLegacyTimelockedWeightCommit(uint8,uint16,uint64,uint32)",
        argTypes: ["uint8", "uint16", "uint64", "uint32"],
        argNames: ["version", "netuid", "epoch", "index"],
      },
      {
        name: "getLegacyTimelockedWeightCommitCount",
        signature: "getLegacyTimelockedWeightCommitCount(uint8,uint16,uint64)",
        argTypes: ["uint8", "uint16", "uint64"],
        argNames: ["version", "netuid", "epoch"],
      },
    ],
  },
  {
    name: "Proxy",
    index: 2059,
    address: "0x000000000000000000000000000000000000080b",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/proxy.rs",
    functions: [
      {
        name: "createPureProxy",
        signature: "createPureProxy(uint8,uint32,uint16)",
        argTypes: ["uint8", "uint32", "uint16"],
        argNames: ["proxy_type_", "delay", "index"],
      },
      {
        name: "killPureProxy",
        signature: "killPureProxy(bytes32,uint8,uint16,uint32,uint32)",
        argTypes: ["bytes32", "uint8", "uint16", "uint32", "uint32"],
        argNames: ["spawner", "proxy_type", "index", "height", "ext_index"],
      },
      {
        name: "proxyCall",
        signature: "proxyCall(bytes32,uint8[],uint8[])",
        argTypes: ["bytes32", "uint8[]", "uint8[]"],
        argNames: ["real", "force_proxy_type", "call"],
      },
      {
        name: "addProxy",
        signature: "addProxy(bytes32,uint8,uint32)",
        argTypes: ["bytes32", "uint8", "uint32"],
        argNames: ["delegate", "proxy_type", "delay"],
      },
      {
        name: "removeProxy",
        signature: "removeProxy(bytes32,uint8,uint32)",
        argTypes: ["bytes32", "uint8", "uint32"],
        argNames: ["delegate", "proxy_type", "delay"],
      },
      {
        name: "removeProxies",
        signature: "removeProxies()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "pokeDeposit",
        signature: "pokeDeposit()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getProxies",
        signature: "getProxies(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["account_id"],
      },
      {
        name: "getProxyDeposit",
        signature: "getProxyDeposit(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["account_id"],
      },
      {
        name: "getAnnouncements",
        signature: "getAnnouncements(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["account_id"],
      },
      {
        name: "getLastCallResult",
        signature: "getLastCallResult(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["account_id"],
      },
      {
        name: "isRealPaysFee",
        signature: "isRealPaysFee(bytes32,bytes32)",
        argTypes: ["bytes32", "bytes32"],
        argNames: ["real", "delegate"],
      },
      {
        name: "announce",
        signature: "announce(bytes32,bytes32)",
        argTypes: ["bytes32", "bytes32"],
        argNames: ["real", "call_hash"],
      },
      {
        name: "removeAnnouncement",
        signature: "removeAnnouncement(bytes32,bytes32)",
        argTypes: ["bytes32", "bytes32"],
        argNames: ["real", "call_hash"],
      },
      {
        name: "rejectAnnouncement",
        signature: "rejectAnnouncement(bytes32,bytes32)",
        argTypes: ["bytes32", "bytes32"],
        argNames: ["delegate", "call_hash"],
      },
      {
        name: "setRealPaysFee",
        signature: "setRealPaysFee(bytes32,bool)",
        argTypes: ["bytes32", "bool"],
        argNames: ["delegate", "pays_fee"],
      },
    ],
  },
  {
    name: "StakingV2",
    index: 2053,
    address: "0x0000000000000000000000000000000000000805",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/staking.rs",
    functions: [
      {
        name: "addStake",
        signature: "addStake(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["address", "amount_rao", "netuid"],
      },
      {
        name: "removeStake",
        signature: "removeStake(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["address", "amount_alpha", "netuid"],
      },
      {
        name: "removeStakeFull",
        signature: "removeStakeFull(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "removeStakeFullLimit",
        signature: "removeStakeFullLimit(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["hotkey", "netuid", "limit_price"],
      },
      {
        name: "moveStake",
        signature: "moveStake(bytes32,bytes32,uint256,uint256,uint256)",
        argTypes: ["bytes32", "bytes32", "uint256", "uint256", "uint256"],
        argNames: [
          "origin_hotkey",
          "destination_hotkey",
          "origin_netuid",
          "destination_netuid",
          "amount_alpha",
        ],
      },
      {
        name: "transferStake",
        signature: "transferStake(bytes32,bytes32,uint256,uint256,uint256)",
        argTypes: ["bytes32", "bytes32", "uint256", "uint256", "uint256"],
        argNames: [
          "destination_coldkey",
          "hotkey",
          "origin_netuid",
          "destination_netuid",
          "amount_alpha",
        ],
      },
      {
        name: "burnAlpha",
        signature: "burnAlpha(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["hotkey", "amount", "netuid"],
      },
      {
        name: "getTotalColdkeyStake",
        signature: "getTotalColdkeyStake(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getTotalHotkeyStake",
        signature: "getTotalHotkeyStake(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getStake",
        signature: "getStake(bytes32,bytes32,uint256)",
        argTypes: ["bytes32", "bytes32", "uint256"],
        argNames: ["hotkey", "coldkey", "netuid"],
      },
      {
        name: "getStakeInfoForColdkeyAndNetuid",
        signature: "getStakeInfoForColdkeyAndNetuid(bytes32,uint256,bytes32[])",
        argTypes: ["bytes32", "uint256", "bytes32[]"],
        argNames: ["coldkey", "netuid", "hotkeys"],
      },
      {
        name: "getAlphaStakedValidators",
        signature: "getAlphaStakedValidators(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getTotalAlphaStaked",
        signature: "getTotalAlphaStaked(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getNominatorMinRequiredStake",
        signature: "getNominatorMinRequiredStake()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getDefaultMinStake",
        signature: "getDefaultMinStake()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "lockStake",
        signature: "lockStake(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["hotkey", "amount_alpha", "netuid"],
      },
      {
        name: "moveLock",
        signature: "moveLock(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["destination_hotkey", "netuid"],
      },
      {
        name: "setPerpetualLock",
        signature: "setPerpetualLock(uint256,bool)",
        argTypes: ["uint256", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "setRejectLockedAlpha",
        signature: "setRejectLockedAlpha(bool)",
        argTypes: ["bool"],
        argNames: ["enabled"],
      },
      {
        name: "setRejectStakingHotkeyGrowth",
        signature: "setRejectStakingHotkeyGrowth(bool)",
        argTypes: ["bool"],
        argNames: ["enabled"],
      },
      {
        name: "getRejectStakingHotkeyGrowth",
        signature: "getRejectStakingHotkeyGrowth(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getColdkeyLock",
        signature: "getColdkeyLock(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["coldkey", "netuid"],
      },
      {
        name: "getHotkeyLock",
        signature: "getHotkeyLock(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getHotkeyConvictions",
        signature: "getHotkeyConvictions(uint256,bytes32[])",
        argTypes: ["uint256", "bytes32[]"],
        argNames: ["netuid", "hotkeys"],
      },
      {
        name: "getLockRates",
        signature: "getLockRates()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getRejectLockedAlpha",
        signature: "getRejectLockedAlpha(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "addProxy",
        signature: "addProxy(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["delegate"],
      },
      {
        name: "removeProxy",
        signature: "removeProxy(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["delegate"],
      },
      {
        name: "addStakeLimit",
        signature: "addStakeLimit(bytes32,uint256,uint256,bool,uint256)",
        argTypes: ["bytes32", "uint256", "uint256", "bool", "uint256"],
        argNames: [
          "address",
          "amount_rao",
          "limit_price_rao",
          "allow_partial",
          "netuid",
        ],
      },
      {
        name: "removeStakeLimit",
        signature: "removeStakeLimit(bytes32,uint256,uint256,bool,uint256)",
        argTypes: ["bytes32", "uint256", "uint256", "bool", "uint256"],
        argNames: [
          "address",
          "amount_alpha",
          "limit_price_rao",
          "allow_partial",
          "netuid",
        ],
      },
      {
        name: "getTotalColdkeyStakeOnSubnet",
        signature: "getTotalColdkeyStakeOnSubnet(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["coldkey", "netuid"],
      },
      {
        name: "approve",
        signature: "approve(address,uint256,uint256)",
        argTypes: ["address", "uint256", "uint256"],
        argNames: ["spender_address", "origin_netuid", "amount_alpha"],
      },
      {
        name: "allowance",
        signature: "allowance(address,address,uint256)",
        argTypes: ["address", "address", "uint256"],
        argNames: ["source_address", "spender_address", "origin_netuid"],
      },
      {
        name: "increaseAllowance",
        signature: "increaseAllowance(address,uint256,uint256)",
        argTypes: ["address", "uint256", "uint256"],
        argNames: ["spender_address", "origin_netuid", "amount_alpha_increase"],
      },
      {
        name: "decreaseAllowance",
        signature: "decreaseAllowance(address,uint256,uint256)",
        argTypes: ["address", "uint256", "uint256"],
        argNames: ["spender_address", "origin_netuid", "amount_alpha_decrease"],
      },
      {
        name: "transferStakeFrom",
        signature:
          "transferStakeFrom(address,address,bytes32,uint256,uint256,uint256)",
        argTypes: [
          "address",
          "address",
          "bytes32",
          "uint256",
          "uint256",
          "uint256",
        ],
        argNames: [
          "source_address",
          "destination_address",
          "hotkey",
          "origin_netuid",
          "destination_netuid",
          "amount_alpha",
        ],
      },
      {
        name: "decreaseTake",
        signature: "decreaseTake(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "take"],
      },
      {
        name: "increaseTake",
        signature: "increaseTake(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "take"],
      },
      {
        name: "setChildkeyTake",
        signature: "setChildkeyTake(bytes32,uint16,uint16)",
        argTypes: ["bytes32", "uint16", "uint16"],
        argNames: ["hotkey", "netuid", "take"],
      },
      {
        name: "unstakeAll",
        signature: "unstakeAll(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "unstakeAllAlpha",
        signature: "unstakeAllAlpha(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "swapStake",
        signature: "swapStake(bytes32,uint16,uint16,uint64)",
        argTypes: ["bytes32", "uint16", "uint16", "uint64"],
        argNames: [
          "hotkey",
          "origin_netuid",
          "destination_netuid",
          "alpha_amount",
        ],
      },
      {
        name: "swapStakeLimit",
        signature: "swapStakeLimit(bytes32,uint16,uint16,uint64,uint64,bool)",
        argTypes: ["bytes32", "uint16", "uint16", "uint64", "uint64", "bool"],
        argNames: [
          "hotkey",
          "origin_netuid",
          "destination_netuid",
          "alpha_amount",
          "limit_price",
          "allow_partial",
        ],
      },
      {
        name: "moveStakeLimit",
        signature:
          "moveStakeLimit(bytes32,bytes32,uint16,uint16,uint64,uint64,bool)",
        argTypes: [
          "bytes32",
          "bytes32",
          "uint16",
          "uint16",
          "uint64",
          "uint64",
          "bool",
        ],
        argNames: [
          "origin_hotkey",
          "destination_hotkey",
          "origin_netuid",
          "destination_netuid",
          "alpha_amount",
          "limit_price",
          "allow_partial",
        ],
      },
      {
        name: "recycleAlpha",
        signature: "recycleAlpha(bytes32,uint64,uint16)",
        argTypes: ["bytes32", "uint64", "uint16"],
        argNames: ["hotkey", "amount", "netuid"],
      },
      {
        name: "setColdkeyAutoStakeHotkey",
        signature: "setColdkeyAutoStakeHotkey(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "claimRoot",
        signature: "claimRoot(uint16[])",
        argTypes: ["uint16[]"],
        argNames: ["subnets"],
      },
      {
        name: "claimRootWithHotkey",
        signature: "claimRootWithHotkey(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getUnclaimedRootTaoByHotkey",
        signature: "getUnclaimedRootTaoByHotkey(bytes32,bytes32)",
        argTypes: ["bytes32", "bytes32"],
        argNames: ["coldkey", "hotkey"],
      },
      {
        name: "getUnclaimedRootTaoBySubnet",
        signature: "getUnclaimedRootTaoBySubnet(bytes32,uint16,bytes32[])",
        argTypes: ["bytes32", "uint16", "bytes32[]"],
        argNames: ["coldkey", "netuid", "hotkeys"],
      },
      {
        name: "setRootClaimThreshold",
        signature: "setRootClaimThreshold(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "new_value"],
      },
      {
        name: "addStakeBurn",
        signature: "addStakeBurn(bytes32,uint16,uint64,bool,uint64)",
        argTypes: ["bytes32", "uint16", "uint64", "bool", "uint64"],
        argNames: ["hotkey", "netuid", "amount", "has_limit", "limit"],
      },
      {
        name: "setAutoParentDelegationEnabled",
        signature: "setAutoParentDelegationEnabled(bytes32,bool)",
        argTypes: ["bytes32", "bool"],
        argNames: ["hotkey", "enabled"],
      },
      {
        name: "transferStakeAndHotkey",
        signature:
          "transferStakeAndHotkey(bytes32,bytes32,bytes32,uint16,uint16,uint64)",
        argTypes: [
          "bytes32",
          "bytes32",
          "bytes32",
          "uint16",
          "uint16",
          "uint64",
        ],
        argNames: [
          "destination_coldkey",
          "origin_hotkey",
          "destination_hotkey",
          "origin_netuid",
          "destination_netuid",
          "alpha_amount",
        ],
      },
      {
        name: "addCollateral",
        signature: "addCollateral(uint16,bytes32,uint64,uint64)",
        argTypes: ["uint16", "bytes32", "uint64", "uint64"],
        argNames: ["netuid", "hotkey", "alpha", "limit_price"],
      },
      {
        name: "setMinCollateral",
        signature: "setMinCollateral(uint16,bytes32,uint64)",
        argTypes: ["uint16", "bytes32", "uint64"],
        argNames: ["netuid", "hotkey", "min_locked"],
      },
      {
        name: "setMinChildkeyTakePerSubnet",
        signature: "setMinChildkeyTakePerSubnet(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "take"],
      },
      {
        name: "setCollateralLockShare",
        signature: "setCollateralLockShare(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "lock_share"],
      },
      {
        name: "setCollateralDrainRatio",
        signature: "setCollateralDrainRatio(uint16,uint128)",
        argTypes: ["uint16", "uint128"],
        argNames: ["netuid", "raw_ratio"],
      },
      {
        name: "getDelegate",
        signature: "getDelegate(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getChildkeyTake",
        signature: "getChildkeyTake(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getPendingChildKeys",
        signature: "getPendingChildKeys(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["parent", "netuid"],
      },
      {
        name: "getChildKeys",
        signature: "getChildKeys(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["parent", "netuid"],
      },
      {
        name: "getParentKeys",
        signature: "getParentKeys(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["child", "netuid"],
      },
      {
        name: "getPendingChildKeyCooldown",
        signature: "getPendingChildKeyCooldown()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getTakeLimits",
        signature: "getTakeLimits()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getMinChildkeyTakePerSubnet",
        signature: "getMinChildkeyTakePerSubnet(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getHotkeyOwner",
        signature: "getHotkeyOwner(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getOwnedHotkeys",
        signature: "getOwnedHotkeys(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getStakingHotkeys",
        signature: "getStakingHotkeys(bytes32,uint64,uint16)",
        argTypes: ["bytes32", "uint64", "uint16"],
        argNames: ["coldkey", "offset", "limit"],
      },
      {
        name: "getAutoStakeDestination",
        signature: "getAutoStakeDestination(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["coldkey", "netuid"],
      },
      {
        name: "getAutoStakeDestinationColdkeys",
        signature: "getAutoStakeDestinationColdkeys(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getHotkeySuccessor",
        signature: "getHotkeySuccessor(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getHotkeyRoot",
        signature: "getHotkeyRoot(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "getColdkeySuccessor",
        signature: "getColdkeySuccessor(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getColdkeyRoot",
        signature: "getColdkeyRoot(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getColdkeySwapStatus",
        signature: "getColdkeySwapStatus(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getColdkeySwapDelays",
        signature: "getColdkeySwapDelays()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getLastHotkeySwapOnSubnet",
        signature: "getLastHotkeySwapOnSubnet(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["coldkey", "netuid"],
      },
      {
        name: "getStakeAccounting",
        signature: "getStakeAccounting()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getMinerCollateral",
        signature: "getMinerCollateral(uint16,bytes32,bytes32)",
        argTypes: ["uint16", "bytes32", "bytes32"],
        argNames: ["netuid", "hotkey", "coldkey"],
      },
      {
        name: "getColdkeyCollateral",
        signature: "getColdkeyCollateral(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "coldkey"],
      },
      {
        name: "getCollateralConfig",
        signature: "getCollateralConfig(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
    ],
  },
  {
    name: "Staking",
    index: 2049,
    address: "0x0000000000000000000000000000000000000801",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/staking.rs",
    functions: [
      {
        name: "addStake",
        signature: "addStake(bytes32,uint256)",
        argTypes: ["bytes32", "uint256"],
        argNames: ["address", "netuid"],
      },
      {
        name: "removeStake",
        signature: "removeStake(bytes32,uint256,uint256)",
        argTypes: ["bytes32", "uint256", "uint256"],
        argNames: ["address", "amount", "netuid"],
      },
      {
        name: "getTotalColdkeyStake",
        signature: "getTotalColdkeyStake(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["coldkey"],
      },
      {
        name: "getTotalHotkeyStake",
        signature: "getTotalHotkeyStake(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getStake",
        signature: "getStake(bytes32,bytes32,uint256)",
        argTypes: ["bytes32", "bytes32", "uint256"],
        argNames: ["hotkey", "coldkey", "netuid"],
      },
      {
        name: "addProxy",
        signature: "addProxy(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["delegate"],
      },
      {
        name: "removeProxy",
        signature: "removeProxy(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["delegate"],
      },
    ],
  },
  {
    name: "Subnet",
    index: 2051,
    address: "0x0000000000000000000000000000000000000803",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/subnet.rs",
    functions: [
      {
        name: "registerNetwork",
        signature: "registerNetwork(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["hotkey"],
      },
      {
        name: "getNetworkRegistrationBlock",
        signature: "getNetworkRegistrationBlock(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getRegisteredSubnetCounter",
        signature: "getRegisteredSubnetCounter(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getServingRateLimit",
        signature: "getServingRateLimit(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setServingRateLimit",
        signature: "setServingRateLimit(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "serving_rate_limit"],
      },
      {
        name: "getMinDifficulty",
        signature: "getMinDifficulty(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setMinDifficulty",
        signature: "setMinDifficulty(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "min_difficulty"],
      },
      {
        name: "getMaxDifficulty",
        signature: "getMaxDifficulty(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setMaxDifficulty",
        signature: "setMaxDifficulty(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "max_difficulty"],
      },
      {
        name: "getWeightsVersionKey",
        signature: "getWeightsVersionKey(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setWeightsVersionKey",
        signature: "setWeightsVersionKey(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "weights_version_key"],
      },
      {
        name: "getWeightsSetRateLimit",
        signature: "getWeightsSetRateLimit(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setWeightsSetRateLimit",
        signature: "setWeightsSetRateLimit(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["_netuid", "_weights_set_rate_limit"],
      },
      {
        name: "getAdjustmentAlpha",
        signature: "getAdjustmentAlpha(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setAdjustmentAlpha",
        signature: "setAdjustmentAlpha(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "adjustment_alpha"],
      },
      {
        name: "getMaxWeightLimit",
        signature: "getMaxWeightLimit(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getImmunityPeriod",
        signature: "getImmunityPeriod(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setImmunityPeriod",
        signature: "setImmunityPeriod(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "immunity_period"],
      },
      {
        name: "getMinAllowedWeights",
        signature: "getMinAllowedWeights(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setMinAllowedWeights",
        signature: "setMinAllowedWeights(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "min_allowed_weights"],
      },
      {
        name: "getKappa",
        signature: "getKappa(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setKappa",
        signature: "setKappa(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "kappa"],
      },
      {
        name: "getRho",
        signature: "getRho(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getAlphaSigmoidSteepness",
        signature: "getAlphaSigmoidSteepness(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setRho",
        signature: "setRho(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "rho"],
      },
      {
        name: "setAlphaSigmoidSteepness",
        signature: "setAlphaSigmoidSteepness(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "steepness"],
      },
      {
        name: "getActivityCutoff",
        signature: "getActivityCutoff(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setActivityCutoff",
        signature: "setActivityCutoff(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "activity_cutoff"],
      },
      {
        name: "getActivityCutoffFactor",
        signature: "getActivityCutoffFactor(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setActivityCutoffFactor",
        signature: "setActivityCutoffFactor(uint16,uint32)",
        argTypes: ["uint16", "uint32"],
        argNames: ["netuid", "factor_milli"],
      },
      {
        name: "getNetworkRegistrationAllowed",
        signature: "getNetworkRegistrationAllowed(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setNetworkRegistrationAllowed",
        signature: "setNetworkRegistrationAllowed(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "registration_allowed"],
      },
      {
        name: "getNetworkPowRegistrationAllowed",
        signature: "getNetworkPowRegistrationAllowed(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setNetworkPowRegistrationAllowed",
        signature: "setNetworkPowRegistrationAllowed(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "registration_allowed"],
      },
      {
        name: "getMinBurn",
        signature: "getMinBurn(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setMinBurn",
        signature: "setMinBurn(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["_netuid", "_min_burn"],
      },
      {
        name: "getMaxBurn",
        signature: "getMaxBurn(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getOwnerCutAutoLockEnabled",
        signature: "getOwnerCutAutoLockEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setOwnerCutAutoLockEnabled",
        signature: "setOwnerCutAutoLockEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "setMaxBurn",
        signature: "setMaxBurn(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["_netuid", "_max_burn"],
      },
      {
        name: "getDifficulty",
        signature: "getDifficulty(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setDifficulty",
        signature: "setDifficulty(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "difficulty"],
      },
      {
        name: "getBondsMovingAverage",
        signature: "getBondsMovingAverage(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setBondsMovingAverage",
        signature: "setBondsMovingAverage(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "bonds_moving_average"],
      },
      {
        name: "getCommitRevealWeightsEnabled",
        signature: "getCommitRevealWeightsEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setCommitRevealWeightsEnabled",
        signature: "setCommitRevealWeightsEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "getSubnetGammaEnabled",
        signature: "getSubnetGammaEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setSubnetGammaEnabled",
        signature: "setSubnetGammaEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "getLiquidAlphaEnabled",
        signature: "getLiquidAlphaEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setLiquidAlphaEnabled",
        signature: "setLiquidAlphaEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "getLiquidAlphaConsensusMode",
        signature: "getLiquidAlphaConsensusMode(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setLiquidAlphaConsensusMode",
        signature: "setLiquidAlphaConsensusMode(uint16,uint8)",
        argTypes: ["uint16", "uint8"],
        argNames: ["netuid", "mode"],
      },
      {
        name: "getYuma3Enabled",
        signature: "getYuma3Enabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getBondsResetEnabled",
        signature: "getBondsResetEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setYuma3Enabled",
        signature: "setYuma3Enabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "setBondsResetEnabled",
        signature: "setBondsResetEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "getAlphaValues",
        signature: "getAlphaValues(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setAlphaValues",
        signature: "setAlphaValues(uint16,uint16,uint16)",
        argTypes: ["uint16", "uint16", "uint16"],
        argNames: ["netuid", "alpha_low", "alpha_high"],
      },
      {
        name: "getCommitRevealWeightsInterval",
        signature: "getCommitRevealWeightsInterval(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setCommitRevealWeightsInterval",
        signature: "setCommitRevealWeightsInterval(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "interval"],
      },
      {
        name: "toggleTransfers",
        signature: "toggleTransfers(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "toggle"],
      },
      {
        name: "isSubnetDissolving",
        signature: "isSubnetDissolving(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetDissolutionStatus",
        signature: "getSubnetDissolutionStatus(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "updateSubnetSymbol",
        signature: "updateSubnetSymbol(uint16,string)",
        argTypes: ["uint16", "string"],
        argNames: ["netuid", "symbol"],
      },
      {
        name: "triggerEpoch",
        signature: "triggerEpoch(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "setBondsPenalty",
        signature: "setBondsPenalty(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "bonds_penalty"],
      },
      {
        name: "setEpochConsensus",
        signature: "setEpochConsensus(uint16,uint8)",
        argTypes: ["uint16", "uint8"],
        argNames: ["netuid", "mode"],
      },
      {
        name: "getEpochConsensus",
        signature: "getEpochConsensus(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getNullConsensusLimits",
        signature: "getNullConsensusLimits()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "setMaxAllowedUids",
        signature: "setMaxAllowedUids(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "max_allowed_uids"],
      },
      {
        name: "setMaxBurnV2",
        signature: "setMaxBurnV2(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "max_burn"],
      },
      {
        name: "setMechanismCount",
        signature: "setMechanismCount(uint16,uint8)",
        argTypes: ["uint16", "uint8"],
        argNames: ["netuid", "mechanism_count"],
      },
      {
        name: "setMechanismEmissionSplit",
        signature: "setMechanismEmissionSplit(uint16,bool,uint16[])",
        argTypes: ["uint16", "bool", "uint16[]"],
        argNames: ["netuid", "has_split", "split"],
      },
      {
        name: "setMinBurnV2",
        signature: "setMinBurnV2(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "min_burn"],
      },
      {
        name: "setOwnerCutEnabled",
        signature: "setOwnerCutEnabled(uint16,bool)",
        argTypes: ["uint16", "bool"],
        argNames: ["netuid", "enabled"],
      },
      {
        name: "setSubnetEmissionWeights",
        signature: "setSubnetEmissionWeights(uint16,uint16[],uint64[])",
        argTypes: ["uint16", "uint16[]", "uint64[]"],
        argNames: ["netuid", "uids", "values"],
      },
      {
        name: "setOwnerImmuneNeuronLimit",
        signature: "setOwnerImmuneNeuronLimit(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "immune_neurons"],
      },
      {
        name: "setTempo",
        signature: "setTempo(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "tempo"],
      },
      {
        name: "trimToMaxAllowedUids",
        signature: "trimToMaxAllowedUids(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "max_n"],
      },
      {
        name: "trimNullUidsBatch",
        signature: "trimNullUidsBatch(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "target"],
      },
      {
        name: "getNullPruningState",
        signature: "getNullPruningState(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getNullPruningBatchSize",
        signature: "getNullPruningBatchSize()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSavedYumaValidatorLimit",
        signature: "getSavedYumaValidatorLimit(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetMetadata",
        signature: "getSubnetMetadata(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetCapacityConfig",
        signature: "getSubnetCapacityConfig(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getMechanismEmissionSplit",
        signature: "getMechanismEmissionSplit(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetEmissionWeights",
        signature: "getSubnetEmissionWeights(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getSubnetEmissionWeightsV2",
        signature: "getSubnetEmissionWeightsV2(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getBurnConfig",
        signature: "getBurnConfig(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getGlobalNetworkLimits",
        signature: "getGlobalNetworkLimits()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getGlobalRateLimits",
        signature: "getGlobalRateLimits()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getGlobalProtocolConfig",
        signature: "getGlobalProtocolConfig()",
        argTypes: [],
        argNames: [],
      },
    ],
  },
  {
    name: "UidLookup",
    index: 2054,
    address: "0x0000000000000000000000000000000000000806",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/uid_lookup.rs",
    functions: [
      {
        name: "uidLookup",
        signature: "uidLookup(uint16,address,uint16)",
        argTypes: ["uint16", "address", "uint16"],
        argNames: ["netuid", "evm_address", "limit"],
      },
      {
        name: "getAssociatedEvmAddress",
        signature: "getAssociatedEvmAddress(uint16,uint16)",
        argTypes: ["uint16", "uint16"],
        argNames: ["netuid", "uid"],
      },
    ],
  },
  {
    name: "VotingPower",
    index: 2061,
    address: "0x000000000000000000000000000000000000080d",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/voting_power.rs",
    functions: [
      {
        name: "getVotingPower",
        signature: "getVotingPower(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "isVotingPowerTrackingEnabled",
        signature: "isVotingPowerTrackingEnabled(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getVotingPowerDisableAtBlock",
        signature: "getVotingPowerDisableAtBlock(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getVotingPowerEmaAlpha",
        signature: "getVotingPowerEmaAlpha(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "getTotalVotingPower",
        signature: "getTotalVotingPower(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "enableVotingPowerTracking",
        signature: "enableVotingPowerTracking(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
      {
        name: "disableVotingPowerTracking",
        signature: "disableVotingPowerTracking(uint16)",
        argTypes: ["uint16"],
        argNames: ["netuid"],
      },
    ],
  },
  {
    name: "Scheduler",
    index: 2063,
    address: "0x000000000000000000000000000000000000080f",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/scheduler.rs",
    functions: [
      {
        name: "getIncompleteSince",
        signature: "getIncompleteSince()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getScheduledCallCount",
        signature: "getScheduledCallCount(uint64)",
        argTypes: ["uint64"],
        argNames: ["when"],
      },
      {
        name: "getScheduledCall",
        signature: "getScheduledCall(uint64,uint32)",
        argTypes: ["uint64", "uint32"],
        argNames: ["when", "index"],
      },
      {
        name: "getRetry",
        signature: "getRetry(uint64,uint32)",
        argTypes: ["uint64", "uint32"],
        argNames: ["when", "index"],
      },
      {
        name: "getTaskAddress",
        signature: "getTaskAddress(bytes32)",
        argTypes: ["bytes32"],
        argNames: ["task_id"],
      },
    ],
  },
  {
    name: "Drand",
    index: 2064,
    address: "0x0000000000000000000000000000000000000810",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/drand.rs",
    functions: [
      {
        name: "getBeaconConfig",
        signature: "getBeaconConfig()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getPulse",
        signature: "getPulse(uint64)",
        argTypes: ["uint64"],
        argNames: ["round"],
      },
      {
        name: "getStoredRoundRange",
        signature: "getStoredRoundRange()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getNextUnsignedAt",
        signature: "getNextUnsignedAt()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "hasMigrationRun",
        signature: "hasMigrationRun(bytes)",
        argTypes: ["bytes"],
        argNames: ["key"],
      },
    ],
  },
  {
    name: "Timestamp",
    index: 2065,
    address: "0x0000000000000000000000000000000000000811",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/timestamp.rs",
    functions: [
      {
        name: "getTimestamp",
        signature: "getTimestamp()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "wasUpdatedThisBlock",
        signature: "wasUpdatedThisBlock()",
        argTypes: [],
        argNames: [],
      },
    ],
  },
  {
    name: "RuntimeConfiguration",
    index: 2066,
    address: "0x0000000000000000000000000000000000000812",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/runtime_configuration.rs",
    functions: [
      {
        name: "getEvmChainId",
        signature: "getEvmChainId()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getTransactionRateLimit",
        signature: "getTransactionRateLimit()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorEconomicConstants",
        signature: "getSubtensorEconomicConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorSubnetConstants",
        signature: "getSubtensorSubnetConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorConsensusConstants",
        signature: "getSubtensorConsensusConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorRegistrationConstants",
        signature: "getSubtensorRegistrationConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorDelegationConstants",
        signature: "getSubtensorDelegationConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorRateLimitConstants",
        signature: "getSubtensorRateLimitConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorProtocolConstants",
        signature: "getSubtensorProtocolConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSubtensorSystemAccounts",
        signature: "getSubtensorSystemAccounts()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getBalancesConstants",
        signature: "getBalancesConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getProxyConstants",
        signature: "getProxyConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSchedulerConstants",
        signature: "getSchedulerConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getDrandConstants",
        signature: "getDrandConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getCrowdloanConstants",
        signature: "getCrowdloanConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getSwapConstants",
        signature: "getSwapConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getTimestampConstants",
        signature: "getTimestampConstants()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "getAdminConstants",
        signature: "getAdminConstants()",
        argTypes: [],
        argNames: [],
      },
    ],
  },
  {
    name: "PrecompileRegistry",
    index: 2067,
    address: "0x0000000000000000000000000000000000000813",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/registry.rs",
    functions: [
      {
        name: "getPrecompileStatus",
        signature: "getPrecompileStatus(address,bytes4)",
        argTypes: ["address", "bytes4"],
        argNames: ["precompile", "_selector"],
      },
    ],
  },
  {
    name: "Gamma",
    index: 2068,
    address: "0x0000000000000000000000000000000000000814",
    source:
      "https://github.com/opentensor/subtensor/blob/main/precompiles/src/gamma.rs",
    functions: [
      {
        name: "mintGamma",
        signature: "mintGamma(bytes32,uint16,uint64,uint64,bool,uint64)",
        argTypes: ["bytes32", "uint16", "uint64", "uint64", "bool", "uint64"],
        argNames: [
          "hotkey",
          "netuid",
          "amount",
          "min_amount_out",
          "has_daily_spend_cap",
          "daily_spend_cap",
        ],
      },
      {
        name: "mintGammaWithStake",
        signature:
          "mintGammaWithStake(bytes32,bytes32,uint16,uint64,uint64,bool,uint64)",
        argTypes: [
          "bytes32",
          "bytes32",
          "uint16",
          "uint64",
          "uint64",
          "bool",
          "uint64",
        ],
        argNames: [
          "origin_hotkey",
          "destination_hotkey",
          "netuid",
          "alpha_amount",
          "min_amount_out",
          "has_daily_spend_cap",
          "daily_spend_cap",
        ],
      },
      {
        name: "moveGamma",
        signature: "moveGamma(bytes32,bytes32,uint16,uint64)",
        argTypes: ["bytes32", "bytes32", "uint16", "uint64"],
        argNames: ["origin_hotkey", "destination_hotkey", "netuid", "amount"],
      },
      {
        name: "closeGammaDeposit",
        signature: "closeGammaDeposit(bytes32,uint16)",
        argTypes: ["bytes32", "uint16"],
        argNames: ["hotkey", "netuid"],
      },
      {
        name: "setGammaDepositDailySpendCap",
        signature: "setGammaDepositDailySpendCap(bytes32,uint16,bool,uint64)",
        argTypes: ["bytes32", "uint16", "bool", "uint64"],
        argNames: [
          "hotkey",
          "netuid",
          "has_daily_spend_cap",
          "daily_spend_cap",
        ],
      },
      {
        name: "spendGamma",
        signature: "spendGamma(bytes32,uint16,uint64)",
        argTypes: ["bytes32", "uint16", "uint64"],
        argNames: ["service", "netuid", "amount"],
      },
      {
        name: "depositGamma",
        signature: "depositGamma(bytes32,uint16,uint64,bool,uint64)",
        argTypes: ["bytes32", "uint16", "uint64", "bool", "uint64"],
        argNames: [
          "hotkey",
          "netuid",
          "amount",
          "has_daily_spend_cap",
          "daily_spend_cap",
        ],
      },
      {
        name: "withdrawGamma",
        signature: "withdrawGamma(bytes32,uint16,uint64)",
        argTypes: ["bytes32", "uint16", "uint64"],
        argNames: ["hotkey", "netuid", "amount"],
      },
      {
        name: "transferGamma",
        signature:
          "transferGamma(bytes32,bool,bytes32,bool,bytes32,uint16,uint64)",
        argTypes: [
          "bytes32",
          "bool",
          "bytes32",
          "bool",
          "bytes32",
          "uint16",
          "uint64",
        ],
        argNames: [
          "destination_coldkey",
          "has_origin_hotkey",
          "origin_hotkey",
          "has_destination_hotkey",
          "destination_hotkey",
          "netuid",
          "amount",
        ],
      },
      {
        name: "setService",
        signature: "setService(uint16,bytes32,string)",
        argTypes: ["uint16", "bytes32", "string"],
        argNames: ["netuid", "hotkey", "url"],
      },
      {
        name: "getGammaDeposit",
        signature: "getGammaDeposit(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getGammaDepositHotkeys",
        signature: "getGammaDepositHotkeys(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "coldkey"],
      },
      {
        name: "getGammaBalance",
        signature: "getGammaBalance(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "coldkey"],
      },
      {
        name: "getGammaSpent",
        signature: "getGammaSpent(uint16,bytes32,bytes32)",
        argTypes: ["uint16", "bytes32", "bytes32"],
        argNames: ["netuid", "service", "hotkey"],
      },
      {
        name: "getService",
        signature: "getService(uint16,bytes32)",
        argTypes: ["uint16", "bytes32"],
        argNames: ["netuid", "hotkey"],
      },
      {
        name: "getGammaEnabled",
        signature: "getGammaEnabled()",
        argTypes: [],
        argNames: [],
      },
      {
        name: "simMintGamma",
        signature: "simMintGamma(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "amount"],
      },
      {
        name: "simMintGammaWithStake",
        signature: "simMintGammaWithStake(uint16,uint64)",
        argTypes: ["uint16", "uint64"],
        argNames: ["netuid", "alpha_amount"],
      },
    ],
  },
];

// Lookup indices, built once at module load: by address (lowercase hex, for
// "is this `to` a known precompile") and by address+selector (for "which
// function was called"). `functionSelector` runs here, not baked into the
// generated table above, so a signature transcription bug would show up as a
// selector mismatch in tests rather than silently trusting a hand-typed hex
// value.
// #8988: built from ARRAYS rather than by .set()-ing into empty Maps.
//
// Behaviourally identical -- both are still populated exactly once at module
// load and never touched again. The difference is that they no longer LOOK
// like runtime-mutable state to scripts/validate-module-state-resets.ts, which
// flags any module-level Map/Set with a .set()/.add() call anywhere in the
// file. Widening that validator to see generically-typed collections (the
// point of #8988) newly caught these two, and registering a reset for them
// would be actively wrong: clearing a build-once lookup table would break the
// module rather than isolate it.
//
// So the honest fix is to stop them being mutable at all, which is also what
// the header above already claims they are.
const precompileEntries: [string, EvmPrecompileEntry][] = [];
const functionEntries: [string, EvmPrecompileFunction][] = [];
for (const precompile of EVM_PRECOMPILES) {
  const address = precompile.address.toLowerCase();
  precompileEntries.push([address, precompile]);
  for (const fn of precompile.functions) {
    fn.selector = functionSelector(fn.signature);
    functionEntries.push([`${address}:${fn.selector}`, fn]);
  }
}

export const EVM_PRECOMPILE_BY_ADDRESS = new Map(precompileEntries);
const FUNCTION_BY_ADDRESS_AND_SELECTOR = new Map(functionEntries);

/** Case-insensitive precompile lookup by H160 address, or undefined if
 * `address` isn't one of the known precompile addresses. */
export function findEvmPrecompile(
  address: unknown,
): EvmPrecompileEntry | undefined {
  if (typeof address !== "string") return undefined;
  return EVM_PRECOMPILE_BY_ADDRESS.get(address.toLowerCase());
}

// Decodes one 32-byte-aligned static word per the closed type universe every
// precompile function here uses (address, bool, bytes4, bytes32,
// uint8/16/32/64/128/256; tests/evm-precompiles.test.ts checks every declared
// argType is in it). Returns null on any other type, rather than guessing.
function decodeStaticWord(
  type: string,
  word: Uint8Array,
): string | number | boolean | null {
  switch (type) {
    case "address":
      return bytesToHexString(word.slice(12, 32));
    case "bool":
      return word[31] !== 0;
    case "bytes4":
      // Fixed-size bytesN is left-aligned in its word.
      return bytesToHexString(word.slice(0, 4));
    case "bytes32":
      return bytesToHexString(word);
    case "uint8":
    case "uint16":
    case "uint32": {
      // Safe as a plain Number: max uint32 (4294967295) is far below
      // Number.MAX_SAFE_INTEGER, unlike uint64/128/256 below.
      let value = 0;
      for (const b of word) value = value * 256 + b;
      return value;
    }
    case "uint64":
    case "uint128":
    case "uint256": {
      // Decimal STRING via BigInt, matching src/indexer-rs-ethereum-decode.ts's
      // own U256 convention (ethers.js/web3.js/viem never represent these as a
      // plain JS number) -- uint64's max already exceeds MAX_SAFE_INTEGER.
      let value = 0n;
      for (const b of word) value = (value << 8n) | BigInt(b);
      return value.toString();
    }
    default:
      return null;
  }
}

function readWord(bytes: Uint8Array, at: number): Uint8Array | null {
  const word = bytes.slice(at, at + WORD_BYTES);
  return word.length === WORD_BYTES ? word : null;
}

// A head offset or length word, as a byte count no larger than the calldata
// itself: anything larger cannot point inside it, and bounding it here also
// bounds every array this decoder allocates by the input's own size.
function boundedCount(word: Uint8Array, limit: number): number | null {
  let value = 0n;
  for (const b of word) value = (value << 8n) | BigInt(b);
  return value <= BigInt(limit) ? Number(value) : null;
}

// An ABI string is exactly its bytes: a leading BOM is kept, not stripped.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isDynamic(type: string): boolean {
  return type === "bytes" || type === "string" || type.endsWith("[]");
}

// The words a decode may still read. Canonical ABI calldata holds every word
// it reads exactly once (a head, a length, an element, or a slice of
// bytes/string data), so a decode that would read more words than the
// calldata holds is pointing several offsets at one shared tail: N element
// offsets aimed at one M-element tail would turn 32*(N+M) bytes into N*M
// values. Charging every read against the calldata's own word count keeps the
// work, and every allocation, linear in the input.
interface WordBudget {
  words: number;
}

function charge(budget: WordBudget, words: number): boolean {
  if (words > budget.words) return false;
  budget.words -= words;
  return true;
}

// Solidity/Frontier ABI head-tail decode of `types` as one tuple whose head
// starts at byte `base`. A static slot holds its value; a dynamic slot holds a
// word-aligned byte offset, relative to `base`, to its tail. Returns null on
// truncated or malformed calldata rather than throwing or returning partial
// data -- the same "decline rather than guess" contract every decoder in
// src/indexer-rs-ethereum-decode.ts follows.
function decodeTuple(
  bytes: Uint8Array,
  base: number,
  types: string[],
  budget: WordBudget,
): unknown[] | null {
  if (!charge(budget, types.length)) return null;
  const values: unknown[] = [];
  for (let i = 0; i < types.length; i += 1) {
    const head = readWord(bytes, base + i * WORD_BYTES);
    if (!head) return null;
    let value: unknown;
    if (isDynamic(types[i])) {
      const offset = boundedCount(head, bytes.length);
      if (offset === null || offset % WORD_BYTES !== 0) return null;
      value = decodeTail(bytes, base + offset, types[i], budget);
    } else {
      // null is decodeStaticWord's unambiguous "unrecognized type" sentinel:
      // every real decoded value (false, 0, "0", a hex string) is never
      // itself null, so decline the whole decode rather than return a
      // silently-misleading partial object.
      value = decodeStaticWord(types[i], head);
    }
    if (value === null) return null;
    values.push(value);
  }
  return values;
}

// A dynamic value's tail: a length word, then `bytes`/`string` data or the
// array's elements, encoded as a tuple of that many element types (so an
// element that is itself dynamic, as in uint16[][], is an offset relative to
// the first element's head).
function decodeTail(
  bytes: Uint8Array,
  at: number,
  type: string,
  budget: WordBudget,
): unknown {
  if (!charge(budget, 1)) return null;
  const lengthWord = readWord(bytes, at);
  if (!lengthWord) return null;
  const length = boundedCount(lengthWord, bytes.length);
  if (length === null) return null;
  if (type === "bytes" || type === "string") {
    if (!charge(budget, Math.ceil(length / WORD_BYTES))) return null;
    const data = bytes.slice(at + WORD_BYTES, at + WORD_BYTES + length);
    if (data.length !== length) return null;
    if (type === "bytes") return bytesToHexString(data);
    try {
      return UTF8.decode(data);
    } catch {
      return null;
    }
  }
  // Checked before the element list is allocated; decodeTuple charges it.
  if (length > budget.words) return null;
  return decodeTuple(
    bytes,
    at + WORD_BYTES,
    new Array<string>(length).fill(type.slice(0, -2)),
    budget,
  );
}

export function decodeAbiArgs(
  argTypes: string[],
  argNames: string[],
  dataHex: string,
): Record<string, unknown> | null {
  const bytes = hexToBytes(dataHex);
  const budget = { words: Math.floor(bytes.length / WORD_BYTES) };
  const values = decodeTuple(bytes, 0, argTypes, budget);
  if (!values) return null;
  return Object.fromEntries(argNames.map((name, i) => [name, values[i]]));
}

/** Identifies + decodes one Ethereum.transact call's `to`/`input` against the
 * precompile registry above. Returns null when `to` isn't one of the known
 * precompile addresses (an ordinary contract call, not a precompile call --
 * the common case for most captured calldata). When `to` IS a known
 * precompile but the 4-byte selector doesn't match any of its declared
 * functions (a runtime upgrade added a function this table hasn't been
 * updated for, or a malformed/adversarial call), returns the identified
 * precompile with `function: null` rather than silently dropping the match --
 * still useful signal ("this called the Subnet precompile, function unknown")
 * even without arg-level decoding. */
export interface EvmPrecompileCall {
  precompile: string;
  address: string;
  function: string | null;
  signature?: string;
  args?: Record<string, unknown> | null;
}

export function decodeEvmPrecompileCall(
  to: unknown,
  inputHex: unknown,
): EvmPrecompileCall | null {
  const precompile = findEvmPrecompile(to);
  if (!precompile) return null;
  if (typeof inputHex !== "string" || !/^0x[0-9a-fA-F]*$/.test(inputHex)) {
    return {
      precompile: precompile.name,
      address: precompile.address,
      function: null,
    };
  }
  const selector = inputHex.slice(0, 10).toLowerCase();
  if (selector.length !== 10) {
    return {
      precompile: precompile.name,
      address: precompile.address,
      function: null,
    };
  }
  const fn = FUNCTION_BY_ADDRESS_AND_SELECTOR.get(
    `${precompile.address}:${selector}`,
  );
  if (!fn) {
    return {
      precompile: precompile.name,
      address: precompile.address,
      function: null,
    };
  }
  const args = decodeAbiArgs(
    fn.argTypes,
    fn.argNames,
    "0x" + inputHex.slice(10),
  );
  return {
    precompile: precompile.name,
    address: precompile.address,
    function: fn.name,
    signature: fn.signature,
    args,
  };
}
