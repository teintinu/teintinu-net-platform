import { createHash } from "node:crypto";
import { CloudflareApiError, CloudflareClient } from "./cloudflare.ts";
import { recordKey } from "./dns.ts";
import type { DnsChange, DnsPlan, DnsRecord, EnvironmentName } from "./types.ts";

export interface AppliedDnsChange {
  action: "create" | "delete";
  record: DnsRecord;
  recordId: string;
}

export interface DnsRollbackZone {
  zone: string;
  zoneId: string;
  changes: AppliedDnsChange[];
}

export interface DnsRollbackSnapshot {
  schemaVersion: 1;
  site: string;
  environment: EnvironmentName;
  createdAt: string;
  fingerprint: string;
  zones: DnsRollbackZone[];
}

/** Impressão digital estável do plano; amarra a execução ao diff revisado. */
export function dnsPlanFingerprint(plan: DnsPlan): string {
  const changes = plan.changes.map((change) => ({
    action: change.action,
    name: change.record.name,
    type: change.record.type,
    content: change.record.content,
    ttl: change.record.ttl,
    proxied: change.record.proxied,
    priority: change.record.priority ?? null,
  }));
  return createHash("sha256")
    .update(JSON.stringify({ zone: plan.zone, changes }))
    .digest("hex");
}

export class DnsApplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsApplyError";
  }
}

function sameRecord(a: DnsRecord, b: DnsRecord): boolean {
  return recordKey(a) === recordKey(b);
}

/**
 * Aplica somente as criações/remoções explícitas do plano. Registros fora do
 * plano nunca são tocados. Derivação de estado exige abortar antes de executar.
 */
export async function applyDnsPlan(
  client: CloudflareClient,
  zoneId: string,
  plan: DnsPlan,
): Promise<AppliedDnsChange[]> {
  const before = await client.listDnsRecordResources(zoneId);
  for (const change of plan.changes) {
    const matches = before.filter((item) => sameRecord(item.record, change.record));
    if (change.action === "create" && matches.length > 0) {
      throw new DnsApplyError(`registro já existe; plano desatualizado: ${change.record.name} ${change.record.type}`);
    }
    if (change.action === "delete" && matches.length !== 1) {
      throw new DnsApplyError(`registro a remover não tem correspondência única: ${change.record.name} ${change.record.type}`);
    }
  }
  const applied: AppliedDnsChange[] = [];
  for (const change of plan.changes) {
    if (change.action === "create") {
      const id = await client.createDnsRecord(zoneId, change.record);
      applied.push({ action: "create", record: change.record, recordId: id });
    } else {
      const resource = before.find((item) => sameRecord(item.record, change.record))!;
      await client.deleteDnsRecord(zoneId, resource.id);
      applied.push({ action: "delete", record: change.record, recordId: resource.id });
    }
  }
  return applied;
}

/**
 * Desfaz apenas as mudanças registradas no snapshot. Se um registro criado foi
 * alterado depois, a restauração para em vez de apagar a versão mais nova.
 */
export async function rollbackDnsSnapshot(
  client: CloudflareClient,
  snapshot: DnsRollbackSnapshot,
): Promise<{ restored: number; skipped: number }> {
  let restored = 0;
  let skipped = 0;
  for (const zone of [...snapshot.zones].reverse()) {
    let current = await client.listDnsRecordResources(zone.zoneId);
    for (const change of [...zone.changes].reverse()) {
      const byId = current.find((item) => item.id === change.recordId);
      const equalRecords = current.filter((item) => sameRecord(item.record, change.record));
      if (change.action === "create") {
        if (!byId) {
          skipped++;
          continue;
        }
        if (!sameRecord(byId.record, change.record)) {
          throw new DnsApplyError(`registro criado foi alterado depois do deploy: ${change.record.name} ${change.record.type}`);
        }
        await client.deleteDnsRecord(zone.zoneId, byId.id);
        current = current.filter((item) => item.id !== byId.id);
        restored++;
      } else {
        if (equalRecords.length > 0) {
          skipped++;
          continue;
        }
        try {
          const id = await client.createDnsRecord(zone.zoneId, change.record);
          current.push({ id, record: change.record });
          restored++;
        } catch (error) {
          if (error instanceof CloudflareApiError) throw new DnsApplyError("falha ao recriar registro do snapshot");
          throw error;
        }
      }
    }
  }
  return { restored, skipped };
}

export function validateRollbackSnapshot(value: unknown): DnsRollbackSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new DnsApplyError("snapshot inválido");
  const input = value as Partial<DnsRollbackSnapshot>;
  if (input.schemaVersion !== 1 || typeof input.site !== "string" || typeof input.environment !== "string" || !Array.isArray(input.zones)) {
    throw new DnsApplyError("snapshot de DNS inválido ou de versão não suportada");
  }
  for (const zone of input.zones) {
    if (typeof zone.zone !== "string" || typeof zone.zoneId !== "string" || !Array.isArray(zone.changes)) {
      throw new DnsApplyError("zona inválida no snapshot");
    }
    for (const change of zone.changes) {
      if ((change.action !== "create" && change.action !== "delete") || typeof change.recordId !== "string" || !change.record) {
        throw new DnsApplyError("mudança inválida no snapshot");
      }
    }
  }
  return input as DnsRollbackSnapshot;
}
