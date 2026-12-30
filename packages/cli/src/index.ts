#!/usr/bin/env bun
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildGraph,
  buildEdgeAuthConfig,
  isEnvironmentDisabled,
  loadAllSites,
  loadSecretRegistry,
  parseZoneFile,
  planDnsMigration,
  resolveBackendDeployment,
  requiredSecretNames,
  runPreflight,
  validateRegistryCoverage,
  validateSecretRegistry,
  validateSharedServiceContracts,
  tokenSha256,
} from "../../core/src/index.ts";
import type { DnsLegacySnapshot, DnsRecord, EnvironmentName, GitState, SiteManifest } from "../../core/src/index.ts";
import { hostingerDeploy } from "./deploy.ts";
import { releaseGate } from "./release-gate.ts";
import { cloudflareCli } from "./cloudflare.ts";
import { bffConfigCommand } from "./bff-config.ts";
import { tunnelCli } from "./tunnel.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const SITES = resolve(ROOT, "sites");
const REGISTRY = resolve(ROOT, "secrets/registry.json");
const LEGACY_ZONES = resolve(ROOT, "dns/legacy-zones.json");

interface Flags {
  [key: string]: string | boolean | undefined;
}

function parseFlags(args: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function stringFlag(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function usage(): void {
  console.log(`Uso: hostinger-platform <comando>

  validate
  graph [--site <id>]
  preflight --site <id> --env <dev|production> [--repo <dir>] [--secrets a,b]
            [--tag vX.Y.Z] [--previous-tag vA.B.C] [--migrations] [--breaking]
            [--dev-sha <sha> --dev-conclusion success] [--cloudflare-plan <json>]
  dns inventory [--zone <zone>]
  dns plan --zone <zone> [--legacy <arquivo>] [--current <json>] [--additions <json>]
  release gate --site <id> --env production --tag vX.Y.Z [--repo <dir>] [--previous-tag vA.B.C] [--breaking]
  hostinger deploy --site <id> --env <dev|production> --repo <dir> [--sha <sha>] [--ref main|tag]
  bff config --site <id> --env <dev|production> [--out <arquivo>]
  backend spec --site <id> --env <dev|production> [--sha <sha>]
  edge config --env <dev|production> --out <arquivo>
  cloudflare tunnel plan|apply --env <dev|production> [--plan-id <sha256>]

Comandos de escrita da CLI são chamados apenas pelos workflows do GitHub Actions;
as tools do DSH disparam esses workflows, nunca operam a conta diretamente.
`);
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function validationReport(): Promise<{ ok: boolean; report: unknown }> {
  const sites = await loadAllSites(SITES);
  const registry = await loadSecretRegistry(REGISTRY);
  const registryIssues = [...validateSecretRegistry(registry), ...validateRegistryCoverage(registry, sites)];
  const graphIssues = validateSharedServiceContracts(sites);
  return {
    ok: registryIssues.length === 0 && graphIssues.length === 0,
    report: {
      sites: sites.map((site) => ({
        id: site.id,
        dev: site.environments.dev.hostname,
        production: site.environments.production.hostname,
        pages: site.pages.length,
        services: site.services.length,
        routes: site.routes.length,
      })),
      secrets: registry.secrets.length,
      issues: [...registryIssues, ...graphIssues],
    },
  };
}

function gitState(repoDir: string): GitState {
  const status = spawnSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" });
  if (status.status !== 0) return { clean: false, error: status.stderr.trim() || "diretório não é um repositório Git" };
  const branch = spawnSync("git", ["-C", repoDir, "branch", "--show-current"], { encoding: "utf8" });
  const head = spawnSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return {
    clean: status.stdout.trim().length === 0,
    branch: branch.stdout.trim() || undefined,
    head: head.stdout.trim() || undefined,
  };
}

function githubSecretNames(site: SiteManifest, environment: EnvironmentName): string[] | undefined {
  const result = spawnSync(
    "gh",
    ["secret", "list", "--repo", site.repository, "--env", environment, "--json", "name", "--jq", ".[].name"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return undefined;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

async function backendSpec(flags: Flags): Promise<number> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  if (!siteId || (environment !== "dev" && environment !== "production")) {
    console.error("backend spec exige --site e --env dev|production");
    return 2;
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) {
    console.error(`site não encontrado: ${siteId}`);
    return 2;
  }
  const deployment = resolveBackendDeployment(site, environment, stringFlag(flags, "sha"));
  console.log(JSON.stringify({ ok: true, configured: true, ...deployment }, null, 2));
  return 0;
}

async function edgeConfig(flags: Flags): Promise<number> {
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  const out = stringFlag(flags, "out");
  if ((environment !== "dev" && environment !== "production") || !out) {
    console.error("edge config exige --env dev|production e --out <arquivo>");
    return 2;
  }
  const sites = await loadAllSites(SITES);
  const ticketSigningSecret = process.env.EDGE_TICKET_SECRET ?? "";
  const credentials: Record<string, { tokenSha256: string; identitySigningSecret: string }> = {};
  for (const site of sites) {
    if (isEnvironmentDisabled(site, environment)) continue;
    const upper = site.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const token = process.env[`BFF_GATEWAY_TOKEN_${upper}`] ?? "";
    const identitySigningSecret = process.env[`EDGE_IDENTITY_SECRET_${upper}`] ?? "";
    if (!token) {
      console.error(`edge config: defina BFF_GATEWAY_TOKEN_${upper}`);
      return 1;
    }
    if (!identitySigningSecret) {
      console.error(`edge config: defina EDGE_IDENTITY_SECRET_${upper}`);
      return 1;
    }
    credentials[site.id] = { tokenSha256: tokenSha256(token), identitySigningSecret };
  }
  const config = buildEdgeAuthConfig(sites, environment, credentials, { ticketSigningSecret });
  const target = resolve(out);
  await writeFile(target, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ ok: true, out: target, environment, consumers: config.consumers.length }));
  return 0;
}

async function preflight(flags: Flags): Promise<number> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  if (!siteId || (environment !== "dev" && environment !== "production")) {
    console.error("preflight exige --site e --env dev|production");
    return 2;
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) {
    console.error(`site não encontrado: ${siteId}`);
    return 2;
  }
  const registry = await loadSecretRegistry(REGISTRY);
  const registryIssues = [...validateSecretRegistry(registry), ...validateRegistryCoverage(registry, [site])];
  const repoDir = resolve(stringFlag(flags, "repo") ?? site.localPath ?? process.cwd());
  const secretsFlag = stringFlag(flags, "secrets");
  const availableSecretNames = secretsFlag
    ? secretsFlag.split(",").map((name) => name.trim()).filter(Boolean)
    : githubSecretNames(site, environment);
  const cloudflareFile = stringFlag(flags, "cloudflare-plan");
  const cloudflare = cloudflareFile ? await readJson<{ ok: boolean; detail?: string }>(resolve(cloudflareFile)) : null;
  const devSha = stringFlag(flags, "dev-sha");
  const result = runPreflight(site, environment, {
    git: gitState(repoDir),
    availableSecretNames,
    registryIssues,
    cloudflare,
    candidateTag: stringFlag(flags, "tag") ?? null,
    previousTag: stringFlag(flags, "previous-tag") ?? null,
    devRun: devSha
      ? {
          sha: devSha,
          conclusion: (stringFlag(flags, "dev-conclusion") ?? "unknown") as "success" | "failure" | "cancelled" | "skipped" | "unknown",
          url: stringFlag(flags, "dev-url"),
        }
      : null,
    migrationsAdded: flags.migrations === true,
    breaking: flags.breaking === true,
  });
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

async function dns(flags: Flags, sub: string | undefined): Promise<number> {
  if (sub === "inventory") {
    const snapshot = await readJson<{ zones: DnsLegacySnapshot[] }>(LEGACY_ZONES);
    const filter = stringFlag(flags, "zone");
    const zones = snapshot.zones.filter((zone) => !filter || zone.zone === filter).map((zone) => {
      const records = parseZoneFile(zone.zone, zone.contents);
      return { zone: zone.zone, counts: countByType(records), records: records.length };
    });
    console.log(JSON.stringify({ ok: zones.length > 0, zones }, null, 2));
    return zones.length > 0 ? 0 : 1;
  }
  if (sub === "plan") {
    const zone = stringFlag(flags, "zone");
    if (!zone) {
      console.error("dns plan exige --zone");
      return 2;
    }
    const legacyPath = resolve(stringFlag(flags, "legacy") ?? LEGACY_ZONES);
    const snapshot = await readJson<{ zones: DnsLegacySnapshot[] }>(legacyPath);
    const legacyZone = snapshot.zones.find((item) => item.zone === zone);
    if (!legacyZone) {
      console.error(`zona ausente no snapshot legado: ${zone}`);
      return 2;
    }
    const currentFile = stringFlag(flags, "current");
    const additionsFile = stringFlag(flags, "additions");
    const current = currentFile ? await readJson<DnsRecord[]>(resolve(currentFile)) : [];
    const additions = additionsFile ? await readJson<DnsRecord[]>(resolve(additionsFile)) : [];
    const plan = planDnsMigration({ zone, legacyRecords: parseZoneFile(zone, legacyZone.contents), currentRecords: current, additions });
    console.log(JSON.stringify({
      ok: true,
      zone: plan.zone,
      legacyCount: plan.legacyCount,
      desiredCount: plan.desiredCount,
      currentCount: plan.currentCount,
      creates: plan.changes.filter((change) => change.action === "create").length,
      deletes: plan.changes.filter((change) => change.action === "delete").length,
      warnings: plan.warnings,
      changes: plan.changes,
    }, null, 2));
    return 0;
  }
  console.error("subcomando DNS desconhecido; use inventory ou plan");
  return 2;
}

function countByType(records: DnsRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) counts[record.type] = (counts[record.type] ?? 0) + 1;
  return counts;
}

async function main(): Promise<number> {
  const [command, sub, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "help") {
    usage();
    return 0;
  }
  const flags = parseFlags([sub ?? "", ...rest]);
  if (command === "validate") {
    const { ok, report } = await validationReport();
    console.log(JSON.stringify({ ok, ...(report as object) }, null, 2));
    return ok ? 0 : 1;
  }
  if (command === "graph") {
    const sites = await loadAllSites(SITES);
    const graph = buildGraph(sites);
    const filter = stringFlag(flags, "site");
    console.log(JSON.stringify({
      ok: true,
      sharedServices: graph.sharedServices.map((service) => service.key),
      services: graph.services
        .filter((service) => !filter || service.consumers.some((consumer) => consumer.siteId === filter))
        .map((service) => ({
          key: service.key,
          contract: service.contract,
          consumers: service.consumers.map((consumer) => ({
            site: consumer.siteId,
            pages: consumer.pages,
            routes: consumer.routes.length,
          })),
        })),
      routes: graph.routeCount,
      pages: graph.pageCount,
    }, null, 2));
    return 0;
  }
  if (command === "preflight") return preflight(flags);
  if (command === "dns") return dns(flags, sub);
  if (command === "release" && sub === "gate") return releaseGate(flags);
  if (command === "hostinger" && sub === "deploy") return hostingerDeploy(flags);
  if (command === "backend" && sub === "spec") return backendSpec(flags);
  if (command === "edge" && sub === "config") return edgeConfig(flags);
  if (command === "cloudflare" && sub === "tunnel") return tunnelCli(parseFlags(rest.slice(1)), rest[0]);
  if (command === "cloudflare") return cloudflareCli(flags, sub);
  if (command === "bff" && sub === "config") return bffConfigCommand(flags);
  usage();
  return 2;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
