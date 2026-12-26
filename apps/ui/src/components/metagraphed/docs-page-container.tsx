import type { ComponentProps } from "react";
import { useDocsPage } from "fumadocs-ui/layouts/docs/page";
import { cn } from "@/lib/cn";

/**
 * The article wrapper of a docs or news page: Fumadocs' own container slot,
 * with a `<div>` where Fumadocs 16.20 renders `<main>`. AppShell already
 * renders the page's one `<main>`, and a second one inside it is invalid HTML
 * that gives a screen reader two main landmarks.
 */
export function DocsPageContainer({ className, ...props }: ComponentProps<"article">) {
  const { full } = useDocsPage();
  return (
    <div data-layout-main="" className="grid [grid-area:main] justify-items-center">
      <article
        data-layout-content=""
        data-full={full}
        {...props}
        id="nd-page"
        className={cn(
          "flex w-full min-w-0 max-w-[900px] flex-col gap-4 px-4 py-6 md:px-6 md:pt-8 xl:px-8 xl:pt-[calc(var(--mg-space-2xl)+var(--mg-space-xs))]",
          "md:in-data-[sidebar-collapsed=true]:pt-[var(--mg-space-3xl)] xl:in-data-[sidebar-collapsed=true]:pt-[calc(var(--mg-space-2xl)+var(--mg-space-xs))]",
          full && "max-w-[1168px]",
          className,
        )}
      />
    </div>
  );
}
