import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./json.ts";
import type { AuthMode, EnvironmentName, RouteSpec, SiteManifest } from "./types.ts";

const ENVIRONMENTS: EnvironmentName[] = ["dev", "production"];
const AUTH_MODES: AuthMode[] = ["public", "session", "service-token", "ticket", "access", "app"];
const KUBE_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const OCI_REPOSITORY = /^[a-z0-9][a-z0-9.-]*(?::\d+)?\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
const FORBIDDEN_BFF_SECRET = [
  /^MONGO_/,
  /^REDIS_/,
  /^DATABASE_/,
  /^POSTGRES/,
  /^MYSQL/,
  /^JWT_SECRET$/,
];

export class ManifestError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(issues.join("; "));
    this.name = "ManifestError";
    this.issues = issues;
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isHttpPath(value: unknown): value is string {
  if (!nonEmpty(value) || !value.startsWith("/") || value.includes("://")) return false;
  if (value === "/*" || value === "/api/*") return false;
  return !/\s/.test(value);
}

function isRelativePath(value: unknown, allowDot = false): value is string {
  if (!nonEmpty(value) || value.startsWith("/") || value.includes("\\") || value.includes("..")) return false;
  return allowDot || value !== ".";
}

export function validateSiteManifest(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return ["manifesto precisa ser um objeto JSON"];
  if (value.schemaVersion !== 1) issues.push("schemaVersion deve ser 1");
  if (!nonEmpty(value.id) || !/^[a-z0-9][a-z0-9-]*$/.test(value.id)) {
    issues.push("id deve ser kebab-case");
  }
  if (!nonEmpty(value.title)) issues.push("title é obrigatório");
  if (!nonEmpty(value.repository) || !/^[\w.-]+\/[\w.-]+$/.test(value.repository)) {
    issues.push("repository deve estar no formato owner/repo");
  }
  if (!nonEmpty(value.productionHostname)) issues.push("productionHostname é obrigatório");

  const envs = value.environments;
  if (!isRecord(envs)) {
    issues.push("environments é obrigatório");
  } else {
    if (Object.keys(envs).some((key) => !ENVIRONMENTS.includes(key as EnvironmentName))) {
      issues.push("somente dev e production são ambientes válidos; QA não é suportado");
    }
    const hostnames = new Set<string>();
    for (const name of ENVIRONMENTS) {
      const env = envs[name];
      if (!isRecord(env)) {
        issues.push(`environments.${name} é obrigatório`);
        continue;
      }
      if (!nonEmpty(env.hostname) || env.hostname.includes("://") || env.hostname.includes("/")) {
        issues.push(`environments.${name}.hostname inválido`);
      } else {
        const host = env.hostname.toLowerCase();
        if (hostnames.has(host)) issues.push(`hostname duplicado entre ambientes: ${host}`);
        hostnames.add(host);
      }
      if (!nonEmpty(env.site)) issues.push(`environments.${name}.site é obrigatório`);
      if (!nonEmpty(env.workflow)) issues.push(`environments.${name}.workflow é obrigatório`);
      if (name === "dev" && env.trigger !== "branch") issues.push("dev deve usar trigger branch");
      if (name === "production" && env.trigger !== "tag") issues.push("production deve usar trigger tag");
    }
    const production = envs.production;
    if (isRecord(production) && nonEmpty(production.hostname) && production.hostname !== value.productionHostname) {
      issues.push("productionHostname deve ser igual a environments.production.hostname");
    }
    const dev = envs.dev;
    if (isRecord(dev) && nonEmpty(dev.hostname) && !dev.hostname.startsWith("dev.")) {
      issues.push("o hostname de dev deve começar com dev.");
    }
  }

  const disabled = value.disabledEnvironments;
  if (disabled !== undefined) {
    if (!Array.isArray(disabled)) {
      issues.push("disabledEnvironments deve ser uma lista");
    } else {
      const seen = new Set<string>();
      for (const item of disabled) {
        if (item !== "dev" && item !== "production") {
          issues.push("disabledEnvironments aceita somente dev e production");
        } else if (seen.has(item)) {
          issues.push(`ambiente duplicado em disabledEnvironments: ${item}`);
        } else {
          seen.add(item);
        }
      }
    }
  }

  const bff = value.bff;
  if (!isRecord(bff)) {
    issues.push("bff é obrigatório");
  } else {
    if (bff.runtime !== "bun") issues.push("bff.runtime deve ser bun");
    if (bff.allowAnonymousTicketInDev !== undefined && typeof bff.allowAnonymousTicketInDev !== "boolean") {
      issues.push("bff.allowAnonymousTicketInDev deve ser booleano");
    }
    if (bff.basicAuthInDev !== undefined && typeof bff.basicAuthInDev !== "boolean") {
      issues.push("bff.basicAuthInDev deve ser booleano");
    }
    if (bff.appAuth !== undefined && typeof bff.appAuth !== "boolean") {
      issues.push("bff.appAuth deve ser booleano");
    }
    if (!Array.isArray(bff.secrets) || bff.secrets.length === 0) {
      issues.push("bff.secrets deve listar os nomes obrigatórios");
    } else {
      for (const secret of bff.secrets) {
        if (!nonEmpty(secret) || !/^[A-Z][A-Z0-9_]*$/.test(secret)) {
          issues.push(`nome de secret inválido no BFF: ${String(secret)}`);
          continue;
        }
        if (FORBIDDEN_BFF_SECRET.some((pattern) => pattern.test(secret))) {
          issues.push(`segredo de banco/assinatura proibido no BFF: ${secret}`);
        }
      }
    }
    const build = bff.build;
    if (!isRecord(build)) {
      issues.push("bff.build é obrigatório");
    } else {
      const relativePath = (key: string, allowEmpty: boolean): string | undefined => {
        const value = build[key];
        if (typeof value !== "string" || value.includes("..") || value.startsWith("/") || value.includes("\\") ||
          (!allowEmpty && value.length === 0)) {
          issues.push(`bff.build.${key} deve ser um caminho relativo`);
          return undefined;
        }
        return value;
      };
      relativePath("rootDirectory", true);
      relativePath("bffDirectory", false);
      relativePath("staticRoot", false);
      if (!nonEmpty(build.baseBuildCommand) || /[\r\n]/.test(build.baseBuildCommand)) {
        issues.push("bff.build.baseBuildCommand inválido");
      }
      if (!["bun", "pnpm", "npm"].includes(String(build.packageManager))) {
        issues.push("bff.build.packageManager deve ser bun, pnpm ou npm");
      }
      if (![18, 20, 22, 24].includes(Number(build.nodeVersion))) {
        issues.push("bff.build.nodeVersion deve ser 18, 20, 22 ou 24");
      }
      if (build.env !== undefined) {
        if (!Array.isArray(build.env) || build.env.some((name) => !nonEmpty(name) || !/^[A-Z][A-Z0-9_]*$/.test(name))) {
          issues.push("bff.build.env deve listar nomes de variáveis em maiúsculas");
        }
      }
    }
  }

  const services = value.services;
  const pages = value.pages;
  const routes = value.routes;
  const serviceIds = new Set<string>();
  if (!Array.isArray(services) || services.length === 0) {
    issues.push("services deve listar ao menos um serviço");
  } else {
    for (const service of services) {
      if (!isRecord(service)) {
        issues.push("serviço inválido");
        continue;
      }
      if (!nonEmpty(service.id) || !/^[a-z0-9][a-z0-9-]*$/.test(service.id)) {
        issues.push("serviço com id inválido");
      } else if (serviceIds.has(service.id)) {
        issues.push(`serviço duplicado: ${service.id}`);
      } else {
        serviceIds.add(service.id);
      }
      if (!nonEmpty(service.owner)) issues.push(`serviço ${String(service.id)} sem owner`);
      if (!nonEmpty(service.contract)) issues.push(`serviço ${String(service.id)} sem contrato`);
      if (service.healthPath !== undefined && !isHttpPath(service.healthPath)) {
        issues.push(`healthPath inválido no serviço ${String(service.id)}`);
      }
      if (service.realtimePath !== undefined && !isHttpPath(service.realtimePath)) {
        issues.push(`realtimePath inválido no serviço ${String(service.id)}`);
      }
    }
  }

  const pageIds = new Set<string>();
  if (!Array.isArray(pages) || pages.length === 0) {
    issues.push("pages deve listar ao menos uma página");
  } else {
    for (const page of pages) {
      if (!isRecord(page)) {
        issues.push("página inválida");
        continue;
      }
      if (!nonEmpty(page.id) || !/^[a-z0-9][a-z0-9-]*$/.test(page.id)) {
        issues.push("página com id inválido");
      } else if (pageIds.has(page.id)) {
        issues.push(`página duplicada: ${page.id}`);
      } else {
        pageIds.add(page.id);
      }
      if (!Array.isArray(page.services) || page.services.length === 0) {
        issues.push(`página ${String(page.id)} precisa declarar serviços`);
      } else {
        for (const serviceId of page.services) {
          if (typeof serviceId !== "string" || !serviceIds.has(serviceId)) {
            issues.push(`página ${String(page.id)} referencia serviço não declarado: ${String(serviceId)}`);
          }
        }
      }
    }
  }

  if (value.migrations !== undefined) {
    if (!Array.isArray(value.migrations) || value.migrations.some((path) => !nonEmpty(path) || path.startsWith("/") || path.includes(".."))) {
      issues.push("migrations deve ser uma lista de caminhos relativos");
    }
  }

  const backend = value.backend;
  if (backend !== undefined) {
    if (!isRecord(backend)) {
      issues.push("backend inválido");
    } else {
      if (!nonEmpty(backend.image) || !OCI_REPOSITORY.test(backend.image)) {
        issues.push("backend.image deve ser um repositório OCI sem tag");
      }
      if (!isRelativePath(backend.dockerfile)) issues.push("backend.dockerfile deve ser um caminho relativo");
      if (backend.context !== undefined && !isRelativePath(backend.context, true)) {
        issues.push("backend.context deve ser um caminho relativo");
      }
      if (!nonEmpty(backend.deployment) || !KUBE_NAME.test(backend.deployment)) {
        issues.push("backend.deployment deve ser um nome Kubernetes válido");
      }
      if (!nonEmpty(backend.container) || !KUBE_NAME.test(backend.container)) {
        issues.push("backend.container deve ser um nome Kubernetes válido");
      }
      const backendEnvs = backend.environments;
      if (!isRecord(backendEnvs)) {
        issues.push("backend.environments é obrigatório");
      } else {
        if (Object.keys(backendEnvs).some((key) => !ENVIRONMENTS.includes(key as EnvironmentName))) {
          issues.push("backend.environments aceita somente dev e production");
        }
        if (!isRecord(backendEnvs.dev)) {
          issues.push("backend.dev é obrigatório para isolar o ambiente de desenvolvimento");
        }
        for (const envName of ENVIRONMENTS) {
          const envSpec = backendEnvs[envName];
          if (envSpec === undefined) continue;
          if (!isRecord(envSpec)) {
            issues.push(`backend.${envName} inválido`);
            continue;
          }
          const namespace = envSpec.namespace;
          if (!nonEmpty(namespace) || !KUBE_NAME.test(namespace)) {
            issues.push(`backend.${envName}.namespace deve ser um namespace Kubernetes válido`);
          } else if (envName === "dev" && !namespace.endsWith("-dev")) {
            issues.push("backend.dev.namespace deve terminar com -dev");
          } else if (envName === "production" && namespace.endsWith("-dev")) {
            issues.push("backend.production.namespace não pode terminar com -dev");
          }
          if (!Array.isArray(envSpec.manifests) || envSpec.manifests.length === 0) {
            issues.push(`backend.${envName}.manifests deve listar ao menos um arquivo`);
          } else {
            for (const manifest of envSpec.manifests) {
              if (!isRelativePath(manifest) || !/\.ya?ml$/.test(manifest)) {
                issues.push(`manifesto de backend inválido em ${envName}: ${String(manifest)}`);
              }
            }
          }
          if (envSpec.secretName !== undefined || envSpec.secretKeys !== undefined) {
            if (!nonEmpty(envSpec.secretName) || !KUBE_NAME.test(envSpec.secretName)) {
              issues.push(`backend.${envName}.secretName deve ser um nome Kubernetes válido`);
            }
            if (!Array.isArray(envSpec.secretKeys) || envSpec.secretKeys.length === 0) {
              issues.push(`backend.${envName}.secretKeys deve listar ao menos uma chave`);
            } else {
              for (const key of envSpec.secretKeys) {
                if (!nonEmpty(key) || !/^[A-Z][A-Z0-9_]*$/.test(key)) {
                  issues.push(`chave de secret inválida em ${envName}: ${String(key)}`);
                }
              }
            }
          }
        }
      }
    }
  }

  if (!Array.isArray(routes) || routes.length === 0) {
    issues.push("routes deve listar ao menos uma rota");
  } else {
    const routeKeys = new Set<string>();
    for (const route of routes) {
      if (!isRecord(route)) {
        issues.push("rota inválida");
        continue;
      }
      if (!nonEmpty(route.id)) issues.push("rota sem id");
      if (!nonEmpty(route.method) || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(route.method)) {
        issues.push(`método inválido em ${String(route.id)}`);
      }
      if (!isHttpPath(route.path)) issues.push(`caminho inválido/amplo demais em ${String(route.id)}`);
      if (typeof route.service !== "string" || !serviceIds.has(route.service)) {
        issues.push(`rota ${String(route.id)} referencia serviço não declarado: ${String(route.service)}`);
      }
      if (!AUTH_MODES.includes(route.auth as AuthMode)) {
        issues.push(`auth inválido na rota ${String(route.id)}`);
      }
      if (nonEmpty(route.method) && nonEmpty(route.path)) {
        const key = `${route.method} ${route.path}`;
        if (routeKeys.has(key)) issues.push(`rota duplicada: ${key}`);
        routeKeys.add(key);
      }
    }
  }

  if (Array.isArray(routes)) {
    const appRoutes = routes.filter((route) => isRecord(route) && route.auth === "app");
    const hasAppAuth = isRecord(bff) && bff.appAuth === true;
    if (appRoutes.length > 0 && !hasAppAuth) {
      issues.push("rotas com auth app exigem bff.appAuth");
    }
    if (hasAppAuth && routes.some((route) => !isRecord(route) || route.auth !== "app")) {
      issues.push("bff.appAuth exige que todas as rotas sejam auth app");
    }
  }

  return issues;
}

