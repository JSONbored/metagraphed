import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nativeBuildEnv } from "./build-native.ts";
import {
  POSTHOG_UI_RELEASE_NAME,
  finalizeNativeSourcemaps,
  resolveHogCredentials,
  resolvePosthogRelease,
  scanInjectedAssets,
} from "./posthog-release.ts";

const REVISION = "2222222222222222222222222222222222222222";
const KEY = "phc_canary_secret_value";
const PROJECT = "canary-project";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "posthog-release-"));
  tempDirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

describe("resolveHogCredentials", () => {
  it("reads the primary HOG_PERSONAL_API_KEY/HOG_PROJECT_ID names", () => {
    expect(resolveHogCredentials({ HOG_PERSONAL_API_KEY: KEY, HOG_PROJECT_ID: PROJECT })).toEqual({
      personalApiKey: KEY,
      projectId: PROJECT,
    });
  });

  it("keeps POSTHOG_API_KEY/POSTHOG_PROJECT_ID accepted as aliases", () => {
    expect(resolveHogCredentials({ POSTHOG_API_KEY: KEY, POSTHOG_PROJECT_ID: PROJECT })).toEqual({
      personalApiKey: KEY,
      projectId: PROJECT,
    });
  });

  it("prefers the HOG_ names when both shapes are set", () => {
    expect(
      resolveHogCredentials({
        HOG_PERSONAL_API_KEY: "hog-key",
        HOG_PROJECT_ID: "hog-project",
        POSTHOG_API_KEY: "legacy-key",
        POSTHOG_PROJECT_ID: "legacy-project",
      }),
    ).toEqual({ personalApiKey: "hog-key", projectId: "hog-project" });
  });

  it.each([
    ["nothing", {}],
    ["key only", { HOG_PERSONAL_API_KEY: KEY }],
    ["project only", { HOG_PROJECT_ID: PROJECT }],
    ["legacy key only", { POSTHOG_API_KEY: KEY }],
    ["blank values", { HOG_PERSONAL_API_KEY: "  ", HOG_PROJECT_ID: "" }],
  ])("is undefined for %s", (_label, env) => {
    expect(resolveHogCredentials(env)).toBeUndefined();
  });
});

describe("resolvePosthogRelease", () => {
  it("lets an explicit VITE_POSTHOG_RELEASE win over WORKERS_CI_COMMIT_SHA", () => {
    expect(
      resolvePosthogRelease({
        VITE_POSTHOG_RELEASE: "public-rev",
        WORKERS_CI_COMMIT_SHA: "legacy-sha",
      }),
    ).toBe("public-rev");
  });

  it("falls back to WORKERS_CI_COMMIT_SHA when no revision was stamped", () => {
    expect(resolvePosthogRelease({ WORKERS_CI_COMMIT_SHA: REVISION })).toBe(REVISION);
  });

  it("treats a blank VITE_POSTHOG_RELEASE as unset", () => {
    expect(
      resolvePosthogRelease({ VITE_POSTHOG_RELEASE: "  ", WORKERS_CI_COMMIT_SHA: REVISION }),
    ).toBe(REVISION);
  });

  it("is undefined when neither source is present", () => {
    expect(resolvePosthogRelease({})).toBeUndefined();
  });
});

describe("scanInjectedAssets", () => {
  it("finds chunk IDs in nested js/mjs/cjs assets and ignores everything else", () => {
    const root = fixtureTree({
      "assets/app-abc.js": "console.log(1);\n//# chunkId=chunk-a\n",
      "assets/nested/lazy.mjs": "export const x = 1;\n//# chunkId=chunk-b\n",
      "legacy.cjs": "module.exports = 1;\n//# chunkId=chunk-a\n",
      "plain.js": "console.log('no marker here');\n",
      "note.txt": "//# chunkId=not-js\n",
      "style.css": "/* //# chunkId=not-js */",
      "app-abc.js.map": '{"version":3}',
    });
    const scan = scanInjectedAssets(root);
    expect(scan.jsFiles).toBe(4);
    expect(scan.filesWithChunkIds).toBe(3);
    expect(scan.chunkIds.sort()).toEqual(["chunk-a", "chunk-b"]);
  });

  it("does not count a chunkId mention that is not a marker comment line", () => {
    const root = fixtureTree({
      "app.js": 'const text = "//# chunkId=fake"; console.log(text);\n',
    });
    expect(scanInjectedAssets(root).filesWithChunkIds).toBe(0);
  });
});

