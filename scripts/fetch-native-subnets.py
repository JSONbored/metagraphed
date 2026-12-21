#!/usr/bin/env python3
import argparse
import json
import os
from datetime import datetime, timezone


def to_rao_exact(balance):
    """Extract the exact rao integer from a Balance, for sum-then-convert
    aggregation. Summing already-float-converted TAO values (the prior
    approach) compounds double-precision rounding across every per-UID entry
    before the total is even computed; summing rao (Python int, arbitrary
    precision) first and converting once at the end avoids that entirely
    (metagraphed#2921). Falls back to a best-effort rao estimate for plain
    numbers (never expected in practice — MetagraphInfo's per-UID arrays are
    Balance objects — but keeps this defensive like to_tao)."""
    if balance is None:
        return None
    try:
        return balance.rao
    except AttributeError:
        try:
            return int(round(float(balance) * 1_000_000_000))
        except (TypeError, ValueError):
            return None


def rao_to_tao_exact(rao):
    """Whole/remainder split so the integer TAO part is always exact, only
    crossing to a float for the sub-TAO remainder (metagraphed#2921)."""
    if rao is None:
        return None
    whole = rao // 1_000_000_000
    remainder = (rao % 1_000_000_000) / 1e9
    return whole + remainder


def to_tao_exact(balance):
    """Single-value equivalent of to_rao_exact + rao_to_tao_exact, for fields
    that aren't aggregated (registration_cost_tao, alpha_price_tao, pool
    reserves, etc.) — same exact-conversion guarantee as to_tao without ever
    routing through Balance.__float__/.tao internally (metagraphed#2921)."""
    return rao_to_tao_exact(to_rao_exact(balance))


# --- v440 emission-pipeline inputs (#8743) --------------------------------
#
# Pin the per-subnet maps, network settings and runtime calls to one block.
# Each map is read across all netuids in one state_queryStorageAt request.
#
# #8743's version of this comment said the bulk get_all_metagraphs_info call
# already carried everything stage 1-8 needs beyond five items. That was true
# of the VALUES and false of the instants: the bulk call runs at its own
# height, so taking moving_price and registration_allowed from it left stage
# 1's input and stage 0's last gate straddling a block boundary from the reads
# they are combined with. #8744 pins both here. The gate parameters were not
# captured at any height at all.
#
# Keys are assembled from HARDCODED twox128 constants rather than hashed at
# runtime: the digests are fixed for the life of the pallet, and hashing them
# here would pull xxhash into an environment (uvx --from bittensor) that does
# not currently provide it. Same approach as src/subnet-burn.ts.

# twox128("SubtensorModule")
SUBTENSOR_PALLET_PREFIX = "658faa385070e074c85bf6b568cf0555"

# twox128(<item>) for each per-netuid map. All Identity-hashed, so the key
# suffix is the bare netuid as u16 little-endian with no hashing.
PIPELINE_STORAGE_ITEMS = {
    "miner_burned": "1eac6222ebba7feba4ca36a94736815e",
    "emission_enabled": "c97bb5c5631e5f593b5bd2da84a5fa16",
    "excess_tao": "857b0a5b920bc5e41cb0695a4b7d38e7",
    "first_emission_block": "e4cfee4e36f2419d8863a3fda65c428f",
    "subtoken_enabled": "e9348e9224ea06c9c2da12ce69e619c5",
    # The three emission channels are read from STORAGE rather than off
    # MetagraphInfo, even though the bulk call carries all three.
    # get_all_metagraphs_info runs at its own height, and mixing it with the
    # pinned reads above straddles a block boundary: measured 2026-07-31, the
    # mixed form put Σ(tao_in + excess) 898 rao off the issuance-derived block
    # emission, against 54 rao when every term comes from one block. Both are
    # small, but only the second is the fixed-point granularity -- the first is
    # just two different instants being added together.
    "tao_in_emission": "dd62ae7237581e8f6a684f1ecae06215",
    "alpha_in_emission": "1905df3b2516a166b6f9fba54fef1cd8",
    "alpha_out_emission": "25257fbc5458419b7bc7e8c44c521521",
    # STAGE 1'S INPUT AND STAGE 0'S LAST GATE, added by #8744 for the same
    # reason the three channels above are here rather than off MetagraphInfo.
    #
    # The bulk call carries both (as moving_price and registration_allowed) and
    # #8743 took them from there, which left the pipeline's MOST important
    # input -- the one every share is computed from -- at a different instant
    # than the reads it is combined with. #8749's harness reads both from
    # storage at its pinned block, so a surface built on the bulk-call values
    # would disagree with the harness that exists to hold it, and ADR 0023
    # decision 3 binds the two together.
    #
    # The moving price is the pipeline's stage-1 input and nothing else: it is
    # not the alpha price, which is the runtime's ALPHA_PRICE_RUNTIME_CALL,
    # read at this same block.
    "moving_price": "1abf1b0f4fd14f7b72ee50f9d91d5915",
    "registration_allowed": "d5fe74da02c7b4bbb340fb368eee3e77",
}

