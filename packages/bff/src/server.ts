import { readFile } from "node:fs/promises";
import { createBffRuntime } from "./runtime.ts";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} não configurado`);
  return value;
}

async function main(): Promise<void> {
  const configFile = process.env.BFF_CONFIG_FILE ?? "hostinger-bff/config.json";
  const config = JSON.parse(await readFile(configFile, "utf8"));
  const allowedEmails = (process.env.OIDC_ALLOWED_EMAILS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const allowedDomains = (process.env.OIDC_ALLOWED_DOMAINS ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  const oidc = process.env.OIDC_ISSUER ? {
    issuer: process.env.OIDC_ISSUER,
    clientId: requiredEnv("OIDC_CLIENT_ID"),
    clientSecret: requiredEnv("OIDC_CLIENT_SECRET"),
    redirectUri: process.env.OIDC_REDIRECT_URI ?? `${config.publicOrigin}/auth/callback`,
    allowedEmails,
    allowedDomains,
  } : undefined;
  const backendBaseUrl = requiredEnv("BACKEND_BASE_URL");
  const gatewayToken = requiredEnv("BFF_GATEWAY_TOKEN");
  const ticketUrl = process.env.EDGE_TICKET_URL ?? `${backendBaseUrl.replace(/\/$/, "")}/__edge/tickets`;
  const basicUser = process.env.BFF_BASIC_AUTH_USER?.trim();
  const basicPassword = process.env.BFF_BASIC_AUTH_PASSWORD;
  if (Boolean(basicUser) !== Boolean(basicPassword)) {
    throw new Error("BFF_BASIC_AUTH_USER e BFF_BASIC_AUTH_PASSWORD precisam estar definidos juntos");
  }
  const runtime = createBffRuntime({
    config,
    backendBaseUrl,
    gatewayToken,
    sessionSecret: requiredEnv("BFF_SESSION_SECRET"),
    edgeIdentitySecret: requiredEnv("EDGE_IDENTITY_SECRET"),
    devLoginToken: process.env.BFF_DEV_LOGIN_TOKEN,
    ...(basicUser && basicPassword ? { basicAuth: { user: basicUser, password: basicPassword } } : {}),
    staticRoot: process.env.BFF_STATIC_ROOT,
    ...(process.env.BFF_MAX_BODY_BYTES && Number.isFinite(Number(process.env.BFF_MAX_BODY_BYTES))
      ? { maxBodyBytes: Number(process.env.BFF_MAX_BODY_BYTES) }
      : {}),
    oidc,
    ticketIssuer: async ({ user, route }) => {
      const response = await fetch(ticketUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gatewayToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ user: { id: user.sub, roles: user.roles }, route }),
      });
      if (!response.ok) throw new Error(`edge-auth /tickets respondeu ${response.status}`);
      const body = await response.json() as { ticket?: unknown; expiresAt?: unknown };
      if (typeof body.ticket !== "string" || !body.ticket) throw new Error("edge-auth não retornou ticket");
      return {
        ticket: body.ticket,
        ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
      };
    },
  });
  const port = Number(process.env.PORT ?? 3000);
  Bun.serve({
    port,
    hostname: "0.0.0.0",
    websocket: runtime.websocket,
    fetch(request, server) {
      if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
        return runtime.handleWebSocket(request, server);
      }
      return runtime.handle(request);
    },
  });
  console.log(`bff ouvindo em ${port} (${config.site}/${config.environment})`);
}

main().catch((error: unknown) => {
  console.error("bff falhou ao iniciar:", error instanceof Error ? error.message : "erro");
  process.exitCode = 1;
});
