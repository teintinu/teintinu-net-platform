import type { SiteManifest } from "./types.ts";

export interface ServiceConsumer {
  siteId: string;
  serviceId: string;
  pages: string[];
  routes: string[];
}

export interface ServiceNode {
  key: string;
  owner: string;
  id: string;
  contract: string;
  consumers: ServiceConsumer[];
  shared: boolean;
}

export interface SiteGraph {
  siteId: string;
  pages: Array<{ id: string; services: string[] }>;
  serviceKeys: string[];
  routeCount: number;
}

export interface PlatformGraph {
  sites: SiteGraph[];
  services: ServiceNode[];
  sharedServices: ServiceNode[];
  routeCount: number;
  pageCount: number;
}

export function serviceKey(service: { owner: string; id: string }): string {
  return `${service.owner}/${service.id}`;
}

export function buildGraph(sites: SiteManifest[]): PlatformGraph {
  const nodes = new Map<string, ServiceNode>();
  const siteGraphs: SiteGraph[] = [];
  let routeCount = 0;
  let pageCount = 0;

  for (const site of sites) {
    const localKeys = new Map(site.services.map((service) => [service.id, serviceKey(service)]));
    const siteServiceKeys: string[] = [];
    for (const service of site.services) {
      const key = serviceKey(service);
      siteServiceKeys.push(key);
      let node = nodes.get(key);
      if (!node) {
        node = { key, owner: service.owner, id: service.id, contract: service.contract, consumers: [], shared: false };
        nodes.set(key, node);
      }
      const pages = site.pages.filter((page) => page.services.includes(service.id)).map((page) => page.id);
      const routes = site.routes
        .filter((route) => route.service === service.id)
        .map((route) => `${route.method} ${route.path}`);
      node.consumers.push({ siteId: site.id, serviceId: service.id, pages, routes });
    }
    siteGraphs.push({
      siteId: site.id,
      pages: site.pages.map((page) => ({ id: page.id, services: page.services.map((id) => localKeys.get(id) ?? id) })),
      serviceKeys: siteServiceKeys,
      routeCount: site.routes.length,
    });
    routeCount += site.routes.length;
    pageCount += site.pages.length;
  }

  const services = [...nodes.values()].sort((a, b) => a.key.localeCompare(b.key));
  for (const service of services) service.shared = service.consumers.length > 1;
  return {
    sites: siteGraphs,
    services,
    sharedServices: services.filter((service) => service.shared),
    routeCount,
    pageCount,
  };
}

export function impactedSites(graph: PlatformGraph, serviceKeyOrId: string): string[] {
  const sites = new Set<string>();
  for (const service of graph.services) {
    if (service.key === serviceKeyOrId || service.id === serviceKeyOrId) {
      for (const consumer of service.consumers) sites.add(consumer.siteId);
    }
  }
  return [...sites].sort();
}
