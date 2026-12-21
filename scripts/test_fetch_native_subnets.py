#!/usr/bin/env python3
"""Unit tests for fetch-native-subnets.py's exact rao->TAO conversion and
sum-in-rao-space aggregation (#2921).

Runnable both ways:

    python3 scripts/test_fetch_native_subnets.py
    python3 -m pytest scripts/test_fetch_native_subnets.py
"""
import importlib.util
import os
import types
import unittest
from unittest.mock import patch

_FNS_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "fetch-native-subnets.py"
)
_spec = importlib.util.spec_from_file_location("fetch_native_subnets_under_test", _FNS_PATH)
_fns = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_fns)

to_rao_exact = _fns.to_rao_exact
rao_to_tao_exact = _fns.rao_to_tao_exact
to_tao_exact = _fns.to_tao_exact
normalize_economics = _fns.normalize_economics
decode_le_uint = _fns.decode_le_uint
decode_optional_bool = _fns.decode_optional_bool
normalize_pipeline = _fns.normalize_pipeline
fetch_pipeline_state = _fns.fetch_pipeline_state
decode_subnet_prices = _fns.decode_subnet_prices
ALPHA_PRICE_RUNTIME_CALL = _fns.ALPHA_PRICE_RUNTIME_CALL
U96F32_SCALE = _fns.U96F32_SCALE
U64F64_SCALE = _fns.U64F64_SCALE


class FakeBalance:
    def __init__(self, rao):
        self.rao = rao


class SnapshotNetworkTests(unittest.TestCase):
    def test_only_public_labels_are_returned(self):
        endpoint = "wss://node.example.invalid/rpc"
        with patch.dict(os.environ, {"SUBTENSOR_RPC_URL": endpoint}):
            self.assertEqual(_fns.snapshot_network(endpoint), "finney")
            self.assertEqual(_fns.snapshot_network("finney"), "finney")
            self.assertEqual(_fns.snapshot_network("test"), "test")
            self.assertEqual(_fns.snapshot_network("ws://other.example.invalid"), "custom")


class ConversionHelpersTest(unittest.TestCase):
    def test_to_rao_exact_reads_balance_rao_directly(self):
        self.assertEqual(to_rao_exact(FakeBalance(123_456_789_000)), 123_456_789_000)

    def test_to_rao_exact_none(self):
        self.assertIsNone(to_rao_exact(None))

    def test_rao_to_tao_exact_matches_plain_division_for_small_values(self):
        self.assertEqual(rao_to_tao_exact(2_500_000_000), 2.5)

    def test_to_tao_exact_composes_both(self):
        self.assertEqual(to_tao_exact(FakeBalance(2_500_000_000)), 2.5)
        self.assertIsNone(to_tao_exact(None))


class NormalizeEconomicsAggregationTest(unittest.TestCase):
    def test_total_stake_sums_in_rao_space_not_float_space(self):
        # Three large per-UID stakes, each individually above the point where
        # summing pre-converted floats would compound rounding error. The old
        # code did `round(sum(to_tao(entry) for entry in total_stake), 9)` --
        # summing TAO floats. The fix sums rao ints first, converts once.
        stakes = [
            FakeBalance(3_707_767 * 10**9 + 110_483_468),
            FakeBalance(3_560_214 * 10**9 + 214_195_670),
            FakeBalance(3_323_419 * 10**9 + 873_737_862),
        ]
        info = types.SimpleNamespace(
            validator_permit=[True, True, True],
            num_uids=3,
            max_uids=256,
            max_validators=64,
            registration_allowed=True,
            burn=FakeBalance(1_000_000_000),
            moving_price=FakeBalance(500_000_000),
            total_stake=stakes,
            tao_in=FakeBalance(10_000_000_000),
            alpha_in=FakeBalance(10_000_000_000),
            alpha_out=FakeBalance(10_000_000_000),
            subnet_volume=FakeBalance(1_000_000_000),
            owner_hotkey="",
            owner_coldkey="",
        )
        result = normalize_economics(info)
        expected_total_rao = sum(s.rao for s in stakes)
        expected_whole_tao = expected_total_rao // 1_000_000_000
        self.assertEqual(int(result["total_stake_alpha"]), expected_whole_tao)
        self.assertEqual(result["max_stake_alpha"], rao_to_tao_exact(max(s.rao for s in stakes)))

    def test_empty_stakes_returns_none(self):
        info = types.SimpleNamespace(
            validator_permit=[],
            num_uids=0,
            max_uids=0,
            max_validators=0,
            registration_allowed=False,
            burn=None,
            moving_price=None,
            total_stake=[],
            tao_in=None,
            alpha_in=None,
            alpha_out=None,
            subnet_volume=None,
            owner_hotkey="",
            owner_coldkey="",
        )
        result = normalize_economics(info)
        self.assertIsNone(result["total_stake_alpha"])
        self.assertIsNone(result["max_stake_alpha"])


