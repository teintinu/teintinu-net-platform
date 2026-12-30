import { describe, expect, test } from "bun:test";
import { CloudflareClient } from "../src/cloudflare.ts";

describe("cliente Cloudflare somente leitura", () => {
  test("filtra zona exata e converte DNS records", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.includes("/zones?name=teintinu.com")) {
        return Response.json({ success: true, result: [
          { id: "zone-1", name: "teintinu.com", status: "active", name_servers: ["a.ns.cloudflare.com"] },
          { id: "other", name: "other.com", status: "active" },
        ] });
      }
      if (url.includes("/dns_records")) {
        return Response.json({ success: true, result: [
          { id: "rec-a", name: "portal-cvv.teintinu.com", type: "A", content: "187.124.248.88", ttl: 300, proxied: false },
          { id: "rec-caa", name: "teintinu.com", type: "CAA", content: "0 issue letsencrypt.org", ttl: 300, proxied: false },
          { id: "rec-mx", name: "teintinu.com", type: "MX", content: "mx.example.com", ttl: 300, proxied: false, priority: 10 },
        ], result_info: { total_pages: 1 } });
      }
      return Response.json({ success: false, errors: [{ message: "rota inesperada" }] }, { status: 404 });
    }) as typeof fetch;
    const client = new CloudflareClient({ token: "test-only", fetchImpl: fakeFetch });
    expect(await client.listZones(["teintinu.com"])).toEqual([
      { id: "zone-1", name: "teintinu.com", status: "active", nameServers: ["a.ns.cloudflare.com"] },
    ]);
    const records = await client.listDnsRecords("zone-1");
    expect(records).toHaveLength(2);
    expect(records[0]?.name).toBe("portal-cvv.teintinu.com");
    expect(records[1]?.priority).toBe(10);
    expect(seen.every((url) => url.startsWith("https://api.cloudflare.com/client/v4/"))).toBe(true);
  });

  test("erro da API vira CloudflareApiError sem imprimir token", async () => {
    const fakeFetch = (async () => Response.json({ success: false, errors: [{ message: "não autorizado" }] }, { status: 403 })) as unknown as typeof fetch;
    const client = new CloudflareClient({ token: "secret-read-token", fetchImpl: fakeFetch });
    await expect(client.listZones(["teintinu.com"])).rejects.toThrow("Cloudflare API 403");
    await expect(client.listZones(["teintinu.com"])).rejects.not.toThrow("secret-read-token");
  });
});

describe("cliente Cloudflare de túnel e Access", () => {
  test("cria túnel remoto, configura ingress e cria Access owner-only", async () => {
    const requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      requests.push({ url, method: init.method ?? "GET", body });
      if (url.endsWith("/accounts/acc-1/cfd_tunnel") && init.method === "POST") {
        return Response.json({ success: true, result: { id: "tunnel-1", name: "hostinger-dev", status: "inactive", config_src: "cloudflare" } });
      }
      if (url.endsWith("/cfd_tunnel/tunnel-1/configurations") && init.method === "PUT") {
        return Response.json({ success: true, result: { config: { ingress: body?.config } } });
      }
      if (url.endsWith("/accounts/acc-1/access/apps") && init.method === "POST") {
        return Response.json({ success: true, result: {
          id: "app-1", name: body?.name, domain: body?.domain, type: "self_hosted",
        } });
      }
      if (url.endsWith("/accounts/acc-1/access/apps/app-1") && init.method === "DELETE") {
        return Response.json({ success: true, result: { id: "app-1" } });
      }
      return Response.json({ success: false, errors: [{ message: "rota inesperada" }] }, { status: 404 });
    }) as typeof fetch;
    const client = new CloudflareClient({ token: "test-only", fetchImpl: fakeFetch });
    const tunnel = await client.createTunnel("acc-1", "hostinger-dev");
    expect(tunnel.id).toBe("tunnel-1");
    const ingress = [
      { hostname: "gw.dev.ecovila.teintinu.com", service: "http://traefik.kube-system.svc.cluster.local" },
      { service: "http_status:404" },
    ];
    await client.replaceTunnelConfiguration("acc-1", tunnel.id, ingress);
    const app = await client.createAccessApplication("acc-1", {
      name: "Telemetria dev", domain: "ws.dev.garage.teintinu.com", allowedEmail: "owner@example.test",
    });
    expect(app.id).toBe("app-1");
    await client.deleteAccessApplication("acc-1", app.id);
    const create = requests.find((item) => item.url.endsWith("/cfd_tunnel"));
    expect(create?.body?.config_src).toBe("cloudflare");
    const put = requests.find((item) => item.method === "PUT");
    expect((put?.body?.config as { ingress: unknown[] }).ingress).toEqual(ingress);
    const access = requests.find((item) => item.url.endsWith("/access/apps"));
    expect(requests.some((item) => item.method === "DELETE" && item.url.endsWith("/access/apps/app-1"))).toBe(true);
    const policies = access?.body?.policies as Array<{ decision: string; include: unknown[] }>;
    expect(policies[0]?.decision).toBe("allow");
    expect(JSON.stringify(policies[0]?.include)).toContain("owner@example.test");
  });
});
