import type { FetchLike } from "./types.ts";

export type HostingerNodeVersion = 18 | 20 | 22 | 24;
export type HostingerBuildState = "pending" | "running" | "completed" | "failed";
export type HostingerAppType =
  | "create-react-app" | "gatsby" | "vite" | "angular" | "react" | "vue" | "parcel"
  | "next" | "nuxt" | "nest" | "express" | "fastify" | "astro" | "svelte"
  | "svelte-kit" | "hono" | "react-router" | "nitro" | "other";

/** Configuração de build do site no Hostinger; não contém credenciais. */
export interface HostingerBuildConfig {
  nodeVersion: HostingerNodeVersion;
  appType?: HostingerAppType | null;
  rootDirectory?: string | null;
  outputDirectory?: string | null;
  buildScript?: string | null;
  entryFile?: string | null;
  packageManager?: "npm" | "yarn" | "pnpm" | "bun" | null;
  runtime?: "node" | "bun" | null;
}

export interface HostingerBuild extends HostingerBuildConfig {
  uuid: string;
  state: HostingerBuildState;
  createdAt?: string;
  updatedAt?: string;
}

export interface HostingerUploadUrl {
  url: string;
  authKey: string;
  restAuthKey: string;
}

export class HostingerApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "HostingerApiError";
    this.status = status;
  }
}

export class HostingerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostingerConfigError";
  }
}

const NODE_VERSIONS = new Set([18, 20, 22, 24]);
const APP_TYPES = new Set<HostingerAppType>([
  "create-react-app", "gatsby", "vite", "angular", "react", "vue", "parcel",
  "next", "nuxt", "nest", "express", "fastify", "astro", "svelte",
  "svelte-kit", "hono", "react-router", "nitro", "other",
]);

export function validateBuildConfig(value: unknown): HostingerBuildConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HostingerConfigError("configuração de build precisa ser um objeto JSON");
  }
  const input = value as Record<string, unknown>;
  if (!NODE_VERSIONS.has(Number(input.nodeVersion))) {
    throw new HostingerConfigError("nodeVersion deve ser 18, 20, 22 ou 24");
  }
  if (input.appType !== undefined && input.appType !== null && !APP_TYPES.has(input.appType as HostingerAppType)) {
    throw new HostingerConfigError("appType do Hostinger inválido");
  }
  const optionalString = (key: string, max: number): string | null => {
    const item = input[key];
    if (item === undefined || item === null || item === "") return null;
    if (typeof item !== "string" || item.length > max || /[\r\n]/.test(item)) {
      throw new HostingerConfigError(`${key} inválido`);
    }
    return item;
  };
  const packageManager = optionalString("packageManager", 20);
  if (packageManager !== null && !["npm", "yarn", "pnpm", "bun"].includes(packageManager)) {
    throw new HostingerConfigError("packageManager inválido");
  }
  const runtime = optionalString("runtime", 20);
  if (runtime !== null && !["node", "bun"].includes(runtime)) {
    throw new HostingerConfigError("runtime inválido");
  }
  const config: HostingerBuildConfig = {
    nodeVersion: Number(input.nodeVersion) as HostingerNodeVersion,
    appType: input.appType === undefined ? null : input.appType as HostingerAppType | null,
    rootDirectory: optionalString("rootDirectory", 200),
    outputDirectory: optionalString("outputDirectory", 200),
    buildScript: optionalString("buildScript", 64),
    entryFile: optionalString("entryFile", 200),
    packageManager: packageManager as HostingerBuildConfig["packageManager"],
    runtime: runtime as HostingerBuildConfig["runtime"],
  };
  if (config.buildScript === null && config.outputDirectory !== null) {
    throw new HostingerConfigError("outputDirectory exige buildScript");
  }
  return config;
}

