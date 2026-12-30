import { describe, expect, test } from "bun:test";
import { createEdgeAuthHandler, sha256Hex } from "../src/edge-auth.ts";
import { signIdentityAssertion } from "../../../packages/bff/src/assertion.ts";

const serviceToken = "bff-token-ecovila-dev";
const secret = "0123456789abcdef0123456789abcdef";

async function handlerAt(nowMs = 1_800_000_000_000) {
  let now = nowMs;
  const config = {
    ticketTtlSeconds: 60,
    ticketSigningSecret: secret,
    consumers: [{
      id: "ecovila-dev-bff",
      site: "ecovila",
      environment: "dev" as const,
      tokenSha256: await sha256Hex(serviceToken),
      routes: [
        { method: "GET" as const, path: "/api/content/pages" },
        { method: "GET" as const, path: "/api/content/pages/:slug" },
      ],
      ticketRoutes: [{ method: "GET" as const, path: "/ws" }],
    }],
  };
  return { handle: createEdgeAuthHandler(config, { now: () => now }), advance: (ms: number) => { now += ms; } };
}

function validate(token?: string, ticket?: string, method = "GET", uri = "/api/content/pages") {
  const headers: Record<string, string> = { "x-forwarded-method": method, "x-forwarded-uri": uri };
  if (token) headers.authorization = `Bearer ${token}`;
  if (ticket) headers["x-edge-ticket"] = ticket;
  return new Request("http://edge-auth/validate", { headers });
}

describe("edge-auth", () => {
  test("token de serviço só acessa rotas allowlisted do seu consumidor", async () => {
    const { handle } = await handlerAt();
    const ok = await handle(validate(serviceToken, undefined, "GET", "/api/content/pages"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-edge-consumer")).toBe("ecovila-dev-bff");
    expect(ok.headers.get("x-edge-site")).toBe("ecovila");
    const wrongPath = await handle(validate(serviceToken, undefined, "POST", "/api/content/pages"));
    expect(wrongPath.status).toBe(403);
    const wrongToken = await handle(validate("token-de-outro-app", undefined, "GET", "/api/content/pages"));
    expect(wrongToken.status).toBe(401);
  });

  test("ticket é emitido pelo BFF autenticado, vale uma vez e expira", async () => {
    const { handle, advance } = await handlerAt();
    const issued = await handle(new Request("http://edge-auth/tickets", {
      method: "POST",
      headers: { authorization: `Bearer ${serviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ user: { id: "vol-1", roles: ["volunteer"] }, route: { method: "GET", path: "/ws" } }),
    }));
    expect(issued.status).toBe(200);
    const { ticket } = await issued.json() as { ticket: string };
    const first = await handle(validate(undefined, ticket, "GET", "/ws?ticket=ignored"));
    expect(first.status).toBe(200);
    expect(first.headers.get("x-edge-user-id")).toBe("vol-1");
    expect(first.headers.get("x-edge-user-roles")).toBe("volunteer");

    const replay = await handle(validate(undefined, ticket, "GET", "/ws?ticket=ignored"));
    expect(replay.status).toBe(401);

    const secondIssue = await handle(new Request("http://edge-auth/tickets", {
      method: "POST",
      headers: { authorization: `Bearer ${serviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ user: { id: "vol-2" }, route: { method: "GET", path: "/ws" } }),
    }));
    const secondTicket = (await secondIssue.json() as { ticket: string }).ticket;
    advance(61_000);
    const expired = await handle(validate(undefined, secondTicket, "GET", "/ws"));
    expect(expired.status).toBe(401);
  });

  test("ticket não pode ser emitido para rota fora do contrato", async () => {
    const { handle } = await handlerAt();
    const issued = await handle(new Request("http://edge-auth/tickets", {
      method: "POST",
      headers: { authorization: `Bearer ${serviceToken}`, "content-type": "application/json" },
      body: JSON.stringify({ user: { id: "vol-1" }, route: { method: "GET", path: "/admin" } }),
    }));
    expect(issued.status).toBe(400);
    expect((await handle(new Request("http://edge-auth/health"))).status).toBe(200);
  });

  test("cada consumidor valida identidade apenas com o próprio segredo", async () => {
    const now = 1_800_000_000;
    const tokenA = "bff-token-ecovila-dev";
    const tokenB = "bff-token-portal-cvv-dev";
    const secretA = "a".repeat(40);
    const secretB = "b".repeat(40);
    const handle = createEdgeAuthHandler({
      ticketTtlSeconds: 60,
      ticketSigningSecret: secret,
      consumers: [
        {
          id: "ecovila-dev-bff",
          site: "ecovila",
          environment: "dev",
          tokenSha256: await sha256Hex(tokenA),
          identitySigningSecret: secretA,
          routes: [{ method: "GET", path: "/api/chat/message", requiresUser: true }],
        },
        {
          id: "portal-cvv-dev-bff",
          site: "portal-cvv",
          environment: "dev",
          tokenSha256: await sha256Hex(tokenB),
          identitySigningSecret: secretB,
          routes: [{ method: "GET", path: "/api/session", requiresUser: true }],
        },
      ],
    }, { now: () => now * 1000 });
    const assertion = await signIdentityAssertion({
      v: 1,
      aud: "ecovila-dev-bff",
      sub: "vol-1",
      roles: ["volunteer"],
      site: "ecovila",
      environment: "dev",
      method: "GET",
      path: "/api/chat/message",
      iat: now,
      exp: now + 30,
    }, secretA);
    const validate = (token: string, identity: string) => new Request("http://edge-auth/validate", {
      headers: {
        authorization: `Bearer ${token}`,
        "x-forwarded-method": "GET",
        "x-forwarded-uri": "/api/chat/message",
        "x-bff-identity": identity,
      },
    });
    const accepted = await handle(validate(tokenA, assertion));
    expect(accepted.status).toBe(200);
    expect(accepted.headers.get("x-edge-user-id")).toBe("vol-1");
    const wrongSecret = await signIdentityAssertion({
      v: 1,
      aud: "ecovila-dev-bff",
      sub: "vol-1",
      roles: ["volunteer"],
      site: "ecovila",
      environment: "dev",
      method: "GET",
      path: "/api/chat/message",
      iat: now,
      exp: now + 30,
    }, secretB);
    expect((await handle(validate(tokenA, wrongSecret))).status).toBe(401);
  });
});
