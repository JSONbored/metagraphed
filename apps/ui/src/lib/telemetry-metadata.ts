// Bounded metadata helpers shared by the browser and SSR PostHog exception
// seams (metagraphed#14206).
//
// Error reports leave this process for a third-party analytics service, so
// every free-form field is capped and stripped of control characters before it
// is attached: a route path is a path, never a query string; an error message
// is a label, never a dump of whatever the runtime put in it. Both the root
// route boundary and the SSR/proxy failure reporter use these so the two
// surfaces cannot drift apart.

export const MAX_TELEMETRY_PATH_LENGTH = 160;
export const MAX_TELEMETRY_MESSAGE_LENGTH = 200;
export const MAX_TELEMETRY_LABEL_LENGTH = 64;

function stripControl(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** A route path, without query/fragment, capped and control-character free. */
export function boundedPathname(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const path = value.split(/[?#]/, 1)[0] ?? "";
  if (!path.startsWith("/")) return undefined;
  return truncate(stripControl(path), MAX_TELEMETRY_PATH_LENGTH);
}

/** A short static label (HTTP method, tier, lane): blank becomes undefined. */
export function boundedLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = stripControl(value).trim();
  if (!label) return undefined;
  return truncate(label, MAX_TELEMETRY_LABEL_LENGTH);
}

/** Error type + message suitable for a PostHog `$exception_list` entry. */
export function boundedErrorDetail(error: unknown): { type: string; value: string } {
  let type = "Error";
  let value: string;
  if (typeof error === "string") {
    value = error;
  } else if (error instanceof Error) {
    type = error.name || "Error";
    value = error.message;
  } else if (error !== null && typeof error === "object") {
    try {
      const maybe = error as { name?: unknown; message?: unknown };
      if (typeof maybe.name === "string" && maybe.name) type = maybe.name;
      if (typeof maybe.message === "string") value = maybe.message;
      else value = "(non-error thrown value)";
    } catch {
      value = "(non-error thrown value)";
    }
  } else {
    value = "(non-error thrown value)";
  }
  const cleanType = stripControl(type).trim();
  const safeType = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(cleanType) ? cleanType : "Error";
  // Collapse whitespace first (newlines/tabs become single spaces), then drop
  // any remaining control characters.
  const collapsed = value.replace(/\s+/g, " ");
  const cleanValue = stripControl(collapsed).trim();
  return {
    type: safeType,
    value: cleanValue ? truncate(cleanValue, MAX_TELEMETRY_MESSAGE_LENGTH) : "(no message)",
  };
}
