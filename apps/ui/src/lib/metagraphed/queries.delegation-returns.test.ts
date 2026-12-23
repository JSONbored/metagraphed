import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { apiFetch } from "./client";
import { delegationReturnsQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const run = (data: unknown) => {
  vi.mocked(apiFetch).mockResolvedValue({ data, meta: {}, url: "/fixture" });
  return new QueryClient().fetchQuery(delegationReturnsQuery({ netuid: 7 }, "30d"));
};

it("asks for one subject and window", async () => {
  expect((await run({ window: "30d", count: 0, returns: [] })).returns).toEqual([]);
  const [path, options] = vi.mocked(apiFetch).mock.lastCall!;
  expect(path).toBe("/api/v1/chain/delegation-returns");
  expect(options?.params).toEqual({ netuid: 7, window: "30d" });
});

it("fails on an unavailable read or another window's answer", async () => {
  await expect(run({ window: "30d", count: null, returns: [] })).rejects.toThrow();
  await expect(run({ window: "7d", count: 0, returns: [] })).rejects.toThrow();
});