# --- v440 emission-pipeline inputs (#8743) --------------------------------
#
# Every hex value below is a REAL storage read from finney, captured
# 2026-07-31 around block 8,740,213 -- not a hand-assembled word. A decoder
# tested against invented bytes tests only my belief about the encoding.


class DecodeLeUintTests(unittest.TestCase):
    def test_decodes_real_u64_storage_values(self):
        # SubnetExcessTao[1] and FirstEmissionBlockNumber[1].
        self.assertEqual(decode_le_uint("0xaeea100000000000", 8), 1_108_654)
        self.assertEqual(decode_le_uint("0x8bc84f0000000000", 8), 5_228_683)

    def test_decodes_miner_burned_as_a_128_bit_word(self):
        # MinerBurned[1], U96F32. Read as 8 bytes it would be a different
        # number entirely, which is the whole trap.
        raw = "0x00000000000000000000000000000000"
        self.assertEqual(decode_le_uint(raw, 16), 0)

    def test_returns_none_for_absent_or_short_values(self):
        # A partial read must never be interpreted as a small number.
        for bad in (None, "", "not-hex", "0x", "0xaeea", 42, {}):
            self.assertIsNone(decode_le_uint(bad, 8))
        self.assertIsNone(decode_le_uint("0xaeea100000000000", 16))

    def test_returns_none_for_non_hex_body(self):
        self.assertIsNone(decode_le_uint("0xzzzzzzzzzzzzzzzz", 8))


class DecodeOptionalBoolTests(unittest.TestCase):
    def test_absence_takes_the_runtime_default(self):
        # SubnetEmissionEnabled defaults to TRUE. Measured on finney
        # 2026-07-31: 57 of 127 subnets have NO entry and are enabled by
        # default. Reading absence as false mislabels every one of them.
        self.assertTrue(decode_optional_bool(None, True))
        self.assertFalse(decode_optional_bool(None, False))

    def test_explicit_values_win_over_the_default(self):
        self.assertFalse(decode_optional_bool("0x00", True))
        self.assertTrue(decode_optional_bool("0x01", False))

    def test_unrecognised_encoding_falls_back_to_the_default(self):
        self.assertTrue(decode_optional_bool("0xff", True))
        self.assertFalse(decode_optional_bool("0xff", False))


def _le_hex(value, byte_len):
    """A storage value as the chain encodes it: little-endian, 0x-prefixed.

    Built rather than typed: hand-writing a 16-byte LE word is exactly the
    kind of thing that looks right and decodes to something else.
    """
    return "0x" + int(value).to_bytes(byte_len, "little").hex()


def _pipeline_state(alpha_prices=None, **overrides):
    """A pipeline read set shaped like fetch_pipeline_state's return."""
    by_item = {
        "miner_burned": {1: _le_hex(round(0.10682435240596533 * U96F32_SCALE), 16)},
        "emission_enabled": {},
        "excess_tao": {1: "0xaeea100000000000"},
        "first_emission_block": {1: "0x8bc84f0000000000"},
        "subtoken_enabled": {1: "0x01"},
        "tao_in_emission": {1: "0x0f19120000000000"},
        "alpha_in_emission": {1: _le_hex(0, 8)},
        "alpha_out_emission": {1: _le_hex(1_000_000_000, 8)},
        # #8744: stage 1's input and stage 0's last gate, now pinned.
        "moving_price": {1: _le_hex(round(0.25 * U96F32_SCALE), 16)},
        "registration_allowed": {1: "0x01"},
    }
    for key, value in overrides.items():
        by_item[key] = value
    return {
        "block": 8_740_213,
        "block_hash": "0x0f",
        "total_issuance_rao": 1,
        "gate_params": {
            "emission_gate_bar": 0.00927284254359668,
            "emission_bar_quantile": 0.75,
            "emission_gate_exponent": None,
        },
        "by_item": by_item,
        # The runtime's price for netuid 1, deliberately not the 0.25 moving
        # price above, so a row that took the wrong one fails.
        "alpha_prices": {1: 84_668_599} if alpha_prices is None else alpha_prices,
    }


