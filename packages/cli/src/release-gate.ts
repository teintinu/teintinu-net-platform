import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  compareSemVer,
  evaluateReleaseGate,
  findDevRun,
  isEnvironmentDisabled,
  loadAllSites,
  parseTag,
} from "../../core/src/index.ts";
import type { SiteManifest } from "../../core/src/index.ts";

interface Flags {
  [key: string]: string | boolean | undefined;
}

const SITES = resolve(import.meta.dir, "../../../sites");

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] as string : undefined;
}

function git(repo: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

function previousTag(repo: string, candidate: string): string | null {
  const result = git(repo, ["tag", "--list", "v*"]);
  if (!result.ok) return null;
  const candidateParsed = parseTag(candidate);
  if (!candidateParsed) return null;
  const older = result.stdout.split(/\r?\n/)
    .map((tag) => ({ tag, parsed: parseTag(tag) }))
    .filter((item) => item.parsed && compareSemVer(item.parsed, candidateParsed) < 0)
    .sort((a, b) => compareSemVer(a.parsed!, b.parsed!));
  return older.at(-1)?.tag ?? null;
}

function missingNames(env: NodeJS.ProcessEnv, names: string[]): string[] {
  return names.filter((name) => !env[name]?.trim());
}

function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:TOKEN|SECRET|PASSWORD|KEY)\s*[=:]\s*)[^\s"']+/gi, "$1[REDACTED]");
}

/**
 * Gate de promoção para produção. A evidência de dev precisa vir do GitHub
 * Actions para a SHA exata; nunca aceita um resultado informado pelo chamador.
 */
export async function releaseGate(flags: Flags): Promise<number> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env");
  const tag = stringFlag(flags, "tag");
  const repo = resolve(stringFlag(flags, "repo") ?? process.cwd());
  if (!siteId || environment !== "production" || !tag) {
    console.error("release gate exige --site <id> --env production --tag vX.Y.Z [--repo <dir>]");
    return 2;
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) {
    console.error(`site não encontrado: ${siteId}`);
    return 2;
  }
  if (!parseTag(tag)) {
    console.error("a ref de produção precisa ser uma tag SemVer vMAJOR.MINOR.PATCH");
    return 1;
  }
  const rev = git(repo, ["rev-list", "-n1", tag]);
  if (!rev.ok || !/^[0-9a-f]{40}$/.test(rev.stdout)) {
    console.error(`tag não encontrada no repositório: ${tag}`);
    return 1;
  }
  const expectedSha = stringFlag(flags, "sha");
  if (expectedSha && expectedSha !== rev.stdout) {
    console.log(JSON.stringify({
      ok: false, site: site.id, environment, tag, sha: rev.stdout,
      detail: "a tag aponta para outro commit; a promoção não pode usar uma SHA diferente",
    }, null, 2));
    return 1;
  }
  const previous = stringFlag(flags, "previous-tag") ?? previousTag(repo, tag);
  const changed = previous
    ? git(repo, ["diff", "--name-only", `${previous}..${tag}`])
    : { ok: true, stdout: "", stderr: "" };
  if (!changed.ok) {
    console.error("não foi possível calcular os arquivos alterados desde a tag anterior");
    return 1;
  }
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
  let devRun = null;
  let infraError: string | undefined;
  const devDisabled = isEnvironmentDisabled(site, "dev");
  if (token && !devDisabled) {
    try {
      devRun = await findDevRun({
        repository: site.repository,
        workflow: site.environments.dev.workflow,
        sha: rev.stdout,
        token,
      });
    } catch (error) {
      infraError = error instanceof Error ? error.message : "falha ao consultar o GitHub Actions";
    }
  }
  const result = evaluateReleaseGate({
    site: site as SiteManifest,
    candidateTag: tag,
    candidateSha: rev.stdout,
    previousTag: previous,
    changedPaths: changed.stdout ? changed.stdout.split(/\r?\n/).filter(Boolean) : [],
    devRun,
    breaking: flags.breaking === true,
  });
  const failures = [...result.failures];
  if (!token && !devDisabled) failures.push("GITHUB_TOKEN ausente; não é possível verificar a execução de dev");
  if (infraError) failures.push(infraError);
  const output = {
    ok: failures.length === 0,
    site: site.id,
    environment,
    tag,
    sha: rev.stdout,
    previousTag: previous,
    bump: result.bump,
    migrationsAdded: result.migrationsAdded,
    migrationFiles: result.migrationFiles,
    devRun,
    failures,
    warnings: result.warnings,
  };
  console.log(JSON.stringify(output, null, 2));
  return output.ok ? 0 : 1;
}
