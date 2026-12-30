import { resolve, sep } from "node:path";
import { signIdentityAssertion, verifyIdentityAssertion } from "./assertion.ts";
import type { BffEnvironment } from "./assertion.ts";
import { OidcProvider } from "./oidc.ts";
import type { OidcClaims, OidcConfig, OidcTransaction } from "./oidc.ts";

export type BffAuthMode = "public" | "session" | "app";
export type BffMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface BffRoute {
  id: string;
  method: BffMethod;
  path: string;
  service: string;
  auth: BffAuthMode;
}

export interface BffTicketRoute {
  method: BffMethod;
  path: string;
}

/** Configuração não secreta gerada a partir do manifesto do site. */
export interface BffSiteConfig {
  schemaVersion: 1;
  site: string;
  environment: BffEnvironment;
  publicOrigin: string;
  routes: BffRoute[];
  allowDevLogin?: boolean;
  /** Em dev, permite ticket de WS sem sessão BFF quando o app autentica no protocolo. */
  allowAnonymousTicket?: boolean;
  /** Rota de WebSocket/ticket emitida pelo edge-auth para esta sessão. */
  ticket?: BffTicketRoute;
  /** O app autentica no backend: o BFF encaminha cookies, Authorization e WebSocket. */
  appAuth?: boolean;
  /** Caminho relativo ao diretório de execução do BFF. */
  staticRoot?: string;
}

export interface BffRuntimeOptions {
  config: BffSiteConfig;
  backendBaseUrl: string;
  gatewayToken: string;
  sessionSecret: string;
  edgeIdentitySecret: string;
  devLoginToken?: string;
  staticRoot?: string;
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  maxBodyBytes?: number;
  sessionTtlSeconds?: number;
  cookieName?: string;
  oidc?: OidcConfig;
  /** Barreira adicional de dev (Basic Auth), independente do provedor OIDC. */
  basicAuth?: { user: string; password: string };
  ticketIssuer?: (input: {
    consumerId: string;
    user: { sub: string; roles: string[] };
    route: BffTicketRoute;
  }) => Promise<{ ticket: string; expiresAt?: string }>;
}

export class BffConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BffConfigError";
  }
}

const METHODS = new Set<BffMethod>(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const FORBIDDEN_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "host", "content-length", "cookie", "authorization",
]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function equalConstantTime(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a[index]! ^ b[index]!;
  return diff === 0;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffConfigError("publicOrigin precisa ser uma URL absoluta");
  }
  if (url.username || url.password || url.search || url.hash) throw new BffConfigError("publicOrigin não pode conter credenciais, query ou fragmento");
  return url.origin;
}

