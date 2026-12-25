import { describe, expect, it } from "vitest";
import { PUBLIC_ASSETS_MODULE, withoutSourceMaps } from "./native-public-assets.ts";

const asset = (path: string) => ({ type: "text/javascript", etag: '"1"', size: 1, path });
const rendered = (assets: Record<string, unknown>) =>
  `export default ${JSON.stringify(assets, null, 2)};`;
const listed = (code: string) =>
  Object.keys(JSON.parse(code.slice("export default ".length, -1)) as object);

describe("the native server's public asset list", () => {
  it("names the module Nitro renders the list into", () => {
    expect(PUBLIC_ASSETS_MODULE).toBe("#nitro/virtual/public-assets-data");
  });

  it("drops every source map and keeps everything else as it was", () => {
    const script = asset("../public/assets/index-a1.js");
    const code = withoutSourceMaps(
      rendered({
        "/assets/index-a1.js": script,
        "/assets/index-a1.js.map": asset("../public/assets/index-a1.js.map"),
        "/assets/app-b2.css.map": asset("../public/assets/app-b2.css.map"),
        "/assets/index-a1.js.map.br": asset("../public/assets/index-a1.js.map.br"),
        "/assets/index-a1.js.map.gz": asset("../public/assets/index-a1.js.map.gz"),
        "/assets/index-a1.js.map.zst": asset("../public/assets/index-a1.js.map.zst"),
        "/robots.txt": asset("../public/robots.txt"),
      }),
    );
    expect(listed(code)).toEqual(["/assets/index-a1.js", "/robots.txt"]);
    expect(JSON.parse(code.slice("export default ".length, -1))["/assets/index-a1.js"]).toEqual(
      script,
    );
  });

  it("keeps a file that only has map in its name", () => {
    const code = withoutSourceMaps(
      rendered({
        "/assets/sitemap-c3.js": asset("../public/assets/sitemap-c3.js"),
        "/sitemap.xml": asset("../public/sitemap.xml"),
        "/assets/world.map.json": asset("../public/assets/world.map.json"),
      }),
    );
    expect(listed(code)).toEqual([
      "/assets/sitemap-c3.js",
      "/sitemap.xml",
      "/assets/world.map.json",
    ]);
  });

  it("reads a list with space around it and renders an empty one", () => {
    expect(withoutSourceMaps(`\n${rendered({ "/a.js.map": asset("a") })}\n`)).toBe(
      "export default {};",
    );
  });

  it.each([
    ["another export", "export const assets = {};", "is not `export default <JSON>;`"],
    ["no closing semicolon", "export default {}", "is not `export default <JSON>;`"],
    ["a list that is not JSON", "export default { a: 1 };", "is not JSON"],
    ["an array", "export default [];", "is not an object"],
    ["null", "export default null;", "is not an object"],
    ["a string", 'export default "assets";', "is not an object"],
  ])("refuses %s", (_name, code, reason) => {
    expect(() => withoutSourceMaps(code)).toThrow(`Nitro's public asset list ${reason}`);
  });
});
