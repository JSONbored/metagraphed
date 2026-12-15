// Reviewed versions are shared by the independent hosted and native checks.
// Changing this pair does not authorize a new storage or event decoder.
export const reviewedSpec = 506;
export const reviewedTransaction = 3;

function version(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffff_ffff
  );
}

export function finneyRuntimeVersions(raw: unknown) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("specName" in raw) ||
    raw.specName !== "node-subtensor" ||
    !("specVersion" in raw) ||
    !("transactionVersion" in raw) ||
    !version(raw.specVersion) ||
    !version(raw.transactionVersion)
  ) {
    throw new Error("Unreadable Finney runtime versions");
  }
  const { specVersion, transactionVersion } = raw;
  return {
    specVersion,
    transactionVersion,
    reviewed:
      specVersion === reviewedSpec &&
      transactionVersion === reviewedTransaction,
  };
}