export function validateSiteConfig(value: unknown): BffSiteConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BffConfigError("configuração do BFF precisa ser um objeto");
  const config = value as Partial<BffSiteConfig>;
  if (config.schemaVersion !== 1) throw new BffConfigError("schemaVersion do BFF deve ser 1");
  if (typeof config.site !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(config.site)) throw new BffConfigError("site inválido");
  if (config.environment !== "dev" && config.environment !== "production") throw new BffConfigError("environment deve ser dev ou production");
  const publicOrigin = normalizeOrigin(String(config.publicOrigin ?? ""));
  if (config.environment === "production" && !publicOrigin.startsWith("https://")) {
    throw new BffConfigError("produção exige publicOrigin HTTPS");
  }
  if (!Array.isArray(config.routes) || config.routes.length === 0) throw new BffConfigError("routes do BFF é obrigatório");
  const ids = new Set<string>();
  const routes: BffRoute[] = [];
  for (const raw of config.routes) {
    if (typeof raw !== "object" || raw === null) throw new BffConfigError("rota do BFF inválida");
    const route = raw as Partial<BffRoute>;
    if (typeof route.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(route.id) || ids.has(route.id)) {
      throw new BffConfigError(`id de rota inválido ou duplicado: ${String(route.id)}`);
    }
    ids.add(route.id);
    if (!METHODS.has(route.method as BffMethod)) throw new BffConfigError(`método inválido na rota ${route.id}`);
    if (typeof route.path !== "string" || !route.path.startsWith("/") || route.path.startsWith("/__") ||
      route.path === "/*" || route.path === "/api/*" || /\s/.test(route.path)) {
      throw new BffConfigError(`caminho inválido na rota ${route.id}`);
    }
    if (route.auth !== "public" && route.auth !== "session" && route.auth !== "app") throw new BffConfigError(`auth não suportada no BFF: ${route.id}`);
    if (typeof route.service !== "string" || route.service.length === 0) throw new BffConfigError(`serviço ausente na rota ${route.id}`);
    routes.push(route as BffRoute);
  }
  if (config.appAuth !== undefined && typeof config.appAuth !== "boolean") throw new BffConfigError("appAuth precisa ser booleano");
  if (routes.some((route) => route.auth === "app") && config.appAuth !== true) {
    throw new BffConfigError("rotas auth app exigem appAuth");
  }
  if (config.appAuth === true && routes.some((route) => route.auth !== "app")) {
    throw new BffConfigError("appAuth exige que todas as rotas sejam auth app");
  }
  if (config.allowDevLogin === true && config.environment !== "dev") throw new BffConfigError("login de desenvolvimento só existe em dev");
  if (config.allowAnonymousTicket === true && config.environment !== "dev") {
    throw new BffConfigError("ticket anônimo só existe em dev");
  }
  if (config.staticRoot !== undefined &&
    (typeof config.staticRoot !== "string" || config.staticRoot.length === 0 || config.staticRoot.startsWith("/") ||
      config.staticRoot.includes("..") || config.staticRoot.includes("\\"))) {
    throw new BffConfigError("staticRoot precisa ser um caminho relativo");
  }
  if (config.ticket !== undefined) {
    if (typeof config.ticket !== "object" || config.ticket === null || Array.isArray(config.ticket)) {
      throw new BffConfigError("ticket do BFF inválido");
    }
    if (!METHODS.has(config.ticket.method as BffMethod)) throw new BffConfigError("método inválido na rota de ticket");
    if (typeof config.ticket.path !== "string" || !config.ticket.path.startsWith("/") ||
      config.ticket.path === "/*" || config.ticket.path === "/api/*" || /\s/.test(config.ticket.path)) {
      throw new BffConfigError("caminho inválido na rota de ticket");
    }
  }
  return {
    schemaVersion: 1, site: config.site, environment: config.environment, publicOrigin, routes,
    ...(config.appAuth === true ? { appAuth: true } : {}),
    allowDevLogin: config.allowDevLogin === true,
    allowAnonymousTicket: config.allowAnonymousTicket === true,
    ...(config.ticket ? { ticket: { method: config.ticket.method, path: config.ticket.path } } : {}),
    ...(config.staticRoot ? { staticRoot: config.staticRoot } : {}),
  };
}

function pathMatches(pattern: string, pathname: string): boolean {
  if (pattern.endsWith("/*")) return pathname.startsWith(pattern.slice(0, -1));
  const patternParts = pattern.split("/");
  const pathParts = pathname.split("/");
  if (patternParts.length !== pathParts.length) return false;
  return patternParts.every((part, index) => part.startsWith(":") ? (pathParts[index]?.length ?? 0) > 0 : part === pathParts[index]);
}

function cleanValue(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:@/-]{1,200}$/.test(value) && value.length <= max ? value : undefined;
}

function cleanRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((role): role is string => typeof role === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(role)).slice(0, 20);
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

async function hmac(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
}

async function verifyHmac(data: string, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  try {
    return await crypto.subtle.verify("HMAC", key, fromBase64url(signature), encoder.encode(data));
  } catch {
    return false;
  }
}

function parseCookies(request: Request): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (!cookies.has(name)) cookies.set(name, part.slice(index + 1).trim());
  }
  return cookies;
}

function contentType(pathname: string): string {
  const extension = pathname.slice(pathname.lastIndexOf(".")).toLowerCase();
  const map: Record<string, string> = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json",
  };
  return map[extension] ?? "application/octet-stream";
}

function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*\s*[=:]\s*)[^\s"']+/gi, "$1[REDACTED]");
}

function safeReturnTo(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.length > 500 || /[\r\n]/.test(value)) return "/";
  return value;
}

/**
 * Runtime de BFF sem estado: Allowlist explícita do manifesto, sessão HMAC,
 * CSRF em mutações autenticadas, proxy com token de serviço/asserção e SPA.
 */
