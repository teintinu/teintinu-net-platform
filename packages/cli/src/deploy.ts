import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  HostingerClient,
  HostingerConfigError,
  bffEnvironmentRequirements,
  isEnvironmentDisabled,
  loadAllSites,
  parseTag,
} from "../../core/src/index.ts";
import type { EnvironmentName } from "../../core/src/index.ts";
import { createDeploymentArchive } from "./packaging.ts";

interface Flags {
  [key: string]: string | boolean | undefined;
}

const ROOT = resolve(import.meta.dir, "../../..");
const SITES = resolve(ROOT, "sites");

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] as string : undefined;
}

function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*\s*[=:]\s*)[^\s"']+/gi, "$1[REDACTED]");
}

function missing(env: NodeJS.ProcessEnv, names: string[]): string[] {
  return names.filter((name) => !env[name]?.trim());
}

async function smoke(hostname: string): Promise<{ ok: boolean; status?: number; detail: string }> {
  let last = "sem resposta";
  for (let attempt = 0; attempt < 18; attempt++) {
    try {
      const response = await fetch(`https://${hostname}/`, { method: "GET", redirect: "manual" });
      last = `HTTP ${response.status}`;
      if (response.status >= 200 && response.status < 400) return { ok: true, status: response.status, detail: last };
      if (response.status === 401 || response.status === 403) {
        return { ok: false, status: response.status, detail: "hostname respondeu, mas o smoke público não foi autorizado" };
      }
    } catch (error) {
      last = error instanceof Error ? error.message : "falha de rede";
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  return { ok: false, detail: last };
}

/**
 * Publica um commit/tag já existente: git archive (sem node_modules/.git),
 * upload TUS, build Node/Bun no Hostinger e smoke HTTPS. Não faz commit/push.
 */
export async function hostingerDeploy(flags: Flags): Promise<number> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  const repo = resolve(stringFlag(flags, "repo") ?? process.cwd());
  if (!siteId || (environment !== "dev" && environment !== "production")) {
    console.error("deploy exige --site e --env dev|production [--repo <dir>]");
    return 2;
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) {
    console.error(`site não encontrado: ${siteId}`);
    return 2;
  }
  if (isEnvironmentDisabled(site, environment)) {
    console.log(JSON.stringify({
      ok: false,
      stage: "config",
      detail: `ambiente ${environment} desativado no manifesto do site ${site.id}`,
    }, null, 2));
    return 1;
  }
  const required = ["HOSTINGER_API_TOKEN", "HOSTINGER_USERNAME", "HOSTINGER_DOMAIN"];
  const absent = missing(process.env, required);
  if (absent.length > 0) {
    console.log(JSON.stringify({
      ok: false,
      stage: "config",
      detail: "credenciais/configuração do Hostinger ausentes neste ambiente",
      missing: absent,
    }, null, 2));
    return 2;
  }
  const ref = stringFlag(flags, "sha") ?? "HEAD";
  if (environment === "dev" && stringFlag(flags, "sha") && stringFlag(flags, "ref") && stringFlag(flags, "ref") !== "main") {
    console.log(JSON.stringify({ ok: false, stage: "config", detail: "dev só pode ser publicado a partir de main" }, null, 2));
    return 1;
  }
  const refName = stringFlag(flags, "ref");
  if (environment === "production" && refName && !parseTag(refName)) {
    console.log(JSON.stringify({ ok: false, stage: "config", detail: "produção exige uma tag SemVer" }, null, 2));
    return 1;
  }
  const username = process.env.HOSTINGER_USERNAME!;
  const domain = process.env.HOSTINGER_DOMAIN!;
  const token = process.env.HOSTINGER_API_TOKEN!;
  const client = new HostingerClient({ token });
  let availableEnvNames: string[];
  try {
    availableEnvNames = await client.listEnvironmentVariableNames(username, domain);
  } catch {
    console.log(JSON.stringify({
      ok: false, stage: "env", detail: "não foi possível listar os nomes das variáveis do BFF no Hostinger",
    }, null, 2));
    return 1;
  }
  const environmentRequirements = bffEnvironmentRequirements(site, environment);
  const requiredEnv = environmentRequirements.required;
  const missingEnv = requiredEnv.filter((name) => !availableEnvNames.includes(name));
  for (const alternatives of environmentRequirements.oneOf) {
    if (!alternatives.some((name) => availableEnvNames.includes(name))) {
      missingEnv.push(alternatives.join(" ou "));
    }
  }
  if (missingEnv.length > 0) {
    console.log(JSON.stringify({
      ok: false, stage: "env",
      detail: "nomes de variáveis obrigatórias do BFF ausentes no Hostinger",
      missing: missingEnv,
    }, null, 2));
    return 1;
  }
  const rev = spawnSync("git", ["-C", repo, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" });
  if (rev.status !== 0 || !/^[0-9a-f]{40}$/.test(rev.stdout.trim())) {
    console.log(JSON.stringify({ ok: false, stage: "archive", detail: `ref Git não encontrada: ${ref}` }, null, 2));
    return 1;
  }
  const sha = rev.stdout.trim();
  try {
    const packaged = await createDeploymentArchive({
      repo, sha, site, environment, platformRoot: ROOT,
    });
    const bytes = packaged.bytes;
    if (bytes.length < 100 || bytes.length > 200 * 1024 * 1024) {
      console.log(JSON.stringify({ ok: false, stage: "archive", detail: "arquivo gerado vazio ou acima de 200 MiB" }, null, 2));
      return 1;
    }
    const relativePath = `hostinger-platform-${site.id}-${environment}-${hash(bytes)}.zip`;
    const archivePath = relativePath;
    const upload = await client.createUploadUrl(username, domain);
    const sent = await client.uploadArchive(upload, relativePath, bytes);
    const build = await client.startBuild(
      username,
      domain,
      packaged.build,
      archivePath,
      `deploy ${site.id} ${environment} ${sha.slice(0, 7)}`,
    );
    const result = await client.waitForBuild(username, domain, build.uuid, { timeoutMs: 30 * 60_000, pollMs: 8_000 });
    const smokeResult = result.ok
      ? await smoke(site.environments[environment].hostname)
      : { ok: false, detail: "build não concluiu com sucesso" };
    const output = {
      ok: result.ok && smokeResult.ok,
      stage: result.ok ? "smoke" : "build",
      site: site.id,
      environment,
      sha,
      archive: archivePath,
      bffConfig: packaged.bffConfigPath,
      uploadedBytes: sent.uploadedBytes,
      buildUuid: build.uuid,
      buildState: result.build.state,
      buildLogs: result.logs ? redact(result.logs) : undefined,
      hostname: site.environments[environment].hostname,
      smoke: smokeResult,
    };
    console.log(JSON.stringify(output, null, 2));
    return output.ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({
      ok: false,
      stage: "deploy",
      detail: redact(error instanceof Error ? error.message : "falha no deploy Hostinger"),
      ...(error instanceof HostingerConfigError ? { configError: true } : {}),
    }, null, 2));
    return 1;
  }
}

function hash(bytes: Uint8Array): string {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(bytes);
  return hash.digest("hex").slice(0, 12);
}
