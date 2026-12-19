import { describe, expect, it } from "vitest";
import { withoutTypesOnlyMdxDeps } from "./vite-optimize-deps";

describe("withoutTypesOnlyMdxDeps (#14206)", () => {
  it("strips @types/mdx chains from top-level and environment optimizeDeps.include", () => {
    const config = {
      optimizeDeps: {
        include: [
          "react",
          "fumadocs-mdx > @mdx-js/mdx > @types/mdx",
          "fumadocs-mdx > @mdx-js/mdx > @types/mdx/types",
          "fumadocs-core > yaml",
        ],
      },
      environments: {
        client: {
          optimizeDeps: {
            include: [
              "react-dom",
              "fumadocs-mdx > @mdx-js/mdx > @types/mdx",
              "@tanstack/react-router > @tanstack/react-store",
            ],
          },
        },
        ssr: { optimizeDeps: { include: ["react"] } },
      },
    };
    const result = withoutTypesOnlyMdxDeps(config);
    expect(result.optimizeDeps.include).toEqual(["react", "fumadocs-core > yaml"]);
    expect(result.environments.client?.optimizeDeps?.include).toEqual([
      "react-dom",
      "@tanstack/react-router > @tanstack/react-store",
    ]);
    expect(result.environments.ssr.optimizeDeps.include).toEqual(["react"]);
  });

  it("leaves missing or non-array includes untouched", () => {
    const config = {
      optimizeDeps: {},
      environments: {
        client: {},
        ssr: { optimizeDeps: { include: "react" } },
      },
    };
    const result = withoutTypesOnlyMdxDeps(config);
    expect(result.optimizeDeps).toEqual({});
    expect(result.environments.ssr.optimizeDeps.include).toBe("react");
  });

  it("handles configs with no optimizeDeps and no environments", () => {
    expect(withoutTypesOnlyMdxDeps({})).toEqual({});
  });
});
