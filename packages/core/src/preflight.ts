import { evaluateProductionGate } from "./semver.ts";
import { bffEnvironmentRequirements, missingSecretNames } from "./secrets.ts";
import { isEnvironmentDisabled, validateSiteManifest } from "./manifest.ts";
import type {
  DevRunEvidence,
  EnvironmentName,
  PreflightCheck,
  PreflightResult,
  SiteManifest,
} from "./types.ts";

export interface GitState {
  clean: boolean;
  branch?: string;
  head?: string;
  error?: string;
}

export interface PreflightDeps {
  git?: GitState;
  availableSecretNames?: string[];
  devRun?: DevRunEvidence | null;
  previousTag?: string | null;
  candidateTag?: string | null;
  migrationsAdded?: boolean;
  breaking?: boolean;
  cloudflare?: { ok: boolean; detail?: string } | null;
  registryIssues?: string[];
}

export function runPreflight(site: SiteManifest, environment: EnvironmentName, deps: PreflightDeps = {}): PreflightResult {
  const checks: PreflightCheck[] = [];
  const add = (id: string, ok: boolean, detail: string, severity: "error" | "warning" = "error"): void => {
    checks.push({ id, severity, ok, detail });
  };

  const manifestIssues = validateSiteManifest(site);
  add("manifest", manifestIssues.length === 0, manifestIssues.length === 0 ? "manifesto e grafo válidos" : manifestIssues.join("; "));
  const environmentEnabled = !isEnvironmentDisabled(site, environment);
  add(
    "environment-enabled",
    environmentEnabled,
    environmentEnabled
      ? `ambiente ${environment} habilitado no manifesto`
      : `ambiente ${environment} desativado no manifesto; não pode ser provisionado`,
  );

  if (deps.registryIssues?.length) {
    add("secret-registry", false, deps.registryIssues.join("; "));
  } else {
    add("secret-registry", true, "registro de secrets sem valores e com cobertura verificada");
  }

  if (!deps.git) {
    add("git", false, "estado Git não verificado");
  } else if (deps.git.error) {
    add("git", false, deps.git.error);
  } else if (!deps.git.clean) {
    add("git", false, "árvore Git tem alterações fora do stage; o preflight exige estado limpo");
  } else {
    add("git", true, `árvore limpa${deps.git.branch ? ` em ${deps.git.branch}` : ""}`);
  }

  const required = ["HOSTINGER_API_TOKEN", "CLOUDFLARE_API_TOKEN"];
  if (site.backend) required.push("KUBE_CONFIG_B64", "GHCR_PULL_TOKEN");
  if (!deps.availableSecretNames) {
    add("secrets", false, `não foi possível confirmar os secrets exigidos: ${required.join(", ")}`);
  } else {
    const missing = missingSecretNames(required, deps.availableSecretNames);
    add("secrets", missing.length === 0, missing.length === 0 ? `nomes presentes: ${required.join(", ")}` : `faltam nomes de secrets: ${missing.join(", ")}`);
  }
  const bffRequirements = bffEnvironmentRequirements(site, environment);
  add(
    "bff-env",
    false,
    `nomes do BFF verificados no deploy Hostinger: ${bffRequirements.required.join(", ")}` +
      (bffRequirements.oneOf.length ? `; um de: ${bffRequirements.oneOf.map((group) => group.join(" ou ")).join("; ")}` : ""),
    "warning",
  );

  if (deps.cloudflare) {
    add("cloudflare", deps.cloudflare.ok, deps.cloudflare.detail ?? (deps.cloudflare.ok ? "plano Cloudflare consistente" : "plano Cloudflare pendente"));
  } else {
    add("cloudflare", false, "plano Cloudflare não verificado");
  }

  if (environment === "production") {
    if (!deps.git?.head) {
      add("production-gate", false, "SHA do commit não disponível para o gate de produção");
    } else if (!deps.candidateTag) {
      add("production-gate", false, "tag de produção candidata não informada");
    } else {
      const gate = evaluateProductionGate({
        previousTag: deps.previousTag ?? null,
        candidateTag: deps.candidateTag,
        candidateSha: deps.git.head,
        devRun: deps.devRun ?? null,
        migrationsAdded: deps.migrationsAdded ?? false,
        breaking: deps.breaking ?? false,
      });
      add(
        "production-gate",
        gate.ok,
        gate.ok
          ? `promoção permitida (${gate.bump}); dev verde em ${deps.git.head.slice(0, 12)}`
          : gate.failures.join("; "),
      );
      for (const warning of gate.warnings) add("production-warning", true, warning, "warning");
    }
  } else {
    add("dev-gate", true, "dev pode ser publicado pela branch main sem tag de produção");
  }

  return {
    ok: checks.every((check) => check.ok || check.severity === "warning"),
    site: site.id,
    environment,
    checks,
  };
}
