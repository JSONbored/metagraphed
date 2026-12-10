import { expect, test, vi } from "vitest";
import { assertRegistryProfileCompatibility } from "../scripts/lib/registry-profile-contract.ts";

const collection = "/metagraph/profiles.json";
const detail = "/metagraph/profiles/19.json";
const profileSchema = { $ref: "#/components/schemas/SubnetProfile" };
const publisher = {
  provider_id: "example",
  name: "Example",
  source_url: "https://example.com/",
};
const baseProfile = { netuid: 19 };
const updatedProfile = { ...baseProfile, project_publisher: publisher };

function liveContract(publisherSupported: boolean) {
  return vi.fn(async () =>
    Response.json({
      ok: true,
      data: {
        openapi: "3.1.0",
        components: {
          schemas: {
            SubnetProfile: {
              type: "object",
              additionalProperties: false,
              properties: {
                netuid: { type: "integer" },
                ...(publisherSupported
                  ? { project_publisher: { type: "object" } }
                  : {}),
              },
              required: ["netuid"],
            },
            SubnetProfilesArtifact: {
              type: "object",
              properties: { profiles: { type: "array", items: profileSchema } },
              required: ["profiles"],
            },
            SubnetProfileArtifact: {
              type: "object",
              properties: { profile: profileSchema },
              required: ["profile"],
            },
          },
        },
      },
    }),
  );
}

test("admits compatible profile data even when the new field is optional", async () => {
  const load = vi.fn(async (path: string) =>
    path === collection
      ? { profiles: [updatedProfile] }
      : { profile: baseProfile },
  );
  const fetchContract = liveContract(true);
  await expect(
    assertRegistryProfileCompatibility(
      [detail, collection],
      load,
      fetchContract,
    ),
  ).resolves.toBeUndefined();
  expect(fetchContract).toHaveBeenCalledOnce();
  expect(load.mock.calls).toEqual([[collection], [detail]]);
});

test.each([
  [collection, { profiles: [updatedProfile] }, "/profiles/0"],
  [detail, { profile: updatedProfile }, "/profile"],
])(
  "refuses a staged field the live contract cannot serve in %s",
  async (path, data, location) => {
    const load = async (name: string) => {
      if (path === name) return data;
      return name === collection
        ? { profiles: [baseProfile] }
        : { profile: baseProfile };
    };
    await expect(
      assertRegistryProfileCompatibility(
        [detail, collection],
        load,
        liveContract(false),
      ),
    ).rejects.toThrow(
      `refused staged ${path} at ${location}: must NOT have additional properties (project_publisher)`,
    );
  },
);

test.each([
  [new Response(null, { status: 503 }), "Live OpenAPI returned HTTP 503"],
  [
    Response.json({ ok: true, data: {} }),
    "did not return an OpenAPI 3.1 contract",
  ],
])(
  "rejects an unavailable or unrecognizable live contract",
  async (response, reason) => {
    const load = vi.fn();
    await expect(
      assertRegistryProfileCompatibility(
        [detail, collection],
        load,
        async () => response,
      ),
    ).rejects.toThrow(reason);
    expect(load).not.toHaveBeenCalled();
  },
);
