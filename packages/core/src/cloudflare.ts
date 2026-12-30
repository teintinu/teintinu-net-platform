import type { DnsRecord, FetchLike } from "./types.ts";

export interface CloudflareZone {
  id: string;
  name: string;
  status: string;
  nameServers: string[];
}

export interface CloudflareTunnel {
  id: string;
  name: string;
  status: string;
  deleted: boolean;
  connections?: unknown[];
  configSrc?: string;
}

export interface TunnelIngressRule {
  hostname?: string;
  service: string;
  path?: string;
  originRequest?: Record<string, unknown>;
}

export interface CloudflareAccessApplication {
  id: string;
  uid?: string;
  name: string;
  domain: string;
  type: string;
  policies?: unknown[];
}

export interface CloudflareDnsRecordResource {
  id: string;
  record: DnsRecord;
}

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly details: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.details = details;
  }
}

export interface CloudflareClientOptions {
  token: string;
  accountId?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

const SUPPORTED_TYPES = new Set(["A", "AAAA", "CNAME", "NS", "MX", "TXT"]);

export class CloudflareClient {
  private readonly token: string;
  private readonly accountId?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: CloudflareClientOptions) {
    this.token = options.token;
    this.accountId = options.accountId;
    this.baseUrl = (options.baseUrl ?? "https://api.cloudflare.com/client/v4").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json().catch(() => null) as { success?: boolean; result?: T; errors?: unknown; result_info?: unknown } | null;
    if (!response.ok || !body?.success) {
      const errors = body?.errors ?? body;
      throw new CloudflareApiError(`Cloudflare API ${response.status} em ${path}`, response.status, errors);
    }
    return body.result as T;
  }

  async listZones(names: string[]): Promise<CloudflareZone[]> {
    const zones: CloudflareZone[] = [];
    for (const name of [...new Set(names.map((item) => item.toLowerCase()))]) {
      const result = await this.request<Array<{ id: string; name: string; status: string; name_servers?: string[] }>>(
        `/zones?name=${encodeURIComponent(name)}&per_page=50`,
      );
      for (const zone of result) {
        if (zone.name.toLowerCase() === name) {
          zones.push({ id: zone.id, name: zone.name, status: zone.status, nameServers: zone.name_servers ?? [] });
        }
      }
    }
    return zones;
  }

  async listDnsRecordResources(zoneId: string): Promise<CloudflareDnsRecordResource[]> {
    const records: CloudflareDnsRecordResource[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const response = await this.fetchImpl(`${this.baseUrl}/zones/${zoneId}/dns_records?per_page=100&page=${page}`, {
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      });
      const body = await response.json().catch(() => null) as {
        success?: boolean;
        result?: Array<Record<string, unknown>>;
        result_info?: { total_pages?: number };
        errors?: unknown;
      } | null;
      if (!response.ok || !body?.success || !Array.isArray(body.result)) {
        throw new CloudflareApiError(`Cloudflare API ${response.status} ao listar DNS`, response.status, body?.errors ?? body);
      }
      for (const item of body.result) {
        const type = String(item.type ?? "");
        if (!SUPPORTED_TYPES.has(type)) continue;
        if (typeof item.id !== "string") continue;
        records.push({
          id: item.id,
          record: {
            name: String(item.name ?? "").toLowerCase().replace(/\.$/, ""),
            type: type as DnsRecord["type"],
            content: String(item.content ?? ""),
            ttl: Number(item.ttl ?? 1),
            proxied: Boolean(item.proxied),
            ...(type === "MX" ? { priority: Number(item.priority ?? 10) } : {}),
          },
        });
      }
      totalPages = body.result_info?.total_pages ?? 1;
      page++;
    } while (page <= totalPages && page <= 100);
    return records;
  }

  async listDnsRecords(zoneId: string): Promise<DnsRecord[]> {
    return (await this.listDnsRecordResources(zoneId)).map((item) => item.record);
  }

