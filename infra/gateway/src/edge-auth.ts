export type EnvironmentName = "dev" | "production";

export interface RoutePattern {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  /** Rota de sessão: token de serviço sozinho não basta; exige asserção do BFF. */
  requiresUser?: boolean;
}

export interface EdgeConsumer {
  id: string;
  site: string;
  environment: EnvironmentName;
  tokenSha256: string;
  /** Segredo de identidade só deste consumidor; sobrepõe o fallback global. */
  identitySigningSecret?: string;
  routes: RoutePattern[];
  ticketRoutes?: RoutePattern[];
}

export interface EdgeAuthConfig {
  consumers: EdgeConsumer[];
  ticketTtlSeconds: number;
  ticketSigningSecret: string;
  /** Segredo compartilhado apenas entre BFFs e edge-auth para asserções de identidade. */
  identitySigningSecret?: string;
}

interface IdentityAssertion {
  v: 1;
  aud: string;
  sub: string;
  roles: string[];
  site: string;
  environment: EnvironmentName;
  method: string;
  path: string;
  iat: number;
  exp: number;
}

interface TicketPayload {
  v: 1;
  jti: string;
  sub: string;
  roles: string[];
  aud: string;
  site: string;
  environment: EnvironmentName;
  method: string;
  path: string;
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export class EdgeAuthConfigError extends Error {}

export function validateEdgeConfig(value: unknown): EdgeAuthConfig {
  if (typeof value !== "object" || value === null) throw new EdgeAuthConfigError("configuração precisa ser um objeto");
  const config = value as Partial<EdgeAuthConfig>;
  if (!Array.isArray(config.consumers) || config.consumers.length === 0) throw new EdgeAuthConfigError("consumers é obrigatório");
  if (!Number.isInteger(config.ticketTtlSeconds) || (config.ticketTtlSeconds ?? 0) < 5 || (config.ticketTtlSeconds ?? 0) > 600) {
    throw new EdgeAuthConfigError("ticketTtlSeconds deve ficar entre 5 e 600");
  }
  if (typeof config.ticketSigningSecret !== "string" || config.ticketSigningSecret.length < 32) {
    throw new EdgeAuthConfigError("ticketSigningSecret precisa de pelo menos 32 caracteres");
  }
  if (config.identitySigningSecret !== undefined &&
    (typeof config.identitySigningSecret !== "string" || config.identitySigningSecret.length < 32)) {
    throw new EdgeAuthConfigError("identitySigningSecret precisa de pelo menos 32 caracteres");
  }
  const ids = new Set<string>();
  for (const consumer of config.consumers) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(consumer.id)) throw new EdgeAuthConfigError(`consumer id inválido: ${consumer.id}`);
    if (ids.has(consumer.id)) throw new EdgeAuthConfigError(`consumer duplicado: ${consumer.id}`);
    ids.add(consumer.id);
    if (!/^[0-9a-f]{64}$/i.test(consumer.tokenSha256)) throw new EdgeAuthConfigError(`tokenSha256 inválido para ${consumer.id}`);
    if (!["dev", "production"].includes(consumer.environment)) throw new EdgeAuthConfigError(`ambiente inválido para ${consumer.id}`);
    if (consumer.identitySigningSecret !== undefined &&
      (typeof consumer.identitySigningSecret !== "string" || consumer.identitySigningSecret.length < 32)) {
      throw new EdgeAuthConfigError(`identitySigningSecret curto demais para ${consumer.id}`);
    }
    for (const route of [...(consumer.routes ?? []), ...(consumer.ticketRoutes ?? [])]) validateRoute(route);
    const identitySigningSecret = consumer.identitySigningSecret ?? config.identitySigningSecret;
    if ((consumer.routes ?? []).some((route) => route.requiresUser) && !identitySigningSecret) {
      throw new EdgeAuthConfigError(`consumer ${consumer.id} tem rota de sessão sem identitySigningSecret`);
    }
  }
  return config as EdgeAuthConfig;
}