class NormalizePipelineTests(unittest.TestCase):
    def test_decodes_a_real_subnet(self):
        row = normalize_pipeline(_pipeline_state(), 1)
        self.assertEqual(row["first_emission_block"], 5_228_683)  # 0x8bc84f00.. LE
        self.assertEqual(row["excess_tao"], rao_to_tao_exact(1_108_654))
        self.assertTrue(row["subtoken_enabled"])
        # 1 TAO in rao -- alpha_out_emission is a real per-subnet halving
        # curve that happens to read 1.0 for almost every subnet today.
        self.assertEqual(row["alpha_out_emission"], 1.0)

    def test_absent_emission_flag_means_enabled(self):
        # The single highest-consequence default in this file.
        self.assertTrue(normalize_pipeline(_pipeline_state(), 1)["emission_enabled"])
        state = _pipeline_state(emission_enabled={1: "0x00"})
        self.assertFalse(normalize_pipeline(state, 1)["emission_enabled"])

    def test_miner_burned_scales_by_two_to_the_32(self):
        # NOT by 1e9. Scaling it as rao lands ~4e9 out and is what put an
        # earlier reconstruction at 5.4e-4 mean share error instead of 4.3e-8.
        row = normalize_pipeline(_pipeline_state(), 1)
        self.assertAlmostEqual(row["miner_burned_fraction"], 0.10682435240596533, places=12)

    def test_miner_burned_is_a_fraction_not_an_amount(self):
        # Verified against all 127 subnets on finney: every non-zero value
        # falls in (0, 1] with a maximum of exactly 1.0.
        one = _le_hex(U96F32_SCALE, 16)
        row = normalize_pipeline(_pipeline_state(miner_burned={1: one}), 1)
        self.assertEqual(row["miner_burned_fraction"], 1.0)

    def test_absent_amounts_are_zero_not_null(self):
        # Zero is a real measurement -- a disabled subnet genuinely receives
        # nothing on both TAO channels. Null would mean "we did not look".
        row = normalize_pipeline(_pipeline_state(excess_tao={}, tao_in_emission={}), 1)
        self.assertEqual(row["excess_tao"], 0)
        self.assertEqual(row["tao_in_emission_tao"], 0)

    def test_absent_miner_burned_is_null_not_zero(self):
        # Unlike the amounts: a missing fraction is unknown, and zero would
        # assert "no miner burn", which is a different claim.
        row = normalize_pipeline(_pipeline_state(miner_burned={}), 1)
        self.assertIsNone(row["miner_burned_fraction"])

    def test_no_pipeline_state_yields_no_keys(self):
        # A node that cannot serve state_queryStorageAt costs the pipeline
        # fields, never the whole snapshot.
        self.assertEqual(normalize_pipeline(None, 1), {})

    def test_economics_merges_the_pipeline_block(self):
        info = types.SimpleNamespace(
            validator_permit=[True], num_uids=1, max_uids=1, max_validators=1,
            registration_allowed=True, burn=None, moving_price=None, total_stake=[],
            tao_in=None, alpha_in=None, alpha_out=None, subnet_volume=None,
            owner_hotkey="", owner_coldkey="",
        )
        merged = normalize_economics(info, normalize_pipeline(_pipeline_state(), 1))
        self.assertTrue(merged["emission_enabled"])
        self.assertEqual(merged["first_emission_block"], 5_228_683)
        # The MetagraphInfo-derived keys still come through untouched.
        self.assertEqual(merged["validator_count"], 1)

    def test_economics_without_a_pipeline_omits_the_keys(self):
        info = types.SimpleNamespace(
            validator_permit=[], num_uids=0, max_uids=0, max_validators=0,
            registration_allowed=False, burn=None, moving_price=None, total_stake=[],
            tao_in=None, alpha_in=None, alpha_out=None, subnet_volume=None,
            owner_hotkey="", owner_coldkey="",
        )
        self.assertNotIn("emission_enabled", normalize_economics(info, None))


