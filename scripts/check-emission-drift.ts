// #8749: hold the emission reconstruction against LIVE chain state.
//
//     STEP=emission-drift-check node scripts/check-emission-drift.ts
//
// Thin shell over src/emission-drift-check.ts, which carries the whole
// read-reconstruct-judge sequence -- shared verbatim with the Worker cron
// that replaced the 30-minute Actions schedule. This shell owns only the
// script-caller policy: env handling, the summary line on stdout, ALERT
// lines on divergence, and the non-zero exit.
//
// Zero alerts is the correct steady state and means the reconstruction still
// holds -- not that the monitor is broken. It prints a summary line every run
// for exactly that reason.

import { checkEmissionDrift } from "../src/emission-drift-check.ts";

// Required, with no committed default -- scan:public-safety bans private and
// loopback URLs in the repo, and a baked-in host is wrong for every deployment
// but one. Must be a node AT CHAIN TIP: an unsynced node would reconstruct
// months-old state as if it were current.
function requiredRpcUrl(): string {
  const url = process.env.EMISSION_DRIFT_RPC_URL;
  if (url) return url;
  console.error(
    "EMISSION_DRIFT_RPC_URL is required: the RPC endpoint of a node AT CHAIN TIP.",
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const { summary, reasons } = await checkEmissionDrift({
    rpcUrl: requiredRpcUrl(),
    timeoutMs: Number(process.env.EMISSION_DRIFT_RPC_TIMEOUT_MS ?? 20_000),
  });

  console.log(JSON.stringify(summary));
  if (reasons.length === 0) return;

  for (const reason of reasons) console.error(`ALERT: ${reason}`);

  // Non-zero exit so the calling harness records the divergence as a failure.
  process.exit(1);
}

await main();
