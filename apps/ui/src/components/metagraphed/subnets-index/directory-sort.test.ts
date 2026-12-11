import { describe, expect, it } from "vitest";
import { subnetsSearchSchema } from "@/routes/subnets.index";
import { directoryParticipantCount, sortableSort } from "./directory";

const columns = [
  { key: "netuid", sortable: true },
  { key: "name" },
  { key: "emission", sortable: true },
];

describe("the subnets directory's sort lives in the URL (#12026)", () => {
  it("parses a sort and its order, defaulting to unsorted and descending", () => {
    expect(subnetsSearchSchema.parse({})).toMatchObject({ sort: "", order: "desc" });
    expect(subnetsSearchSchema.parse({ sort: "emission", order: "asc" })).toMatchObject({
      sort: "emission",
      order: "asc",
    });
    expect(subnetsSearchSchema.parse({ order: "sideways" })).toMatchObject({ order: "desc" });
  });

  it("applies a sort only when a sortable column carries its key", () => {
    expect(sortableSort(columns, { key: "emission", dir: "asc" })).toEqual({
      key: "emission",
      dir: "asc",
    });
    expect(sortableSort(columns, { key: "name", dir: "asc" })).toBeNull();
    expect(sortableSort(columns, { key: "retired-column", dir: "desc" })).toBeNull();
    expect(sortableSort(columns, null)).toBeNull();
  });

  it("orders by a participant total only when both counts are available", () => {
    expect(directoryParticipantCount({ validator_count: 21, miner_count: 0 })).toBe(21);
    expect(directoryParticipantCount({ validator_count: 0, miner_count: 0 })).toBe(0);
    expect(directoryParticipantCount({ validator_count: 21 })).toBeNull();
    expect(directoryParticipantCount({ miner_count: 21 })).toBeNull();
    expect(directoryParticipantCount({})).toBeNull();
  });
});
