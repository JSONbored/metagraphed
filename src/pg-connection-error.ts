// A PostgreSQL connection that failed underneath a statement: node-postgres's
// own termination messages, a connection-class SQLSTATE (08xxx), an
// administrator or crash shutdown (57P01-57P03), or a socket error code.
//
// Classify a transient connection failure, without granting any SQL retry.
// The writer must independently establish safe replay or acknowledge its
// existing commit; additive statements cannot be retried from this alone.
export function isPgConnectionError(error: unknown): boolean {
  if (
    error instanceof Error &&
    [
      "Connection terminated unexpectedly",
      "Connection terminated",
      "Client has encountered a connection error and is not queryable",
      "timeout exceeded when trying to connect",
    ].includes(error.message)
  )
    return true;
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = error.code;
  return (
    typeof code === "string" &&
    (/^08[0-9A-Z]{3}$/.test(code) ||
      [
        "ECONNRESET",
        "ECONNABORTED",
        "EPIPE",
        "ETIMEDOUT",
        "ECONNREFUSED",
        "ENETUNREACH",
        "EHOSTUNREACH",
        "57P01",
        "57P02",
        "57P03",
      ].includes(code))
  );
}
