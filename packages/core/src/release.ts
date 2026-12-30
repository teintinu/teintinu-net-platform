import { isEnvironmentDisabled } from "./manifest.ts";
import { evaluateProductionGate } from "./semver.ts";
import type { DevRunEvidence, SiteManifest } from "./types.ts";

export interface ReleaseGateInput {
  site: SiteManifest;
  candidateTag: string;
  candidateSha: string;
  previousTag: string | null;
  changedPaths: string[];
  devRun: DevRunEvidence | null;
  breaking?: boolean;
}

export interface ReleaseGateResult {
  ok: boolean;
  bump: "initial" | "patch" | "minor" | "major" | "invalid";
  migrationsAdded: boolean;
  migrationFiles: string[];
  failures: string[];
  warnings: string[];
}

export function migrationFilesFor(site: SiteManifest, changedPaths: string[]): string[] {
  const roots = (site.migrations ?? []).map((item) => item.replace(/\/+$/, ""));
  return changedPaths.filter((path) => roots.some((root) => path === root || path.startsWith(`${root}/`))).sort();
}

export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateResult {
  const migrationFiles = migrationFilesFor(input.site, input.changedPaths);
  const devDisabled = isEnvironmentDisabled(input.site, "dev");
  const gate = evaluateProductionGate({
    previousTag: input.previousTag,
    candidateTag: input.candidateTag,
    candidateSha: input.candidateSha,
    devRun: input.devRun,
    skipDevGate: devDisabled,
    migrationsAdded: migrationFiles.length > 0,
    breaking: input.breaking ?? false,
  });
  const failures = [...gate.failures];
  if (!input.site.environments.production.trigger || input.site.environments.production.trigger !== "tag") {
    failures.push("o manifesto não declara produção por tag");
  }
  return {
    ok: failures.length === 0,
    bump: gate.bump,
    migrationsAdded: migrationFiles.length > 0,
    migrationFiles,
    failures,
    warnings: [...gate.warnings],
  };
}
