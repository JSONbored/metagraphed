import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";
import { addAjvFormats } from "./ajv-formats.ts";
import { createComponentValidatorCompiler } from "./component-validator.ts";

const PROFILE_COLLECTION = "/metagraph/profiles.json";
const COMPONENTS_ID = "https://metagraph.sh/openapi-components.schema.json";
const LIVE_OPENAPI = "https://api.metagraph.sh/api/v1/openapi.json";

const LiveOpenApi = z.object({
  ok: z.literal(true),
  data: z.object({
    openapi: z.string().startsWith("3.1."),
    components: z.object({
      schemas: z.record(z.string(), z.unknown()),
    }),
  }),
});

export async function assertRegistryProfileCompatibility(
  paths: readonly string[],
  load: (path: string) => Promise<unknown>,
  fetchContract: typeof fetch = fetch,
): Promise<void> {
  const detailPaths = paths.filter((path) =>
    /^\/metagraph\/profiles\/\d+\.json$/u.test(path),
  );
  if (!paths.includes(PROFILE_COLLECTION) || detailPaths.length === 0) {
    throw new Error("Staged registry is missing subnet profile artifacts");
  }

  const response = await fetchContract(LIVE_OPENAPI, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Live OpenAPI returned HTTP ${response.status}`);
  }
  const contract = LiveOpenApi.safeParse(
    await response.json().catch(() => null),
  );
  if (!contract.success) {
    throw new Error("Live OpenAPI did not return an OpenAPI 3.1 contract");
  }

  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addAjvFormats(ajv);
  ajv.addSchema({ components: contract.data.data.components }, COMPONENTS_ID);
  const compile = createComponentValidatorCompiler(ajv, COMPONENTS_ID);
  const collection = compile("#/components/schemas/SubnetProfilesArtifact");
  const detail = compile("#/components/schemas/SubnetProfileArtifact");

  for (const path of [PROFILE_COLLECTION, ...detailPaths]) {
    const validate = path === PROFILE_COLLECTION ? collection : detail;
    if (!validate(await load(path))) {
      const error = validate.errors?.[0];
      const property = error?.params.additionalProperty;
      const location = error?.instancePath || "/";
      const reason =
        typeof property === "string"
          ? `${error?.message} (${property})`
          : error?.message;
      throw new Error(
        `Live OpenAPI refused staged ${path} at ${location}: ${reason}`,
      );
    }
  }
}
