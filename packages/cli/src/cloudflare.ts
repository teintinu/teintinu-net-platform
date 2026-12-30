import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  CloudflareClient,
  applyDnsPlan,
  dnsPlanFingerprint,
  isEnvironmentDisabled,
  loadAllSites,
  parseZoneFile,
  planDnsMigration,
  rollbackDnsSnapshot,
  tunnelRouteCnames,
  validateRollbackSnapshot,
  validateTunnelState,
} from "../../core/src/index.ts";
import type {
  DnsLegacySnapshot,
  DnsPlan,
  DnsRecord,
  DnsRollbackSnapshot,
  EnvironmentName,
  SiteManifest,
} from "../../core/src/index.ts";

interface Flags {
  [key: string]: string | boolean | undefined;
}

const ROOT = resolve(import.meta.dir, "../../..");
const SITES = resolve(ROOT, "sites");
const LEGACY_ZONES = resolve(ROOT, "dns/legacy-zones.json");
const TUNNEL_STATE = resolve(ROOT, "infra/cloudflare/tunnel-state.json");

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] as string : undefined;
}

function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*\s*[=:]\s*)[^\s"']+/gi, "$1[REDACTED]");
}

function aggregatePlanId(plans: DnsPlan[]): string {
  return createHash("sha256")
    .update(JSON.stringify(plans.map((plan) => ({ zone: plan.zone, fingerprint: dnsPlanFingerprint(plan) }))))
    .digest("hex");
}

function loadClient(): CloudflareClient {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN ausente");
  return new CloudflareClient({
    token,
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  });
}

function devAddition(site: SiteManifest, environment: EnvironmentName): DnsRecord[] {
  if (environment !== "dev") return [];
  const target = process.env.CLOUDFLARE_DEV_CNAME_TARGET?.trim().toLowerCase().replace(/\.$/, "");
  if (!target) return [];
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(target)) throw new Error("CLOUDFLARE_DEV_CNAME_TARGET precisa ser um hostname");
  return [{
    name: site.environments.dev.hostname,
    type: "CNAME",
    content: target,
    ttl: 1,
    proxied: process.env.CLOUDFLARE_DEV_CNAME_PROXIED !== "false",
  }];
}

interface ComputedPlan {
  plan: DnsPlan;
  zoneId: string;
}

async function computePlans(flags: Flags, client: CloudflareClient): Promise<{
  site: SiteManifest;
  environment: EnvironmentName;
  plans: ComputedPlan[];
  planId: string;
  additions: DnsRecord[];
}> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  if (!siteId || (environment !== "dev" && environment !== "production")) {
    throw new Error("cloudflare exige --site <id> e --env dev|production");
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) throw new Error(`site não encontrado: ${siteId}`);
  if (isEnvironmentDisabled(site, environment)) {
    throw new Error(`ambiente ${environment} desativado no manifesto do site ${site.id}`);
  }
  const legacy = JSON.parse(await readFile(LEGACY_ZONES, "utf8")) as { zones: DnsLegacySnapshot[] };
  const zoneFilter = stringFlag(flags, "zone");
  const additions = devAddition(site, environment);
  if (environment === "dev" && process.env.CLOUDFLARE_ACCOUNT_ID) {
    const tunnelState = validateTunnelState(JSON.parse(await readFile(TUNNEL_STATE, "utf8")));
    const desired = tunnelState.tunnels.dev;
    if (desired) {
      const tunnel = (await client.listTunnels(process.env.CLOUDFLARE_ACCOUNT_ID))
        .find((item) => !item.deleted && item.name === desired.name);
      if (tunnel) {
        for (const record of tunnelRouteCnames("teintinu.com", tunnel.id, desired.routes)) additions.push(record);
      }
    }
  }
  const plans: ComputedPlan[] = [];
  for (const snapshot of legacy.zones) {
    if (zoneFilter && snapshot.zone !== zoneFilter) continue;
    const found = (await client.listZones([snapshot.zone])).find((zone) => zone.name === snapshot.zone);
    if (!found) throw new Error(`zona ausente no Cloudflare: ${snapshot.zone}`);
    const zoneAdditions = additions.filter((record) => record.name === snapshot.zone || record.name.endsWith(`.${snapshot.zone}`));
    const current = await client.listDnsRecords(found.id);
    const plan = planDnsMigration({
      zone: snapshot.zone,
      legacyRecords: parseZoneFile(snapshot.zone, snapshot.contents),
      currentRecords: current,
      additions: zoneAdditions,
    });
    plans.push({ plan, zoneId: found.id });
  }
  if (plans.length === 0) throw new Error("nenhuma zona DNS selecionada");
  return { site, environment, plans, planId: aggregatePlanId(plans.map((item) => item.plan)), additions };
}

