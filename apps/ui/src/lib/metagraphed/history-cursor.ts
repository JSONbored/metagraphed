/** Strict millisecond UTC cursors in API responses and shared links. */
export const historyCursor = {
  defaultValue: "",
  parse(value: unknown): string {
    if (typeof value !== "string" || value.length !== 24) return "";
    const ms = Date.parse(value);
    return ms >= 0 && new Date(ms).toISOString() === value ? value : "";
  },
};

/** The first instant of the following UTC day is an exclusive upper bound. */
export function throughUtcDay(day: string): string {
  const start = historyCursor.parse(`${day}T00:00:00.000Z`);
  if (!start) return "";
  return historyCursor.parse(new Date(Date.parse(start) + 86_400_000).toISOString());
}