function validateRoute(route: RoutePattern): void {
  if (!METHODS.has(route.method)) throw new EdgeAuthConfigError(`método inválido: ${String(route.method)}`);
  if (typeof route.path !== "string" || !route.path.startsWith("/") || route.path === "/*" || route.path === "/api/*" || /\s/.test(route.path)) {
    throw new EdgeAuthConfigError(`rota ampla ou inválida: ${String(route.path)}`);
  }
  if (route.requiresUser !== undefined && typeof route.requiresUser !== "boolean") {
    throw new EdgeAuthConfigError("requiresUser precisa ser booleano");
  }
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

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sign(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
}

async function verifySignature(data: string, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  try {
    return await crypto.subtle.verify("HMAC", key, fromBase64url(signature), encoder.encode(data));
  } catch {
    return false;
  }
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

export function pathMatches(pattern: string, path: string): boolean {
  const normalizedPath = path.split("?")[0]!;
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return normalizedPath.startsWith(prefix);
  }
  const patternParts = pattern.split("/");
  const pathParts = normalizedPath.split("/");
  if (patternParts.length !== pathParts.length) return false;
  return patternParts.every((part, index) => part.startsWith(":") ? pathParts[index]!.length > 0 : part === pathParts[index]);
}

function matchingRoute(routes: RoutePattern[] | undefined, method: string, path: string): RoutePattern | undefined {
  return (routes ?? []).find((route) => route.method === method && pathMatches(route.path, path));
}

function routeAllowed(routes: RoutePattern[] | undefined, method: string, path: string): boolean {
  return matchingRoute(routes, method, path) !== undefined;
}

function cleanValue(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:@/-]{1,200}$/.test(value) ? value : fallback;
}

function cleanRoles(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((role): role is string => typeof role === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(role)).slice(0, 20);
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}

function consumeTicket(jti: string, exp: number, used: Map<string, number>, nowSeconds: number): boolean {
  for (const [key, expiry] of used) if (expiry < nowSeconds) used.delete(key);
  if (used.has(jti)) return false;
  used.set(jti, exp);
  return true;
}

/**
 * Núcleo HTTP do edge-auth. Ele valida tokens de serviço e tickets; não faz proxy
 * nem decide o upstream — isso fica com o Traefik, que chama /validate.
 * O mapa de tickets é local: a v1 roda uma réplica; HA exige store compartilhado.
 */
