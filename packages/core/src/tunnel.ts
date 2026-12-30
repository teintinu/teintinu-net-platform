import { createHash } from "node:crypto";
import type {
  CloudflareAccessApplication,
  CloudflareClient,
  CloudflareTunnel,
  TunnelIngressRule,
} from "./cloudflare.ts";
import type { DnsRecord, EnvironmentName } from "./types.ts";

export interface TunnelDesiredRoute {
  hostname: string;
  service: string;
}

export interface TunnelDesiredAccess {
  hostname: string;
  name: string;
  allowedEmailEnv: string;
}

export interface TunnelDesired {
  name: string;
  routes: TunnelDesiredRoute[];
  access: TunnelDesiredAccess[];
}

export interface TunnelStateFile {
  schemaVersion: 1;
  tunnels: Partial<Record<EnvironmentName, TunnelDesired>>;
}

export interface TunnelPlanInput {
  environment: EnvironmentName;
  desired: TunnelDesired;
  accessResolved: Array<{ hostname: string; name: string; allowedEmail: string }>;
  tunnels: CloudflareTunnel[];
  currentIngress: TunnelIngressRule[];
  accessApps: CloudflareAccessApplication[];
}

export interface TunnelPlan {
  ok: boolean;
  environment: EnvironmentName;
  tunnelName: string;
  tunnelId: string | null;
  createTunnel: boolean;
  replaceConfiguration: boolean;
  desiredIngress: TunnelIngressRule[];
  routeChanges: Array<{ hostname: string; action: "add" | "update" | "keep" }>;
  accessChanges: Array<{
    hostname: string; name: string; action: "create" | "exists" | "conflict"; id?: string;
    allowedEmailDigest: string;
  }>;
  preservedRoutes: string[];
  failures: string[];
  warnings: string[];
}

export interface TunnelRollbackSnapshot {
  schemaVersion: 1;
  environment: EnvironmentName;
  tunnelName: string;
  tunnelId: string;
  createdTunnel: boolean;
  previousIngress: TunnelIngressRule[];
  createdAccess: Array<{ id: string; hostname: string; name: string }>;
  fingerprint: string;
  createdAt: string;
}

function isHostname(value: unknown): value is string {
  return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value);
}

export function validateTunnelState(value: unknown): TunnelStateFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("estado de túnel inválido");
  const input = value as Partial<TunnelStateFile>;
  if (input.schemaVersion !== 1 || typeof input.tunnels !== "object" || input.tunnels === null) {
    throw new Error("estado de túnel com schemaVersion inválido");
  }
  for (const [environment, desired] of Object.entries(input.tunnels)) {
    if (environment !== "dev" && environment !== "production") throw new Error(`ambiente inválido no túnel: ${environment}`);
    if (typeof desired !== "object" || desired === null) throw new Error("túnel sem configuração");
    if (typeof desired.name !== "string" || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(desired.name)) throw new Error("nome de túnel inválido");
    if (!Array.isArray(desired.routes) || !Array.isArray(desired.access)) throw new Error("túnel precisa de routes e access");
    const hostnames = new Set<string>();
    for (const route of desired.routes) {
      if (!isHostname(route.hostname) || hostnames.has(route.hostname)) throw new Error(`hostname inválido ou duplicado: ${String(route.hostname)}`);
      if (typeof route.service !== "string" || !/^https?:\/\/[A-Za-z0-9._:-]+(?::\d+)?(?:\/[^\s]*)?$/.test(route.service)) {
        throw new Error(`serviço inválido para ${route.hostname}`);
      }
      hostnames.add(route.hostname);
    }
    for (const rule of desired.access) {
      if (!hostnames.has(rule.hostname)) throw new Error(`Access aponta para hostname sem rota: ${rule.hostname}`);
      if (typeof rule.name !== "string" || rule.name.length < 3) throw new Error("aplicação Access sem nome");
      if (typeof rule.allowedEmailEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(rule.allowedEmailEnv)) {
        throw new Error("aplicação Access sem variável de e-mail permitido");
      }
    }
  }
  return input as TunnelStateFile;
}

