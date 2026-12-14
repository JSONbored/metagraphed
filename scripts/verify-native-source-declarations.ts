import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const [, , source, revision] = process.argv;
const { NATIVE_SOURCE_RELATIONS } = await import(pathToFileURL(join(source, "src/native-source-manifest.ts")).href);
const { NATIVE_SETTING_KEYS, NATIVE_ROLE_DEFAULTS, NATIVE_REQUIRED_SECRETS, nativeRuntimeSettings } =
  await import(pathToFileURL(join(source, "src/native-runtime-settings.ts")).href);

const fixed = Object.fromEntries(["api", "data", "registry"].map((owner) => [
  owner,
  NATIVE_SETTING_KEYS.filter((key: string) => {
    try {
      nativeRuntimeSettings(owner, { [key]: (NATIVE_ROLE_DEFAULTS[owner][key] ?? "") + "\u0001" });
      return false;
    } catch (error) {
      return error instanceof Error && error.message.endsWith(`must preserve active setting: ${key}`);
    }
  }),
]));

const declarations = {
  "serving-relations.json": {
    format: "metagraphed-native-source-relations/v1",
    revision,
    sources: NATIVE_SOURCE_RELATIONS,
  },
  "native-settings.json": {
    format: "metagraphed-native-settings/v1",
    revision,
    keys: NATIVE_SETTING_KEYS,
    defaults: NATIVE_ROLE_DEFAULTS,
    fixed,
    required: NATIVE_REQUIRED_SECRETS,
  },
};
for (const [file, declaration] of Object.entries(declarations)) {
  console.log(`BEGIN EXPECTED ${file}\n${JSON.stringify(declaration, null, 2)}\nEND EXPECTED ${file}`);
}
const lockSha256 = createHash("sha256").update(await readFile(join(source, "package-lock.json"))).digest("hex");
console.log(JSON.stringify({ revision, lockSha256 }));
console.log(`GRANTS REVISION -- The application's own declaration at ${revision}:`);
