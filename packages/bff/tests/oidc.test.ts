import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createBffRuntime } from "../src/runtime.ts";
import type { BffSiteConfig } from "../src/runtime.ts";
import type { OidcConfig } from "../src/oidc.ts";

const origin = "https://portal-cvv.teintinu.com";
const sessionSecret = "s".repeat(40);
const identitySecret = "i".repeat(40);
const gatewayToken = "gateway-token-for-tests-only";
const config: BffSiteConfig = {
  schemaVersion: 1, site: "portal-cvv", environment: "production", publicOrigin: origin,
  routes: [
    { id: "health", method: "GET", path: "/api/health", service: "portal-core", auth: "public" },
    { id: "session", method: "GET", path: "/api/session", service: "portal-core", auth: "session" },
  ],
};

const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function fakeIdp(options: { email?: string; unsigned?: boolean; emailVerified?: boolean } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", use: "sig", alg: "RS256" };
  const challenges = new Map<string, string>();
  const codes = new Map<string, string>();
  let nextCode = 1;
  let issuer = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (url.pathname === "/authorize") return new Response("authorize", { status: 200 });
      if (url.pathname === "/token" && request.method === "POST") {
        const form = new URLSearchParams(await request.text());
        const code = form.get("code") ?? "";
        const nonce = codes.get(code);
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (!nonce || challenges.get(code) !== challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const header = Buffer.from(JSON.stringify({ alg: options.unsigned ? "none" : "RS256", kid: "test-key", typ: "JWT" })).toString("base64url");
        const payload = Buffer.from(JSON.stringify({
          iss: issuer, aud: "portal-client", sub: "vol-42", email: options.email ?? "owner@example.test",
          email_verified: options.emailVerified ?? true,
          roles: ["owner"], nonce, iat: now, exp: now + 600,
        })).toString("base64url");
        const signature = options.unsigned ? "" : sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
        return Response.json({ access_token: "ignored", token_type: "Bearer", id_token: `${header}.${payload}.${signature}` });
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  issuer = `http://127.0.0.1:${server.port}`;
  return {
    issuer,
    registerChallenge(code: string, challenge: string) { challenges.set(code, challenge); },
    issueCode(challenge: string, nonce: string): string {
      const code = `code-${nextCode++}`;
      challenges.set(code, challenge);
      codes.set(code, nonce);
      return code;
    },
  };
}

async function startLogin(runtime: ReturnType<typeof createBffRuntime>, returnTo = "/portal") {
  const response = await runtime.handle(new Request(`${origin}/auth/login?return_to=${encodeURIComponent(returnTo)}`));
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location")!);
  const txCookie = (response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""])
    .find((cookie) => cookie.includes("bff_oidc="))!.split(";")[0]!;
  expect(location.searchParams.get("code_challenge_method")).toBe("S256");
  return {
    location, txCookie,
    state: location.searchParams.get("state")!,
    nonce: location.searchParams.get("nonce")!,
    challenge: location.searchParams.get("code_challenge")!,
  };
}

function runtimeWith(oidc: OidcConfig) {
  return createBffRuntime({
    config, backendBaseUrl: "https://gateway.test", gatewayToken, sessionSecret,
    edgeIdentitySecret: identitySecret, oidc,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("http://127.0.0.1:")) return fetch(input, init);
      return Response.json({ session: true });
    }) as unknown as typeof fetch,
  });
}

function oidcConfig(issuer: string, allowedEmails = ["owner@example.test"]): OidcConfig {
  return {
    issuer, clientId: "portal-client", clientSecret: "client-secret-for-tests",
    redirectUri: `${origin}/auth/callback`, allowedEmails,
  };
}

describe("OIDC de produção do BFF", () => {
  test("authorization code + PKCE emite sessão e a rota de sessão encaminha identidade", async () => {
    const idp = fakeIdp();
    const runtime = runtimeWith(oidcConfig(idp.issuer));
    const login = await startLogin(runtime);
    const code = idp.issueCode(login.challenge, login.nonce);
    const callback = await runtime.handle(new Request(`${origin}/auth/callback?code=${code}&state=${login.state}`, {
      headers: { cookie: login.txCookie },
    }));
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe("/portal");
    const cookies = callback.headers.getSetCookie?.() ?? [];
    const session = cookies.find((cookie) => cookie.startsWith("__Host-bff_session="))!.split(";")[0]!;
    expect(cookies.some((cookie) => cookie.includes("__Host-bff_oidc=") && cookie.includes("Max-Age=0"))).toBe(true);
    const sessionResponse = await runtime.handle(new Request(`${origin}/api/session`, {
      headers: { cookie: session },
    }));
    expect(sessionResponse.status).toBe(200);
    expect(await sessionResponse.json()).toEqual({ session: true });
  });

  test("allowlist de e-mail, state e assinatura são obrigatórios", async () => {
    const idp = fakeIdp();
    const runtime = runtimeWith(oidcConfig(idp.issuer, ["outro@example.test"]));
    const login = await startLogin(runtime);
    const code = idp.issueCode(login.challenge, login.nonce);
    const denied = await runtime.handle(new Request(`${origin}/auth/callback?code=${code}&state=${login.state}`, {
      headers: { cookie: login.txCookie },
    }));
    expect(denied.status).toBe(401);

    const wrongState = await runtime.handle(new Request(`${origin}/auth/callback?code=${code}&state=errado`, {
      headers: { cookie: login.txCookie },
    }));
    expect(wrongState.status).toBe(401);

    const unsignedIdp = fakeIdp({ unsigned: true });
    const unsignedRuntime = runtimeWith(oidcConfig(unsignedIdp.issuer));
    const unsignedLogin = await startLogin(unsignedRuntime);
    const unsignedCode = unsignedIdp.issueCode(unsignedLogin.challenge, unsignedLogin.nonce);
    const unsigned = await unsignedRuntime.handle(new Request(`${origin}/auth/callback?code=${unsignedCode}&state=${unsignedLogin.state}`, {
      headers: { cookie: unsignedLogin.txCookie },
    }));
    expect(unsigned.status).toBe(401);

    const unverifiedIdp = fakeIdp({ emailVerified: false });
    const unverifiedRuntime = runtimeWith(oidcConfig(unverifiedIdp.issuer));
    const unverifiedLogin = await startLogin(unverifiedRuntime);
    const unverifiedCode = unverifiedIdp.issueCode(unverifiedLogin.challenge, unverifiedLogin.nonce);
    const unverified = await unverifiedRuntime.handle(new Request(`${origin}/auth/callback?code=${unverifiedCode}&state=${unverifiedLogin.state}`, {
      headers: { cookie: unverifiedLogin.txCookie },
    }));
    expect(unverified.status).toBe(401);
  });

  test("produção com rota de sessão não inicia sem OIDC", () => {
    expect(() => createBffRuntime({
      config, backendBaseUrl: "https://gateway.test", gatewayToken, sessionSecret,
      edgeIdentitySecret: identitySecret,
    })).toThrow("exige OIDC");
  });
});
