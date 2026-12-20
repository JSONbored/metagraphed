import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prefetchOpeningQuery } from "./opening-query";

describe("optional server reads", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("hydrates successful data and clears its timeout", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    const queryKey = ["head"];
    await prefetchOpeningQuery(client, { queryKey, queryFn: async () => 42 });
    expect(client.getQueryData(queryKey)).toBe(42);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves a failed read available to the page without retrying on the server", async () => {
    const client = new QueryClient();
    const queryFn = vi.fn().mockRejectedValue(new Error("unavailable"));
    await prefetchOpeningQuery(client, { queryKey: ["head"], queryFn });
    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(["head"])).toBeUndefined();
  });

  it("aborts only the slow opening read and lets the page retry", async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const queryKey = ["head"];
    const aborted = vi.fn();
    const pending = prefetchOpeningQuery(client, {
      queryKey,
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", aborted);
        return new Promise<never>(() => {});
      },
    });
    const sibling = client.fetchQuery({
      queryKey: ["head", "history"],
      queryFn: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 2000)),
    });
    await vi.advanceTimersByTimeAsync(1500);
    await pending;
    expect(aborted).toHaveBeenCalledOnce();
    expect(client.getQueryState(queryKey)?.fetchStatus).toBe("idle");
    await vi.advanceTimersByTimeAsync(500);
    await expect(sibling).resolves.toBe(1);
    await expect(client.fetchQuery({ queryKey, queryFn: async () => 42 })).resolves.toBe(42);
  });
});
