import type { HubPath } from "@/lib/metagraphed/hub-copy";
import { HUB_PROSE } from "@/lib/metagraphed/hub-prose-copy";

/**
 * The prose that makes a hub eligible for the informational query (#11320).
 *
 * Measured before this: `/validators` rendered 1,650 words under **zero** H2s,
 * `/subnets` and `/apis` one each. A hub that is a bare table answers no
 * informational question, which is why eight sites rank for "bittensor subnets
 * list" and we appeared on none of them.
 *
 * **Nothing is added above the table.** #8248 records the masthead being
 * trimmed because nine meta-cards "pushed the table ~1,700px down on mobile",
 * and mobile-first indexing means the narrow layout is the one Google
 * evaluates — so re-spending that height on three paragraphs would trade one
 * ranking factor for another. The short answer goes in the masthead's existing
 * `description` slot (see `hubLede`, which also retires a second hand-written
 * copy of it), and the sections sit below the data, where a reader who scrolled
 * past the table is the one who wants them. A crawler reads the whole document
 * either way.
 *
 * The section name is a real `<h2>` and the answer is a paragraph. Long-form
 * answers must not inherit the 28px analytic-question treatment: that turns a
 * few useful sentences into several screens of headline copy on a phone and
 * makes the entire answer part of the document outline.
 */

/**
 * The one-or-two-sentence answer, for the masthead's `description`.
 *
 * Every hub had a hand-written masthead description AND a separately written
 * `<meta name="description">` saying nearly the same thing in different words —
 * the same two-copies-of-one-fact shape that let `/apis` ship a `title` and an
 * `og:title` naming the page differently. One source now.
 */
export function hubLede(path: HubPath): string {
  return HUB_PROSE[path].lede.body;
}

/**
 * The explanatory sections, rendered below the table.
 *
 * With the headings each hub already has, this brings every one of them to the
 * three-plus a scannable page needs.
 */
export function HubSections({ path }: { path: HubPath }) {
  const { sections } = HUB_PROSE[path];
  return (
    <div className="mg-prose mg-hub-prose mt-10">
      {sections.map((section) => (
        <section key={section.heading}>
          <h2>{section.heading}</h2>
          <p>{section.body}</p>
        </section>
      ))}
    </div>
  );
}