# Network-level keys, queried together at the same block as the maps.
GATE_PARAM_STORAGE_ITEMS = {
    "emission_gate_bar": "7c9b0d2964cc73e7519676c3cc4d5df9",
    "emission_bar_quantile": "a772007dde2ed63e0f21b5f9d7f16650",
    "emission_gate_exponent": "88c70e8dd0cf4af3aeb977ba2eee1df4",
}

BAR_RANK_KEY = "d33bd686290d014475513443305882be"
STAKER_YIELD_EMA_KEY = "c65fe1b7623e85ea354c801b31ae35f8"
REMOVAL_STORAGE_ITEMS = {
    "tao_burned_last_block": "2691b8e1bf51be46f2d523e670d5ec1c",
    "tao_recycled_last_block": "e150f83c641b0a98017a2dd1122d5ab9",
    "issuance_accounting_gap": "c4e932510daf776c59b31dac102cd9b7",
    "staker_yield_half_life_blocks": "89db9ac8a3964344aae4ef9860d9772e",
    "tao_removal_mode": "c85fdcb5bca625dcbfbc4618b50fd8cd",
    "total_tao_burned": "4c64018ba8475248d0e12a4c69d89bac",
    "total_tao_recycled": "5ebed771c1b5aa7118785d812b018b98",
    "pool_liquidity_tax_bps": "4df25233a2007b4979f87ea9f5743bd7",
}
FLOW_STORAGE_ITEMS = {
    "price_gate_enabled": "b4353bd5456314c5ed1d7748b084f53b",
    "flow_gate_enabled": "149f01a569cc4873a0761e0c879a6681",
    "flow_price_maturity_lambda": "9b24bb18707a6bd091cf9df29f2361f2",
}
GATE_RUNTIME_CALL = "SubnetInfoRuntimeApi_get_all_emission_gate_info"
CREDITED_FLOW_RUNTIME_CALL = "SubnetInfoRuntimeApi_get_all_credited_flow"
FLOW_PARAMS_RUNTIME_CALL = "SubnetInfoRuntimeApi_get_flow_params"
PENDING_POOL_TAX_KEY = "0600f524fd5f543c88470e23c93948a9"

# twox128("TotalIssuance"). The ONLY correct source for block emission -- the
# BlockEmission storage item reads a stale 1.0 TAO and must never be used.
TOTAL_ISSUANCE_STORAGE_KEY = (
    "0x" + SUBTENSOR_PALLET_PREFIX + "57c875e4cff74148e4628f264b974c80"
)

# MinerBurned is U96F32: a 128-bit word scaled by 2**32, NOT rao. Read as rao
# it lands ~4e9 out, which is the error that put an earlier reconstruction's
# mean share error at 5.4e-4 instead of 4.3e-8. Verified 2026-07-31 against
# finney: every non-zero value falls in (0, 1] with a maximum of exactly 1.0,
# which is what a fraction looks like and what a misscaled amount does not.
U96F32_SCALE = 2**32

# EmissionGateBar, EmissionBarQuantile and EmissionGateExponent are scaled by
# 2**64, a DIFFERENT width from MinerBurned's U96F32 above. Two fixed-point
# widths in one pallet is a trap -- reading MinerBurned at the wrong one is what
# put the first reconstruction at 5.4e-4 -- so they are two named scales, never
# one helper with a width argument.
#
# SubnetMovingPrice was in this group until #9224 and does NOT belong: it is
# I96F32 like MinerBurned, so it was published 2**32 too small. It went
# unnoticed because the reconstruction only uses it as a ratio against the other
# subnets' values, where a uniform factor cancels -- unlike MinerBurned's, whose
# error did not cancel and so was caught at once.
U64F64_SCALE = 2**64


# SwapRuntimeApi::current_alpha_price_all() -> Vec<{netuid: u16, price: u64}>,
# the price in rao of TAO per alpha: what current_alpha_price(netuid) answers
# for each subnet, the swap pallet's own weighted price over the two reserves.
# The published alpha_price_tao is this, not SubnetMovingPrice: a parity check
# against the archive on 2026-12-03 found the moving average off the runtime's
# price on 131 of 131 subnets (0.6% at the median, 99.8% at worst).
ALPHA_PRICE_RUNTIME_CALL = "SwapRuntimeApi_current_alpha_price_all"