function summarize(plans: ComputedPlan[], planId: string) {
  return {
    planId,
    zones: plans.map(({ plan }) => ({
      zone: plan.zone,
      creates: plan.changes.filter((change) => change.action === "create").length,
      deletes: plan.changes.filter((change) => change.action === "delete").length,
      legacyCount: plan.legacyCount,
      warnings: plan.warnings.slice(0, 20),
      changes: plan.changes.slice(0, 60).map((change) => ({
        action: change.action,
        name: change.record.name,
        type: change.record.type,
        content: change.record.content,
        ttl: change.record.ttl,
        proxied: change.record.proxied,
        reason: change.reason,
      })),
    })),
  };
}

export async function cloudflareCli(flags: Flags, sub: string | undefined): Promise<number> {
  if (sub === "rollback") {
    const snapshotFile = stringFlag(flags, "snapshot-file") ?? join(stringFlag(flags, "snapshot-dir") ?? "", "snapshot.json");
    const snapshot = validateRollbackSnapshot(JSON.parse(await readFile(resolve(snapshotFile), "utf8")));
    const siteId = stringFlag(flags, "site");
    const environment = stringFlag(flags, "env");
    if (siteId && snapshot.site !== siteId) throw new Error("snapshot pertence a outro site");
    if (environment && snapshot.environment !== environment) throw new Error("snapshot pertence a outro ambiente");
    const client = loadClient();
    const result = await rollbackDnsSnapshot(client, snapshot);
    console.log(JSON.stringify({
      ok: true, action: "rollback", site: snapshot.site, environment: snapshot.environment,
      planId: snapshot.fingerprint, ...result,
    }, null, 2));
    return 0;
  }
  if (sub !== "plan" && sub !== "apply") {
    console.error("subcomando Cloudflare desconhecido; use plan, apply ou rollback");
    return 2;
  }
  const client = loadClient();
  const computed = await computePlans(flags, client);
  const summary = summarize(computed.plans, computed.planId);
  if (sub === "plan") {
    console.log(JSON.stringify({
      ok: true, action: "plan", site: computed.site.id, environment: computed.environment,
      devCnameTarget: computed.environment === "dev" ? process.env.CLOUDFLARE_DEV_CNAME_TARGET ?? null : null,
      ...summary,
    }, null, 2));
    return 0;
  }
  const expected = stringFlag(flags, "plan-id");
  if (!expected) {
    console.log(JSON.stringify({ ok: false, action: "apply", detail: "apply exige --plan-id do plano revisado", ...summary }, null, 2));
    return 1;
  }
  if (expected !== computed.planId) {
    console.log(JSON.stringify({ ok: false, action: "apply", detail: "o plano mudou ou o plan-id é inválido; revise novamente", expected, current: computed.planId }, null, 2));
    return 1;
  }
  const snapshot: DnsRollbackSnapshot = {
    schemaVersion: 1,
    site: computed.site.id,
    environment: computed.environment,
    createdAt: new Date().toISOString(),
    fingerprint: computed.planId,
    zones: [],
  };
  try {
    for (const item of computed.plans) {
      const applied = await applyDnsPlan(client, item.zoneId, item.plan);
      snapshot.zones.push({ zone: item.plan.zone, zoneId: item.zoneId, changes: applied });
    }
  } catch (error) {
    const out = stringFlag(flags, "snapshot-out");
    if (out) {
      await writeFile(resolve(out), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    }
    throw error;
  }
  const snapshotOut = stringFlag(flags, "snapshot-out");
  if (snapshotOut) await writeFile(resolve(snapshotOut), `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({
    ok: true,
    action: "apply",
    site: computed.site.id,
    environment: computed.environment,
    ...summary,
    applied: snapshot.zones.map((zone) => ({
      zone: zone.zone,
      changes: zone.changes.map((change) => ({
        action: change.action, recordId: change.recordId, name: change.record.name,
        type: change.record.type, content: change.record.content,
      })),
    })),
    snapshotWritten: Boolean(snapshotOut),
    rollbackHint: snapshot.zones.some((zone) => zone.changes.length > 0)
      ? "use cloudflare_rollback com o run_id deste workflow como snapshot_id"
      : "nenhuma mudança aplicada; não há snapshot para reverter",
  }, null, 2));
  return 0;
}
