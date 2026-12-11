import { createServerFn } from "@tanstack/react-start";

export const getRegistrationManifests = createServerFn({ method: "GET" })
  .validator((netuid: number) => netuid)
  .handler(async ({ data: netuid }) => {
    const { registrationManifests } = await import("./registration-manifests.server");
    return registrationManifests(netuid);
  });