/** Um ambiente desativado não pode ser planejado, construído nem implantado. */
export function isEnvironmentDisabled(
  site: Pick<SiteManifest, "disabledEnvironments">,
  environment: EnvironmentName,
): boolean {
  return site.disabledEnvironments?.includes(environment) ?? false;
}

export async function loadSiteManifest(path: string): Promise<SiteManifest> {
  const value = JSON.parse(await readFile(path, "utf8")) as unknown;
  const issues = validateSiteManifest(value);
  if (issues.length > 0) throw new ManifestError(issues);
  return value as SiteManifest;
}

export async function loadAllSites(dir: string): Promise<SiteManifest[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const sites = await Promise.all(names.map((name) => loadSiteManifest(join(dir, name))));
  const issueList: string[] = [];
  const ids = new Set<string>();
  const hostnames = new Map<string, string>();
  for (const site of sites) {
    if (ids.has(site.id)) issueList.push(`id de site duplicado: ${site.id}`);
    ids.add(site.id);
    for (const env of ENVIRONMENTS) {
      const host = site.environments[env].hostname.toLowerCase();
      const existing = hostnames.get(host);
      if (existing) issueList.push(`hostname ${host} duplicado entre ${existing} e ${site.id}`);
      hostnames.set(host, site.id);
    }
  }
  if (issueList.length > 0) throw new ManifestError(issueList);
  return sites;
}

export function validateSharedServiceContracts(sites: SiteManifest[]): string[] {
  const issues: string[] = [];
  const contracts = new Map<string, string>();
  for (const site of sites) {
    for (const service of site.services) {
      const key = `${service.owner}/${service.id}`;
      const previous = contracts.get(key);
      if (previous && previous !== service.contract) {
        issues.push(`serviço compartilhado ${key} tem contratos divergentes: ${previous} e ${service.contract}`);
      }
      contracts.set(key, service.contract);
    }
  }
  return issues;
}

export function routeCountByService(site: SiteManifest): Map<string, number> {
  const counts = new Map<string, number>();
  for (const route of site.routes) counts.set(route.service, (counts.get(route.service) ?? 0) + 1);
  return counts;
}
