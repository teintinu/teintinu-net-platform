import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBffRuntime, validateSiteConfig } from "../src/runtime.ts";
import type { BffSiteConfig } from "../src/runtime.ts";
import { buildBffSiteConfig } from "../src/config.ts";
import { loadAllSites } from "../../core/src/index.ts";
import { createEdgeAuthHandler, sha256Hex } from "../../../infra/gateway/src/edge-auth.ts";

const sessionSecret = "s".repeat(40);
const identitySecret = "i".repeat(40);
const gatewayToken = "gateway-token-for-tests-only";
const devToken = "dev-login-token-for-tests";
const origin = "https://dev.ecovila.teintinu.com";

const config: BffSiteConfig = {
  schemaVersion: 1,
  site: "ecovila",
  environment: "dev",
  publicOrigin: origin,
  allowDevLogin: true,
  routes: [
    { id: "content", method: "GET", path: "/api/content/pages", service: "content", auth: "public" },
    { id: "chat", method: "POST", path: "/api/chat/message", service: "chat", auth: "session" },
  ],
};

function request(pathname: string, init: RequestInit = {}) {
  return new Request(`https://dev.ecovila.teintinu.com${pathname}`, init);
}

async function login(runtime: ReturnType<typeof createBffRuntime>): Promise<string> {
  const response = await runtime.handle(request("/__dev/login", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "x-bff-dev-login": devToken,
    },
    body: JSON.stringify({ sub: "vol-1", roles: ["volunteer"] }),
  }));
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie") ?? "";
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).toContain("SameSite=Lax");
  return cookie.split(";")[0]!;
}

function runtimeWith(fetchImpl: typeof fetch) {
  return createBffRuntime({
    config, backendBaseUrl: "https://gateway.test", gatewayToken,
    sessionSecret, edgeIdentitySecret: identitySecret, devLoginToken: devToken,
    fetchImpl, now: () => 1_900_000_000_000,
  });
}

