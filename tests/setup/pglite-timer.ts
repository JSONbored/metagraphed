// PostgreSQL's startup-progress timer repeats every 10 seconds until the
// process that started ends. PGlite's never does, so in a database a test left
// open the timer went on, and its callback kept the whole database, about
// 240 MB, in memory for the rest of the run (#14574). Nothing here reads the
// progress it would log.
import { PGlite } from "@electric-sql/pglite";

const OFF = "log_startup_progress_interval=0";
// A setup file runs again for each test file, in a worker that keeps the class.
if (!PGlite.defaultStartParams.includes(OFF))
  PGlite.defaultStartParams.push("-c", OFF);