def _subnet_records(raw, width, max_count, *, canonical=False):
    """SCALE Vec with fixed-width rows beginning with a little-endian NetUid."""
    if not isinstance(raw, str) or len(raw) > 10 + 2 * width * max_count:
        return None
    if not raw.startswith("0x"):
        return None
    try:
        data = bytes.fromhex(raw[2:])
    except ValueError:
        return None
    if not data or len(raw) != 2 + len(data) * 2:
        return None
    mode = data[0] & 3
    if mode == 0:
        count, offset = data[0] >> 2, 1
    elif mode == 1 and len(data) >= 2:
        count, offset = int.from_bytes(data[:2], "little") >> 2, 2
    elif mode == 2 and len(data) >= 4:
        count, offset = int.from_bytes(data[:4], "little") >> 2, 4
    else:
        return None
    if count > max_count or len(data) != offset + count * width:
        return None
    if canonical and offset != (1 if count < 64 else 2 if count < 16384 else 4):
        return None
    records = {}
    for at in range(offset, len(data), width):
        netuid = int.from_bytes(data[at : at + 2], "little")
        if netuid in records:
            return None
        records[netuid] = data[at + 2 : at + width]
    return records


def decode_subnet_prices(raw):
    """current_alpha_price_all as {netuid: price in rao}."""
    records = _subnet_records(raw, 10, 65536)
    if records is None:
        return None
    return {uid: int.from_bytes(value, "little") for uid, value in records.items()}


def _fixed_text(word, *, signed=False, fraction=64):
    """Exact decimal text for SCALE fixed-point words, matching fixedPointText."""
    bits = int.from_bytes(word, "little", signed=signed)
    whole, part = divmod(abs(bits), 1 << fraction)
    digits = str(part * 5**fraction).zfill(fraction).rstrip("0")
    sign = "-" if bits < 0 else ""
    return f"{sign}{whole}" + (f".{digits}" if digits else "")


def decode_emission_gates(raw, flow_enabled):
    """Subtensor v509/v600 rpc_info/flow_info.rs: Vec<EmissionGateInfo>.

    After NetUid the runtime returns five U64F64 values, a u16 rank and
    two more U64F64 values. Keep the whole inspection alongside the numeric
    inputs used in the replay. The runtime owns the changing rank formula.
    """
    records = _subnet_records(raw, 2 + 5 * 16 + 2 + 2 * 16, 4096)
    if records is None:
        raise ValueError("Invalid emission gate inspection")
    result = {}
    for uid, row in records.items():
        fields = {
            "emission_gate": {
                "raw_price_tao": _fixed_text(row[:16]),
                "unmatured_rao": _fixed_text(row[16:32]),
                "initial_funding_rao": _fixed_text(row[32:48]),
                "effective_price_tao": _fixed_text(row[48:64]),
                "price_gate_multiplier": _fixed_text(row[64:80]),
                "flow_rank": int.from_bytes(row[80:82], "little"),
                "flow_gate_multiplier": _fixed_text(row[82:98]),
                "final_weight": _fixed_text(row[98:114]),
            },
            "emission_effective_price": int.from_bytes(row[48:64], "little") / U64F64_SCALE,
        }
        if flow_enabled:
            fields["emission_flow_gate_multiplier"] = int.from_bytes(row[82:98], "little") / U64F64_SCALE
        result[uid] = fields
    return result


def decode_credited_flow(raw):
    """v509/v600 ranked and unranked non-root rows, keyed by subnet."""
    records = _subnet_records(raw, 2 + 3 * 16 + 2, 4095, canonical=True)
    if records is None or any(not 1 <= uid <= 4095 for uid in records):
        raise ValueError("Invalid credited flow inspection")
    return {
        uid: {
            "net_rao": str(int.from_bytes(row[:16], "little", signed=True)),
            "unmatured_rao": _fixed_text(row[16:32]),
            "credited_rao": _fixed_text(row[32:48], signed=True, fraction=32),
            "flow_rank": int.from_bytes(row[48:50], "little"),
        }
        for uid, row in records.items()
    }


def decode_flow_params(raw):
    """FlowParams starts with Option<u64>, followed by 124 fixed bytes."""
    if not isinstance(raw, str) or not raw.startswith("0x") or len(raw) not in (252, 268):
        raise ValueError("Invalid flow parameters length")
    data = bytes.fromhex(raw[2:])
    if len(data) * 2 + 2 != len(raw) or (data[0], len(data)) not in ((0, 125), (1, 133)):
        raise ValueError("Invalid flow start block")
    body = data[-124:]
    if body[0] > 1 or body[1] > 1:
        raise ValueError("Invalid flow gate controls")
    return {
        "start_block": str(int.from_bytes(data[1:9], "little")) if data[0] else None,
        "price_gate_enabled": bool(body[0]),
        "flow_gate_enabled": bool(body[1]),
        "price_maturity_lambda": _fixed_text(body[2:18]),
        "decay_rate": str(int.from_bytes(body[18:26], "little")),
        "maturity_rate": str(int.from_bytes(body[26:34], "little")),
        "bar_rank": int.from_bytes(body[34:36], "little"),
        "bar_quantile": _fixed_text(body[36:52]),
        "gate_exponent": _fixed_text(body[52:68]),
        "temperature": _fixed_text(body[68:84]),
        "burn_bonus_bps": str(int.from_bytes(body[84:92], "little")),
        "flow_lock_bonus_bps": str(int.from_bytes(body[92:100], "little")),
        "short_min_hold": str(int.from_bytes(body[100:108], "little")),
        "cover_cap_bps": str(int.from_bytes(body[108:116], "little")),
        "pending_cover_bps": str(int.from_bytes(body[116:124], "little")),
    }


