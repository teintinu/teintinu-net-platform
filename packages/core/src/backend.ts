import { ManifestError } from "./manifest.ts";
import type { BackendDeployment, EnvironmentName, SiteManifest } from "./types.ts";

const SHA = /^[0-9a-f]{7,64}$/;

export function resolveBackendDeployment(
  site: SiteManifest,
  environment: EnvironmentName,
  sha?: string,
): BackendDeployment {
  if (!site.backend) throw new ManifestError([`backend não declarado no manifesto de ${site.id}`]);
  const target = site.backend.environments[environment];
  if (!target) throw new ManifestError([`backend.${environment} não declarado no manifesto de ${site.id}`]);
  if (sha !== undefined && !SHA.test(sha)) {
    throw new ManifestError(["sha do backend deve conter de 7 a 64 dígitos hexadecimais"]);
  }
  const imageTag = sha ? `sha-${sha}` : environment;
  return {
    site: site.id,
    environment,
    namespace: target.namespace,
    deployment: site.backend.deployment,
    container: site.backend.container,
    image: site.backend.image,
    imageTag,
    imageRef: `${site.backend.image}:${imageTag}`,
    dockerfile: site.backend.dockerfile,
    context: site.backend.context ?? ".",
    manifests: [...target.manifests],
    secretKeys: [...(target.secretKeys ?? [])],
    ...(target.secretName ? { secretName: target.secretName } : {}),
  };
}
