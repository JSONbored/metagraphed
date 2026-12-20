import { Link } from "@tanstack/react-router";
import type { SectionNavLink } from "@jsonbored/ui-kit";

/**
 * The app's router `Link` in the shape ui-kit's `link` slots expect
 * (`DataTable`, `SectionNav`). A table row that renders a bare `<a>` would
 * navigate with a full page load, losing the router's cache and scroll
 * restoration — every table passes this.
 *
 * A sustained hover or focus warms the destination's code and loader, the
 * same short wait the live block rail uses, so a pointer crossing a table of
 * links fetches nothing.
 */
export const LINK_INTENT_DELAY_MS = 140;

export const RouterLink: SectionNavLink = ({ href, children, ...rest }) => (
  <Link to={href} preload="intent" preloadDelay={LINK_INTENT_DELAY_MS} {...rest}>
    {children}
  </Link>
);
