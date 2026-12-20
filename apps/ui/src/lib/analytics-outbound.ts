import { captureProductEvent } from "./analytics-events";

/**
 * The host a click leaves the site for, or null when the click stays here.
 *
 * Only the host is kept: a path or query can carry an address or a search
 * term, and which site a reader left for is the whole question.
 */
export function outboundLinkHost(target: unknown, siteHost: string): string | null {
  const closest = (target as { closest?: unknown } | null)?.closest;
  if (typeof closest !== "function") return null;
  const anchor = (closest as (selector: string) => unknown).call(target, "a[href]") as {
    href?: unknown;
  } | null;
  if (typeof anchor?.href !== "string") return null;
  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return url.host === siteHost ? null : url.host;
}

/** Capture outbound clicks for the page's lifetime; returns the remover. */
export function watchOutboundLinks(): () => void {
  const onClick = (event: MouseEvent) => {
    const host = outboundLinkHost(event.target, window.location.host);
    if (host) captureProductEvent("outbound_link_clicked", { host });
  };
  document.addEventListener("click", onClick, { capture: true });
  return () => document.removeEventListener("click", onClick, { capture: true });
}
