interface RegistryManifest {
  netuid: number;
  registered_at_block?: number;
  name: string;
}

const manifests = import.meta.glob<RegistryManifest>(
  "../../../../../registry/subnets/*.json",
  { eager: true, import: "default" },
);

export function registrationManifests(netuid: number) {
  return Object.entries(manifests).flatMap(([path, manifest]) => {
    const block = manifest.registered_at_block;
    if (manifest.netuid !== netuid || typeof block !== "number") return [];
    const filename = path.slice(path.lastIndexOf("/") + 1);
    return [
      {
        block,
        name: manifest.name,
        href: `https://github.com/JSONbored/metagraphed/blob/main/registry/subnets/${encodeURIComponent(filename)}`,
      },
    ];
  });
}