export function validateTunnelRollbackSnapshot(value: unknown): TunnelRollbackSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("snapshot de túnel inválido");
  const input = value as Partial<TunnelRollbackSnapshot>;
  if (input.schemaVersion !== 1 || (input.environment !== "dev" && input.environment !== "production") ||
    typeof input.tunnelName !== "string" || typeof input.tunnelId !== "string" || !input.tunnelId ||
    typeof input.fingerprint !== "string" || !Array.isArray(input.previousIngress) || !Array.isArray(input.createdAccess)) {
    throw new Error("snapshot de túnel inválido ou de versão não suportada");
  }
  for (const rule of input.previousIngress) {
    if (typeof rule !== "object" || rule === null || typeof rule.service !== "string") throw new Error("ingress inválido no snapshot de túnel");
  }
  for (const app of input.createdAccess) {
    if (typeof app.id !== "string" || !app.id || typeof app.hostname !== "string" || typeof app.name !== "string") {
      throw new Error("Access inválido no snapshot de túnel");
    }
  }
  return input as TunnelRollbackSnapshot;
}

/**
 * Restaura somente o ingress anterior e remove aplicações Access criadas pelo
 * apply. O túnel em si é mantido para não derrubar conectores ou rotas futuras.
 */
export async function rollbackTunnelSnapshot(
  client: CloudflareClient,
  accountId: string,
  snapshot: TunnelRollbackSnapshot,
): Promise<{ ingressRestored: boolean; removedAccess: string[] }> {
  const currentIngress = await client.getTunnelConfiguration(accountId, snapshot.tunnelId);
  const previousIngress = snapshot.previousIngress.length > 0
    ? snapshot.previousIngress
    : [{ service: "http_status:404" }];
  const ingressRestored = JSON.stringify(currentIngress) !== JSON.stringify(previousIngress);
  if (ingressRestored) await client.replaceTunnelConfiguration(accountId, snapshot.tunnelId, previousIngress);
  const apps = await client.listAccessApplications(accountId);
  const removedAccess: string[] = [];
  for (const created of [...snapshot.createdAccess].reverse()) {
    const existing = apps.find((app) => app.id === created.id);
    if (!existing) continue;
    if (existing.domain !== created.hostname || existing.name !== created.name) {
      throw new Error(`aplicação Access criada foi alterada depois do apply: ${created.hostname}`);
    }
    await client.deleteAccessApplication(accountId, created.id);
    removedAccess.push(created.hostname);
  }
  return { ingressRestored, removedAccess };
}

function ingressKey(rule: TunnelIngressRule): string {
  return JSON.stringify({
    hostname: rule.hostname ?? null,
    service: rule.service,
    path: rule.path ?? null,
    originRequest: rule.originRequest ?? null,
  });
}

function isCatchAll(rule: TunnelIngressRule): boolean {
  return !rule.hostname && /^http_status:\d{3}$/.test(rule.service);
}

/**
 * Planeja apenas rotas declaradas; rotas de terceiros já presentes no túnel são
 * preservadas. Access existente do hostname é reutilizada se for self-hosted.
 */
