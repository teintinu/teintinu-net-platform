import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  planTunnel,
  rollbackTunnelSnapshot,
  tunnelRouteCnames,
  tunnelPlanFingerprint,
  validateTunnelRollbackSnapshot,
  validateTunnelState,
} from "../src/index.ts";
import type { CloudflareAccessApplication, CloudflareClient, CloudflareTunnel, TunnelIngressRule } from "../src/index.ts";

const desired = {
  name: "hostinger-dev",
  routes: [
    { hostname: "gw-ecovila-dev.teintinu.com", service: "http://traefik.kube-system.svc.cluster.local" },
    { hostname: "ws.dev.garage.teintinu.com", service: "http://traefik.kube-system.svc.cluster.local" },
  ],
  access: [{ hostname: "ws.dev.garage.teintinu.com", name: "Telemetria dev", allowedEmailEnv: "PLATFORM_OWNER_EMAIL" }],
};
const accessResolved = [{ hostname: "ws.dev.garage.teintinu.com", name: "Telemetria dev", allowedEmail: "owner@example.test" }];

describe("reconciliador de túnel Cloudflare", () => {
  test("estado real do túnel de dev é válido e todo Access tem rota", async () => {
    const file = await readFile(resolve(import.meta.dir, "../../../infra/cloudflare/tunnel-state.json"), "utf8");
    const state = validateTunnelState(JSON.parse(file));
    const dev = state.tunnels.dev!;
    expect(dev.routes.map((route) => route.hostname)).toEqual([
      "gw-portal-cvv-dev.teintinu.com",
      "ws-portal-cvv-dev.teintinu.com",
    ]);
    expect(dev.access).toEqual([]);
    for (const rule of dev.access) {
      expect(dev.routes.some((route) => route.hostname === rule.hostname)).toBe(true);
    }
  });

  test("túnel ausente é criado com rotas declaradas, catch-all e Access owner-only", () => {
    const plan = planTunnel({
      environment: "dev", desired, accessResolved, tunnels: [], currentIngress: [], accessApps: [],
    });
    expect(plan.ok).toBe(true);
    expect(plan.createTunnel).toBe(true);
    expect(plan.routeChanges.map((item) => item.action)).toEqual(["add", "add"]);
    expect(plan.desiredIngress.at(-1)).toEqual({ service: "http_status:404" });
    expect(plan.accessChanges[0]).toMatchObject({ action: "create", hostname: "ws.dev.garage.teintinu.com" });
  });

  test("preserva rota de terceiro, atualiza serviço divergente e reutiliza Access existente", () => {
    const tunnels: CloudflareTunnel[] = [{ id: "tunnel-1", name: "hostinger-dev", status: "healthy", deleted: false, configSrc: "cloudflare" }];
    const ingress: TunnelIngressRule[] = [
      { hostname: "gw-ecovila-dev.teintinu.com", service: "http://traefik-old.example" },
      { hostname: "manual.example.test", service: "http://manual.example" },
      { service: "http_status:404" },
    ];
    const apps: CloudflareAccessApplication[] = [
      { id: "app-1", name: "Telemetria dev", domain: "ws.dev.garage.teintinu.com", type: "self_hosted" },
    ];
    const plan = planTunnel({ environment: "dev", desired, accessResolved, tunnels, currentIngress: ingress, accessApps: apps });
    expect(plan.ok).toBe(true);
    expect(plan.createTunnel).toBe(false);
    expect(plan.routeChanges).toEqual([
      { hostname: "gw-ecovila-dev.teintinu.com", action: "update" },
      { hostname: "ws.dev.garage.teintinu.com", action: "add" },
    ]);
    expect(plan.preservedRoutes).toEqual(["manual.example.test"]);
    expect(plan.desiredIngress.map((rule) => rule.hostname ?? rule.service)).toEqual([
      "gw-ecovila-dev.teintinu.com", "ws.dev.garage.teintinu.com", "manual.example.test", "http_status:404",
    ]);
    expect(plan.accessChanges[0]).toMatchObject({ action: "exists", id: "app-1" });
  });

  test("aplicação Access de outro tipo bloqueia o plano", () => {
    const apps: CloudflareAccessApplication[] = [
      { id: "app-1", name: "Outro tipo", domain: "ws.dev.garage.teintinu.com", type: "saas" },
    ];
    const plan = planTunnel({
      environment: "dev", desired, accessResolved, tunnels: [], currentIngress: [], accessApps: apps,
    });
    expect(plan.ok).toBe(false);
    expect(plan.accessChanges[0]?.action).toBe("conflict");
    expect(plan.failures.join(" ")).toContain("Access");
  });

  test("estado inválido e fingerprint", () => {
    expect(() => validateTunnelState({ schemaVersion: 1, tunnels: { dev: { name: "x", routes: [], access: [] } } })).toThrow();
    const one = planTunnel({ environment: "dev", desired, accessResolved, tunnels: [], currentIngress: [], accessApps: [] });
    const two = planTunnel({
      environment: "dev",
      desired: { ...desired, routes: desired.routes.map((route, index) => index === 0 ? { ...route, service: "http://other" } : route) },
      accessResolved, tunnels: [], currentIngress: [], accessApps: [],
    });
    expect(tunnelPlanFingerprint(one)).not.toBe(tunnelPlanFingerprint(two));
    const otherOwner = planTunnel({
      environment: "dev", desired, accessResolved: [{ ...accessResolved[0]!, allowedEmail: "other@example.test" }],
      tunnels: [], currentIngress: [], accessApps: [],
    });
    expect(tunnelPlanFingerprint(one)).not.toBe(tunnelPlanFingerprint(otherOwner));
  });

  test("gera CNAME proxied de cada rota para o túnel e ignora outros domínios", () => {
    const records = tunnelRouteCnames("teintinu.com", "123e4567-e89b-12d3-a456-426614174000", [
      ...desired.routes,
      { hostname: "gw.dev.outro.example", service: "http://traefik.kube-system.svc.cluster.local" },
    ]);
    expect(records.map((record) => record.name)).toEqual([
      "gw-ecovila-dev.teintinu.com", "ws.dev.garage.teintinu.com",
    ]);
    expect(records.every((record) => record.type === "CNAME" && record.proxied && record.ttl === 1)).toBe(true);
    expect(records[0]?.content).toBe("123e4567-e89b-12d3-a456-426614174000.cfargotunnel.com");
    expect(() => tunnelRouteCnames("teintinu.com", "inválido", desired.routes)).toThrow("id de túnel");
  });

  test("snapshot de rollback exige ingress e Access válidos", () => {
    const valid = {
      schemaVersion: 1, environment: "dev", tunnelName: "hostinger-dev", tunnelId: "tunnel-1",
      createdTunnel: false, previousIngress: [{ service: "http_status:404" }],
      createdAccess: [{ id: "app-1", hostname: "ws.dev.garage.teintinu.com", name: "Telemetria dev" }],
      fingerprint: "a".repeat(64), createdAt: "2026-12-30T00:00:00.000Z",
    };
    expect(validateTunnelRollbackSnapshot(valid).tunnelId).toBe("tunnel-1");
    expect(() => validateTunnelRollbackSnapshot({ ...valid, previousIngress: [{ hostname: "x" }] })).toThrow("ingress inválido");
    expect(() => validateTunnelRollbackSnapshot({ ...valid, createdAccess: [{ id: "app-1" }] })).toThrow("Access inválido");
  });

  test("rollback restaura o ingress anterior e remove apenas o Access criado", async () => {
    const current: TunnelIngressRule[] = [
      { hostname: "gw-ecovila-dev.teintinu.com", service: "http://traefik" },
      { service: "http_status:404" },
    ];
    const previous: TunnelIngressRule[] = [
      { hostname: "manual.example.test", service: "http://manual" },
      { service: "http_status:404" },
    ];
    const deleted: string[] = [];
    let replaced: TunnelIngressRule[] | undefined;
    const client = {
      async getTunnelConfiguration() { return current; },
      async replaceTunnelConfiguration(_account: string, _tunnel: string, ingress: TunnelIngressRule[]) { replaced = ingress; },
      async listAccessApplications(): Promise<CloudflareAccessApplication[]> {
        return [{ id: "app-1", domain: "ws.dev.garage.teintinu.com", name: "Telemetria dev", type: "self_hosted" }];
      },
      async deleteAccessApplication(_account: string, id: string) { deleted.push(id); },
    } as unknown as CloudflareClient;
    const snapshot = {
      schemaVersion: 1 as const, environment: "dev" as const, tunnelName: "hostinger-dev", tunnelId: "tunnel-1",
      createdTunnel: false, previousIngress: previous,
      createdAccess: [{ id: "app-1", hostname: "ws.dev.garage.teintinu.com", name: "Telemetria dev" }],
      fingerprint: "a".repeat(64), createdAt: "2026-12-30T00:00:00.000Z",
    };
    const result = await rollbackTunnelSnapshot(client, "acc-1", snapshot);
    expect(result).toEqual({ ingressRestored: true, removedAccess: ["ws.dev.garage.teintinu.com"] });
    expect(replaced).toEqual(previous);
    expect(deleted).toEqual(["app-1"]);
  });
});
