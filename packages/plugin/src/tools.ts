import { resolve, join } from "node:path";
import {
  CloudflareClient,
  buildGraph,
  isEnvironmentDisabled,
  loadAllSites,
  loadSecretRegistry,
  parseTag,
  parseZoneFile,
  planDnsMigration,
  runPreflight,
  validateRegistryCoverage,
  validateSecretRegistry,
} from "../../core/src/index.ts";
import type {
  DnsLegacySnapshot,
  EnvironmentName,
  PreflightResult,
  SecretRegistry,
  SiteManifest,
} from "../../core/src/index.ts";
import type { PluginRuntime } from "./runtime.ts";

export interface PluginConfig {
  platformRoot: string;
  platformRepository?: string;
  repositories?: Record<string, string>;
  cloudflareZones?: string[];
  cloudflareAccountId?: string;
}

interface World {
  sites: SiteManifest[];
  registry: SecretRegistry;
  registryIssues: string[];
  legacy: DnsLegacySnapshot[];
}

interface GithubRun {
  databaseId: number;
  status: string;
  conclusion: string | null;
  headSha?: string;
  headBranch?: string;
  url?: string;
  createdAt?: string;
}

interface JsonTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): Array<{ type: "text"; text: string }>;
  };
  execute(args: unknown, exec?: unknown): Promise<unknown>;
  host?: "independent";
  isConcurrencySafe?: (args: unknown) => boolean;
}

function textOutput(value: unknown): Array<{ type: "text"; text: string }> {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

function makeTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  mutating: boolean,
  execute: (args: Record<string, unknown>) => Promise<unknown>,
): JsonTool {
  return {
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => textOutput(value),
    },
    host: "independent",
    isConcurrencySafe: () => !mutating,
    execute: async (raw) => execute((raw ?? {}) as Record<string, unknown>),
  };
}

