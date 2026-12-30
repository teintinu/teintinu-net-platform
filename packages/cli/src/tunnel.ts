import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  CloudflareClient,
  planTunnel,
  rollbackTunnelSnapshot,
  tunnelPlanFingerprint,
  validateTunnelRollbackSnapshot,
  validateTunnelState,
} from "../../core/src/index.ts";
import type { EnvironmentName, TunnelRollbackSnapshot } from "../../core/src/index.ts";

interface Flags {
  [key: string]: string | boolean | undefined;
}

const ROOT = resolve(import.meta.dir, "../../..");
const STATE = resolve(ROOT, "infra/cloudflare/tunnel-state.json");

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] as string : undefined;
}

async function compute(flags: Flags, client: CloudflareClient) {
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  if (environment !== "dev" && environment !== "production") throw new Error("cloudflare tunnel exige --env dev|production");
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw new Error("CLOUDFLARE_ACCOUNT_ID ausente");
  const state = validateTunnelState(JSON.parse(await readFile(STATE, "utf8")));
  const desired = state.tunnels[environment];
  if (!desired) throw new Error(`não há túnel declarado para ${environment}`);
  const accessResolved = desired.access.map((rule) => {
    const allowedEmail = process.env[rule.allowedEmailEnv]?.trim();
    if (!allowedEmail) throw new Error(`${rule.allowedEmailEnv} ausente; necessário para Access de ${rule.hostname}`);
    return { hostname: rule.hostname, name: rule.name, allowedEmail };
  });
  const tunnels = await client.listTunnels(accountId);
  const tunnel = tunnels.find((item) => !item.deleted && item.name === desired.name);
  const currentIngress = tunnel ? await client.getTunnelConfiguration(accountId, tunnel.id) : [];
  const accessApps = await client.listAccessApplications(accountId);
  const plan = planTunnel({ environment, desired, accessResolved, tunnels, currentIngress, accessApps });
  return { accountId, desired, accessResolved, plan, planId: tunnelPlanFingerprint(plan), currentIngress };
}

function summary(plan: ReturnType<typeof planTunnel>, planId: string, environment: EnvironmentName) {
  return {
    planId,
    environment,
    tunnelName: plan.tunnelName,
    tunnelId: plan.tunnelId,
    createTunnel: plan.createTunnel,
    replaceConfiguration: plan.replaceConfiguration,
    routeChanges: plan.routeChanges,
    accessChanges: plan.accessChanges.map((item) => ({
      hostname: item.hostname, name: item.name, action: item.action, id: item.id,
    })),
    preservedRoutes: plan.preservedRoutes,
    failures: plan.failures,
    warnings: plan.warnings,
  };
}

async function writeSnapshot(path: string | undefined, snapshot: TunnelRollbackSnapshot): Promise<void> {
  if (!path) return;
  await mkdir(dirname(resolve(path)), { recursive: true });
  await writeFile(resolve(path), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
}

async function rollback(flags: Flags, client: CloudflareClient): Promise<number> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw new Error("CLOUDFLARE_ACCOUNT_ID ausente");
  const snapshotFile = stringFlag(flags, "snapshot-file") ?? join(stringFlag(flags, "snapshot-dir") ?? "", "snapshot.json");
  const snapshot = validateTunnelRollbackSnapshot(JSON.parse(await readFile(resolve(snapshotFile), "utf8")));
  const environment = stringFlag(flags, "env");
  if (environment && environment !== snapshot.environment) throw new Error("snapshot de túnel pertence a outro ambiente");
  const { ingressRestored, removedAccess } = await rollbackTunnelSnapshot(client, accountId, snapshot);
  console.log(JSON.stringify({
    ok: true,
    action: "rollback",
    environment: snapshot.environment,
    tunnelName: snapshot.tunnelName,
    tunnelId: snapshot.tunnelId,
    planId: snapshot.fingerprint,
    ingressRestored,
    removedAccess,
    tunnelKept: true,
    detail: "somente o ingress anterior e as aplicações Access criadas pelo apply foram revertidos; o túnel foi mantido",
  }, null, 2));
  return 0;
}