  private dnsPayload(record: DnsRecord): Record<string, unknown> {
    return {
      type: record.type,
      name: record.name,
      content: record.content,
      ttl: record.ttl,
      proxied: record.proxied,
      ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}),
    };
  }

  async createDnsRecord(zoneId: string, record: DnsRecord): Promise<string> {
    if (record.type === "NS") throw new CloudflareApiError("o reconciliador não cria registros NS pelo hostname", 0);
    const result = await this.request<{ id?: string }>(`/zones/${zoneId}/dns_records`, {
      method: "POST",
      body: JSON.stringify(this.dnsPayload(record)),
    });
    if (!result.id) throw new CloudflareApiError("Cloudflare não retornou o id do registro criado", 502);
    return result.id;
  }

  async deleteDnsRecord(zoneId: string, recordId: string): Promise<void> {
    await this.request<{ id?: string }>(`/zones/${zoneId}/dns_records/${encodeURIComponent(recordId)}`, { method: "DELETE" });
  }

  async listTunnels(accountId = this.accountId): Promise<CloudflareTunnel[]> {
    if (!accountId) throw new CloudflareApiError("accountId é obrigatório para listar túneis", 0);
    const result = await this.request<Array<{ id: string; name: string; status?: string; deleted?: boolean; connections?: unknown[]; config_src?: string }>>(
      `/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=50`,
    );
    return result.map((tunnel) => ({
      id: tunnel.id,
      name: tunnel.name,
      status: tunnel.status ?? "unknown",
      deleted: Boolean(tunnel.deleted),
      connections: tunnel.connections,
      configSrc: tunnel.config_src,
    }));
  }

  async createTunnel(accountId: string, name: string): Promise<CloudflareTunnel> {
    const tunnel = await this.request<{ id: string; name: string; status?: string; deleted?: boolean; config_src?: string }>(
      `/accounts/${accountId}/cfd_tunnel`,
      { method: "POST", body: JSON.stringify({ name, config_src: "cloudflare" }) },
    );
    if (!tunnel.id || tunnel.name !== name) throw new CloudflareApiError("Cloudflare não confirmou a criação do túnel", 502);
    return {
      id: tunnel.id, name: tunnel.name, status: tunnel.status ?? "inactive",
      deleted: Boolean(tunnel.deleted), configSrc: tunnel.config_src,
    };
  }

  async getTunnelToken(accountId: string, tunnelId: string): Promise<string> {
    const result = await this.request<string | { token?: string }>(
      `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`,
    );
    const token = typeof result === "string" ? result : result.token;
    if (!token) throw new CloudflareApiError("Cloudflare não retornou o token do túnel", 502);
    return token;
  }

  async getTunnelConfiguration(accountId: string, tunnelId: string): Promise<TunnelIngressRule[]> {
    const result = await this.request<{ config?: { ingress?: TunnelIngressRule[] } } | null>(
      `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`,
    );
    return Array.isArray(result?.config?.ingress) ? result.config.ingress : [];
  }

  async replaceTunnelConfiguration(accountId: string, tunnelId: string, ingress: TunnelIngressRule[]): Promise<void> {
    await this.request<unknown>(
      `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`,
      { method: "PUT", body: JSON.stringify({ config: { ingress } }) },
    );
  }

  async listAccessApps(accountId = this.accountId): Promise<unknown[]> {
    if (!accountId) throw new CloudflareApiError("accountId é obrigatório para listar Access", 0);
    return this.request<unknown[]>(`/accounts/${accountId}/access/apps?per_page=100`);
  }

  async listAccessApplications(accountId = this.accountId): Promise<CloudflareAccessApplication[]> {
    if (!accountId) throw new CloudflareApiError("accountId é obrigatório para listar Access", 0);
    const apps = await this.request<Array<Record<string, unknown>>>(`/accounts/${accountId}/access/apps?per_page=100`);
    return apps
      .filter((app) => typeof app.id === "string" || typeof app.uid === "string")
      .map((app) => ({
        id: String(app.id ?? app.uid),
        ...(typeof app.uid === "string" ? { uid: app.uid } : {}),
        name: String(app.name ?? ""),
        domain: String(app.domain ?? ""),
        type: String(app.type ?? ""),
        ...(Array.isArray(app.policies) ? { policies: app.policies } : {}),
      }));
  }

  async createAccessApplication(accountId: string, input: {
    name: string;
    domain: string;
    allowedEmail: string;
  }): Promise<CloudflareAccessApplication> {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.allowedEmail)) {
      throw new CloudflareApiError("e-mail permitido do Access inválido", 0);
    }
    const app = await this.request<{ id?: string; uid?: string; name?: string; domain?: string; type?: string }>(
      `/accounts/${accountId}/access/apps`,
      {
        method: "POST",
        body: JSON.stringify({
          name: input.name,
          domain: input.domain,
          type: "self_hosted",
          session_duration: "24h",
          policies: [{
            name: "Somente proprietário",
            decision: "allow",
            include: [{ email: { email: input.allowedEmail } }],
          }],
        }),
      },
    );
    const id = app.id ?? app.uid;
    if (!id || app.domain !== input.domain) throw new CloudflareApiError("Cloudflare não confirmou a aplicação Access", 502);
    return {
      id, ...(app.uid ? { uid: app.uid } : {}), name: app.name ?? input.name,
      domain: app.domain, type: app.type ?? "self_hosted",
    };
  }

  async deleteAccessApplication(accountId: string, appId: string): Promise<void> {
    await this.request<unknown>(`/accounts/${accountId}/access/apps/${encodeURIComponent(appId)}`, { method: "DELETE" });
  }
}
