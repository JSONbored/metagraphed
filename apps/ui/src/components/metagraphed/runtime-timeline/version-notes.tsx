import { ExternalLink } from "@jsonbored/ui-kit";
import type { RuntimeVersion } from "@/lib/metagraphed/queries/runtime";
import { audienceLabel, notesGap, upgradeDate } from "./runtime-timeline-logic";

/** What changed in one version, in plain words, and where that was read. */
export function VersionNotes({ version }: { version: RuntimeVersion }) {
  const gap = notesGap(version);
  const sources = [
    ...version.releases.map((release) => ({
      ...release,
      note: `upstream release${release.prerelease ? ", published as a proposal" : ""}${
        release.publishedAt ? `, ${upgradeDate(release.publishedAt)}` : ""
      }`,
    })),
    // A development branch's title says nothing about what ran, so it is not
    // shown as though it did.
    ...(version.commit
      ? [
          version.commit.onMain
            ? { ...version.commit, note: "the upstream commit that set this version" }
            : { ...version.commit, title: "Development branch commit", note: "uses this number" },
        ]
      : []),
    ...version.references.map((reference) => ({ ...reference, note: null })),
    ...version.skipped.map((other) => ({
      title: `Spec ${other.spec}`,
      url: other.url,
      note: "never ran on Finney; its changes arrived with this version",
    })),
  ];
  return (
    <div className="grid min-w-0 gap-6 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <h3 className="text-13 font-medium text-ink-strong">What changed</h3>
        {gap ? <p className="mt-2 text-13 text-ink-muted">{gap}</p> : null}
        {version.notes.length > 0 ? (
          <ul className="mt-2 divide-y divide-rule border-y border-rule">
            {version.notes.map((note) => (
              <li key={note.text} className="py-3">
                <p className="text-13 text-ink-strong">{note.text}</p>
                {audienceLabel(note.audiences) ? (
                  <p className="mt-1 text-11 text-ink-muted">{audienceLabel(note.audiences)}</p>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      <div className="min-w-0">
        <h3 className="text-13 font-medium text-ink-strong">Sources</h3>
        {sources.length > 0 ? (
          <ul className="mt-2 grid gap-2">
            {sources.map((source) => (
              <li key={source.url} className="min-w-0 text-13">
                <ExternalLink href={source.url} className="break-words">
                  {source.title}
                </ExternalLink>
                {source.note ? (
                  <span className="block text-11 text-ink-muted">{source.note}</span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-13 text-ink-muted">No upstream source names this version.</p>
        )}
      </div>
    </div>
  );
}