export async function tunnelCli(flags: Flags, sub: string | undefined): Promise<number> {
  if (sub !== "plan" && sub !== "apply" && sub !== "rollback") {
    console.error("subcomando de túnel desconhecido; use plan, apply ou rollback");
    return 2;
  }
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN ausente");
  const client = new CloudflareClient({ token, accountId: process.env.CLOUDFLARE_ACCOUNT_ID });
  if (sub === "rollback") return rollback(flags, client);
  const computed = await compute(flags, client);
  const { plan, planId, desired, accessResolved, accountId, currentIngress } = computed;
  if (sub === "plan") {
    console.log(JSON.stringify({
      ok: plan.ok,
      action: "plan",
      ...summary(plan, planId, plan.environment),
      cnameTargets: desired.routes.map((route) => ({
        hostname: route.hostname,
        type: "CNAME",
        target: plan.tunnelId ? `${plan.tunnelId}.cfargotunnel.com` : null,
      })),
    }, null, 2));
    return plan.ok ? 0 : 1;
  }
  const expected = stringFlag(flags, "plan-id");
  if (!expected) {
    console.log(JSON.stringify({ ok: false, action: "apply", detail: "apply exige --plan-id do plano revisado", ...summary(plan, planId, plan.environment) }, null, 2));
    return 1;
  }
  if (expected !== planId) {
    console.log(JSON.stringify({ ok: false, action: "apply", detail: "o plano do túnel mudou; revise novamente", expected, current: planId }, null, 2));
    return 1;
  }
  if (!plan.ok) {
    console.log(JSON.stringify({ ok: false, action: "apply", detail: "plano contém conflitos", ...summary(plan, planId, plan.environment) }, null, 2));
    return 1;
  }
  const snapshot: TunnelRollbackSnapshot = {
    schemaVersion: 1,
    environment: plan.environment,
    tunnelName: desired.name,
    tunnelId: plan.tunnelId ?? "",
    createdTunnel: false,
    previousIngress: currentIngress,
    createdAccess: [],
    fingerprint: planId,
    createdAt: new Date().toISOString(),
  };
  const snapshotOut = stringFlag(flags, "snapshot-out");
  try {
    let tunnelId = plan.tunnelId;
    if (plan.createTunnel) {
      const tunnel = await client.createTunnel(accountId, desired.name);
      tunnelId = tunnel.id;
      snapshot.tunnelId = tunnel.id;
      snapshot.createdTunnel = true;
    }
    if (!tunnelId) throw new Error("túnel sem id após a criação");
    snapshot.tunnelId = tunnelId;
    if (snapshot.createdTunnel || plan.replaceConfiguration) {
      await client.replaceTunnelConfiguration(accountId, tunnelId, plan.desiredIngress);
    }
    for (const change of plan.accessChanges) {
      if (change.action !== "create") continue;
      const rule = accessResolved.find((item) => item.hostname === change.hostname);
      if (!rule) throw new Error(`regra Access ausente no plano: ${change.hostname}`);
      const app = await client.createAccessApplication(accountId, {
        name: rule.name, domain: rule.hostname, allowedEmail: rule.allowedEmail,
      });
      snapshot.createdAccess.push({ id: app.id, hostname: app.domain, name: app.name });
      await writeSnapshot(snapshotOut, snapshot);
    }
    await writeSnapshot(snapshotOut, snapshot);
    console.log(JSON.stringify({
      ok: true,
      action: "apply",
      ...summary(plan, planId, plan.environment),
      tunnelId,
      createdTunnel: snapshot.createdTunnel,
      createdAccess: snapshot.createdAccess,
      cnameTarget: `${tunnelId}.cfargotunnel.com`,
      snapshotWritten: Boolean(snapshotOut),
      rollbackHint: snapshotOut ? "use cloudflare_rollback com o run_id deste workflow como snapshot_id" : undefined,
    }, null, 2));
    return 0;
  } catch (error) {
    if (snapshot.tunnelId) await writeSnapshot(snapshotOut, snapshot);
    throw error;
  }
}
