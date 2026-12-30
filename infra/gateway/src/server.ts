import { readFile } from "node:fs/promises";
import { createEdgeAuthHandler, validateEdgeConfig } from "./edge-auth.ts";

const configFile = process.env.EDGE_AUTH_CONFIG;
if (!configFile) {
  throw new Error("EDGE_AUTH_CONFIG precisa apontar para o JSON de consumidores/rotas");
}
const raw = JSON.parse(await readFile(configFile, "utf8")) as Record<string, unknown>;
const secret = process.env.EDGE_TICKET_SECRET;
if (!secret) throw new Error("EDGE_TICKET_SECRET não configurado");
const identitySigningSecret = process.env.EDGE_IDENTITY_SECRET;
const config = validateEdgeConfig({
  ...raw,
  ticketSigningSecret: secret,
  ...(identitySigningSecret ? { identitySigningSecret } : {}),
});
const handler = createEdgeAuthHandler(config);
const port = Number(process.env.PORT ?? 8080);

Bun.serve({ port, hostname: "0.0.0.0", fetch: handler });
console.log(`edge-auth ouvindo em ${port} com ${config.consumers.length} consumidor(es)`);