def _optional_inspection(substrate, block_hash, method, decode):
    # A missing inspection costs that view alone. The emission reconstruction
    # depends on the gate inspection, which is read separately.
    try:
        response = substrate.rpc_request("state_call", [method, "0x", block_hash])
        return decode(response["result"])
    except Exception:
        return None


def _pending_pool_tax(raw, block):
    """PendingPoolLiquidityTax is (start, TAO removed, alpha recycled)."""
    word = decode_le_uint(raw, 24)
    if word is None:
        return None
    mask = (1 << 64) - 1
    start = word & mask
    if not 0 < start <= block:
        return None
    return {
        "start_block": str(start),
        "tao_removed_rao": str((word >> 64) & mask),
        "alpha_recycled_rao": str(word >> 128),
    }


def _read_pending_pool_tax(substrate, block_hash, block, netuids):
    keys = {_pipeline_storage_key(PENDING_POOL_TAX_KEY, uid): uid for uid in netuids if uid}
    if not keys:
        return {}
    try:
        response = substrate.rpc_request("state_queryStorageAt", [list(keys), block_hash])
        batch, = response["result"]
        if batch.get("block", block_hash) != block_hash:
            return {}
        pending = {}
        for key, raw in batch["changes"]:
            uid = keys.pop(key)
            pending[uid] = _pending_pool_tax(raw, block)
        # An omitted key isn't proof that its accumulator was cleared.
        return {} if keys else pending
    except Exception:
        return {}


def _pipeline_storage_key(item_hash, netuid):
    """SubtensorModule.<item>[netuid] for an Identity-hashed u16 map."""
    suffix = int(netuid).to_bytes(2, "little").hex()
    return "0x" + SUBTENSOR_PALLET_PREFIX + item_hash + suffix


def decode_le_uint(raw, byte_len):
    """Little-endian unsigned integer from a 0x-prefixed hex storage value.

    Returns None for absent storage or a word of the wrong width.
    """
    return _decode_le_word(raw, byte_len, signed=False)


def _decode_le_word(raw, byte_len, *, signed):
    if not isinstance(raw, str) or not raw.startswith("0x"):
        return None
    body = raw[2:]
    if len(body) != byte_len * 2:
        return None
    try:
        value = bytes.fromhex(body)
        return int.from_bytes(value, "little", signed=signed) if len(value) == byte_len else None
    except ValueError:
        return None


def decode_optional_bool(raw, default):
    """A Substrate bool where ABSENCE IS MEANINGFUL, not missing data.

    SubnetEmissionEnabled defaults to TRUE -- absent storage is enabled and
    `0x00` is disabled -- so a naive "is the key set" check inverts the
    meaning. Measured on finney 2026-07-31: 57 of 127 subnets have no entry
    at all and are enabled BY DEFAULT, 24 are explicitly `0x01`, and 46 are
    explicitly `0x00`. Reading absence as false would have mislabelled 57
    live subnets.
    """
    if raw is None:
        return default
    if raw == "0x00":
        return False
    if raw == "0x01":
        return True
    return default