interface RecordedCall {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

function finalize(
  files: Record<string, string>,
  env: NodeJS.ProcessEnv,
  respond: (call: RecordedCall, publicDir: string) => number | null,
) {
  const publicDir = fixtureTree(files);
  const snapshot = new Map(
    Object.keys(files).map((path) => [path, readFileSync(join(publicDir, path), "utf8")]),
  );
  const calls: RecordedCall[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  let restored = 0;
  const outcome = (() => {
    try {
      return finalizeNativeSourcemaps({
        env,
        publicDir,
        run: (command, args, commandEnv) => {
          const call = { command, args, env: commandEnv };
          calls.push(call);
          if (command === "npx" && args.includes("inject")) {
            writeFileSync(join(publicDir, "app.js"), "console.log(1);\n//# chunkId=cli-chunk\n");
          }
          return respond(call, publicDir);
        },
        restore: () => {
          restored += 1;
          writeFileSync(join(publicDir, "app.js"), snapshot.get("app.js") ?? "");
        },
        log: (message) => logs.push(message),
        warn: (message) => warns.push(message),
      });
    } catch (error) {
      return { error: error as Error };
    }
  })();
  return { outcome, calls, logs, warns, restored, publicDir };
}

const CREDENTIALS = { HOG_PERSONAL_API_KEY: KEY, HOG_PROJECT_ID: PROJECT } as const;

describe("finalizeNativeSourcemaps", () => {
  it("stays inert when no credentials are configured", () => {
    const { outcome, calls, warns } = finalize(
      { "app.js": "console.log(1);\n" },
      { VITE_POSTHOG_RELEASE: REVISION },
      () => 0,
    );
    expect(outcome).toBe("inert");
    expect(calls).toEqual([]);
    expect(warns).toEqual([]);
  });

  it("warns deliberately when upload is configured without a public revision", () => {
    const { outcome, calls, warns } = finalize(
      { "app.js": "console.log(1);\n" },
      { ...CREDENTIALS, WORKERS_CI_COMMIT_SHA: "" },
      () => 0,
    );
    expect(outcome).toBe("warned-no-release");
    expect(calls).toEqual([]);
    expect(warns.join("\n")).toContain("VITE_POSTHOG_RELEASE");
  });

  it("verifies assets already injected by the in-build plugin without re-uploading", () => {
    const { outcome, calls, logs, warns } = finalize(
      {
        "assets/app.js": "console.log(1);\n//# chunkId=plugin-chunk\n",
        "plain.js": "console.log(2);\n",
      },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      () => 0,
    );
    expect(outcome).toBe("verified");
    expect(calls).toEqual([]);
    expect(warns).toEqual([]);
    expect(logs.join("\n")).toContain("verified 1 injected chunk IDs");
    expect(logs.join("\n")).toContain(`${POSTHOG_UI_RELEASE_NAME}@${REVISION}`);
  });

  it("warns and ships unmarked when hog is not installed", () => {
    const { outcome, calls, warns } = finalize(
      { "app.js": "console.log(1);\n" },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      () => 1,
    );
    expect(outcome).toBe("warned-cli-missing");
    expect(calls.map((call) => call.args)).toEqual([["--no-install", "hog", "--version"]]);
    expect(warns.join("\n")).toContain("#10916");
  });

  it("falls back to the hog CLI with the one exact release, inject then upload", () => {
    const { outcome, calls, logs, warns, publicDir } = finalize(
      {
        "app.js": "console.log(1);\n//# sourceMappingURL=app.js.map\n",
        "app.js.map": '{"version":3}',
      },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      (call, dir) => {
        if (call.args.includes("upload")) {
          rmSync(join(dir, "app.js.map"), { force: true });
        }
        return 0;
      },
    );
    expect(outcome).toBe("uploaded-cli");
    expect(warns).toEqual([]);
    const commands = calls.map((call) => call.args);
    expect(commands).toEqual([
      ["--no-install", "hog", "--version"],
      [
        "--no-install",
        "hog",
        "error-tracking",
        "inject",
        publicDir,
        "--release-name",
        POSTHOG_UI_RELEASE_NAME,
        "--release-version",
        REVISION,
      ],
      [
        "--no-install",
        "hog",
        "error-tracking",
        "upload",
        publicDir,
        "--delete-after",
        "--release-name",
        POSTHOG_UI_RELEASE_NAME,
        "--release-version",
        REVISION,
      ],
    ]);
    for (const call of calls) {
      expect(call.env.HOG_PERSONAL_API_KEY).toBe(KEY);
      expect(call.env.HOG_PROJECT_ID).toBe(PROJECT);
    }
    expect(readFileSync(join(publicDir, "app.js"), "utf8")).toContain("//# chunkId=cli-chunk");
    expect(logs.join("\n")).toContain(`uploaded source maps for 1 chunk IDs`);
  });

  it("only ever runs the lockfile-local hog CLI via npx --no-install", () => {
    const { outcome, calls } = finalize(
      { "app.js": "console.log(1);\n" },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      () => 0,
    );
    expect(outcome).toBe("uploaded-cli");
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.command).toBe("npx");
      expect(call.args.slice(0, 2)).toEqual(["--no-install", "hog"]);
    }
    // Regression: a bare `npx error-tracking` would resolve an unrelated
    // unpinned registry package instead of the installed `hog` bin.
    for (const call of calls) {
      expect(call.args[0]).not.toContain("error-tracking");
    }
  });

  it("passes only the minimal child environment and never leaks unrelated secrets", () => {
    const { calls } = finalize(
      { "app.js": "console.log(1);\n" },
      {
        ...CREDENTIALS,
        VITE_POSTHOG_RELEASE: REVISION,
        PATH: "/usr/local/bin:/usr/bin",
        HOG_HOST: "https://eu.i.posthog.com",
        CLOUDFLARE_API_TOKEN: "canary-cloudflare-token",
        AWS_SECRET_ACCESS_KEY: "canary-aws-secret",
        INTERNAL_DEPLOY_TOKEN: "canary-deploy-token",
      },
      () => 0,
    );
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(Object.keys(call.env).sort()).toEqual(
        ["HOG_HOST", "HOG_PERSONAL_API_KEY", "HOG_PROJECT_ID", "PATH"].sort(),
      );
      expect(call.env.PATH).toBe("/usr/local/bin:/usr/bin");
      expect(call.env.HOG_HOST).toBe("https://eu.i.posthog.com");
      expect(call.env.CLOUDFLARE_API_TOKEN).toBeUndefined();
      expect(call.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(call.env.INTERNAL_DEPLOY_TOKEN).toBeUndefined();
      expect(call.env.VITE_POSTHOG_RELEASE).toBeUndefined();
    }
  });

  it("maps legacy POSTHOG_* aliases onto the HOG_* names the CLI reads", () => {
    const { outcome, calls } = finalize(
      { "app.js": "console.log(1);\n" },
      {
        POSTHOG_API_KEY: KEY,
        POSTHOG_PROJECT_ID: PROJECT,
        VITE_POSTHOG_RELEASE: REVISION,
      },
      () => 0,
    );
    expect(outcome).toBe("uploaded-cli");
    expect(calls[0].env.HOG_PERSONAL_API_KEY).toBe(KEY);
    expect(calls[0].env.HOG_PROJECT_ID).toBe(PROJECT);
  });

  it("rolls back and warns when inject fails", () => {
    const { outcome, calls, warns, restored, publicDir } = finalize(
      { "app.js": "console.log(1);\n" },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      (call) => (call.args.includes("inject") ? 1 : 0),
    );
    expect(outcome).toBe("warned-cli-failed");
    expect(restored).toBe(1);
    expect(calls.some((call) => call.args.includes("upload"))).toBe(false);
    expect(warns.join("\n")).toContain("uninjected build");
    expect(readFileSync(join(publicDir, "app.js"), "utf8")).toBe("console.log(1);\n");
  });

  it("rolls back and warns when upload fails, so no orphan chunk id ships", () => {
    const { outcome, calls, warns, restored, publicDir } = finalize(
      { "app.js": "console.log(1);\n" },
      { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
      (call) => (call.args.includes("upload") ? 1 : 0),
    );
    expect(outcome).toBe("warned-cli-failed");
    expect(restored).toBe(1);
    expect(calls.some((call) => call.args.includes("upload"))).toBe(true);
    expect(warns.join("\n")).toContain("orphan chunk ID");
    expect(readFileSync(join(publicDir, "app.js"), "utf8")).toBe("console.log(1);\n");
  });

  it("fails deliberately when inject exits 0 without stamping any chunk id", () => {
    const { outcome, restored, publicDir } = (() => {
      const publicDir = fixtureTree({ "app.js": "console.log(1);\n" });
      let restored = 0;
      try {
        finalizeNativeSourcemaps({
          env: { ...CREDENTIALS, VITE_POSTHOG_RELEASE: REVISION },
          publicDir,
          run: (command) => {
            if (command !== "npx") return null;
            return 0;
          },
          restore: () => {
            restored += 1;
          },
          log: () => {},
          warn: () => {},
        });
        return { outcome: "none" as const, restored, publicDir };
      } catch (error) {
        return { outcome: (error as Error).message, restored, publicDir };
      }
    })();
    expect(outcome).toContain("no shipped JS asset carries a //# chunkId= marker");
    expect(restored).toBe(1);
    expect(readFileSync(join(publicDir, "app.js"), "utf8")).toBe("console.log(1);\n");
  });
});

describe("nativeBuildEnv", () => {
  it("stamps an explicit VITE_POSTHOG_RELEASE and preserves the build env", () => {
    const env = nativeBuildEnv({
      VITE_POSTHOG_RELEASE: "public-rev",
      WORKERS_CI_COMMIT_SHA: "legacy-sha",
      LOVABLE_SANDBOX: "1",
      DEV_SERVER__PROJECT_PATH: "/tmp",
    });
    expect(env.VITE_POSTHOG_RELEASE).toBe("public-rev");
    expect(env.LOVABLE_SANDBOX).toBeUndefined();
    expect(env.DEV_SERVER__PROJECT_PATH).toBeUndefined();
    expect(env.NITRO_PRESET).toBe("node-server");
    expect(env.NODE_OPTIONS).toBe("--max-old-space-size=4096");
    expect(env.UV_THREADPOOL_SIZE).toBe("2");
  });

  it("bridges WORKERS_CI_COMMIT_SHA onto VITE_POSTHOG_RELEASE when it is the only revision", () => {
    expect(nativeBuildEnv({ WORKERS_CI_COMMIT_SHA: REVISION }).VITE_POSTHOG_RELEASE).toBe(REVISION);
  });

  it("leaves VITE_POSTHOG_RELEASE unset when no revision exists", () => {
    expect(nativeBuildEnv({}).VITE_POSTHOG_RELEASE).toBeUndefined();
  });
});
