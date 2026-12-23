import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OpenAPICodeBlock } from "./openapi-code-block";

describe("OpenAPICodeBlock", () => {
  it("sends each sample once, as plain lines, in the server's HTML", () => {
    const html = renderToStaticMarkup(
      <OpenAPICodeBlock lang="json" code={'{\n  "netuid": 19\n}'} />,
    );

    expect(html.match(/netuid/g)).toHaveLength(1);
    expect(html.match(/class="line"/g)).toHaveLength(3);
    expect(html).not.toContain("--shiki-");
  });
});
