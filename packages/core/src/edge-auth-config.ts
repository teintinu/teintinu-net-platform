import { createHash } from "node:crypto";
import { ManifestError, isEnvironmentDisabled } from "./manifest.ts";
import type { EnvironmentName, RouteSpec, SiteManifest } from "./types.ts";

export interface EdgeAuthCredential {
  tokenSha256: string;
  identitySigningSecret: string;
}

export interface EdgeAuthRoute {
  method: RouteSpec["method"];
  path: string;
  requiresUser?: boolean;
}

export interface EdgeAuthConsumer {
  id: string;
  site: string;
  environment: EnvironmentName;
  tokenSha256: string;
  identitySigningSecret: string;
  routes: EdgeAuthRoute[];
  ticketRoutes: EdgeAuthRoute[];
}

export interface EdgeAuthConfig {
  ticketTtlSeconds: number;
  ticketSigningSecret: string;
  consumers: EdgeAuthConsumer[];
}

export function tokenSha256(token: string): string {
  if (!token) throw new ManifestError(["token do BFF vazio ao calcular SHA-256"]);
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Deriva o config do edge-auth dos mesmos manifests usados pelo BFF e pelo grafo.
 * Tokens nunca entram no resultado: só o SHA-256. Rotas de ticket vão para o
 * contrato de tickets; rotas Access/service-token ficam fora do ForwardAuth.
 */
export function buildEdgeAuthConfig(
  sites: SiteManifest[],
  environment: EnvironmentName,
  credentials: Record<string, EdgeAuthCredential>,
  options: { ticketSigningSecret: string; ticketTtlSeconds?: number },
): EdgeAuthConfig {
  const ticketTtlSeconds = options.ticketTtlSeconds ?? 60;
  if (!Number.isInteger(ticketTtlSeconds) || ticketTtlSeconds < 5 || ticketTtlSeconds > 600) {
    throw new ManifestError(["ticketTtlSeconds deve ficar entre 5 e 600"]);
  }
  if (options.ticketSigningSecret.length < 32) {
    throw new ManifestError(["ticketSigningSecret precisa de pelo menos 32 caracteres"]);
  }
  const consumers: EdgeAuthConsumer[] = [];
  for (const site of sites) {
    if (isEnvironmentDisabled(site, environment)) continue;
    const credential = credentials[site.id];
    if (!credential) throw new ManifestError([`credenciais ausentes para o site ${site.id}`]);
    if (!/^[0-9a-f]{64}$/i.test(credential.tokenSha256)) {
      throw new ManifestError([`tokenSha256 inválido para o site ${site.id}`]);
    }
    if (credential.identitySigningSecret.length < 32) {
      throw new ManifestError([`identitySigningSecret ausente ou curto para o site ${site.id}`]);
    }
    const routes: EdgeAuthRoute[] = [];
    const ticketRoutes: EdgeAuthRoute[] = [];
    for (const route of site.routes) {
      if (route.auth === "app") routes.push({ method: route.method, path: route.path });
      else if (route.auth === "public") routes.push({ method: route.method, path: route.path });
      else if (route.auth === "session") routes.push({ method: route.method, path: route.path, requiresUser: true });
      else if (route.auth === "ticket") ticketRoutes.push({ method: route.method, path: route.path });
    }
    if (routes.length === 0 && ticketRoutes.length === 0) {
      throw new ManifestError([`site ${site.id} sem rotas válidas para o edge-auth`]);
    }
    consumers.push({
      id: `${site.id}-${environment}-bff`,
      site: site.id,
      environment,
      tokenSha256: credential.tokenSha256.toLowerCase(),
      identitySigningSecret: credential.identitySigningSecret,
      routes,
      ticketRoutes,
    });
  }
  if (consumers.length === 0) throw new ManifestError(["nenhum site para gerar o edge-auth"]);
  return { ticketTtlSeconds, ticketSigningSecret: options.ticketSigningSecret, consumers };
}