describe("BFF Hostinger", () => {
  test("deriva a Allowlist somente do dev habilitado, sem rotas de ticket/Access", async () => {
    const sites = await loadAllSites(new URL("../../../sites", import.meta.url).pathname);
    const built = sites
      .filter((site) => !site.disabledEnvironments?.includes("dev"))
      .map((site) => buildBffSiteConfig(site, "dev"));
    expect(built.map((item) => item.site).sort()).toEqual(["portal-cvv"]);
    for (const item of built) {
      expect(item.routes.length).toBeGreaterThan(0);
      expect(item.publicOrigin.startsWith("https://dev.")).toBe(true);
      expect(item.routes.every((route) => route.auth === "public" || route.auth === "session")).toBe(true);
    }
    expect(built.find((item) => item.site === "portal-cvv")?.allowDevLogin).toBe(false);
    expect(built.find((item) => item.site === "portal-cvv")?.allowAnonymousTicket).toBe(true);
    expect(() => buildBffSiteConfig(sites.find((site) => site.id === "ecovila")!, "dev")).toThrow("desativado");
    expect(() => buildBffSiteConfig(sites.find((site) => site.id === "garagestack")!, "dev")).toThrow("desativado");
    const portal = built.find((item) => item.site === "portal-cvv")!;
    expect(portal.routes.find((route) => route.id === "softphone-heartbeat")?.auth).toBe("public");
    expect(portal.routes.find((route) => route.id === "softphone-encerrar")?.auth).toBe("public");
    expect(portal.routes.find((route) => route.id === "ajuda-download")?.auth).toBe("public");
    expect(portal.routes.find((route) => route.id === "realtime-ticket")).toBeUndefined();
    expect(portal.ticket).toEqual({ method: "GET", path: "/ws" });
    const production = buildBffSiteConfig(sites.find((site) => site.id === "ecovila")!, "production");
    expect(production.allowDevLogin).toBe(false);
    expect(production.publicOrigin).toBe("https://ecovila.teintinu.com");
  });

  test("só encaminha rota da Allowlist e sobrescreve credenciais do cliente", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const runtime = runtimeWith((async (input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ url: String(input), headers: new Headers(init.headers) });
      return Response.json({ pages: [] });
    }) as typeof fetch);
    const response = await runtime.handle(request("/api/content/pages?limit=2", {
      headers: {
        authorization: "Bearer token-do-atacante",
        cookie: "bff_session=forjada",
        "x-bff-identity": "forjada",
        "x-edge-user-id": "admin",
      },
    }));
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://gateway.test/api/content/pages?limit=2");
    expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${gatewayToken}`);
    expect(seen[0]?.headers.get("x-bff-identity")).toBeNull();
    expect(seen[0]?.headers.get("x-edge-user-id")).toBeNull();
    expect(seen[0]?.headers.get("cookie")).toBeNull();

    const forbidden = await runtime.handle(request("/api/admin/export"));
    expect(forbidden.status).toBe(404);
    expect(seen).toHaveLength(1);
    const wrongMethod = await runtime.handle(request("/api/content/pages", { method: "DELETE" }));
    expect(wrongMethod.status).toBe(405);
  });

  test("não expõe dados pelo host temporário fora do publicOrigin", async () => {
    const runtime = runtimeWith((async () => Response.json({ pages: [] })) as unknown as typeof fetch);
    const data = await runtime.handle(new Request("https://temp-host.example.test/api/content/pages"));
    expect(data.status).toBe(404);
    const health = await runtime.handle(new Request("https://temp-host.example.test/health"));
    expect(health.status).toBe(200);
    const root = await runtime.handle(new Request("https://temp-host.example.test/"));
    expect(root.status).not.toBe(200);
  });

  test("Basic Auth protege dados em dev, mas mantém health e root para a sonda", async () => {
    const runtime = createBffRuntime({
      config,
      backendBaseUrl: "https://gateway.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      devLoginToken: devToken,
      basicAuth: { user: "dev", password: "senha-de-teste-bem-longa" },
      fetchImpl: (async () => Response.json({ pages: [] })) as unknown as typeof fetch,
    });
    const blocked = await runtime.handle(request("/api/content/pages"));
    expect(blocked.status).toBe(401);
    expect(blocked.headers.get("www-authenticate")).toContain("Basic");
    const health = await runtime.handle(request("/health"));
    expect(health.status).toBe(200);
    const allowed = await runtime.handle(request("/api/content/pages", {
      headers: { authorization: `Basic ${btoa("dev:senha-de-teste-bem-longa")}` },
    }));
    expect(allowed.status).toBe(200);
  });

  test("sessão de dev é HMAC, protege mutação por Origin e gera asserção aceita pelo edge-auth", async () => {
    const seen: Array<{ headers: Headers }> = [];
    const runtime = runtimeWith((async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push({ headers: new Headers(init.headers) });
      return Response.json({ ok: true });
    }) as typeof fetch);
    expect((await runtime.handle(request("/api/chat/message", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }))).status).toBe(401);
    const cookie = await login(runtime);
    const withoutOrigin = await runtime.handle(request("/api/chat/message", {
      method: "POST", headers: { "content-type": "application/json", cookie }, body: "{}",
    }));
    expect(withoutOrigin.status).toBe(403);
    expect(seen).toHaveLength(0);
    const response = await runtime.handle(request("/api/chat/message", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin },
      body: JSON.stringify({ message: "oi" }),
    }));
    expect(response.status).toBe(200);
    const assertion = seen[0]!.headers.get("x-bff-identity")!;
    expect(assertion).toBeTruthy();

    const handler = createEdgeAuthHandler({
      ticketTtlSeconds: 60,
      ticketSigningSecret: "t".repeat(40),
      identitySigningSecret: identitySecret,
      consumers: [{
        id: "ecovila-dev-bff", site: "ecovila", environment: "dev",
        tokenSha256: await sha256Hex(gatewayToken),
        routes: [
          { method: "GET", path: "/api/content/pages" },
          { method: "POST", path: "/api/chat/message", requiresUser: true },
        ],
      }],
    }, { now: () => 1_900_000_000_000 });
    const validate = await handler(new Request("http://edge-auth/validate", {
      headers: {
        authorization: `Bearer ${gatewayToken}`,
        "x-forwarded-method": "POST",
        "x-forwarded-uri": "/api/chat/message",
        "x-bff-identity": assertion,
      },
    }));
    expect(validate.status).toBe(200);
    expect(validate.headers.get("x-edge-user-id")).toBe("vol-1");
    expect(validate.headers.get("x-edge-user-roles")).toBe("volunteer");

    const noIdentity = await handler(new Request("http://edge-auth/validate", {
      headers: {
        authorization: `Bearer ${gatewayToken}`,
        "x-forwarded-method": "POST", "x-forwarded-uri": "/api/chat/message",
      },
    }));
    expect(noIdentity.status).toBe(401);
    const tampered = await handler(new Request("http://edge-auth/validate", {
      headers: {
        authorization: `Bearer ${gatewayToken}`,
        "x-forwarded-method": "POST", "x-forwarded-uri": "/api/chat/message",
        "x-bff-identity": assertion.replace(/.$/, (char) => char === "A" ? "B" : "A"),
      },
    }));
    expect(tampered.status).toBe(401);
  });

  test("dev responde com noindex e produção não recebe cabeçalho de dev", async () => {
    const devRuntime = runtimeWith((async () => Response.json({ ok: true })) as unknown as typeof fetch);
    const devHealth = await devRuntime.handle(request("/health"));
    expect(devHealth.status).toBe(200);
    expect(devHealth.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const prodRuntime = createBffRuntime({
      config: {
        ...config,
        environment: "production",
        allowDevLogin: false,
        routes: config.routes.filter((route) => route.auth === "public"),
      },
      backendBaseUrl: "https://api.dev.ecovila.teintinu.com",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
    });
    const prodHealth = await prodRuntime.handle(new Request("https://ecovila.teintinu.com/health"));
    expect(prodHealth.status).toBe(200);
    expect(prodHealth.headers.get("x-robots-tag")).toBeNull();
  });

  test("BFF emite ticket só com sessão válida e origem permitida", async () => {
    let captured: unknown;
    const runtime = createBffRuntime({
      config: { ...config, ticket: { method: "GET", path: "/ws" } },
      backendBaseUrl: "https://gateway.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      devLoginToken: devToken,
      now: () => 1_900_000_000_000,
      ticketIssuer: async (input) => {
        captured = input;
        return { ticket: "ticket-1", expiresAt: "2030-01-01T00:00:00.000Z" };
      },
    });
    const noSession = await runtime.handle(request("/__session/ticket", {
      method: "POST",
      headers: { origin },
    }));
    expect(noSession.status).toBe(401);
    const cookie = await login(runtime);
    const noOrigin = await runtime.handle(request("/__session/ticket", {
      method: "POST",
      headers: { cookie },
    }));
    expect(noOrigin.status).toBe(403);
    const ok = await runtime.handle(request("/__session/ticket", {
      method: "POST",
      headers: { cookie, origin },
    }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ticket: "ticket-1",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(captured).toEqual({
      consumerId: "ecovila-dev-bff",
      user: { sub: "vol-1", roles: ["volunteer"] },
      route: { method: "GET", path: "/ws" },
    });
  });

  test("ticket anônimo fica restrito ao dev e ao manifesto que o autoriza", async () => {
    let captured: unknown;
    const runtime = createBffRuntime({
      config: { ...config, ticket: { method: "GET", path: "/ws" }, allowAnonymousTicket: true },
      backendBaseUrl: "https://gateway.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      devLoginToken: devToken,
      now: () => 1_900_000_000_000,
      ticketIssuer: async (input) => {
        captured = input;
        return { ticket: "ticket-anonimo" };
      },
    });
    const ok = await runtime.handle(request("/__session/ticket", {
      method: "POST",
      headers: { origin },
    }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ticket: "ticket-anonimo" });
    expect(captured).toMatchObject({ user: { sub: "anonymous", roles: [] } });
    expect(() => validateSiteConfig({
      ...config,
      environment: "production",
      publicOrigin: "https://ecovila.teintinu.com",
      allowDevLogin: false,
      allowAnonymousTicket: true,
    })).toThrow("ticket anônimo só existe em dev");
  });

  test("ticket emitido pelo BFF é aceito uma vez no edge-auth para /ws", async () => {
    const edge = createEdgeAuthHandler({
      ticketTtlSeconds: 60,
      ticketSigningSecret: "t".repeat(40),
      identitySigningSecret: identitySecret,
      consumers: [{
        id: "ecovila-dev-bff",
        site: "ecovila",
        environment: "dev",
        tokenSha256: await sha256Hex(gatewayToken),
        identitySigningSecret: identitySecret,
        routes: [{ method: "GET", path: "/api/content/pages" }],
        ticketRoutes: [{ method: "GET", path: "/ws" }],
      }],
    }, { now: () => 1_900_000_000_000 });
    const runtime = createBffRuntime({
      config: { ...config, ticket: { method: "GET", path: "/ws" } },
      backendBaseUrl: "https://gateway.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      devLoginToken: devToken,
      now: () => 1_900_000_000_000,
      ticketIssuer: async ({ user, route }) => {
        const response = await edge(new Request("http://edge-auth/tickets", {
          method: "POST",
          headers: {
            authorization: `Bearer ${gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ user: { id: user.sub, roles: user.roles }, route }),
        }));
        if (!response.ok) throw new Error("falha ao emitir ticket");
        return await response.json() as { ticket: string; expiresAt: string };
      },
    });
    const cookie = await login(runtime);
    const issued = await runtime.handle(request("/__session/ticket", {
      method: "POST",
      headers: { cookie, origin },
    }));
    expect(issued.status).toBe(200);
    const { ticket } = await issued.json() as { ticket: string };
    const validate = await edge(new Request("http://edge-auth/validate", {
      headers: {
        "x-forwarded-method": "GET",
        "x-forwarded-uri": `/ws?ticket=${encodeURIComponent(ticket)}`,
      },
    }));
    expect(validate.status).toBe(200);
    expect(validate.headers.get("x-edge-user-id")).toBe("vol-1");
    const replay = await edge(new Request("http://edge-auth/validate", {
      headers: {
        "x-forwarded-method": "GET",
        "x-forwarded-uri": `/ws?ticket=${encodeURIComponent(ticket)}`,
      },
    }));
    expect(replay.status).toBe(401);
  });

  test("cookie adulterado ou de outro site não autentica", async () => {
    const cookie = await login(runtimeWith((async () => Response.json({})) as unknown as typeof fetch));
    const runtime = runtimeWith((async () => Response.json({})) as unknown as typeof fetch);
    const [name, value] = cookie.split("=");
    const [body, signature] = value!.split(".");
    const tamperedSignature = `${signature!.startsWith("A") ? "B" : "A"}${signature!.slice(1)}`;
    const tampered = `${name}=${body}.${tamperedSignature}`;
    const response = await runtime.handle(request("/api/chat/message", {
      method: "POST", headers: { cookie: tampered, origin, "content-type": "application/json" }, body: "{}",
    }));
    expect(response.status).toBe(401);
  });

  test("login de dev exige token e origem; produção não aceita login de dev", async () => {
    const runtime = runtimeWith((async () => Response.json({})) as unknown as typeof fetch);
    const invalid = await runtime.handle(request("/__dev/login", {
      method: "POST", headers: { origin, "x-bff-dev-login": "errado", "content-type": "application/json" },
      body: JSON.stringify({ sub: "x" }),
    }));
    expect(invalid.status).toBe(401);
    const noOrigin = await runtime.handle(request("/__dev/login", {
      method: "POST", headers: { "x-bff-dev-login": devToken, "content-type": "application/json" },
      body: JSON.stringify({ sub: "x" }),
    }));
    expect(noOrigin.status).toBe(403);
    expect(() => validateSiteConfig({ ...config, environment: "production", allowDevLogin: true }))
      .toThrow("login de desenvolvimento");
  });

  test("serve SPA compilada sem permitir traversal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bff-static-"));
    try {
      await writeFile(join(dir, "index.html"), "<html>ecovila</html>");
      await writeFile(join(dir, "app.js"), "console.log('ok')");
      const runtime = createBffRuntime({
        config: { ...config, allowDevLogin: false },
        backendBaseUrl: "https://gateway.test", gatewayToken, sessionSecret,
        edgeIdentitySecret: identitySecret, staticRoot: dir,
        fetchImpl: (async () => Response.json({})) as unknown as typeof fetch,
      });
      const page = await runtime.handle(request("/o-lugar"));
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("ecovila");
      const script = await runtime.handle(request("/app.js"));
      expect(script.headers.get("content-type")).toContain("javascript");
      const traversal = await runtime.handle(request("/..%2f..%2fetc%2fpasswd"));
      expect([400, 403, 404]).toContain(traversal.status);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("BFF com autenticação própria do app", () => {
  const appConfig: BffSiteConfig = {
    schemaVersion: 1,
    site: "garagestack",
    environment: "production",
    publicOrigin: "https://fumaresia.teintinu.com",
    appAuth: true,
    routes: [
      { id: "api", method: "GET", path: "/api/auth/*", service: "garagestack-api", auth: "app" },
      { id: "api-post", method: "POST", path: "/api/vehicles/*", service: "garagestack-api", auth: "app" },
      { id: "hubs", method: "GET", path: "/hubs/*", service: "garagestack-api", auth: "app" },
    ],
  };

  function appRequest(pathname: string, init: RequestInit = {}) {
    return new Request(`https://fumaresia.teintinu.com${pathname}`, init);
  }

  test("encaminha cookie e Authorization, usa X-Service-Token e devolve Set-Cookie/Location", async () => {
    let seen: Headers | undefined;
    const runtime = createBffRuntime({
      config: appConfig,
      backendBaseUrl: "https://gateway.garage.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init?.headers as Headers;
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
            "set-cookie": "GarageStack.Auth=novo; Path=/; HttpOnly; Secure; SameSite=Strict",
          },
        });
      }) as unknown as typeof fetch,
    });
    const response = await runtime.handle(appRequest("/api/auth/oidc/login?returnUrl=%2F", {
      headers: { cookie: "GarageStack.Auth=antigo", authorization: "Bearer token-do-iphone" },
    }));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toContain("accounts.google.com");
    expect(response.headers.get("set-cookie")).toContain("GarageStack.Auth=novo");
    expect(seen?.get("cookie")).toBe("GarageStack.Auth=antigo");
    expect(seen?.get("authorization")).toBe("Bearer token-do-iphone");
    expect(seen?.get("x-service-token")).toBe(gatewayToken);
    expect(seen?.get("x-bff-identity")).toBeNull();
    expect(seen?.get("x-forwarded-host")).toBe("fumaresia.teintinu.com");
  });

  test("mutação sem sessão/origem do BFF segue para o app; o backend decide CSRF", async () => {
    let seen: Headers | undefined;
    const runtime = createBffRuntime({
      config: appConfig,
      backendBaseUrl: "https://gateway.garage.test",
      gatewayToken,
      sessionSecret,
      edgeIdentitySecret: identitySecret,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen = init?.headers as Headers;
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    });
    const response = await runtime.handle(appRequest("/api/vehicles/VIN/commands/lock", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "GarageStack.Auth=sessao" },
      body: "{}",
    }));
    expect(response.status).toBe(200);
    expect(seen?.get("cookie")).toBe("GarageStack.Auth=sessao");
  });

  test("rota app exige appAuth e appAuth não convive com rota de sessão", () => {
    const { appAuth: _ignored, ...withoutFlag } = appConfig;
    expect(() => validateSiteConfig(withoutFlag)).toThrow("appAuth");
    expect(() => validateSiteConfig({
      ...appConfig,
      routes: [...appConfig.routes!, { id: "chat", method: "POST", path: "/api/chat", service: "garagestack-api", auth: "session" }],
    })).toThrow("todas as rotas");
    expect(() => validateSiteConfig({
      ...appConfig,
      routes: [{ id: "api", method: "GET", path: "/api/*", service: "garagestack-api", auth: "public" }],
    })).toThrow("caminho inválido");
  });

  test("edge-auth aceita rota app explícita e valida o token de serviço por X-Service-Token", async () => {
    const digest = await sha256Hex(gatewayToken);
    const handler = createEdgeAuthHandler({
      consumers: [{
        id: "garagestack-production-bff",
        site: "garagestack",
        environment: "production",
        tokenSha256: digest,
        identitySigningSecret: identitySecret,
        routes: [{ method: "GET", path: "/api/auth/*" }],
        ticketRoutes: [],
      }],
      ticketTtlSeconds: 60,
      ticketSigningSecret: "t".repeat(40),
    });
    const allowed = await handler(new Request("http://edge/validate", {
      headers: {
        "x-service-token": gatewayToken,
        "x-forwarded-method": "GET",
        "x-forwarded-uri": "/api/auth/me",
      },
    }));
    expect(allowed.status).toBe(200);
    const denied = await handler(new Request("http://edge/validate", {
      headers: {
        "x-service-token": gatewayToken,
        "x-forwarded-method": "GET",
        "x-forwarded-uri": "/outra",
      },
    }));
    expect(denied.status).toBe(403);
    expect(() => createEdgeAuthHandler({
      consumers: [{
        id: "x-production-bff", site: "x", environment: "production",
        tokenSha256: digest, identitySigningSecret: identitySecret,
        routes: [{ method: "GET", path: "/api/*" }], ticketRoutes: [],
      }],
      ticketTtlSeconds: 60,
      ticketSigningSecret: "t".repeat(40),
    })).toThrow("rota ampla");
  });
});