def fetch_network_settings(substrate, block_hash, spec):
    items = dict(GATE_PARAM_STORAGE_ITEMS)
    if spec >= 506:
        items["emission_bar_rank"] = BAR_RANK_KEY
    if spec >= 508:
        items.update(REMOVAL_STORAGE_ITEMS)
    if spec >= 509:
        items.update(FLOW_STORAGE_ITEMS)
    keys = {name: "0x" + SUBTENSOR_PALLET_PREFIX + key for name, key in items.items()}
    keys["total_issuance"] = TOTAL_ISSUANCE_STORAGE_KEY
    response = substrate.rpc_request("state_queryStorageAt", [list(keys.values()), block_hash])
    changes = dict(response["result"][0]["changes"])

    def read(name, width, default=None):
        # A missing response is different from an explicitly unset ValueQuery.
        raw = changes[keys[name]]
        if raw is None:
            return default
        value = decode_le_uint(raw, width)
        if value is None:
            raise ValueError(f"Invalid {name} storage value")
        return value

    def fixed(name):
        bits = read(name, 16)
        return None if bits is None else bits / U64F64_SCALE

    def flag(name, default):
        raw = changes[keys[name]]
        if raw not in (None, "0x00", "0x01"):
            raise ValueError(f"Invalid {name} storage value")
        return decode_optional_bool(raw, default)

    issuance = read("total_issuance", 8)
    if issuance is None:
        raise ValueError("Missing total issuance")
    # The legacy field is a GraphQL Int. Check the original bits before
    # rounding to float so even a one-bit fraction cannot pass as a whole.
    exponent = read("emission_gate_exponent", 16)
    settings = {
        "spec_version": spec,
        "emission_gate_bar": fixed("emission_gate_bar"),
        "emission_bar_quantile": fixed("emission_bar_quantile"),
        "emission_gate_exponent_value": (
            None if exponent is None else exponent / U64F64_SCALE
        ),
        "emission_gate_exponent": (
            exponent // U64F64_SCALE
            if exponent is not None and exponent % U64F64_SCALE == 0
            and exponent // U64F64_SCALE <= 2**31 - 1
            else None
        ),
    }
    if spec >= 506:
        settings["emission_bar_rank"] = read("emission_bar_rank", 2, 32)
    if spec >= 508:
        def measured_rao(name, width=8, *, signed=False):
            value = _decode_le_word(changes[keys[name]], width, signed=signed)
            return str(value) if value is not None else None

        raw = changes[keys["staker_yield_half_life_blocks"]]
        blocks = 50_400 if raw is None else decode_le_uint(raw, 8)
        settings["staker_yield_half_life_blocks"] = str(blocks) if blocks else None
        settings["staker_yield_half_life_defaulted"] = raw is None if blocks else None
        settings["pool_liquidity_tax_bps"] = read("pool_liquidity_tax_bps", 2, 0)
        settings["tao_removal"] = {
            "burned_last_block_rao": measured_rao("tao_burned_last_block"),
            "recycled_last_block_rao": measured_rao("tao_recycled_last_block"),
            "issuance_accounting_gap_rao": measured_rao("issuance_accounting_gap", 16, signed=True),
            "mode": {0: "burn", 1: "recycle"}.get(read("tao_removal_mode", 1, 0)),
            "burned_tao": rao_to_tao_exact(read("total_tao_burned", 8, 0)),
            "recycled_tao": rao_to_tao_exact(read("total_tao_recycled", 8, 0)),
        }
    if spec >= 509:
        settings["emission_price_gate_enabled"] = flag("price_gate_enabled", True)
        settings["emission_flow_gate_enabled"] = flag("flow_gate_enabled", False)
        settings["emission_price_maturity_lambda"] = fixed("flow_price_maturity_lambda")
    return issuance, settings


def fetch_pipeline_state(substrate, netuids):
    """The stage 0-8 inputs, all pinned to ONE block.

    Pinned deliberately: theta recomputes when block % 360 == 0, and a
    reconstruction assembled from reads straddling that boundary mismatches
    for reasons that have nothing to do with our arithmetic. One block hash
    for every read makes the whole observation reproducible at that height.
    """
    block_hash = substrate.get_chain_head()
    header = substrate.rpc_request("chain_getHeader", [block_hash])
    block_number = int(header["result"]["number"], 16)

    runtime = substrate.rpc_request("state_getRuntimeVersion", [block_hash])["result"]
    spec = runtime["specVersion"]
    if type(spec) is not int or not 0 <= spec < 2**32:
        raise ValueError("Invalid runtime version")

    by_item = {}
    items = dict(PIPELINE_STORAGE_ITEMS)
    if spec >= 508:
        items["staker_yield_ema"] = STAKER_YIELD_EMA_KEY
    for item, item_hash in items.items():
        keys = [_pipeline_storage_key(item_hash, netuid) for netuid in netuids]
        # One state_queryStorageAt per ITEM covers all 128 netuids.
        response = substrate.rpc_request("state_queryStorageAt", [keys, block_hash])
        values = {}
        for key, value in response["result"][0]["changes"]:
            # Recover the netuid from the key's own trailing u16, rather than
            # trusting the response to come back in request order.
            suffix = key[-4:]
            netuid = int.from_bytes(bytes.fromhex(suffix), "little")
            values[netuid] = value
        by_item[item] = values

    runtime_gates = {}
    try:
        issuance, settings = fetch_network_settings(substrate, block_hash, spec)
        if spec >= 509:
            raw = substrate.rpc_request(
                "state_call", [GATE_RUNTIME_CALL, "0x", block_hash]
            )["result"]
            runtime_gates = decode_emission_gates(raw, settings["emission_flow_gate_enabled"])
    except Exception:
        # Without the current gate inputs an older reconstruction would be
        # plausible but wrong. Keep the independent per-subnet measurements.
        issuance, settings = None, None

    credited_flow = {}
    pending_pool_tax = {}
    if spec >= 509 and settings is not None:
        credited_flow = _optional_inspection(
            substrate, block_hash, CREDITED_FLOW_RUNTIME_CALL, decode_credited_flow
        ) or {}
        params = _optional_inspection(
            substrate, block_hash, FLOW_PARAMS_RUNTIME_CALL, decode_flow_params
        )
        if params is not None:
            settings["flow_params"] = params
        pending_pool_tax = _read_pending_pool_tax(substrate, block_hash, block_number, netuids)

    # The alpha price, from the runtime at the SAME block. A node that cannot
    # answer it costs alpha_price_tao alone, like any one failed item read.
    try:
        alpha_prices = decode_subnet_prices(
            substrate.rpc_request(
                "state_call", [ALPHA_PRICE_RUNTIME_CALL, "0x", block_hash]
            )["result"]
        )
    except Exception:
        alpha_prices = None

    return {
        "block": block_number,
        "block_hash": block_hash,
        "total_issuance_rao": issuance,
        "gate_params": settings,
        "runtime_gates": runtime_gates,
        "credited_flow": credited_flow,
        "pending_pool_tax": pending_pool_tax,
        "by_item": by_item,
        "alpha_prices": alpha_prices,
    }


