import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * /runtime is the upgrade timeline's older address. #8291 moved it into the
 * chain hub and #11619 into /chain's governance section; it points at the
 * timeline itself again now that there is one (#14439).
 *
 * 301, not the 307 default: the address is permanently retired. A temporary
 * redirect tells a search engine to keep the old URL and re-check it forever;
 * a permanent one moves the signals to the new page and lets the old URL drop
 * out of the index.
 */
export const Route = createFileRoute("/runtime/")({
  beforeLoad: () => {
    throw redirect({ to: "/chain/runtime", replace: true, statusCode: 301 });
  },
});
