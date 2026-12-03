import { describe, expect, it } from "vitest";
import { D1_EXPORT_TABLES } from "../src/d1-export-tables.ts";
import { selectedNativeStateExport } from "../src/native-state-export.ts";
import { createPgStateExport } from "../src/pg-state-export.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { D1_EXPORT_COLUMNS } from "../src/d1-export-columns.ts";
import { EXPORT_PROJECTION } from "../generated/db/export-projection.ts";
import { handleStateExport } from "../src/state-export.ts";

describe("native export selection and policy", () => {
  it("authenticates before native dispatch and never falls back after a native failure", async () => {
    const input = { table: "account_balances", kind: "schema" };
    const request = (token = "fixture") =>
      new Request("https://example.invalid/api/v1/internal/state-export", {
        method: "POST",
        headers: { "x-state-export-token": token },
        body: JSON.stringify(input),
      });
    const calls: unknown[] = [];
    const env = {
      STATE_EXPORT_SECRET: "fixture",
      NATIVE_STATE_EXPORT: {
        export: async (body: unknown) => {
          calls.push(body);
          return Response.json({ native: true });
        },
      },
      get D1_STATE(): never {
        throw new Error("Legacy source must not be selected");
      },
    };
    expect((await handleStateExport(request("wrong"), env)).status).toBe(401);
    expect(calls).toEqual([]);
    expect(await (await handleStateExport(request(), env)).json()).toEqual({
      native: true,
    });
    expect(calls).toEqual([input]);
    for (const selected of [
      {},
      {
        export: async () => {
          throw new Error("Native unavailable");
        },
      },
    ])
      expect(
        (
          await handleStateExport(request(), {
            STATE_EXPORT_SECRET: "fixture",
            NATIVE_STATE_EXPORT: selected,
          })
        ).status,
      ).toBe(503);
  });

  it("keeps the frozen projection to exactly the approved tables and columns", () => {
    const tables = EXPORT_PROJECTION.tables as Record<
      string,
      readonly (readonly [string, string, number, number])[]
    >;
    expect(Object.keys(tables).sort()).toEqual(
      Object.keys(D1_EXPORT_TABLES).sort(),
    );
    for (const [table, columns] of Object.entries(tables)) {
      const approved = D1_EXPORT_COLUMNS[table]!.split(" ");
      const names = columns.map(([name]) => name);
      // Physical column order; nominator_positions predates its last two
      // approved fields, the one shortfall the generator allowed.
      expect([...names].sort()).toEqual(
        (table === "nominator_positions" && names.length === approved.length - 2
          ? approved.slice(0, -2)
          : approved
        ).sort(),
      );
    }
  });

  it("requires an explicit complete native capability", () => {
    for (const env of [undefined, null, false, {}, { other: {} }])
      expect(selectedNativeStateExport(env)).toBeNull();
    for (const value of [null, false, {}, { export: false }])
      expect(() =>
        selectedNativeStateExport({ NATIVE_STATE_EXPORT: value }),
      ).toThrow("incomplete");
    const value = { export: async () => new Response() };
    expect(selectedNativeStateExport({ NATIVE_STATE_EXPORT: value })).toBe(
      value,
    );
  });

  it("validates the full source and refuses malformed requests without querying", async () => {
    const relations = [
      "native_export_revisions",
      ...Object.keys(D1_EXPORT_TABLES).flatMap((name) =>
        ["neurons", "neuron_daily", "account_position_daily"].includes(name)
          ? [name + "_members", name + "_documents"]
          : // The daily subnet snapshot's app half (migration 0087's view).
            name === "subnet_snapshots"
            ? ["subnet_registry_days"]
            : [name],
      ),
    ];
    const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 524288 });
    let calls = 0;
    const source = {
      schema: "app",
      access: "read-write" as const,
      relations,
      transaction: async () => {
        calls++;
        throw new Error("fixture storage unavailable");
      },
    };
    const ledger = {
      schema: "ops",
      relations: ["export_day_revisions", "export_revisions"],
    };
    try {
      for (const changed of [
        { schema: "wrong" },
        { relations: [] },
        { access: "wrong" as "read" },
      ])
        expect(() =>
          createPgStateExport({ ...source, ...changed }, decoder, {
            identity: "urn:metagraphed:export:test",
            ledger,
          }),
        ).toThrow("ownership");
      // The revision ledger is the ops source's, whole.
      for (const changed of [
        undefined,
        { ...ledger, schema: "app" },
        { ...ledger, relations: ["export_revisions"] },
      ])
        expect(() =>
          createPgStateExport(source, decoder, {
            identity: "urn:metagraphed:export:test",
            ledger: changed as typeof ledger,
          }),
        ).toThrow("ownership");
      expect(() =>
        createPgStateExport(source, decoder, { identity: "wrong", ledger }),
      ).toThrow("identity");
      const store = createPgStateExport(source, decoder, {
        identity: "urn:metagraphed:export:test",
        ledger,
      });
      const base = {
        table: "account_balances",
        kind: "rows",
        columns: ["ss58"],
      };
      for (const input of [
        null,
        {},
        { ...base, extra: true },
        { ...base, table: "__proto__" },
        { ...base, columns: ["private"] },
        { ...base, columns: ["ss58", "ss58"] },
        { ...base, columns: undefined },
        { ...base, kind: "days" },
        { ...base, day: "2020-01-01" },
        { ...base, cursor: ["x"] },
        { ...base, revision: 1, cursor: ["x", "y"] },
        { ...base, watermark: ["ss58"], since: [1] },
        { ...base, since: [1] },
        { ...base, encoding: "lossless-v1", columns: ["ss58"] },
        { ...base, encoding: "lossless-v1", kind: "days" },
        { ...base, encoding: "lossless-v1", day: "2020-01-01" },
        { ...base, revision_scope: "day" },
        {
          ...base,
          table: "subnet_snapshots",
          day: "9999-01-01",
          revision_scope: "day",
        },
      ])
        expect((await store.export(input)).status).toBe(400);
      expect(calls).toBe(0);
      expect((await store.export(base)).status).toBe(503);
      expect(calls).toBe(1);
    } finally {
      decoder.close();
    }
  });
});
