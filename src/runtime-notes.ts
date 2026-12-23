// The reviewed notes for each Finney runtime (registry/runtime-notes.json).
//
// Curated like the rest of the registry: a person read the named upstream
// source and wrote what changed in plain words. The upstream text itself is
// never stored or served. An entry with no notes is a finding too: either the
// source names the version without describing it, or none was found.
import { z } from "zod";
import reviewed from "../registry/runtime-notes.json" with { type: "json" };
import { GithubReleaseSchema } from "../schemas-src/shared.ts";
import {
  RuntimeCommitSchema,
  RuntimeNoteSchema,
  RuntimeReferenceSchema,
  RuntimeSkippedVersionSchema,
} from "../schemas-src/routes/runtime-versions.ts";

const Link = z.url({ protocol: /^https$/ });

const RuntimeNotesEntrySchema = z.strictObject({
  spec_version: z.int().min(0),
  releases: z.array(GithubReleaseSchema.extend({ url: Link })),
  commit: RuntimeCommitSchema.extend({ url: Link }).nullable(),
  skipped: z.array(RuntimeSkippedVersionSchema.extend({ url: Link })),
  references: z.array(RuntimeReferenceSchema.extend({ url: Link })),
  points: z.array(
    RuntimeNoteSchema.extend({ text: z.string().min(1).max(200) }),
  ),
});
export type RuntimeNotesEntry = z.infer<typeof RuntimeNotesEntrySchema>;

const RuntimeNotesFileSchema = z.strictObject({
  schema_version: z.literal(1),
  repository: Link,
  versions: z.array(RuntimeNotesEntrySchema),
});

/** Parse the registry file: ascending, one entry per spec version. */
export function parseRuntimeNotes(
  input: unknown,
): ReadonlyMap<number, RuntimeNotesEntry> {
  const { versions } = RuntimeNotesFileSchema.parse(input);
  const entries = new Map<number, RuntimeNotesEntry>();
  let last = -1;
  for (const entry of versions) {
    if (entry.spec_version <= last)
      throw new Error(
        `runtime notes are out of order at spec ${entry.spec_version}`,
      );
    last = entry.spec_version;
    entries.set(entry.spec_version, entry);
  }
  return entries;
}

const NOTES = parseRuntimeNotes(reviewed);

/** The reviewed entry for a spec version, or undefined before its review. */
export function runtimeNotes(
  specVersion: number,
): RuntimeNotesEntry | undefined {
  return NOTES.get(specVersion);
}