export interface HostingerClientOptions {
  token: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Cliente mínimo e tipado da API pública do Hostinger. O token só é enviado
 * para a API; URLs assinadas de upload e credenciais TUS nunca entram em erros.
 */
export class HostingerClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: HostingerClientOptions) {
    if (!options.token) throw new HostingerConfigError("token do Hostinger ausente");
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://developers.hostinger.com").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(init.headers ?? {}),
      },
    });
    const body = await response.json().catch(() => null) as { data?: T } | T | null;
    if (!response.ok) throw new HostingerApiError(`Hostinger API ${response.status} em ${path}`, response.status);
    if (body && typeof body === "object" && "data" in body) return (body as { data: T }).data;
    return body as T;
  }

  async createUploadUrl(username: string, domain: string): Promise<HostingerUploadUrl> {
    if (!username || !/^[a-zA-Z0-9._-]+$/.test(domain)) throw new HostingerConfigError("username ou domínio do Hostinger inválido");
    const result = await this.api<{ url: string; auth_key: string; rest_auth_key: string }>(
      "/api/hosting/v1/files/upload-urls",
      { method: "POST", body: JSON.stringify({ username, domain }) },
    );
    if (!result.url || !result.auth_key || !result.rest_auth_key) {
      throw new HostingerApiError("Hostinger não retornou credenciais de upload completas", 502);
    }
    return { url: result.url, authKey: result.auth_key, restAuthKey: result.rest_auth_key };
  }

  /**
   * Cria e envia o arquivo via TUS 1.0.0. O arquivo fica dentro de public_html,
   * no caminho relativo informado; o build é iniciado separadamente.
   */
  async uploadArchive(
    upload: HostingerUploadUrl,
    relativePath: string,
    bytes: Uint8Array,
    chunkSize = 8 * 1024 * 1024,
  ): Promise<{ uploadedBytes: number; relativePath: string }> {
    if (!relativePath || relativePath.startsWith("/") || relativePath.includes("..")) {
      throw new HostingerConfigError("caminho de upload relativo inválido");
    }
    if (bytes.length === 0) throw new HostingerConfigError("arquivo de upload vazio");
    const encodedPath = relativePath.split("/").map((part) => encodeURIComponent(part)).join("/");
    const endpoint = `${upload.url.replace(/\/$/, "")}/${encodedPath}?override=true`;
    const common = {
      "X-Auth": upload.authKey,
      "X-Auth-Rest": upload.restAuthKey,
      "Tus-Resumable": "1.0.0",
    };
    const created = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        ...common,
        "Upload-Length": String(bytes.length),
        "Upload-Offset": "0",
        "Content-Type": "application/offset+octet-stream",
      },
    });
    if (created.status !== 201) {
      throw new HostingerApiError(`Hostinger recusou a criação do upload (${created.status})`, created.status);
    }
    let offset = 0;
    const size = Math.max(1, Math.min(chunkSize, 32 * 1024 * 1024));
    while (offset < bytes.length) {
      const end = Math.min(bytes.length, offset + size);
      const chunk = bytes.subarray(offset, end);
      const response = await this.fetchImpl(endpoint, {
        method: "PATCH",
        headers: {
          ...common,
          "Upload-Offset": String(offset),
          "Content-Type": "application/offset+octet-stream",
        },
        body: chunk as unknown as BodyInit,
      });
      if (!response.ok) {
        throw new HostingerApiError(`Hostinger recusou o envio do arquivo (${response.status})`, response.status);
      }
      const reported = Number(response.headers.get("upload-offset"));
      if (!Number.isInteger(reported) || reported <= offset || reported > bytes.length) {
        throw new HostingerApiError("Hostinger não confirmou o offset do upload", 502);
      }
      offset = reported;
    }
    return { uploadedBytes: offset, relativePath };
  }

  async startBuild(
    username: string,
    domain: string,
    config: HostingerBuildConfig,
    archivePath: string,
    message: string,
  ): Promise<HostingerBuild> {
    if (message.length < 1 || message.length > 500) throw new HostingerConfigError("mensagem do build precisa ter 1–500 caracteres");
    const sourceOptions: Record<string, unknown> = { archive_path: archivePath, message };
    const resource = await this.api<Record<string, unknown>>(
      `/api/hosting/v1/accounts/${encodeURIComponent(username)}/websites/${encodeURIComponent(domain)}/nodejs/builds`,
      {
        method: "POST",
        body: JSON.stringify({
          node_version: config.nodeVersion,
          app_type: config.appType ?? null,
          root_directory: config.rootDirectory ?? null,
          output_directory: config.outputDirectory ?? null,
          build_script: config.buildScript ?? null,
          entry_file: config.entryFile ?? null,
          package_manager: config.packageManager ?? null,
          runtime: config.runtime ?? null,
          source_type: "archive",
          source_options: sourceOptions,
        }),
      },
    );
    if (typeof resource.uuid !== "string" || typeof resource.state !== "string") {
      throw new HostingerApiError("Hostinger não retornou o build iniciado", 502);
    }
    return { ...config, uuid: resource.uuid, state: resource.state as HostingerBuildState };
  }

  async getBuild(username: string, domain: string, uuid: string): Promise<HostingerBuild> {
    const resource = await this.api<Record<string, unknown>>(
      `/api/hosting/v1/accounts/${encodeURIComponent(username)}/websites/${encodeURIComponent(domain)}/nodejs/builds/${encodeURIComponent(uuid)}`,
    );
    return {
      uuid: String(resource.uuid ?? uuid),
      state: String(resource.state ?? "pending") as HostingerBuildState,
      nodeVersion: Number(resource.options && (resource.options as Record<string, unknown>).node_version) as HostingerNodeVersion,
    } as HostingerBuild;
  }

  async getBuildLogs(username: string, domain: string, uuid: string): Promise<string> {
    const result = await this.api<{ logs?: string | null; lines?: number }>(
      `/api/hosting/v1/accounts/${encodeURIComponent(username)}/websites/${encodeURIComponent(domain)}/nodejs/builds/${encodeURIComponent(uuid)}/logs`,
    );
    return (result.logs ?? "").slice(-20_000);
  }

  /**
   * Lista somente os nomes das variáveis de ambiente Node/Bun configuradas no
   * site. A API mascara os valores; o deploy usa isso para falhar antes do build
   * se um nome obrigatório do BFF estiver ausente.
   */
  async listEnvironmentVariableNames(username: string, domain: string): Promise<string[]> {
    const result = await this.api<Array<{ key?: unknown }> | { env_vars?: Array<{ key?: unknown }> }>(
      `/api/hosting/v1/accounts/${encodeURIComponent(username)}/websites/${encodeURIComponent(domain)}/nodejs/builds/settings/env`,
    );
    const rows = Array.isArray(result)
      ? result
      : result && typeof result === "object" && Array.isArray(result.env_vars) ? result.env_vars : null;
    if (!rows) throw new HostingerApiError("Hostinger não retornou a lista de variáveis de ambiente", 502);
    return [...new Set(rows.map((row) => row.key).filter((key): key is string => typeof key === "string" && key.length > 0))].sort();
  }

  /** Aguarda o build terminar; tempo esgotado não significa sucesso. */
  async waitForBuild(
    username: string,
    domain: string,
    uuid: string,
    options: { timeoutMs?: number; pollMs?: number } = {},
  ): Promise<{ ok: boolean; build: HostingerBuild; logs?: string }> {
    const timeoutMs = options.timeoutMs ?? 30 * 60_000;
    const pollMs = options.pollMs ?? 8_000;
    const deadline = Date.now() + timeoutMs;
    let current: HostingerBuild = { uuid, state: "pending", nodeVersion: 22 };
    while (Date.now() <= deadline) {
      current = await this.getBuild(username, domain, uuid);
      if (current.state === "completed") return { ok: true, build: current };
      if (current.state === "failed") {
        const logs = await this.getBuildLogs(username, domain, uuid).catch(() => "");
        return { ok: false, build: current, ...(logs ? { logs } : {}) };
      }
      await this.sleep(pollMs);
    }
    return { ok: false, build: current, logs: "tempo esgotado aguardando o build; estado ainda não é sucesso" };
  }
}
