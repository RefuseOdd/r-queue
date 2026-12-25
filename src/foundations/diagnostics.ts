const reasons = new Set([
  "Pause state changed",
  "Account changed",
  "Queue stopped",
  "Invalid grant",
  "Missing access.json",
  "Conflicting revision",
  "Grant owner mismatch",
  "hmp-mysql unavailable",
  "No audit ID",
  "Missing audit record",
  "Invalid history cursor",
  "Pool is closed.",
  "No connections available.",
  "Queue limit reached.",
]);

export function diagnose(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = error.code;
    if (
      typeof code === "string" &&
      /^(?:ER_|HMP_MYSQL_|PROTOCOL_|E)[A-Z0-9_]{1,60}$/.test(code)
    )
      return code;
  }
  if (error instanceof Error && reasons.has(error.message))
    return error.message;
  return "Unexpected failure";
}