def normalize_pipeline(state, netuid):
    """One subnet's emission-pipeline inputs, decoded."""
    if not state:
        return {}

    # .get(item, {}) rather than [item]: a node that failed one of the
    # map reads should cost that field, not the whole refresh. Same
    # posture as the absent-chain_state path below -- publish less, not
    # nothing.
    by_item = state["by_item"]

    def item(name):
        return by_item.get(name, {})

    miner_burned_bits = decode_le_uint(item("miner_burned").get(netuid), 16)
    first_emission = decode_le_uint(item("first_emission_block").get(netuid), 8)
    excess_rao = decode_le_uint(item("excess_tao").get(netuid), 8)
    tao_in_rao = decode_le_uint(item("tao_in_emission").get(netuid), 8)
    alpha_in_rao = decode_le_uint(item("alpha_in_emission").get(netuid), 8)
    alpha_out_rao = decode_le_uint(item("alpha_out_emission").get(netuid), 8)
    moving_price_bits = decode_le_uint(item("moving_price").get(netuid), 16)
    prices = state.get("alpha_prices") or {}
    staker_yield = decode_le_uint(item("staker_yield_ema").get(netuid), 8)
    credited = state.get("credited_flow", {}).get(netuid)
    pending = state.get("pending_pool_tax", {})
    return {
        **state.get("runtime_gates", {}).get(netuid, {}),
        **({"credited_flow": credited} if credited is not None else {}),
        **({"pending_pool_tax": pending[netuid]} if netuid in pending else {}),
        **({"staker_yield_bps": staker_yield / 1_000_000_000} if staker_yield is not None else {}),
        # The runtime's alpha price at the pinned block; None when the runtime
        # reported none for this subnet or the read failed, never a stand-in.
        "alpha_price_tao": rao_to_tao_exact(prices.get(netuid)),
        # Stage 1's input, read at the pinned block (#8744): SubnetMovingPrice,
        # what emission_share is the share of. Not the alpha price above.
        "moving_price_pinned": (
            moving_price_bits / U96F32_SCALE
            if moving_price_bits is not None
            else None
        ),
        # Stage 0's last eligibility gate, pinned for the same reason.
        # Absent storage is FALSE here (unlike SubnetEmissionEnabled) --
        # NetworkRegistrationAllowed has no true-by-default behaviour.
        "registration_allowed_pinned": decode_optional_bool(
            item("registration_allowed").get(netuid), False
        ),
        # Stage 8: TAO injected into the subnet's own pool. Stage 7's chain
        # buys are excess_tao. Both are per-block, reservoir-smoothed and
        # cap-limited, so a point sample is noisy BY CONSTRUCTION -- the daily
        # rollup is the reportable figure, not this. Their SUM across subnets
        # is the quantity that must equal the issuance-derived block emission.
        "tao_in_emission_tao": rao_to_tao_exact(
            tao_in_rao if tao_in_rao is not None else 0
        ),
        # Alpha into the pool, and alpha to participants. alpha_out_emission
        # is NOT a constant 1.0 -- it is get_block_emission_for_issuance over
        # the subnet's own alpha issuance, a per-subnet halving curve. It
        # reads 1.0 for almost every subnet today only because none has
        # crossed its first threshold yet. Never hard-code it.
        "alpha_in_emission": rao_to_tao_exact(
            alpha_in_rao if alpha_in_rao is not None else 0
        ),
        "alpha_out_emission": rao_to_tao_exact(
            alpha_out_rao if alpha_out_rao is not None else 0
        ),
        # Zero is a real measurement here, never coerced to null: 57 subnets
        # legitimately read 0 on both TAO channels because they are disabled.
        "excess_tao": rao_to_tao_exact(excess_rao if excess_rao is not None else 0),
        "emission_enabled": decode_optional_bool(
            item("emission_enabled").get(netuid), True
        ),
        "subtoken_enabled": decode_optional_bool(
            item("subtoken_enabled").get(netuid), False
        ),
        "miner_burned_fraction": (
            None if miner_burned_bits is None else miner_burned_bits / U96F32_SCALE
        ),
        "first_emission_block": first_emission,
    }


