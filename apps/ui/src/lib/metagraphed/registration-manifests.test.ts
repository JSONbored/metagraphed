import { describe, expect, it } from "vitest";
import { registrationManifests } from "./registration-manifests.server";

describe("registrationManifests", () => {
  it("returns separate manifests for registrations that reused a netuid", () => {
    const manifests = registrationManifests(7);
    expect(manifests).toContainEqual({
      block: 2_627_691,
      name: "Allways",
      href: "https://github.com/JSONbored/metagraphed/blob/main/registry/subnets/allways.json",
    });
    expect(manifests).toContainEqual({
      block: 9_568_319,
      name: "Tensorader",
      href: "https://github.com/JSONbored/metagraphed/blob/main/registry/subnets/tensorader.json",
    });
    expect(registrationManifests(65_535)).toEqual([]);
  });
});
