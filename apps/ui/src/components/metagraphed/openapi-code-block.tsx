import type { CSSProperties, ReactNode } from "react";
import { useShikiDynamic } from "fumadocs-core/highlight/shiki/react";
import { CodeBlock, Pre } from "fumadocs-ui/components/codeblock";
import { cn } from "@/lib/cn";
import { openapiShikiFactory } from "@/lib/openapi-shiki";

const themes = { light: "github-light", dark: "github-dark" };

function SamplePre({
  className,
  style,
  children,
}: {
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  return (
    <CodeBlock className={cn("my-0", className)} style={style}>
      <Pre>{children}</Pre>
    </CodeBlock>
  );
}

const components = { pre: SamplePre };

/**
 * A code sample on an API reference page: plain text in the server's HTML,
 * highlighted in the browser. Since 16.20 Fumadocs' own block highlights on
 * the server too and streams the result after the plain text, so every sample
 * would reach the reader twice (18 KiB more on a subnets page).
 */
export function OpenAPICodeBlock({ lang, code }: { lang: string; code: string }) {
  const highlighted = useShikiDynamic(
    () => openapiShikiFactory.getOrInit(),
    code,
    { lang, themes, defaultColor: false, components },
    [lang, code],
  );
  return (
    highlighted ?? (
      <SamplePre>
        <code>
          {code.split("\n").map((line, index) => (
            <span key={index} className="line">
              {line}
            </span>
          ))}
        </code>
      </SamplePre>
    )
  );
}