export function createEdgeAuthHandler(config: EdgeAuthConfig, options: { now?: () => number } = {}) {
  const validated = validateEdgeConfig(config);
  const now = options.now ?? (() => Date.now());
  const usedTickets = new Map<string, number>();

  const findConsumerByToken = async (token: string): Promise<EdgeConsumer | undefined> => {
    const digest = await sha256Hex(token);
    return validated.consumers.find((consumer) => equalHex(consumer.tokenSha256.toLowerCase(), digest.toLowerCase()));
  };

  const validateTicket = async (ticket: string, method: string, path: string, nowSeconds: number): Promise<{ status: number; payload?: TicketPayload; error?: string }> => {
    const [body, signature] = ticket.split(".");
    if (!body || !signature) return { status: 401, error: "ticket malformado" };
    if (!(await verifySignature(body, signature, validated.ticketSigningSecret))) return { status: 401, error: "assinatura inválida" };
    let payload: TicketPayload;
    try {
      payload = JSON.parse(decoder.decode(fromBase64url(body))) as TicketPayload;
    } catch {
      return { status: 401, error: "payload inválido" };
    }
    if (payload.v !== 1 || typeof payload.jti !== "string" || typeof payload.aud !== "string") return { status: 401, error: "ticket inválido" };
    if (payload.exp <= nowSeconds || payload.iat > nowSeconds + 5) return { status: 401, error: "ticket expirado ou inválido" };
    const consumer = validated.consumers.find((item) => item.id === payload.aud);
    if (!consumer) return { status: 403, error: "consumidor do ticket não existe" };
    if (!routeAllowed(consumer.ticketRoutes, method, path)) return { status: 403, error: "ticket não autoriza esta rota" };
    if (!consumeTicket(payload.jti, payload.exp, usedTickets, nowSeconds)) return { status: 401, error: "ticket já utilizado" };
    return { status: 200, payload };
  };

  const validateIdentity = async (
    assertion: string,
    consumer: EdgeConsumer,
    method: string,
    path: string,
    nowSeconds: number,
  ): Promise<{ status: number; payload?: IdentityAssertion; error?: string }> => {
    const identitySigningSecret = consumer.identitySigningSecret ?? validated.identitySigningSecret;
    if (!identitySigningSecret) return { status: 401, error: "asserção de identidade não configurada" };
    const [body, signature] = assertion.split(".");
    if (!body || !signature) return { status: 401, error: "asserção de identidade malformada" };
    if (!(await verifySignature(body, signature, identitySigningSecret))) {
      return { status: 401, error: "assinatura de identidade inválida" };
    }
    let payload: IdentityAssertion;
    try {
      payload = JSON.parse(decoder.decode(fromBase64url(body))) as IdentityAssertion;
    } catch {
      return { status: 401, error: "asserção de identidade inválida" };
    }
    if (payload.v !== 1 || payload.aud !== consumer.id || payload.site !== consumer.site ||
      payload.environment !== consumer.environment || payload.method !== method || payload.path !== path ||
      typeof payload.sub !== "string" || !/^[A-Za-z0-9_.:@/-]{1,200}$/.test(payload.sub) || !Array.isArray(payload.roles)) {
      return { status: 403, error: "asserção de identidade não corresponde a este consumidor/rota" };
    }
    if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds || payload.exp > nowSeconds + 120) {
      return { status: 401, error: "asserção de identidade expirada ou com validade excessiva" };
    }
    return { status: 200, payload };
  };

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const nowMs = now();
    if (url.pathname === "/health") return json(200, { status: "ok" });
    if (url.pathname === "/ready") return json(200, { status: "ready", consumers: validated.consumers.length });
    if (url.pathname === "/tickets" && request.method === "POST") {
      const header = request.headers.get("authorization");
      const token = header?.startsWith("Bearer ") ? header.slice(7) : request.headers.get("x-service-token") ?? "";
      const consumer = token ? await findConsumerByToken(token) : undefined;
      if (!consumer) return json(401, { error: "credencial de serviço inválida" });
      let body: { user?: { id?: unknown; roles?: unknown }; route?: { method?: unknown; path?: unknown } };
      try {
        body = await request.json() as typeof body;
      } catch {
        return json(400, { error: "JSON inválido" });
      }
      const userId = cleanValue(body.user?.id, "");
      const method = typeof body.route?.method === "string" ? body.route.method.toUpperCase() : "";
      const path = typeof body.route?.path === "string" ? body.route.path : "";
      if (!userId || !METHODS.has(method) || !routeAllowed(consumer.ticketRoutes, method, path)) {
        return json(400, { error: "usuário ou rota de ticket inválidos" });
      }
      const nowSeconds = Math.floor(nowMs / 1000);
      const payload: TicketPayload = {
        v: 1,
        jti: crypto.randomUUID(),
        sub: userId,
        roles: cleanRoles(body.user?.roles),
        aud: consumer.id,
        site: consumer.site,
        environment: consumer.environment,
        method,
        path,
        iat: nowSeconds,
        exp: nowSeconds + validated.ticketTtlSeconds,
      };
      const encoded = base64url(encoder.encode(JSON.stringify(payload)));
      return json(200, { ticket: `${encoded}.${await sign(encoded, validated.ticketSigningSecret)}`, expiresAt: new Date(payload.exp * 1000).toISOString() });
    }
    if (url.pathname === "/validate") {
      const method = (request.headers.get("x-forwarded-method") ?? "GET").toUpperCase();
      const forwardedUri = request.headers.get("x-forwarded-uri") ?? "/";
      const path = forwardedUri.split("?")[0] || "/";
      const serviceHeader = request.headers.get("authorization");
      const serviceToken = serviceHeader?.startsWith("Bearer ") ? serviceHeader.slice(7) : request.headers.get("x-service-token") ?? "";
      if (serviceToken) {
        const consumer = await findConsumerByToken(serviceToken);
        if (!consumer) return json(401, { error: "credencial de serviço inválida" });
        const route = matchingRoute(consumer.routes, method, path);
        if (!route) return json(403, { error: "rota não permitida para este consumidor" });
        const assertionHeader = request.headers.get("x-bff-identity");
        let identity: IdentityAssertion | undefined;
        if (assertionHeader) {
          const result = await validateIdentity(assertionHeader, consumer, method, path, Math.floor(nowMs / 1000));
          if (result.status !== 200 || !result.payload) {
            return json(result.status, { error: result.error ?? "identidade inválida" });
          }
          identity = result.payload;
        } else if (route.requiresUser) {
          return json(401, { error: "rota exige sessão do usuário" });
        }
        return new Response(null, {
          status: 200,
          headers: {
            "X-Edge-Consumer": consumer.id,
            "X-Edge-Site": consumer.site,
            "X-Edge-Environment": consumer.environment,
            "X-Edge-User-Id": identity?.sub ?? "",
            "X-Edge-User-Roles": identity ? cleanRoles(identity.roles).join(",") : "",
          },
        });
      }
      const ticketFromQuery = new URLSearchParams(forwardedUri.split("?")[1] ?? "").get("ticket");
      const ticket = request.headers.get("x-edge-ticket") ?? ticketFromQuery ?? "";
      if (!ticket) return json(401, { error: "credencial ausente" });
      const result = await validateTicket(ticket, method, path, Math.floor(nowMs / 1000));
      if (result.status !== 200 || !result.payload) return json(result.status, { error: result.error ?? "ticket inválido" });
      const payload = result.payload;
      return new Response(null, {
        status: 200,
        headers: {
          "X-Edge-User-Id": payload.sub,
          "X-Edge-User-Roles": payload.roles.join(","),
          "X-Edge-Site": payload.site,
          "X-Edge-Environment": payload.environment,
          "X-Edge-Consumer": payload.aud,
        },
      });
    }
    return json(404, { error: "rota não encontrada" });
  };
}