class FetchPipelineStateTests(unittest.TestCase):
    class _FakeSubstrate:
        """Answers the pinned RPCs used by fetch_pipeline_state."""

        def __init__(self, reversed_order=False, prices="0x0401000100000000000000",
                     spec=508, settings=None, gates="0x00", staker_yield=None,
                     flow="0x00", flow_params=None, pending=None):
            self.spec = spec
            self.gates = gates
            self.staker_yield = staker_yield
            self.flow = flow
            self.flow_params = flow_params
            self.pending = pending or {}
            self.settings = settings or {}
            self.reversed_order = reversed_order
            self.prices = prices
            self.requests = []

        def get_chain_head(self):
            return "0xhead"

        def rpc_request(self, method, params):
            self.requests.append((method, params))
            if method == "chain_getHeader":
                return {"result": {"number": "0x855bb5"}}
            if method == "state_getRuntimeVersion":
                return {"result": {"specVersion": self.spec}}
            if method == "state_call":
                result = {
                    ALPHA_PRICE_RUNTIME_CALL: self.prices,
                    _fns.GATE_RUNTIME_CALL: self.gates,
                    _fns.CREDITED_FLOW_RUNTIME_CALL: self.flow,
                    _fns.FLOW_PARAMS_RUNTIME_CALL: self.flow_params,
                }[params[0]]
                if isinstance(result, Exception):
                    raise result
                return {"result": result}
            keys = params[0]
            if _fns.TOTAL_ISSUANCE_STORAGE_KEY in keys:
                names = {digest: name for name, digest in {
                    **_fns.GATE_PARAM_STORAGE_ITEMS,
                    **_fns.FLOW_STORAGE_ITEMS,
                    **_fns.REMOVAL_STORAGE_ITEMS,
                    "emission_bar_rank": _fns.BAR_RANK_KEY,
                }.items()}
                changes = [
                    [key, "0xb7d6eeb1b2b92700" if key == _fns.TOTAL_ISSUANCE_STORAGE_KEY
                     else self.settings.get(names[key[-32:]])]
                    for key in keys
                ]
            elif _fns.STAKER_YIELD_EMA_KEY in keys[0]:
                changes = [[key, self.staker_yield] for key in keys]
            elif _fns.PENDING_POOL_TAX_KEY in keys[0]:
                if isinstance(self.pending, Exception):
                    raise self.pending
                changes = [[key, self.pending.get(int.from_bytes(bytes.fromhex(key[-4:]), "little"))]
                           for key in keys]
            else:
                changes = [[key, "0x0100000000000000"] for key in keys]
            if self.reversed_order:
                changes.reverse()
            return {"result": [{"changes": changes}]}

    @staticmethod
    def gate_row(uid):
        def fixed(value):
            return int(value * U64F64_SCALE).to_bytes(16, "little")

        return (uid.to_bytes(2, "little") + fixed(1) + fixed(2) + fixed(3)
                + fixed(0.125) + fixed(0.5) + (7).to_bytes(2, "little")
                + fixed(0.75) + fixed(0.25)).hex()

    def test_snapshot_uses_pinned_runtime_gates_from_509(self):
        for spec in (509, 600):
            sub = self._FakeSubstrate(
                spec=spec,
                reversed_order=True,
                gates="0x04" + self.gate_row(2),
                settings={
                    "emission_gate_bar": _le_hex(U64F64_SCALE // 4, 16),
                    "emission_bar_quantile": _le_hex(U64F64_SCALE // 2, 16),
                    "emission_gate_exponent": _le_hex(3 * U64F64_SCALE, 16),
                    "emission_bar_rank": _le_hex(0, 2),
                    "flow_price_maturity_lambda": _le_hex(U64F64_SCALE // 8, 16),
                    "price_gate_enabled": "0x00",
                    "flow_gate_enabled": "0x01",
                },
            )
            state = fetch_pipeline_state(sub, [1, 2])
            for _, params in sub.requests:
                self.assertEqual(params[-1], "0xhead")
            self.assertIn(("state_call", [_fns.GATE_RUNTIME_CALL, "0x", "0xhead"]), sub.requests)
            settings = state["gate_params"]
            self.assertEqual(settings["emission_gate_exponent"], 3)
            self.assertEqual(settings["emission_gate_bar"], 0.25)
            self.assertEqual(settings["emission_bar_quantile"], 0.5)
            self.assertEqual(settings["emission_bar_rank"], 0)
            self.assertEqual(settings["emission_price_maturity_lambda"], 0.125)
            self.assertFalse(settings["emission_price_gate_enabled"])
            self.assertTrue(settings["emission_flow_gate_enabled"])
            self.assertNotIn("emission_effective_price", normalize_pipeline(state, 1))
            self.assertEqual(normalize_pipeline(state, 2)["emission_effective_price"], 0.125)
            self.assertEqual(normalize_pipeline(state, 2)["emission_flow_gate_multiplier"], 0.75)
            self.assertEqual(normalize_pipeline(state, 2)["emission_gate"], {
                "raw_price_tao": "1", "unmatured_rao": "2", "initial_funding_rao": "3",
                "effective_price_tao": "0.125", "price_gate_multiplier": "0.5",
                "flow_rank": 7, "flow_gate_multiplier": "0.75", "final_weight": "0.25",
            })

    # SubnetInfoRuntimeApi.get_flow_params at Finney 9,768,079 (runtime 600).
    FLOW_PARAMS = (
        "0x01a2c79400000000000100000000000000000001000000000000008097060000000000"
        "c04b030000000000300000000000000000c0000000000000000000000000000000000300"
        "000000000000000000000000000032000000000000000000000000000000000000000000"
        "0000e0c400000000000010270000000000001027000000000000"
    )
    FLOW_ROW = "0200" + "00" * 15 + "80" + "ff" * 32 + "0000"

    def test_exact_flow_and_pending_charges_are_independent_of_gate_eligibility(self):
        for spec in (509, 600):
            sub = self._FakeSubstrate(
                spec=spec, reversed_order=True, gates="0x04" + self.gate_row(1),
                flow="0x04" + self.FLOW_ROW, flow_params=self.FLOW_PARAMS,
                pending={2: "0x0100000000000000" + "ff" * 8 + "00" * 8},
            )
            state = fetch_pipeline_state(sub, [0, 1, 2])
            self.assertTrue(all(params[-1] == "0xhead" for _, params in sub.requests))
            self.assertEqual(state["gate_params"]["flow_params"], {
                "start_block": "9750434", "price_gate_enabled": True, "flow_gate_enabled": False,
                "price_maturity_lambda": "1", "decay_rate": "432000", "maturity_rate": "216000",
                "bar_rank": 48, "bar_quantile": "0.75", "gate_exponent": "3", "temperature": "50",
                "burn_bonus_bps": "0", "flow_lock_bonus_bps": "0", "short_min_hold": "50400",
                "cover_cap_bps": "10000", "pending_cover_bps": "10000",
            })
            self.assertNotIn("pending_pool_tax", normalize_pipeline(state, 0))
            self.assertIsNone(normalize_pipeline(state, 1)["pending_pool_tax"])
            self.assertNotIn("credited_flow", normalize_pipeline(state, 1))
            row = normalize_pipeline(state, 2)
            self.assertNotIn("emission_gate", row)
            self.assertEqual(row["credited_flow"], {
                "net_rao": "-170141183460469231731687303715884105728",
                "unmatured_rao": "18446744073709551615.9999999999999999999457898913757247782996273599565029144287109375",
                "credited_rao": "-0.00000000023283064365386962890625", "flow_rank": 0,
            })
            self.assertEqual(row["pending_pool_tax"], {
                "start_block": "1", "tao_removed_rao": "18446744073709551615",
                "alpha_recycled_rao": "0",
            })

    def test_flow_params_distinguish_unset_from_zero_and_reject_malformed_words(self):
        body = self.FLOW_PARAMS[20:]
        self.assertIsNone(_fns.decode_flow_params("0x00" + body)["start_block"])
        bonuses = "".join(_le_hex(value, 8)[2:] for value in (9, 10, 50400, 12000, 3000))
        zero = _fns.decode_flow_params("0x01" + "00" * 8 + "0001" + body[4:-80] + bonuses)
        self.assertEqual(zero["start_block"], "0")
        self.assertFalse(zero["price_gate_enabled"])
        self.assertTrue(zero["flow_gate_enabled"])
        self.assertEqual(zero["burn_bonus_bps"], "9")
        self.assertEqual(zero["flow_lock_bonus_bps"], "10")
        self.assertEqual(zero["cover_cap_bps"], "12000")
        self.assertEqual(zero["pending_cover_bps"], "3000")
        for raw in (None, "0x02" + body, "0x01" + body, self.FLOW_PARAMS + "00",
                    "0x0002" + body[2:], "0x000102" + body[4:], "0x00ff", "0x00" + "zz" * 124):
            with self.assertRaises(ValueError):
                _fns.decode_flow_params(raw)

    def test_flow_rejects_duplicate_out_of_range_and_incomplete_rows(self):
        row = self.FLOW_ROW
        for raw in ("0x0800", "0x08" + row * 2, "0x040000" + row[4:],
                    "0x040010" + row[4:], "0x04" + row + "00", "0x0500" + row):
            with self.assertRaises(ValueError):
                _fns.decode_credited_flow(raw)
        self.assertEqual(_fns.decode_credited_flow("0x00"), {})

    def test_many_flow_rows_use_two_byte_count_and_unsigned_ranks(self):
        rows = "".join(_le_hex(uid, 2)[2:] + "00" * 48 + _le_hex(uid, 2)[2:]
                       for uid in range(1, 142))
        result = _fns.decode_credited_flow("0x3502" + rows)
        self.assertEqual(len(result), 141)
        self.assertEqual(result[141], {
            "net_rao": "0", "unmatured_rao": "0", "credited_rao": "0", "flow_rank": 141,
        })

    def test_pending_requires_a_real_interval_and_complete_response_at_the_pinned_block(self):
        raw = "0x0500000000000000" + "00" * 16
        self.assertEqual(_fns._pending_pool_tax(raw, 5)["start_block"], "5")
        for value in (None, "0x" + "00" * 24, raw, raw[:-2], raw + "00"):
            self.assertIsNone(_fns._pending_pool_tax(value, 4))
        sub = self._FakeSubstrate()
        key = _fns._pipeline_storage_key(_fns.PENDING_POOL_TAX_KEY, 1)
        for block, keys in (("other", [key]), ("head", []), ("head", [key, key]), ("head", ["x"])):
            batch = {"block": block, "changes": [[k, raw] for k in keys]}
            with patch.object(sub, "rpc_request", return_value={"result": [batch]}):
                self.assertEqual(_fns._read_pending_pool_tax(sub, "head", 5, [1]), {})

    def test_failed_runtime_views_do_not_discard_each_other_or_the_reconstruction(self):
        for failed in ("flow", "flow_params", "pending"):
            sub = self._FakeSubstrate(
                spec=600, gates="0x04" + self.gate_row(2), flow="0x04" + self.FLOW_ROW,
                flow_params=self.FLOW_PARAMS, pending={2: "0x01" + "00" * 23},
            )
            setattr(sub, failed, RuntimeError("unavailable"))
            state = fetch_pipeline_state(sub, [2])
            row = normalize_pipeline(state, 2)
            self.assertIn("emission_gate", row)
            self.assertEqual("flow_params" in state["gate_params"], failed != "flow_params")
            self.assertEqual("credited_flow" in row, failed != "flow")
            self.assertEqual("pending_pool_tax" in row, failed != "pending")

    def test_unset_controls_and_zero_exponent_are_distinct(self):
        sub = self._FakeSubstrate(spec=509, gates="0x04" + self.gate_row(1))
        state = fetch_pipeline_state(sub, [1])
        settings = state["gate_params"]
        self.assertEqual(settings["emission_bar_rank"], 32)
        self.assertIsNone(settings["emission_gate_exponent"])
        self.assertTrue(settings["emission_price_gate_enabled"])
        self.assertFalse(settings["emission_flow_gate_enabled"])
        self.assertIsNone(settings["emission_price_maturity_lambda"])
        self.assertNotIn("emission_flow_gate_multiplier", normalize_pipeline(state, 1))
        sub.settings["emission_gate_exponent"] = _le_hex(0, 16)
        self.assertEqual(fetch_pipeline_state(sub, [1])["gate_params"]["emission_gate_exponent"], 0)

    def test_exponent_retains_fractional_values_and_legacy_integer_compatibility(self):
        for bits, expected, legacy in (
            (None, None, None),
            (0, 0, 0),
            (3 * U64F64_SCALE, 3, 3),
            (5 * U64F64_SCALE // 2, 2.5, None),
            (3 * U64F64_SCALE + 1, 3, None),
            (2**31 * U64F64_SCALE, 2**31, None),
        ):
            raw = None if bits is None else _le_hex(bits, 16)
            sub = self._FakeSubstrate(settings={"emission_gate_exponent": raw})
            settings = fetch_pipeline_state(sub, [1])["gate_params"]
            self.assertEqual(settings["emission_gate_exponent_value"], expected)
            self.assertEqual(settings["emission_gate_exponent"], legacy)

    def test_508_yield_tax_and_removal_without_flow_inspection(self):
        sub = self._FakeSubstrate(
            spec=508, staker_yield=_le_hex(125_500_000_000, 8),
            settings={"tao_removal_mode": "0x01", "total_tao_burned": _le_hex(10**9, 8),
                      "pool_liquidity_tax_bps": _le_hex(125, 2)},
        )
        state = fetch_pipeline_state(sub, [1])
        self.assertEqual(normalize_pipeline(state, 1)["staker_yield_bps"], 125.5)
        self.assertEqual(state["gate_params"]["pool_liquidity_tax_bps"], 125)
        self.assertEqual(state["gate_params"]["tao_removal"], {
            "mode": "recycle", "burned_tao": 1, "recycled_tao": 0,
            "burned_last_block_rao": None, "recycled_last_block_rao": None,
            "issuance_accounting_gap_rao": None,
        })
        self.assertNotIn("emission_price_gate_enabled", state["gate_params"])
        self.assertNotIn("flow_params", state["gate_params"])
        self.assertNotIn("credited_flow", normalize_pipeline(state, 1))
        self.assertNotIn("pending_pool_tax", normalize_pipeline(state, 1))
        self.assertFalse(any(_fns.PENDING_POOL_TAX_KEY in str(args) for _, args in sub.requests))
        self.assertNotIn(("state_call", [_fns.CREDITED_FLOW_RUNTIME_CALL, "0x", "0xhead"]), sub.requests)
        self.assertNotIn(("state_call", [_fns.FLOW_PARAMS_RUNTIME_CALL, "0x", "0xhead"]), sub.requests)
        self.assertNotIn(("state_call", [_fns.GATE_RUNTIME_CALL, "0x", "0xhead"]), sub.requests)
        older = fetch_pipeline_state(self._FakeSubstrate(spec=502), [1])
        self.assertNotIn("tao_removal", older["gate_params"])
        self.assertNotIn("pool_liquidity_tax_bps", older["gate_params"])
        self.assertNotIn("emission_bar_rank", older["gate_params"])
        self.assertNotIn("staker_yield_bps", normalize_pipeline(older, 1))

    def test_published_spec_version_must_fit_u32(self):
        for spec in (True, -1, 2**32):
            with self.assertRaisesRegex(ValueError, "Invalid runtime version"):
                fetch_pipeline_state(self._FakeSubstrate(spec=spec), [1])

    def test_previous_block_counters_and_signed_gap_preserve_atomic_units(self):
        def read(spec, **settings):
            sub = self._FakeSubstrate(spec=spec, settings=settings)
            state = fetch_pipeline_state(sub, [1])["gate_params"]
            self.assertEqual(state["spec_version"], spec)
            return state

        before = read(507)
        for key in ("tao_removal", "staker_yield_half_life_blocks", "staker_yield_half_life_defaulted"):
            self.assertNotIn(key, before)
        # Finney 9,768,079. Explicit zero measurements survive as strings.
        live = read(600, tao_burned_last_block="0xe69c4f0800000000",
                    tao_recycled_last_block=_le_hex(0, 8), issuance_accounting_gap=_le_hex(0, 16))
        self.assertEqual(live["tao_removal"]["burned_last_block_rao"], "139435238")
        self.assertEqual(live["tao_removal"]["recycled_last_block_rao"], "0")
        self.assertEqual(live["tao_removal"]["issuance_accounting_gap_rao"], "0")
        self.assertEqual(live["staker_yield_half_life_blocks"], "50400")
        self.assertIs(live["staker_yield_half_life_defaulted"], True)
        explicit = read(508, tao_recycled_last_block=_le_hex(2**64 - 1, 8),
                        issuance_accounting_gap=_le_hex(2**128 - 9007199254740993, 16),
                        staker_yield_half_life_blocks=_le_hex(50_400, 8))
        self.assertEqual(explicit["tao_removal"]["recycled_last_block_rao"], "18446744073709551615")
        self.assertEqual(explicit["tao_removal"]["issuance_accounting_gap_rao"], "-9007199254740993")
        self.assertEqual(explicit["staker_yield_half_life_blocks"], "50400")
        self.assertIs(explicit["staker_yield_half_life_defaulted"], False)
        for raw in ("0x01", _le_hex(0, 8)):
            bad = read(509, staker_yield_half_life_blocks=raw, tao_burned_last_block="0x",
                       tao_recycled_last_block="0x01", issuance_accounting_gap=_le_hex(0, 8))
            self.assertIsNone(bad["staker_yield_half_life_blocks"])
            self.assertIsNone(bad["staker_yield_half_life_defaulted"])
            for key in ("burned_last_block_rao", "recycled_last_block_rao", "issuance_accounting_gap_rao"):
                self.assertIsNone(bad["tao_removal"][key])

    def test_failed_or_malformed_inspection_withholds_replay_but_keeps_prices(self):
        row = self.gate_row(1)
        for raw in (RuntimeError("unavailable"), "0x04", "0x04" + row + "00",
                    "0x08" + row + row, "0x03", "0x00zz"):
            state = fetch_pipeline_state(self._FakeSubstrate(spec=600, gates=raw), [1])
            self.assertIsNone(state["gate_params"])
            self.assertEqual(state["alpha_prices"], {1: 1})
        for malformed in ({"price_gate_enabled": "0x02"}, {"emission_gate_exponent": "0x01"}):
            state = fetch_pipeline_state(self._FakeSubstrate(spec=509, settings=malformed), [1])
            self.assertIsNone(state["gate_params"])

    def test_pins_every_read_to_one_block(self):
        # theta recomputes when block % 360 == 0; reads straddling that
        # boundary mismatch for reasons unrelated to our arithmetic.
        sub = self._FakeSubstrate()
        state = fetch_pipeline_state(sub, [1, 2])
        self.assertEqual(state["block"], int("855bb5", 16))
        self.assertEqual(state["block_hash"], "0xhead")
        for method, params in sub.requests:
            if method in ("state_queryStorageAt", "state_getStorage"):
                self.assertEqual(params[1], "0xhead")
        self.assertIn(
            ("state_call", [ALPHA_PRICE_RUNTIME_CALL, "0x", "0xhead"]), sub.requests
        )
        self.assertEqual(state["alpha_prices"], {1: 1})

    def test_a_failed_price_call_costs_the_price_alone(self):
        state = fetch_pipeline_state(self._FakeSubstrate(prices=RuntimeError("no")), [1])
        self.assertIsNone(state["alpha_prices"])
        self.assertIn("excess_tao", state["by_item"])
        row = normalize_pipeline(state, 1)
        self.assertIsNone(row["alpha_price_tao"])

    def test_recovers_netuids_from_the_key_not_the_order(self):
        # state_queryStorageAt may answer in any order; trusting position
        # would attribute one subnet's emission to another.
        forward = fetch_pipeline_state(self._FakeSubstrate(), [1, 2, 300])
        backward = fetch_pipeline_state(self._FakeSubstrate(reversed_order=True), [1, 2, 300])
        self.assertEqual(forward["by_item"], backward["by_item"])
        self.assertEqual(sorted(forward["by_item"]["excess_tao"]), [1, 2, 300])

    def test_reads_total_issuance(self):
        state = fetch_pipeline_state(self._FakeSubstrate(), [1])
        self.assertEqual(state["total_issuance_rao"], 11_181_701_232_252_599)




class PinnedPipelineInputTests(unittest.TestCase):
    """#8744: stage 1's input and stage 0's last gate, read at the pinned block.

    #8743 took both off the bulk get_all_metagraphs_info call, which runs at
    its own height. The values were right; the INSTANT was not, and the
    reconstruction combines them with reads pinned to one block.
    """

    def test_moving_price_decodes_as_i96f32_not_rao_or_u64f64(self):
        row = normalize_pipeline(_pipeline_state(), 1)
        self.assertAlmostEqual(row["moving_price_pinned"], 0.25, places=12)

    def test_alpha_price_is_the_runtimes_not_the_moving_price(self):
        # 2026-12-03: alpha_price_tao carried SubnetMovingPrice and differed
        # from the runtime's current_alpha_price on every subnet. The price is
        # the runtime's; the moving average is moving_price_pinned.
        row = normalize_pipeline(_pipeline_state(), 1)
        self.assertEqual(row["alpha_price_tao"], 0.084668599)
        self.assertAlmostEqual(row["moving_price_pinned"], 0.25, places=12)
        # A subnet the runtime reported no price for has none.
        self.assertIsNone(normalize_pipeline(_pipeline_state(alpha_prices={}), 1)["alpha_price_tao"])

    def test_economics_never_takes_metagraph_info_moving_price(self):
        info = types.SimpleNamespace(
            validator_permit=[], num_uids=0, max_uids=0, max_validators=0,
            registration_allowed=False, burn=None, moving_price=FakeBalance(250_000_000),
            total_stake=[], tao_in=None, alpha_in=None, alpha_out=None,
            subnet_volume=None, owner_hotkey="", owner_coldkey="",
        )
        self.assertIsNone(normalize_economics(info, None)["alpha_price_tao"])
        merged = normalize_economics(info, normalize_pipeline(_pipeline_state(), 1))
        self.assertEqual(merged["alpha_price_tao"], 0.084668599)


class DecodeSubnetPricesTests(unittest.TestCase):
    def test_decodes_a_real_answers_shape(self):
        # Root at 1 TAO and netuid 1 at 5,227,075 rao (2026-12-03).
        raw = "0x08" + "0000" + "00ca9a3b00000000" + "0100" + "43c24f0000000000"
        self.assertEqual(decode_subnet_prices(raw), {0: 1_000_000_000, 1: 5_227_075})

    def test_two_and_four_byte_length_prefixes(self):
        entries = "".join(
            n.to_bytes(2, "little").hex() + (n * 1000).to_bytes(8, "little").hex()
            for n in range(133)
        )
        prefix = ((133 << 2) | 1).to_bytes(2, "little").hex()
        prices = decode_subnet_prices("0x" + prefix + entries)
        self.assertEqual(len(prices), 133)
        self.assertEqual(prices[132], 132_000)
        self.assertEqual(
            decode_subnet_prices("0x06000000" + "4000" + "0100000000000000"), {64: 1}
        )

    def test_refuses_what_it_cannot_account_for(self):
        for bad in (None, "", "0x", "zz", "0xzz", "0x03", "0x01", "0x02", "0x044000", "0x04" + "00" * 11):
            self.assertIsNone(decode_subnet_prices(bad), bad)

    def test_absent_moving_price_is_none_not_zero(self):
        # Zero is a real price share; absent is not captured. Collapsing them
        # would hand a live subnet a stage-1 share of exactly 0.
        row = normalize_pipeline(_pipeline_state(moving_price={}), 1)
        self.assertIsNone(row["moving_price_pinned"])

    def test_registration_allowed_defaults_false_when_absent(self):
        # Unlike SubnetEmissionEnabled, NetworkRegistrationAllowed has no
        # true-by-default behaviour -- absent means not allowed.
        row = normalize_pipeline(_pipeline_state(registration_allowed={}), 1)
        self.assertFalse(row["registration_allowed_pinned"])
        explicit = normalize_pipeline(
            _pipeline_state(registration_allowed={1: "0x00"}), 1
        )
        self.assertFalse(explicit["registration_allowed_pinned"])

    def test_a_failed_item_read_costs_that_field_not_the_refresh(self):
        # by_item.get(item, {}) rather than [item]: one failed read of the
        # fourteen must not take the whole refresh down.
        state = _pipeline_state()
        del state["by_item"]["moving_price"]
        row = normalize_pipeline(state, 1)
        self.assertIsNone(row["moving_price_pinned"])
        self.assertEqual(row["first_emission_block"], 5_228_683)


if __name__ == "__main__":
    unittest.main()
