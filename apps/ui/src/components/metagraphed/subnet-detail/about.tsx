import { ExternalLink } from "@jsonbored/ui-kit";
import type { SubnetHeroLink } from "./subnet-detail-logic";

/**
 * What the subnet says it is and where it lives, directly under the hero.
 *
 * A reader arriving at a subnet wants its one-line purpose and its website
 * before any metric; both used to sit in the closed Raw block at the foot of
 * the page. Renders nothing for a subnet that has published neither, so an
 * unprofiled subnet gains no empty band.
 */
export function SubnetAbout({
  description,
  links,
}: {
  description?: string | null;
  links: readonly SubnetHeroLink[];
}) {
  const prose = description?.trim();
  if (!prose && links.length === 0) return null;
  return (
    <div className="border-rule text-ink-muted flex flex-col gap-2 border-b px-(--mg-section-x) py-3 text-13 leading-normal">
      {prose ? <p className="max-w-[80ch]">{prose}</p> : null}
      {links.length > 0 ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Subnet links">
          {links.map((link) => (
            <li key={link.href}>
              <ExternalLink
                bare
                href={link.href}
                className="text-ink-strong underline-offset-4 hover:underline"
              >
                {link.label}
              </ExternalLink>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
