import { createHash } from "node:crypto";
import { NEURON_INSERT_COLUMNS } from "./metagraph-neurons.ts";
import type { PassTallyInput } from "./pass-completeness.ts";

/** A producer can resend a committed chunk after losing its reply. Its stable
 * membership identifies the chunk; its original metrics pin its contents.
 * Derived updated_at values are deliberately outside that identity. */
export function neuronCaptureIdentity(
  pass: PassTallyInput,
  rows: readonly Record<string, unknown>[],
) {
  const ordered = [...rows].sort(
    (a, b) =>
      Number(a.netuid) - Number(b.netuid) || Number(a.uid) - Number(b.uid),
  );
  const hash = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const batchId = hash([
    pass.capturedAt,
    pass.receivedRows,
    ordered.map((row) => [row.netuid, row.uid]),
  ]);
  const digest = hash([
    pass.expectedRows,
    ordered.map((row) =>
      NEURON_INSERT_COLUMNS.map((column) =>
        typeof row[column] === "boolean"
          ? Number(row[column])
          : (row[column] ?? null),
      ),
    ),
  ]);
  return { batchId, digest };
}
