/** Preserve the page and campaign attribution without sending search terms,
 * arbitrary filter values, credentials or fragments to the collector. */
export function analyticsUrl(value: string): string {
  if (!value || value === "$direct") return value;
  try {
    const url = new URL(value, "https://relative.invalid");
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    const campaign = new URLSearchParams();
    for (const [key, entry] of url.searchParams) {
      if (/^utm_(source|medium|campaign|content|term|id)$/.test(key)) campaign.append(key, entry);
    }
    const origin = value.startsWith("/") && !value.startsWith("//") ? "" : url.origin;
    return origin + url.pathname + (campaign.size ? `?${campaign}` : "");
  } catch {
    return "";
  }
}