export function createBffRuntime(options: BffRuntimeOptions): {
  handle(request: Request): Promise<Response>;
  handleWebSocket(request: Request, server: { upgrade(request: Request, options?: { data?: unknown }): boolean }): Promise<Response | undefined>;
  websocket: {
    open(ws: any): void;
    message(ws: any, message: unknown): void;
    close(ws: any): void;
  };
} {
  const config = validateSiteConfig(options.config);
  if (options.sessionSecret.length < 32) throw new BffConfigError("BFF_SESSION_SECRET precisa de pelo menos 32 caracteres");
  if (options.gatewayToken.length < 16) throw new BffConfigError("BFF_GATEWAY_TOKEN ausente ou curto demais");
  if (options.edgeIdentitySecret.length < 32) throw new BffConfigError("EDGE_IDENTITY_SECRET precisa de pelo menos 32 caracteres");
  const backend = new URL(options.backendBaseUrl);
  if (backend.username || backend.password) throw new BffConfigError("backendBaseUrl não pode conter credenciais");
  if (backend.pathname !== "/" || backend.search || backend.hash) throw new BffConfigError("backendBaseUrl deve ser somente a origem, sem caminho/query/fragmento");
  if (config.environment === "production" && !backend.href.startsWith("https://")) throw new BffConfigError("backend de produção exige HTTPS");
  if (config.environment === "dev" && backend.protocol !== "https:" && backend.protocol !== "http:") throw new BffConfigError("backend de dev exige HTTP(S)");
  if (config.allowDevLogin && (!options.devLoginToken || options.devLoginToken.length < 16)) {
    throw new BffConfigError("login de dev exige BFF_DEV_LOGIN_TOKEN com pelo menos 16 caracteres");
  }
  if (options.basicAuth) {
    if (config.environment !== "dev") throw new BffConfigError("Basic Auth só é suportado em dev");
    if (!options.basicAuth.user || options.basicAuth.user.includes(":")) throw new BffConfigError("BFF_BASIC_AUTH_USER inválido");
    if (options.basicAuth.password.length < 16) throw new BffConfigError("BFF_BASIC_AUTH_PASSWORD precisa de pelo menos 16 caracteres");
  }
  const expectedBasicAuthorization = options.basicAuth
    ? `Basic ${btoa(`${options.basicAuth.user}:${options.basicAuth.password}`)}`
    : undefined;
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const ttl = options.sessionTtlSeconds ?? 8 * 3600;
  const cookieName = options.cookieName ?? (config.environment === "production" ? "__Host-bff_session" : "bff_session");
  const oidc = options.oidc ? new OidcProvider(options.oidc, fetchImpl) : undefined;
  if (config.environment === "production" && config.routes.some((route) => route.auth === "session") && !oidc) {
    throw new BffConfigError("produção com rotas de sessão exige OIDC configurado");
  }
  if (options.oidc && new URL(options.oidc.redirectUri).origin !== config.publicOrigin) {
    throw new BffConfigError("OIDC_REDIRECT_URI precisa ter a mesma origem pública do BFF");
  }
  const staticRoot = (options.staticRoot ?? config.staticRoot) ? resolve(options.staticRoot ?? config.staticRoot!) : undefined;

  async function issueSession(user: { sub: string; roles: string[] }): Promise<string> {
    const nowSeconds = Math.floor(now() / 1000);
    const payload = {
      v: 1, sub: user.sub, roles: cleanRoles(user.roles), site: config.site, environment: config.environment,
      iat: nowSeconds, exp: nowSeconds + ttl, nonce: crypto.randomUUID(),
    };
    const body = base64url(encoder.encode(JSON.stringify(payload)));
    return `${body}.${await hmac(body, options.sessionSecret)}`;
  }

  async function readSession(request: Request): Promise<{ sub: string; roles: string[] } | null> {
    const token = parseCookies(request).get(cookieName);
    if (!token) return null;
    const [body, signature] = token.split(".");
    if (!body || !signature || !(await verifyHmac(body, signature, options.sessionSecret))) return null;
    try {
      const payload = JSON.parse(decoder.decode(fromBase64url(body))) as Record<string, unknown>;
      if (payload.v !== 1 || payload.site !== config.site || payload.environment !== config.environment ||
        !cleanValue(payload.sub) || !Number.isFinite(payload.exp) ||
        (payload.exp as number) <= Math.floor(now() / 1000)) return null;
      return { sub: payload.sub as string, roles: cleanRoles(payload.roles) };
    } catch {
      return null;
    }
  }

  function sessionCookie(token: string, clear = false): string {
    const parts = [
      `${cookieName}=${clear ? "" : token}`, "Path=/", "HttpOnly", "SameSite=Lax",
      `Max-Age=${clear ? 0 : ttl}`,
    ];
    if (config.publicOrigin.startsWith("https://")) parts.push("Secure");
    return parts.join("; ");
  }

  const oidcCookieName = config.environment === "production" ? "__Host-bff_oidc" : "bff_oidc";

  async function oidcCookie(transaction: OidcTransaction | null, maxAge = 600): Promise<string> {
    const parts = [`${oidcCookieName}=`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${transaction ? maxAge : 0}`];
    if (transaction) {
      const payload = { v: 1, site: config.site, environment: config.environment, ...transaction };
      const body = base64url(encoder.encode(JSON.stringify(payload)));
      parts[0] = `${oidcCookieName}=${body}.${await hmac(body, options.sessionSecret)}`;
    }
    if (config.publicOrigin.startsWith("https://")) parts.push("Secure");
    return parts.join("; ");
  }

  async function readOidcTransaction(request: Request): Promise<OidcTransaction | null> {
    const token = parseCookies(request).get(oidcCookieName);
    if (!token) return null;
    const [body, signature] = token.split(".");
    if (!body || !signature || !(await verifyHmac(body, signature, options.sessionSecret))) return null;
    try {
      const payload = JSON.parse(decoder.decode(fromBase64url(body))) as Record<string, unknown>;
      if (payload.v !== 1 || payload.site !== config.site || payload.environment !== config.environment ||
        typeof payload.state !== "string" || typeof payload.nonce !== "string" ||
        typeof payload.codeVerifier !== "string" || typeof payload.returnTo !== "string" ||
        !Number.isFinite(payload.expiresAt) || (payload.expiresAt as number) <= Math.floor(now() / 1000)) return null;
      return {
        state: payload.state, nonce: payload.nonce, codeVerifier: payload.codeVerifier,
        returnTo: safeReturnTo(payload.returnTo), expiresAt: payload.expiresAt as number,
      };
    } catch {
      return null;
    }
  }

  function originAllowed(request: Request): boolean {
    return request.headers.get("origin") === config.publicOrigin;
  }

  async function staticResponse(request: Request, pathname: string): Promise<Response | null> {
    if (!staticRoot || (request.method !== "GET" && request.method !== "HEAD")) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return json(400, { error: "caminho inválido" });
    }
    if (decoded.includes("\0")) return json(400, { error: "caminho inválido" });
    const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const candidate = resolve(staticRoot, relative);
    if (candidate !== staticRoot && !candidate.startsWith(`${staticRoot}${sep}`)) return json(403, { error: "caminho não permitido" });
    let file = Bun.file(candidate);
    let target = candidate;
    if (!(await file.exists())) {
      if (decoded.startsWith("/assets/") || /\.[A-Za-z0-9]+$/.test(decoded)) return new Response("not found", { status: 404 });
      target = resolve(staticRoot, "index.html");
      file = Bun.file(target);
      if (!(await file.exists())) return new Response("not found", { status: 404 });
    }
    const headers = new Headers({
      "content-type": contentType(target),
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "cache-control": target.endsWith("index.html") ? "no-cache" : "public, max-age=31536000, immutable",
    });
    return new Response(request.method === "HEAD" ? null : file, { status: 200, headers });
  }

  async function proxy(request: Request, url: URL, route: BffRoute, user: { sub: string; roles: string[] } | null): Promise<Response> {
    const method = request.method.toUpperCase();
    const appAuth = route.auth === "app";
    if (route.auth === "session") {
      if (!user) return json(401, { error: "sessão ausente ou expirada" });
      if (!["GET", "HEAD"].includes(method) && !originAllowed(request)) {
        return json(403, { error: "origem não permitida para mutação autenticada" });
      }
    }
    const bodyLimit = appAuth ? Math.max(maxBodyBytes, 32 * 1024 * 1024) : maxBodyBytes;
    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > bodyLimit) return json(413, { error: "corpo acima do limite" });
    let body: ArrayBuffer | undefined;
    if (!["GET", "HEAD"].includes(method)) {
      body = await request.arrayBuffer();
      if (body.byteLength > bodyLimit) return json(413, { error: "corpo acima do limite" });
    }
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      const lower = name.toLowerCase();
      if (appAuth && (lower === "cookie" || lower === "authorization")) {
        headers.set(name, value);
        continue;
      }
      if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith("x-bff-") || lower.startsWith("x-edge-") || lower === "x-forwarded-for") continue;
      if (lower === "x-service-token") continue;
      headers.set(name, value);
    }
    if (appAuth) {
      const forwardedFor = request.headers.get("x-forwarded-for") ?? request.headers.get("cf-connecting-ip");
      if (forwardedFor) headers.set("x-forwarded-for", forwardedFor);
      headers.set("x-service-token", options.gatewayToken);
    } else {
      headers.set("authorization", `Bearer ${options.gatewayToken}`);
    }
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(/:$/, ""));
    if (user && !appAuth) {
      const nowSeconds = Math.floor(now() / 1000);
      const assertion = await signIdentityAssertion({
        v: 1,
        aud: `${config.site}-${config.environment}-bff`,
        sub: user.sub,
        roles: cleanRoles(user.roles),
        site: config.site,
        environment: config.environment,
        method,
        path: url.pathname,
        iat: nowSeconds,
        exp: nowSeconds + 30,
      }, options.edgeIdentitySecret);
      headers.set("x-bff-identity", assertion);
    }
    const upstreamUrl = new URL(url.pathname + url.search, backend.href.endsWith("/") ? backend : `${backend.href}/`);
    let upstream: Response;
    try {
      upstream = await fetchImpl(upstreamUrl, { method, headers, body, redirect: "manual" });
    } catch (error) {
      console.error(`[bff] falha no upstream ${method} ${url.pathname}: ${error instanceof Error ? error.message : "erro"}`);
      return json(502, { error: "serviço temporariamente indisponível" });
    }
    const responseHeaders = new Headers();
    for (const [name, value] of upstream.headers) {
      const lower = name.toLowerCase();
      if (["content-length", "content-encoding", "transfer-encoding", "connection"].includes(lower)) continue;
      if (lower === "set-cookie" && !appAuth) continue;
      responseHeaders.append(name, value);
    }
    responseHeaders.set("x-content-type-options", "nosniff");
    responseHeaders.set("cache-control", upstream.headers.get("cache-control") ?? "no-store");
    return new Response(appAuth ? upstream.body : await upstream.arrayBuffer(), {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  }

  async function handleRequest(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      const publicHost = new URL(config.publicOrigin).host;
      const healthOrRoot = ["/health", "/ready"].includes(url.pathname) ||
        (url.pathname === "/" && ["GET", "HEAD"].includes(method));
      // O domínio temporário do Hostinger não pode ser uma porta de entrada
      // alternativa para dados; health/root continuam disponíveis para o host.
      if (url.host !== publicHost && !healthOrRoot) return json(404, { error: "rota não encontrada" });
      if (url.pathname === "/health") return json(200, { status: "ok", site: config.site, environment: config.environment });
      if (url.pathname === "/ready") return json(200, { status: "ready", site: config.site, environment: config.environment });
      if (expectedBasicAuthorization && !healthOrRoot &&
        !equalConstantTime(request.headers.get("authorization") ?? "", expectedBasicAuthorization)) {
        return json(401, { error: "autenticação necessária" }, {
          "www-authenticate": 'Basic realm="Portal CVV dev", charset="UTF-8"',
        });
      }

      if (url.pathname === "/__dev/login" && method === "POST") {
        if (!config.allowDevLogin || config.environment !== "dev" || !options.devLoginToken) return json(404, { error: "rota não encontrada" });
        if (!originAllowed(request)) return json(403, { error: "origem não permitida" });
        const supplied = request.headers.get("x-bff-dev-login") ?? "";
        if (supplied !== options.devLoginToken) return json(401, { error: "credencial de desenvolvimento inválida" });
        let body: { sub?: unknown; roles?: unknown };
        try {
          body = await request.json() as typeof body;
        } catch {
          return json(400, { error: "JSON inválido" });
        }
        const sub = cleanValue(body.sub);
        if (!sub) return json(400, { error: "sub inválido" });
        const token = await issueSession({ sub, roles: cleanRoles(body.roles) });
        return json(200, { ok: true, sub, roles: cleanRoles(body.roles), site: config.site, environment: config.environment }, {
          "set-cookie": sessionCookie(token),
        });
      }
      if (url.pathname === "/__dev/logout" && method === "POST") {
        if (config.environment !== "dev") return json(404, { error: "rota não encontrada" });
        if (!originAllowed(request)) return json(403, { error: "origem não permitida" });
        return json(200, { ok: true }, { "set-cookie": sessionCookie("", true) });
      }

      if (url.pathname === "/auth/login" && method === "GET" && oidc) {
        const returnTo = safeReturnTo(url.searchParams.get("return_to"));
        try {
          const started = await oidc.begin(returnTo);
          return new Response(null, {
            status: 302,
            headers: {
              location: started.url,
              "set-cookie": await oidcCookie(started.transaction),
              "cache-control": "no-store",
            },
          });
        } catch {
          return json(502, { error: "provedor de identidade indisponível" });
        }
      }
      if (url.pathname === "/auth/callback" && method === "GET" && oidc) {
        const transaction = await readOidcTransaction(request);
        const code = url.searchParams.get("code") ?? "";
        if (!transaction || !code || url.searchParams.get("state") !== transaction.state) {
          return json(401, { error: "transação OIDC ausente, expirada ou inválida" }, { "set-cookie": await oidcCookie(null) });
        }
        let claims: OidcClaims;
        try {
          claims = await oidc.complete(transaction, code);
        } catch {
          return json(401, { error: "autenticação OIDC falhou" }, { "set-cookie": await oidcCookie(null) });
        }
        const token = await issueSession({ sub: claims.sub, roles: claims.roles });
        const headers = new Headers({
          location: transaction.returnTo,
          "cache-control": "no-store",
        });
        headers.append("set-cookie", sessionCookie(token));
        headers.append("set-cookie", await oidcCookie(null));
        return new Response(null, { status: 302, headers });
      }
      if (url.pathname === "/auth/logout" && method === "POST") {
        if (!originAllowed(request)) return json(403, { error: "origem não permitida" });
        return json(200, { ok: true }, { "set-cookie": sessionCookie("", true) });
      }
      if (url.pathname === "/__session/ticket" && method === "POST") {
        if (!config.ticket) return json(404, { error: "rota não encontrada" });
        if (!originAllowed(request)) return json(403, { error: "origem não permitida" });
        const sessionUser = await readSession(request);
        if (!sessionUser && !config.allowAnonymousTicket) return json(401, { error: "sessão ausente ou expirada" });
        const ticketUser = sessionUser ?? { sub: "anonymous", roles: [] };
        if (!options.ticketIssuer) return json(503, { error: "emissor de ticket indisponível" });
        try {
          const issued = await options.ticketIssuer({
            consumerId: `${config.site}-${config.environment}-bff`,
            user: ticketUser,
            route: config.ticket,
          });
          if (!issued.ticket) return json(502, { error: "ticket vazio do emissor" });
          return json(200, {
            ticket: issued.ticket,
            ...(issued.expiresAt ? { expiresAt: issued.expiresAt } : {}),
          });
        } catch {
          return json(502, { error: "não foi possível emitir o ticket" });
        }
      }

      const route = config.routes.find((item) => item.method === method && pathMatches(item.path, url.pathname));
      if (route && ["/health", "/ready"].includes(url.pathname)) return json(404, { error: "rota não encontrada" });
      const user = await readSession(request);
      if (route) return proxy(request, url, route, user);
      if (config.routes.some((item) => pathMatches(item.path, url.pathname))) return json(405, { error: "método não permitido" });
      if (url.pathname.startsWith("/api/")) return json(404, { error: "rota não encontrada" });
      const staticResult = await staticResponse(request, url.pathname);
      if (staticResult) return staticResult;
      return json(404, { error: "rota não encontrada" });
  }

  interface UpgradeServer {
    upgrade(request: Request, options?: { data?: unknown }): boolean;
  }

  function relay(target: { send(data: unknown): void }, data: unknown): void {
    try {
      if (typeof data === "string") target.send(data);
      else if (data instanceof ArrayBuffer) target.send(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) {
        target.send(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      } else if (data && typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function") {
        void (data as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer()
          .then((buffer) => target.send(new Uint8Array(buffer)))
          .catch(() => {});
      }
    } catch {
      // O par pode ter fechado durante a entrega; os handlers de close encerram os dois lados.
    }
  }

  /**
   * Encaminha um upgrade WebSocket (SignalR) ao backend quando a rota é do tipo app.
   * A autenticação continua sendo a do app: cookies e Authorization seguem intactos.
   */
  async function handleWebSocket(request: Request, server: UpgradeServer): Promise<Response | undefined> {
    const url = new URL(request.url);
    const publicHost = new URL(config.publicOrigin).host;
    if (config.environment !== "dev" && url.host !== publicHost) return json(404, { error: "rota não encontrada" });
    if (request.method !== "GET") return json(405, { error: "método não permitido" });
    const route = config.routes.find((item) =>
      item.method === "GET" && item.auth === "app" && pathMatches(item.path, url.pathname));
    if (!route || config.appAuth !== true) return json(404, { error: "rota não encontrada" });

    const upstreamUrl = new URL(url.pathname + url.search, backend.href);
    upstreamUrl.protocol = backend.protocol === "https:" ? "wss:" : "ws:";
    const headers = new Headers();
    for (const name of ["cookie", "authorization", "origin", "user-agent"]) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("x-service-token", options.gatewayToken);
    headers.set("x-forwarded-host", url.host);
    headers.set("x-forwarded-proto", url.protocol.replace(/:$/, ""));
    const forwardedFor = request.headers.get("x-forwarded-for") ?? request.headers.get("cf-connecting-ip");
    if (forwardedFor) headers.set("x-forwarded-for", forwardedFor);

    let upstream: any;
    try {
      upstream = new (globalThis as unknown as { WebSocket: new (url: string, init: { headers: Record<string, string> }) => any })
        .WebSocket(upstreamUrl.href, { headers: Object.fromEntries(headers.entries()) });
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error("tempo esgotado")), 15000);
        upstream.addEventListener("open", () => { clearTimeout(timer); resolvePromise(); }, { once: true });
        upstream.addEventListener("error", () => { clearTimeout(timer); rejectPromise(new Error("falha no upstream")); }, { once: true });
      });
    } catch (error) {
      try { upstream?.close(); } catch { /* já fechado */ }
      console.error(`[bff] falha no WebSocket ${url.pathname}: ${error instanceof Error ? error.message : "erro"}`);
      return json(502, { error: "serviço temporariamente indisponível" });
    }
    if (!server.upgrade(request, { data: { upstream } })) {
      try { upstream.close(); } catch { /* já fechado */ }
      return json(502, { error: "upgrade WebSocket recusado" });
    }
    return undefined;
  }

  const websocket = {
    open(ws: any): void {
      const upstream = ws.data?.upstream;
      if (!upstream) { ws.close(); return; }
      upstream.addEventListener("message", (event: { data: unknown }) => relay(ws, event.data));
      upstream.addEventListener("close", () => { try { ws.close(); } catch { /* já fechado */ } });
      upstream.addEventListener("error", () => { try { ws.close(); } catch { /* já fechado */ } });
    },
    message(ws: any, message: unknown): void {
      const upstream = ws.data?.upstream;
      if (upstream) relay(upstream, message);
    },
    close(ws: any): void {
      try { ws.data?.upstream?.close(); } catch { /* já fechado */ }
    },
  };

  return {
    async handle(request: Request): Promise<Response> {
      const response = await handleRequest(request);
      if (config.environment !== "dev") return response;
      const headers = new Headers(response.headers);
      headers.set("x-robots-tag", "noindex, nofollow");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    },
    handleWebSocket,
    websocket,
  };
}
