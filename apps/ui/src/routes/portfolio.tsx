import { createFileRoute, redirect } from "@tanstack/react-router";

/** Keep portfolio bookmarks on the public explorer's address lookup. */
export const Route = createFileRoute("/portfolio")({
  beforeLoad: () => {
    throw redirect({ to: "/accounts", hash: "account-lookup", replace: true, statusCode: 301 });
  },
});