const str = (description: string) => ({ type: "string", description });
const bool = (description: string) => ({ type: "boolean", description });
const int = (description: string, minimum?: number) => ({
  type: "integer",
  description,
  ...(minimum !== undefined ? { minimum } : {}),
});
const environmentSchema = {
  type: "string",
  enum: ["dev", "production"],
  description: "Ambiente de destino; produção só aceita tags SemVer.",
};
const siteSchema = { type: "string", description: "Id do site no catálogo (ex.: ecovila)." };

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} precisa ser uma string não vazia`);
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

async function loadWorld(runtime: PluginRuntime, config: PluginConfig): Promise<World> {
  const root = resolve(config.platformRoot);
  const sites = await loadAllSites(join(root, "sites"));
  const registry = await loadSecretRegistry(join(root, "secrets/registry.json"));
  const registryIssues = [...validateSecretRegistry(registry), ...validateRegistryCoverage(registry, sites)];
  const legacyFile = JSON.parse(await runtime.readFile(join(root, "dns/legacy-zones.json"))) as { zones: DnsLegacySnapshot[] };
  return { sites, registry, registryIssues, legacy: legacyFile.zones };
}

function findSite(world: World, siteId: string): SiteManifest {
  const site = world.sites.find((item) => item.id === siteId);
  if (!site) throw new Error(`site não encontrado: ${siteId}`);
  return site;
}

function repoDirFor(site: SiteManifest, config: PluginConfig): string {
  const repo = config.repositories?.[site.id] ?? site.localPath;
  if (!repo) throw new Error(`diretório do repositório não configurado para ${site.id}`);
  return resolve(repo);
}

async function parseGhJson<T>(runtime: PluginRuntime, args: string[]): Promise<T | null> {
  const result = await runtime.exec("gh", args);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

async function runList(runtime: PluginRuntime, repository: string, workflow: string, limit = 10): Promise<GithubRun[]> {
  const runs = await parseGhJson<GithubRun[]>(runtime, [
    "run", "list", "--repo", repository, "--workflow", workflow, "--limit", String(limit),
    "--json", "databaseId,status,conclusion,headSha,headBranch,url,createdAt",
  ]);
  return runs ?? [];
}

async function runView(runtime: PluginRuntime, repository: string, runId: number): Promise<GithubRun | null> {
  return parseGhJson<GithubRun>(runtime, [
    "run", "view", String(runId), "--repo", repository, "--json", "databaseId,status,conclusion,headSha,url",
  ]);
}

async function dispatchAndWait(
  runtime: PluginRuntime,
  repository: string,
  workflow: string,
  ref: string,
  inputs: Record<string, string>,
  maxWaitMs = 600_000,
): Promise<Record<string, unknown>> {
  const before = new Set((await runList(runtime, repository, workflow, 30)).map((run) => run.databaseId));
  const args = ["workflow", "run", workflow, "--repo", repository, "--ref", ref];
  for (const [key, value] of Object.entries(inputs)) args.push("-f", `${key}=${value}`);
  const dispatch = await runtime.exec("gh", args);
  if (dispatch.code !== 0) throw new Error(dispatch.stderr.trim() || "gh workflow run falhou");

  const pollMs = 5_000;
  let runId: number | undefined;
  for (let attempt = 0; attempt < 12 && runId === undefined; attempt++) {
    const runs = await runList(runtime, repository, workflow, 30);
    runId = runs.find((run) => !before.has(run.databaseId))?.databaseId;
    if (runId === undefined) await runtime.sleep(pollMs);
  }
  if (runId === undefined) return { ok: false, stage: "dispatch", detail: "workflow disparado, mas a execução não apareceu no GitHub" };

  const maxAttempts = Math.max(6, Math.ceil(maxWaitMs / pollMs));
  let last: GithubRun | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    last = await runView(runtime, repository, runId);
    if (last && (last.status === "completed" || last.conclusion !== null)) {
      return { ok: last.conclusion === "success", runId, status: last.status, conclusion: last.conclusion, url: last.url, workflow };
    }
    await runtime.sleep(pollMs);
  }
  return { ok: false, runId, status: last?.status ?? "unknown", conclusion: last?.conclusion ?? null, url: last?.url, detail: "aguardando conclusão; use hostinger_status" };
}

async function availableGithubSecrets(runtime: PluginRuntime, site: SiteManifest, environment: EnvironmentName): Promise<string[] | undefined> {
  const result = await runtime.exec("gh", [
    "secret", "list", "--repo", site.repository, "--env", environment, "--json", "name", "--jq", ".[].name",
  ]);
  if (result.code !== 0) return undefined;
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function zoneNames(world: World, config: PluginConfig): string[] {
  const zones = new Set<string>(["teintinu.com", "hoda5.com", ...(config.cloudflareZones ?? [])]);
  return [...zones].sort();
}

async function cloudflarePlanSummary(
  runtime: PluginRuntime,
  config: PluginConfig,
  world: World,
): Promise<{ ok: boolean; detail: string } | null> {
  const token = runtime.env.CLOUDFLARE_READ_TOKEN;
  if (!token) return null;
  const client = new CloudflareClient({
    token,
    accountId: config.cloudflareAccountId ?? runtime.env.CLOUDFLARE_ACCOUNT_ID,
    fetchImpl: runtime.fetch,
  });
  const notes: string[] = [];
  let ok = true;
  for (const zone of zoneNames(world, config)) {
    const matches = await client.listZones([zone]);
    const found = matches.find((item) => item.name === zone);
    if (!found) {
      ok = false;
      notes.push(`${zone}: zona ausente no Cloudflare`);
      continue;
    }
    const legacy = world.legacy.find((item) => item.zone === zone);
    if (!legacy) {
      ok = false;
      notes.push(`${zone}: sem snapshot legado para comparar`);
      continue;
    }
    const current = await client.listDnsRecords(found.id);
    const plan = planDnsMigration({ zone, legacyRecords: parseZoneFile(zone, legacy.contents), currentRecords: current });
    const creates = plan.changes.filter((change) => change.action === "create").length;
    const deletes = plan.changes.filter((change) => change.action === "delete").length;
    if (creates > 0 || deletes > 0) ok = false;
    notes.push(`${zone}: ${creates} create(s), ${deletes} delete(s), ${plan.warnings.length} aviso(s)`);
  }
  return { ok, detail: notes.join("; ") };
}

async function previousTag(runtime: PluginRuntime, repoDir: string, candidate: string): Promise<string | null> {
  const result = await runtime.exec("git", ["-C", repoDir, "tag", "--list", "v*", "--sort=-v:refname"]);
  if (result.code !== 0) return null;
  const tags = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((tag) => parseTag(tag) && tag !== candidate);
  return tags[0] ?? null;
}

async function gitInfo(runtime: PluginRuntime, repoDir: string): Promise<{ clean: boolean; branch?: string; head?: string; error?: string }> {
  const status = await runtime.exec("git", ["-C", repoDir, "status", "--porcelain"]);
  if (status.code !== 0) return { clean: false, error: status.stderr.trim() || "falha ao ler o estado Git" };
  const branch = await runtime.exec("git", ["-C", repoDir, "branch", "--show-current"]);
  const head = await runtime.exec("git", ["-C", repoDir, "rev-parse", "HEAD"]);
  return {
    clean: status.stdout.trim() === "",
    branch: branch.stdout.trim() || undefined,
    head: head.stdout.trim() || undefined,
  };
}

interface PreflightArgs {
  environment: EnvironmentName;
  candidateTag?: string;
  previousTag?: string;
  migrationsAdded?: boolean;
  breaking?: boolean;
}

async function computePreflight(
  runtime: PluginRuntime,
  config: PluginConfig,
  world: World,
  site: SiteManifest,
  args: PreflightArgs,
): Promise<PreflightResult> {
  const repoDir = repoDirFor(site, config);
  let git = await gitInfo(runtime, repoDir);
  let devRun: { sha: string; conclusion: "success" | "failure" | "cancelled" | "skipped" | "unknown"; url?: string } | null = null;
  if (args.environment === "production") {
    if (!args.candidateTag) {
      git = { ...git, head: "" };
    } else {
      const rev = await runtime.exec("git", ["-C", repoDir, "rev-list", "-n1", args.candidateTag]);
      const sha = rev.code === 0 ? rev.stdout.trim() : "";
      git = { ...git, branch: `tag ${args.candidateTag}`, head: sha };
      if (sha) {
        const runs = await runList(runtime, site.repository, site.environments.dev.workflow, 40);
        const match = runs.find((run) => run.headSha === sha);
        if (match) {
          const conclusion = match.conclusion === "success" || match.conclusion === "failure" || match.conclusion === "cancelled" || match.conclusion === "skipped"
            ? match.conclusion
            : "unknown";
          devRun = { sha, conclusion, ...(match.url ? { url: match.url } : {}) };
        }
      }
    }
  }
  const cloudflare = await cloudflarePlanSummary(runtime, config, world);
  const previous = args.previousTag ?? (args.candidateTag ? await previousTag(runtime, repoDir, args.candidateTag) : null);
  return runPreflight(site, args.environment, {
    git,
    availableSecretNames: await availableGithubSecrets(runtime, site, args.environment),
    registryIssues: world.registryIssues,
    devRun,
    previousTag: previous,
    candidateTag: args.candidateTag ?? null,
    migrationsAdded: args.migrationsAdded ?? false,
    breaking: args.breaking ?? false,
    cloudflare,
  });
}

function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:_TOKEN|_SECRET|_PASSWORD|_KEY|PASSWORD|TOKEN|SECRET)\s*[=:]\s*)[^\s"']+/gi, "$1[REDACTED]")
    .slice(-4000);
}

export function createPluginTools(runtime: PluginRuntime, config: PluginConfig): JsonTool[] {
  const world = async (): Promise<World> => loadWorld(runtime, config);

  const graph = makeTool(
    "hostinger_graph",
    "Mostra o grafo de sites, páginas, BFFs, serviços, contratos e consumidores, com impacto de uma mudança. Não altera arquivos.",
    { site: siteSchema },
    [],
    false,
    async (args) => {
      const loaded = await world();
      const graphData = buildGraph(loaded.sites);
      const siteId = optionalString(args, "site");
      return {
        ok: true,
        sharedServices: graphData.sharedServices.map((service) => service.key),
        sites: graphData.sites.filter((site) => !siteId || site.siteId === siteId),
        services: graphData.services
          .filter((service) => !siteId || service.consumers.some((consumer) => consumer.siteId === siteId))
          .map((service) => ({
            key: service.key,
            contract: service.contract,
            shared: service.shared,
            consumers: service.consumers.map((consumer) => ({ site: consumer.siteId, pages: consumer.pages, routes: consumer.routes.length })),
          })),
        routeCount: graphData.routeCount,
        pageCount: graphData.pageCount,
      };
    },
  );

  const preflight = makeTool(
    "hostinger_preflight",
    "Valida árvore limpa, manifesto, grafo, secrets por nome, plano DNS/Cloudflare, tag SemVer e evidência de dev na mesma SHA. Não altera nada.",
    {
      site: siteSchema,
      environment: environmentSchema,
      candidate_tag: str("Tag SemVer de produção a validar; obrigatória em production."),
      previous_tag: str("Última tag publicada; se omitida, é inferida das tags locais do repositório."),
      migrations_added: bool("Se esta release contém migration de banco."),
      breaking: bool("Se a release é declaradamente incompatível."),
    },
    ["site", "environment"],
    false,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const environment = requireString(args, "environment") as EnvironmentName;
      if (environment !== "dev" && environment !== "production") throw new Error("environment deve ser dev ou production");
      return computePreflight(runtime, config, loaded, site, {
        environment,
        candidateTag: optionalString(args, "candidate_tag"),
        previousTag: optionalString(args, "previous_tag"),
        migrationsAdded: args.migrations_added === true,
        breaking: args.breaking === true,
      });
    },
  );

  const init = makeTool(
    "hostinger_init",
    "Cria ou atualiza os arquivos de deploy e o manifesto do site no repositório informado, sem fazer commit/push.",
    {
      site: siteSchema,
      target_dir: str("Diretório do repositório; se omitido, usa o repositório configurado para o site."),
      overwrite: bool("Sobrescrever arquivos existentes com conteúdo diferente (padrão false)."),
    },
    ["site"],
    true,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const targetDir = resolve(optionalString(args, "target_dir") ?? repoDirFor(site, config));
      const platformRepository = config.platformRepository ?? "teintinu/teintinu-net-platform";
      const templates: Array<[string, string]> = [
        ...(isEnvironmentDisabled(site, "dev") ? [] : [["deploy-dev.yml.tpl", "deploy-dev.yml"] as [string, string]]),
        ["deploy-prod.yml.tpl", "deploy-prod.yml"],
        ["rollback.yml.tpl", "rollback.yml"],
      ];
      const files: Array<{ path: string; content: string }> = [];
      for (const [template, output] of templates) {
        const content = (await runtime.readFile(join(resolve(config.platformRoot), "workflows/templates", template)))
          .replaceAll("__SITE_ID__", site.id)
          .replaceAll("__PLATFORM_REPOSITORY__", platformRepository);
        files.push({ path: join(targetDir, ".github/workflows", output), content });
      }
      files.push({
        path: join(targetDir, "deploy/hostinger.site.json"),
        content: `${JSON.stringify(site, null, 2)}\n`,
      });
      const conflicts: string[] = [];
      for (const file of files) {
        if ((await runtime.exists(file.path)) && !args.overwrite) {
          const current = await runtime.readFile(file.path).catch(() => "");
          if (current !== file.content) conflicts.push(file.path);
        }
      }
      if (conflicts.length > 0) {
        return { ok: false, written: [], conflicts, detail: "arquivos existentes diferem; passe overwrite=true para substituí-los" };
      }
      for (const file of files) {
        await runtime.mkdir(join(file.path, ".."));
        await runtime.writeFile(file.path, file.content);
      }
      return { ok: true, written: files.map((file) => file.path), conflicts: [] };
    },
  );

  const deploy = makeTool(
    "hostinger_deploy",
    "Verifica o pré-voo e dispara o workflow de deploy do site no ambiente escolhido, aguardando e verificando o resultado. Em produção exige uma tag SemVer já existente e dev verde na mesma SHA.",
    {
      site: siteSchema,
      environment: environmentSchema,
      ref: str("Para dev, main; para production, a tag SemVer existente que será promovida."),
      max_wait_ms: int("Tempo máximo de espera do workflow, em milissegundos (padrão 600000).", 30_000),
    },
    ["site", "environment"],
    true,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const environment = requireString(args, "environment") as EnvironmentName;
      if (environment !== "dev" && environment !== "production") throw new Error("environment deve ser dev ou production");
      const ref = optionalString(args, "ref") ?? (environment === "dev" ? "main" : undefined);
      if (!ref) throw new Error("production exige ref com a tag SemVer");
      if (environment === "dev" && ref !== "main") throw new Error("o ambiente dev só publica a partir de main");
      if (environment === "production" && !parseTag(ref)) throw new Error("production exige uma tag SemVer, não uma branch");
      const check = await computePreflight(runtime, config, loaded, site, {
        environment,
        candidateTag: environment === "production" ? ref : undefined,
        migrationsAdded: args.migrations_added === true,
        breaking: args.breaking === true,
      });
      if (!check.ok) return { ok: false, stage: "preflight", preflight: check };
      const workflow = site.environments[environment].workflow;
      return dispatchAndWait(runtime, site.repository, workflow, ref, {}, Number(args.max_wait_ms ?? 600_000));
    },
  );

  const status = makeTool(
    "hostinger_status",
    "Mostra o estado compacto das últimas execuções de deploy e a saúde pública do hostname. Use detail=failures para ver o final do log da última falha, redigido.",
    {
      site: siteSchema,
      environment: environmentSchema,
      detail: { type: "string", enum: ["summary", "failures"], description: "Resumo por padrão; failures carrega apenas o final do log da última falha." },
    },
    ["site", "environment"],
    false,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const environment = requireString(args, "environment") as EnvironmentName;
      if (environment !== "dev" && environment !== "production") throw new Error("environment deve ser dev ou production");
      const runs = await runList(runtime, site.repository, site.environments[environment].workflow, 5);
      let health: { ok: boolean; status?: number; error?: string };
      try {
        const response = await runtime.fetch(`https://${site.environments[environment].hostname}/`, { method: "GET", redirect: "manual" });
        health = { ok: response.status >= 200 && response.status < 400, status: response.status };
      } catch (error) {
        health = { ok: false, error: error instanceof Error ? error.message : "falha de rede" };
      }
      let failureLog: string | undefined;
      if (args.detail === "failures") {
        const failed = runs.find((run) => run.conclusion === "failure");
        if (failed) {
          const log = await runtime.exec("gh", ["run", "view", String(failed.databaseId), "--repo", site.repository, "--log-failed"]);
          if (log.code === 0) failureLog = redact(log.stdout);
        }
      }
      return {
        site: site.id,
        environment,
        hostname: site.environments[environment].hostname,
        health,
        runs: runs.slice(0, 5).map((run) => ({
          id: run.databaseId, status: run.status, conclusion: run.conclusion,
          sha: run.headSha?.slice(0, 12), url: run.url,
        })),
        ...(failureLog ? { failureLog } : {}),
      };
    },
  );

  const rollback = makeTool(
    "hostinger_rollback",
    "Dispara o workflow de rollback do site para uma tag SemVer já publicada e aguarda o resultado. Não reverte migrations.",
    { site: siteSchema, target_tag: str("Tag SemVer já publicada que será restaurada.") },
    ["site", "target_tag"],
    true,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const targetTag = requireString(args, "target_tag");
      if (!parseTag(targetTag)) throw new Error("target_tag precisa ser uma tag SemVer");
      return dispatchAndWait(runtime, site.repository, "rollback.yml", "main", { target_tag: targetTag });
    },
  );

  const cloudflareReadClient = (): CloudflareClient => {
    const token = runtime.env.CLOUDFLARE_READ_TOKEN;
    if (!token) throw new Error("CLOUDFLARE_READ_TOKEN não configurado; a inspeção somente leitura do Cloudflare está indisponível");
    return new CloudflareClient({
      token,
      accountId: config.cloudflareAccountId ?? runtime.env.CLOUDFLARE_ACCOUNT_ID,
      fetchImpl: runtime.fetch,
    });
  };

  const cloudflareInspect = makeTool(
    "cloudflare_inspect",
    "Inspeciona ou planeja DNS/Tunnel/Access do Cloudflare (modos inspect e plan) ou verifica a resolução pública (verify). Não altera nada e nunca imprime tokens.",
    {
      mode: { type: "string", enum: ["inspect", "plan", "verify"], description: "inspect: estado; plan: diff legado versus Cloudflare; verify: resolução pública." },
      site: siteSchema,
    },
    ["mode"],
    false,
    async (args) => {
      const mode = requireString(args, "mode");
      const loaded = await world();
      const siteFilter = optionalString(args, "site");
      if (mode === "verify") {
        const sites = loaded.sites.filter((site) => !siteFilter || site.id === siteFilter);
        const hosts = [];
        let ok = true;
        for (const site of sites) {
          const addresses = await runtime.resolveDns(site.environments.production.hostname, "A");
          if (addresses.length === 0) ok = false;
          hosts.push({ site: site.id, hostname: site.environments.production.hostname, a: addresses });
        }
        return { ok, mode, hosts };
      }
      const client = cloudflareReadClient();
      if (mode === "inspect") {
        const zones = [];
        for (const name of zoneNames(loaded, config)) {
          const found = (await client.listZones([name])).find((zone) => zone.name === name);
          if (!found) {
            zones.push({ name, present: false });
            continue;
          }
          const records = await client.listDnsRecords(found.id);
          zones.push({ name, present: true, id: found.id, status: found.status, records: records.length });
        }
        let tunnels: unknown;
        let accessApps: number | undefined;
        const accountId = config.cloudflareAccountId ?? runtime.env.CLOUDFLARE_ACCOUNT_ID;
        if (accountId) {
          tunnels = (await client.listTunnels(accountId)).map((tunnel) => ({ id: tunnel.id, name: tunnel.name, status: tunnel.status }));
          accessApps = (await client.listAccessApps(accountId)).length;
        }
        return { ok: true, mode, zones, tunnels, accessApps };
      }
      if (mode === "plan") {
        const plans = [];
        let ok = true;
        for (const name of zoneNames(loaded, config)) {
          const found = (await client.listZones([name])).find((zone) => zone.name === name);
          if (!found) {
            ok = false;
            plans.push({ zone: name, present: false });
            continue;
          }
          const legacy = loaded.legacy.find((item) => item.zone === name);
          if (!legacy) {
            ok = false;
            plans.push({ zone: name, present: true, legacy: false });
            continue;
          }
          const plan = planDnsMigration({
            zone: name,
            legacyRecords: parseZoneFile(name, legacy.contents),
            currentRecords: await client.listDnsRecords(found.id),
          });
          const deletes = plan.changes.filter((change) => change.action === "delete").length;
          if (deletes > 0) ok = false;
          plans.push({
            zone: name,
            creates: plan.changes.filter((change) => change.action === "create").length,
            deletes,
            warnings: plan.warnings.slice(0, 10),
            sample: plan.changes.slice(0, 20).map((change) => ({
              action: change.action, name: change.record.name, type: change.record.type, content: change.record.content, reason: change.reason,
            })),
          });
        }
        return { ok, mode, plans };
      }
      throw new Error("mode deve ser inspect, plan ou verify");
    },
  );

  const cloudflareApply = makeTool(
    "cloudflare_apply",
    "Dispara o workflow declarativo do Cloudflare para aplicar um plano previamente revisado (run action=plan no workflow cloudflare-infra.yml). scope=dns aplica DNS; scope=tunnel aplica túnel ingress e Access owner-only; ambos geram snapshot para rollback. O token de escrita fica somente no GitHub Environment; a tool não o recebe.",
    {
      site: siteSchema, environment: environmentSchema,
      plan_id: str("Plan ID de 64 hexadecimais emitido por cloudflare-infra.yml com action=plan."),
      scope: { type: "string", enum: ["dns", "tunnel"], description: "dns (padrão) ou tunnel/Access." },
    },
    ["site", "environment", "plan_id"],
    true,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const environment = requireString(args, "environment") as EnvironmentName;
      if (environment !== "dev" && environment !== "production") throw new Error("environment deve ser dev ou production");
      const repository = config.platformRepository;
      if (!repository) throw new Error("platformRepository não configurado");
      const scope = optionalString(args, "scope") ?? "dns";
      if (scope !== "dns" && scope !== "tunnel") throw new Error("scope deve ser dns ou tunnel");
      const inputs: Record<string, string> = { action: "apply", site: site.id, environment, scope };
      inputs.plan_id = requireString(args, "plan_id");
      return dispatchAndWait(runtime, repository, "cloudflare-infra.yml", "main", inputs);
    },
  );

  const cloudflareRollback = makeTool(
    "cloudflare_rollback",
    "Dispara o workflow declarativo do Cloudflare para desfazer somente as mudanças registradas no snapshot de um apply anterior, no escopo dns ou tunnel. Não altera billing ou nameservers; no túnel restaura o ingress anterior e remove apenas o Access criado pelo apply, mantendo o túnel.",
    {
      site: siteSchema,
      snapshot_id: str("Run ID de um apply anterior, usado para baixar o snapshot de rollback."),
      scope: { type: "string", enum: ["dns", "tunnel"], description: "dns (padrão) ou tunnel/Access." },
    },
    ["site", "snapshot_id"],
    true,
    async (args) => {
      const loaded = await world();
      const site = findSite(loaded, requireString(args, "site"));
      const repository = config.platformRepository;
      if (!repository) throw new Error("platformRepository não configurado");
      const scope = optionalString(args, "scope") ?? "dns";
      if (scope !== "dns" && scope !== "tunnel") throw new Error("scope deve ser dns ou tunnel");
      return dispatchAndWait(runtime, repository, "cloudflare-infra.yml", "main", {
        action: "rollback", site: site.id, scope, snapshot_id: requireString(args, "snapshot_id"),
      });
    },
  );

  return [init, graph, preflight, deploy, status, rollback, cloudflareInspect, cloudflareApply, cloudflareRollback];
}

export type { JsonTool };
