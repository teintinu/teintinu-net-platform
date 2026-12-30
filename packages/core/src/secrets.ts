import { readFile } from "node:fs/promises";
import { isRecord } from "./json.ts";
import type { SecretRegistry, SiteManifest } from "./types.ts";

const FORBIDDEN_KEYS = new Set(["value", "secretvalue", "plaintext", "rawvalue", "currentvalue", "tokenvalue", "password"]);
const STORES = new Set(["github-environment", "hostinger-env", "kubernetes", "recovery-vault", "dsh-credential"]);

function hasForbiddenKey(value: unknown, path = ""): string | null {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = hasForbiddenKey(item, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) return `${path}.${key}`;
    const found = hasForbiddenKey(child, path ? `${path}.${key}` : key);
    if (found) return found;
  }
  return null;
}

export function validateSecretRegistry(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) return ["registro de secrets precisa ser um objeto JSON"];
  if (value.schemaVersion !== 1) issues.push("schemaVersion do registro deve ser 1");
  const secret = hasForbiddenKey(value);
  if (secret) issues.push(`registro de secrets não pode conter valores (campo: ${secret})`);
  if (!Array.isArray(value.secrets)) return [...issues, "secrets deve ser uma lista"];
  const names = new Set<string>();
  for (const [index, entry] of value.secrets.entries()) {
    if (!isRecord(entry)) {
      issues.push(`secrets[${index}] inválido`);
      continue;
    }
    const name = entry.name;
    const owner = entry.owner;
    if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      issues.push(`secrets[${index}].name inválido`);
    }
    if (typeof owner !== "string" || owner.length === 0) issues.push(`secrets[${index}].owner inválido`);
    if (typeof name === "string" && typeof owner === "string") {
      const key = `${owner}:${name}`;
      if (names.has(key)) issues.push(`secret duplicado: ${key}`);
      names.add(key);
    }
    if (!Array.isArray(entry.environments) || entry.environments.some((env) => env !== "dev" && env !== "production")) {
      issues.push(`secret ${String(name)} com ambientes inválidos`);
    }
    if (!Array.isArray(entry.stores) || entry.stores.some((store) => !STORES.has(store as string))) {
      issues.push(`secret ${String(name)} com destino inválido`);
    }
    if (!Number.isInteger(entry.rotationDays) || (entry.rotationDays as number) <= 0) {
      issues.push(`secret ${String(name)} com rotationDays inválido`);
    }
    if (typeof entry.procedure !== "string" || entry.procedure.length === 0) {
      issues.push(`secret ${String(name)} sem procedimento de troca`);
    }
  }
  return issues;
}

export async function loadSecretRegistry(path: string): Promise<SecretRegistry> {
  const value = JSON.parse(await readFile(path, "utf8")) as unknown;
  const issues = validateSecretRegistry(value);
  if (issues.length > 0) throw new Error(issues.join("; "));
  return value as SecretRegistry;
}

export function requiredSecretNames(site: SiteManifest): string[] {
  const names = [...site.bff.secrets, "HOSTINGER_API_TOKEN", "CLOUDFLARE_API_TOKEN"];
  if (site.backend) names.push("KUBE_CONFIG_B64", "GHCR_PULL_TOKEN");
  return [...new Set(names)].sort();
}

/** Variáveis do BFF que precisam existir no Hostinger, validadas só por nome. */
export function bffEnvironmentRequirements(
  site: SiteManifest,
  environment: "dev" | "production",
): { required: string[]; oneOf: string[][] } {
  const required = ["BFF_GATEWAY_TOKEN", "BFF_SESSION_SECRET", "EDGE_IDENTITY_SECRET", "BACKEND_BASE_URL"];
  for (const name of site.bff.build.env ?? []) required.push(name);
  const hasSession = site.routes.some((route) => route.auth === "session");
  if (hasSession && environment === "dev") required.push("BFF_DEV_LOGIN_TOKEN");
  if (environment === "dev" && site.bff.basicAuthInDev === true) {
    required.push("BFF_BASIC_AUTH_USER", "BFF_BASIC_AUTH_PASSWORD");
  }
  const oneOf: string[][] = [];
  if (hasSession && environment === "production") {
    required.push("OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET");
    oneOf.push(["OIDC_ALLOWED_EMAILS", "OIDC_ALLOWED_DOMAINS"]);
  }
  return { required: [...new Set(required)].sort(), oneOf };
}

export function validateRegistryCoverage(registry: SecretRegistry, sites: SiteManifest[]): string[] {
  const issues: string[] = [];
  const keys = new Set(registry.secrets.map((entry) => `${entry.owner}:${entry.name}`));
  for (const site of sites) {
    for (const name of site.bff.secrets) {
      if (!keys.has(`${site.id}:${name}`)) issues.push(`secret de BFF sem registro: ${site.id}:${name}`);
    }
  }
  const platformSecrets = ["HOSTINGER_API_TOKEN", "CLOUDFLARE_API_TOKEN"];
  if (sites.some((site) => site.backend)) platformSecrets.push("KUBE_CONFIG_B64", "GHCR_PULL_TOKEN");
  for (const name of platformSecrets) {
    if (!keys.has(`platform:${name}`)) issues.push(`secret de plataforma sem registro: ${name}`);
  }
  return issues;
}

export function missingSecretNames(required: string[], available: Iterable<string>): string[] {
  const present = new Set(available);
  return required.filter((name) => !present.has(name));
}
