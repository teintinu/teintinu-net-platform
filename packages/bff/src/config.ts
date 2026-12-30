import type { EnvironmentName, SiteManifest } from "../../core/src/types.ts";
import { isEnvironmentDisabled } from "../../core/src/manifest.ts";
import { validateSiteConfig } from "./runtime.ts";
import type { BffRoute, BffSiteConfig, BffTicketRoute } from "./runtime.ts";

/**
 * Deriva a Allowlist do BFF do mesmo manifesto usado pelo grafo e pelo preflight.
 * Rotas de ticket/Access pertencem ao túnel e não viram proxy do BFF.
 */
export function buildBffSiteConfig(
  site: SiteManifest,
  environment: EnvironmentName,
  options: { staticRoot?: string } = {},
): BffSiteConfig {
  if (isEnvironmentDisabled(site, environment)) {
    throw new Error(`ambiente ${environment} desativado no manifesto do site ${site.id}`);
  }
  const routes: BffRoute[] = [];
  const ticketRoutes = site.routes.filter((route) => route.auth === "ticket");
  if (ticketRoutes.length > 1) throw new Error(`site ${site.id} declara mais de uma rota de ticket`);
  for (const route of site.routes) {
    if (route.auth !== "public" && route.auth !== "session" && route.auth !== "app") continue;
    routes.push({
      id: route.id,
      method: route.method,
      path: route.path,
      service: route.service,
      auth: route.auth,
    });
  }
  const ticket: BffTicketRoute | undefined = ticketRoutes[0]
    ? { method: ticketRoutes[0].method, path: ticketRoutes[0].path }
    : undefined;
  const built: BffSiteConfig = {
    schemaVersion: 1,
    site: site.id,
    environment,
    publicOrigin: `https://${site.environments[environment].hostname}`,
    routes,
    appAuth: site.bff.appAuth === true,
    allowDevLogin: environment === "dev" && routes.some((route) => route.auth === "session"),
    allowAnonymousTicket: environment === "dev" && site.bff.allowAnonymousTicketInDev === true,
    ...(ticket ? { ticket } : {}),
    ...(options.staticRoot ? { staticRoot: options.staticRoot } : {}),
  };
  return validateSiteConfig(built);
}
