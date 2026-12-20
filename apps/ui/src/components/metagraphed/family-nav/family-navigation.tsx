import { Link, useRouterState } from "@tanstack/react-router";
import { chainNav, subnetNav, type FamilyNavItem } from "./family-nav-logic";

/**
 * The sibling strip of a page family, in the section nav's own style.
 *
 * It is not the kit's `SectionNav` because most of these pages already render
 * one for their in-page sections, and that component names its landmark
 * "Sections": two landmarks with one name are indistinguishable to a screen
 * reader. This one carries the family's name instead.
 *
 * `inline` is for a page whose section nav follows directly below. Two strips
 * pinned at the same offset would sit on top of each other, so the sibling
 * strip scrolls away with the hero and the section one stays.
 *
 * Links match exactly: prefix matching would also select Overview on every
 * child route.
 */
function FamilyNavigation({
  label,
  items,
  inline,
}: {
  label: string;
  items: readonly FamilyNavItem[];
  inline?: boolean;
}) {
  return (
    <nav className={inline ? "mg-section-nav static" : "mg-section-nav"} aria-label={label}>
      <div className="mg-section-nav-scroll">
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <Link
                to={item.href}
                activeOptions={{ exact: true }}
                aria-current={item.current ? "page" : undefined}
              >
                {item.name}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </nav>
  );
}

export function SubnetNavigation({ netuid }: { netuid: number }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return <FamilyNavigation label="Subnet pages" items={subnetNav(netuid, pathname)} inline />;
}

export function ChainNavigation({ inline }: { inline?: boolean }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return <FamilyNavigation label="Chain pages" items={chainNav(pathname)} inline={inline} />;
}
