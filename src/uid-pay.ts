// What a UID was paid FOR (#14451).
//
// A validator permit says a UID may validate. It does not say what it was
// paid for: a UID holding a permit can earn incentive, which is miner pay,
// and nothing else. Subnet 25 is the case that showed it. Two UIDs with
// permits earn 90% of its miner incentive and no dividends, and sorting by
// permit published that as validator pay.
//
// The chain says what each UID was paid for: `Incentive` is its part of miner
// pay and `Dividends` its part of validator pay. `Emission` is the two
// together, and how the epoch weighs them depends on its consensus. Under
// Yuma each side is half of the UID set's emission whatever the subnet's
// split is; under null consensus each is its own slot's part. Checked on all
// 142 subnets at blocks 9,783,798 to 9,784,099 (2026-12-23), against each
// UID's emission and the IncentiveAlphaEmittedToMiners event of each epoch.
//
// So the halves are how one UID's emission divides, and never what a side was
// paid in total. That is the split's own slot: subnet 66's miner slot is 0,
// its event pays 0, and its UIDs still carry miner emission.
import { nonNegativeCellOrNull } from "./lib/rao.ts";

type Row = Record<string, unknown>;

/** One UID's emission, divided by what it was paid for. */
interface UidPay {
  miner: number;
  validator: number;
}

/** Validator pay's part of a UID set's emission under Yuma consensus. */
export const YUMA_VALIDATOR_PART = 0.5;

/** Dividends are u16 parts of the epoch, so a validator's emission differs
 * from the figure they give by this part of the epoch at most. */
const ROUNDING = 2e-4;

/** Postgres answers `true` where the documents answer `1`. */
export function holdsPermit(row: Row): boolean {
  return row.validator_permit === true || Number(row.validator_permit) === 1;
}

/**
 * Each row's emission divided into miner and validator pay, in row order.
 * The rows are one subnet's whole UID set at one epoch.
 *
 * `Incentive` in a row is mechanism 0's, while `Emission` and `Dividends`
 * cover every mechanism, so miner pay is what the dividends do not explain
 * rather than what the incentive names. A row that carries neither column
 * was not recorded with them and is read by its permit.
 */
export function uidPay(
  rows: readonly Row[],
  validatorPart: number = YUMA_VALIDATOR_PART,
): UidPay[] {
  const cells = rows.map((row) => ({
    emission: nonNegativeCellOrNull(row.emission_tao) ?? 0,
    incentive: nonNegativeCellOrNull(row.incentive),
    dividends: nonNegativeCellOrNull(row.dividends),
    permit: holdsPermit(row),
  }));
  let emission = 0;
  let dividends = 0;
  let mined = false;
  for (const cell of cells) {
    if (cell.incentive === null && cell.dividends === null) continue;
    emission += cell.emission;
    if (cell.dividends) dividends += cell.dividends;
    else if (cell.emission > 0) mined = true;
    if (cell.incentive) mined = true;
  }
  // An epoch with no incentive at all pays the whole set as validators.
  const perDividend =
    dividends > 0 ? (emission * (mined ? validatorPart : 1)) / dividends : 0;
  return cells.map((cell) => {
    if (cell.incentive === null && cell.dividends === null)
      return cell.permit
        ? { miner: 0, validator: cell.emission }
        : { miner: cell.emission, validator: 0 };
    const validator = Math.min(
      cell.emission,
      (cell.dividends ?? 0) * perDividend,
    );
    const miner = cell.emission - validator;
    return validator > 0 && !cell.incentive && miner <= emission * ROUNDING
      ? { miner: 0, validator: cell.emission }
      : { miner, validator };
  });
}

/** Which population a UID counts in: what it was paid for, and its permit
 * only where it was paid nothing. */
export function uidRole(row: Row, pay: UidPay): "miner" | "validator" {
  if (pay.validator > 0) return "validator";
  return pay.miner === 0 && holdsPermit(row) ? "validator" : "miner";
}
