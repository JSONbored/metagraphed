import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { apiFetch } from "./client";
import { subnetChangesQuery, subnetTimelineQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const entry = {
  kind: "owner_changed",
  netuid: 92,
  registered_at_block: 9247819,
  block_number: 9722595,
  first_observed_block: 9722602,
  event_method: "ColdkeySwapped",
  event_index: 344,
  block_exact: true,
  previous_owner_coldkey: "old",
  owner_coldkey: "new",
  owner_hotkey: "same",
  previous_owner_hotkey: "same",
};
const page = {
  observed_block: 9722602,
  complete_from: 0,
  count: 1,
  total: 2,
  next_cursor: "9722595.92.0",
  entries: [entry],
};

it("keeps the same provenance in a filtered page and one subnet timeline", async () => {
  const client = new QueryClient();
  vi.mocked(apiFetch).mockResolvedValue({ data: page, meta: {}, url: "/fixture" });
  const result = await client.fetchQuery(subnetChangesQuery({ netuid: 92, kind: entry.kind }));
  expect(result.data.entries[0]).toMatchObject(entry);
  const individual = await client.fetchQuery(subnetTimelineQuery(92));
  expect(result.data.entries[0]).toEqual({ netuid: 92, ...individual.data.entries[0] });
  expect(result.data.next_cursor).toBe(page.next_cursor);
  expect(result.data.complete_from).toBe(0);
  client.clear();
});

it("keys pages separately and preserves zero and UTC offsets", async () => {
  const client = new QueryClient();
  const filters = { netuid: 0, from_block: 0, since: "2026-12-01T00:00:00+02:00" };
  const cursor = page.next_cursor;
  const empty = { ...page, count: 0, total: 0, entries: [], next_cursor: null };
  vi.mocked(apiFetch).mockResolvedValue({ data: empty, meta: {}, url: "/fixture" });
  expect(subnetChangesQuery(filters).queryKey).not.toEqual(
    subnetChangesQuery({ ...filters, cursor }).queryKey,
  );
  const result = await client.fetchQuery(subnetChangesQuery({ ...filters, cursor }));
  expect(result.data.entries).toEqual([]);
  const url = new URL(String(vi.mocked(apiFetch).mock.lastCall?.[0]), "https://api.metagraph.sh");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    limit: "20",
    netuid: "0",
    from_block: "0",
    since: filters.since,
    cursor,
  });
  client.clear();
});

it("refuses an unavailable or truncated page instead of discarding changes", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const data of [
    { ...page, count: null, entries: [] },
    { ...page, entries: [] },
    { ...page, entries: [{}] },
    { ...page, next_cursor: 0 },
  ]) {
    vi.mocked(apiFetch).mockResolvedValue({ data, meta: {}, url: "/fixture" });
    await expect(client.fetchQuery(subnetChangesQuery({}))).rejects.toThrow();
  }
  client.clear();
});
