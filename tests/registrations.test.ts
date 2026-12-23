import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import {
  checkReusedNetuids,
  seedReusedNetuids,
} from "./helpers/reused-netuids.ts";

test("every pool reader keeps a netuid's registrations apart", async () => {
  const db = new PGlite();
  try {
    await seedReusedNetuids(db);
    await checkReusedNetuids(db);
  } finally {
    await db.close();
  }
});