def normalize_economics(info, pipeline=None):
    """Per-subnet validator + economic snapshot from MetagraphInfo (#1009).

    Every value is already on the MetagraphInfo objects returned by
    get_all_metagraphs_info — no extra RPC. Per-uid arrays (validator_permit,
    total_stake) are aggregated into counts/sums; Balances are coerced to TAO.
    Best-effort: a missing/odd field becomes null rather than failing the fetch.
    """
    permits = list(getattr(info, "validator_permit", []) or [])
    validator_count = sum(1 for permit in permits if permit)
    num_uids = int(getattr(info, "num_uids", 0) or 0)
    # Sum in rao-integer space (exact, arbitrary precision), not float space —
    # summing already-converted TAO floats compounds rounding across every
    # per-UID entry before the subnet total is even computed (metagraphed#2921).
    stake_rao_values = [
        rao
        for rao in (
            to_rao_exact(entry) for entry in (getattr(info, "total_stake", []) or [])
        )
        if rao is not None
    ]
    total_stake_rao = sum(stake_rao_values) if stake_rao_values else None
    max_stake_rao = max(stake_rao_values) if stake_rao_values else None
    return {
        "max_uids": int(getattr(info, "max_uids", 0) or 0),
        "validator_count": validator_count,
        "max_validators": int(getattr(info, "max_validators", 0) or 0),
        "miner_count": max(0, num_uids - validator_count),
        "registration_allowed": bool(getattr(info, "registration_allowed", False)),
        "registration_cost_tao": to_tao_exact(getattr(info, "burn", None)),
        # The alpha price is the runtime's (normalize_pipeline, at the pinned
        # block), which replaces this null whenever the pipeline read ran. It
        # is never MetagraphInfo.moving_price: that is SubnetMovingPrice, the
        # emission pipeline's stage-1 input, published as moving_price_pinned
        # and the price emission_share is the share of.
        "alpha_price_tao": None,
        "total_stake_alpha": rao_to_tao_exact(total_stake_rao),
        "max_stake_alpha": rao_to_tao_exact(max_stake_rao),
        "tao_in_pool_tao": to_tao_exact(getattr(info, "tao_in", None)),
        "alpha_in_pool": to_tao_exact(getattr(info, "alpha_in", None)),
        "alpha_out_pool": to_tao_exact(getattr(info, "alpha_out", None)),
        "subnet_volume_tao": to_tao_exact(getattr(info, "subnet_volume", None)),
        "owner_hotkey": str(getattr(info, "owner_hotkey", "") or "") or None,
        "owner_coldkey": str(getattr(info, "owner_coldkey", "") or "") or None,
        # --- v440 emission pipeline (#8743) -------------------------------
        # Every field here comes from normalize_pipeline, read from storage at
        # ONE pinned block -- see PIPELINE_STORAGE_ITEMS for why none of it is
        # taken off MetagraphInfo even where the bulk call carries it.
        **(pipeline or {}),
    }


def normalize_info(info, mechanism_count, identity=None, pipeline=None):
    netuid = int(info.netuid)
    raw_name = str(getattr(info, "name", "") or "").strip()
    name_quality = classify_name(raw_name, netuid, identity)
    normalized = {
        "netuid": netuid,
        "name": raw_name or f"Subnet {netuid}",
        "raw_name": raw_name or None,
        "native_name_quality": name_quality,
        "symbol": str(getattr(info, "symbol", "") or ""),
        "status": "active",
        "subnet_type": "root" if netuid == 0 else "application",
        "block": int(getattr(info, "block", 0) or 0),
        "participant_count": int(getattr(info, "num_uids", 0) or 0),
        "tempo": int(getattr(info, "tempo", 0) or 0),
        "registered_at_block": int(getattr(info, "network_registered_at", 0) or 0),
        "mechanism_count": int(mechanism_count),
        "economics": normalize_economics(info, pipeline),
    }
    if identity:
        normalized["chain_identity"] = identity
    return normalized


def normalize_identity(decoded):
    if not decoded:
        return None
    value = getattr(decoded, "value", decoded)
    if not value:
        return None

    def clean(field):
        raw = str(value.get(field, "") or "").strip()
        return raw or None

    identity = {
        "subnet_name": clean("subnet_name"),
        "github_repo": clean("github_repo"),
        "subnet_url": clean("subnet_url"),
        "discord": clean("discord"),
        "description": clean("description"),
        "logo_url": clean("logo_url"),
        "additional": clean("additional"),
        "contact_present": bool(clean("subnet_contact")),
        "source": "SubtensorModule.SubnetIdentitiesV3",
    }
    if not any(
        identity.get(field)
        for field in [
            "subnet_name",
            "github_repo",
            "subnet_url",
            "discord",
            "description",
            "logo_url",
            "additional",
        ]
    ):
        return None
    return identity