export function planTunnel(input: TunnelPlanInput): TunnelPlan {
  const desiredHosts = new Set(input.desired.routes.map((route) => route.hostname));
  const tunnel = input.tunnels.find((item) => !item.deleted && item.name === input.desired.name) ?? null;
  const currentByHost = new Map<string, TunnelIngressRule>();
  for (const rule of input.currentIngress) {
    if (rule.hostname) currentByHost.set(rule.hostname, rule);
  }
  const routeChanges: TunnelPlan["routeChanges"] = [];
  const desiredIngress: TunnelIngressRule[] = [];
  for (const route of input.desired.routes) {
    const next: TunnelIngressRule = { hostname: route.hostname, service: route.service };
    const current = currentByHost.get(route.hostname);
    if (!current) routeChanges.push({ hostname: route.hostname, action: "add" });
    else if (ingressKey(current) !== ingressKey(next)) routeChanges.push({ hostname: route.hostname, action: "update" });
    else routeChanges.push({ hostname: route.hostname, action: "keep" });
    desiredIngress.push(next);
  }
  const preserved = [...currentByHost.entries()]
    .filter(([hostname]) => !desiredHosts.has(hostname))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, rule]) => rule);
  desiredIngress.push(...preserved);
  desiredIngress.push({ service: "http_status:404" });

  const failures: string[] = [];
  const warnings: string[] = [];
  if (preserved.length > 0) warnings.push(`${preserved.length} rota(s) fora do estado desejado serão preservadas`);
  const catchAll = input.currentIngress.filter(isCatchAll);
  if (catchAll.length > 1 || catchAll.some((rule) => rule !== input.currentIngress[input.currentIngress.length - 1])) {
    warnings.push("catch-all atual não está no fim; a configuração será normalizada");
  }
  const currentComparable = input.currentIngress.filter((rule) => !isCatchAll(rule));
  const desiredComparable = desiredIngress.filter((rule) => !isCatchAll(rule));
  const catchAllHealthy = input.currentIngress.length > 0 &&
    catchAll.length === 1 && isCatchAll(input.currentIngress[input.currentIngress.length - 1]!);
  const replaceConfiguration =
    !catchAllHealthy ||
    currentComparable.length !== desiredComparable.length ||
    currentComparable.some((rule, index) => ingressKey(rule) !== ingressKey(desiredComparable[index]!));

  const accessChanges: TunnelPlan["accessChanges"] = [];
  for (const rule of input.accessResolved) {
    const allowedEmailDigest = createHash("sha256").update(rule.allowedEmail.trim().toLowerCase()).digest("hex");
    const app = input.accessApps.find((item) => item.domain === rule.hostname);
    if (!app) accessChanges.push({ hostname: rule.hostname, name: rule.name, action: "create", allowedEmailDigest });
    else if (app.type !== "self_hosted" || app.name !== rule.name) {
      accessChanges.push({ hostname: rule.hostname, name: rule.name, action: "conflict", id: app.id, allowedEmailDigest: "not-managed" });
      failures.push(`aplicação Access existente diverge para ${rule.hostname}`);
    } else {
      accessChanges.push({ hostname: rule.hostname, name: rule.name, action: "exists", id: app.id, allowedEmailDigest: "not-managed" });
      warnings.push(`Access existente não é alterado pelo reconciliador: ${rule.hostname}`);
    }
  }
  if (tunnel && tunnel.configSrc && tunnel.configSrc !== "cloudflare") {
    failures.push("o túnel existente não é gerenciado remotamente pelo Cloudflare");
  }
  return {
    ok: failures.length === 0,
    environment: input.environment,
    tunnelName: input.desired.name,
    tunnelId: tunnel?.id ?? null,
    createTunnel: tunnel === null,
    replaceConfiguration,
    desiredIngress,
    routeChanges,
    accessChanges,
    preservedRoutes: preserved.map((rule) => rule.hostname ?? "(sem hostname)"),
    failures,
    warnings,
  };
}

export function tunnelPlanFingerprint(plan: TunnelPlan): string {
  return createHash("sha256")
    .update(JSON.stringify({
      environment: plan.environment,
      tunnelName: plan.tunnelName,
      tunnelId: plan.tunnelId,
      createTunnel: plan.createTunnel,
      ingress: plan.desiredIngress,
      access: plan.accessChanges.map((item) => ({
        hostname: item.hostname, name: item.name, action: item.action, allowedEmailDigest: item.allowedEmailDigest,
      })),
    }))
    .digest("hex");
}

/** Registros CNAME que levam cada hostname de rota do túnel ao túnel criado. */
export function tunnelRouteCnames(zone: string, tunnelId: string, routes: TunnelDesiredRoute[]): DnsRecord[] {
  const normalizedZone = zone.toLowerCase().replace(/\.$/, "");
  if (!/^[0-9a-f-]{36}$/i.test(tunnelId)) throw new Error("id de túnel inválido para CNAME");
  return routes
    .filter((route) => route.hostname === normalizedZone || route.hostname.endsWith(`.${normalizedZone}`))
    .map((route) => ({
      name: route.hostname,
      type: "CNAME" as const,
      content: `${tunnelId}.cfargotunnel.com`,
      ttl: 1,
      proxied: true,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