def classify_name(raw_name, netuid, identity=None):
    if not raw_name:
        return "empty"
    # MetagraphInfo.name is the identity's subnet_name, and without one the
    # runtime's default for the netuid (Subtensor's get_name_for_subnet): a
    # table keyed by netuid alone, so it names whichever team held the slot at
    # dTAO launch ("bitads" on 16) or a glyph ("glagolitic_az" on 134), never
    # the subnet's current owner. Only an identity's own name is the owner's.
    if netuid != 0 and not (identity or {}).get("subnet_name"):
        return "placeholder"
    normalized = raw_name.lower()
    if normalized in {"unknown", "none", "null", "n/a", "na", "unnamed"}:
        return "placeholder"
    if normalized == f"subnet {netuid}".lower():
        return "placeholder"
    return "chain"


def snapshot_network(network):
    """The public network label, never an RPC URL supplied to the SDK."""
    if network in ("finney", "test"):
        return network
    # SUBTENSOR_RPC_URL overrides the primary network's transport only.
    return "finney" if network == os.environ.get("SUBTENSOR_RPC_URL") else "custom"


def main():
    import bittensor as bt  # lazy: keeps this module loadable (e.g. for unit tests)
    # without the heavy SDK installed, matching fetch-events.py's convention.

    parser = argparse.ArgumentParser(description="Fetch decoded Bittensor Finney subnet metadata.")
    # Same SUBTENSOR_RPC_URL convention as fetch-metagraph-native.py (ADR 0012):
    # unset -> "finney", set -> route through our own node without exposing it.
    # This was the last chain-fetch script still hardcoded to the public
    # "finney" alias -- callers are refresh-native-snapshot.ts (production
    # publish + the indexer-box data-refresh-economics systemd timer) and
    # sync-subnets.yml via scripts/sync-subnets.ts's fetchNativeSnapshot().
    parser.add_argument(
        "--network", default=os.environ.get("SUBTENSOR_RPC_URL") or "finney"
    )
    args = parser.parse_args()

    subtensor = bt.SubtensorApi(network=args.network)
    infos = subtensor.metagraphs.get_all_metagraphs_info(all_mechanisms=True)

    by_netuid = {}
    mechanisms = {}
    for info in infos:
        netuid = int(info.netuid)
        mechid = int(getattr(info, "mechid", 0) or 0)
        mechanisms.setdefault(netuid, set()).add(mechid)
        if mechid == 0 or netuid not in by_netuid:
            by_netuid[netuid] = info

    identities = {}
    for netuid in sorted(by_netuid):
        try:
            identities[netuid] = normalize_identity(
                subtensor.substrate.query(
                    "SubtensorModule", "SubnetIdentitiesV3", [netuid]
                )
            )
        except Exception:
            identities[netuid] = None

    # Best-effort, and deliberately so: a node that cannot serve
    # state_queryStorageAt should cost the pipeline fields, not the whole
    # snapshot. Every consumer already treats a missing economics key as
    # null, so a degraded run publishes less rather than nothing.
    try:
        pipeline_state = fetch_pipeline_state(
            subtensor.substrate, sorted(by_netuid)
        )
    except Exception:
        pipeline_state = None

    subnets = [
        normalize_info(
            by_netuid[netuid],
            len(mechanisms.get(netuid, {0})),
            identities.get(netuid),
            normalize_pipeline(pipeline_state, netuid),
        )
        for netuid in sorted(by_netuid)
    ]

    payload = {
        "schema_version": 1,
        "network": snapshot_network(args.network),
        "captured_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "source": {
            "kind": "bittensor-sdk",
            "package": "bittensor",
            "version": getattr(bt, "__version__", "unknown"),
            "method": "SubtensorApi.metagraphs.get_all_metagraphs_info(all_mechanisms=True)",
            "identity_storage": "SubtensorModule.SubnetIdentitiesV3",
            "rpc_family": "subnetInfo",
        },
        "subnets": subnets,
    }

    # The height every pipeline read was pinned to, and the issuance that
    # block emission must be derived from (#8747 owns the derivation). Both
    # ride at the top level rather than per subnet: they are network-wide,
    # and a historical row is only interpretable against the block emission
    # in force when it was captured.
    if pipeline_state and pipeline_state["gate_params"] is not None:
        payload["chain_state"] = {
            "block": pipeline_state["block"],
            "block_hash": pipeline_state["block_hash"],
            "total_issuance_tao": rao_to_tao_exact(
                pipeline_state["total_issuance_rao"]
            ),
            **pipeline_state["gate_params"],
        }

    print(json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # SDK errors may include the RPC URL and its credentials.
        raise SystemExit(f"Subnet snapshot failed ({type(error).__name__})") from None
