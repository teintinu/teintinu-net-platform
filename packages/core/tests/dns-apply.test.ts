import { describe, expect, test } from "bun:test";
import {
  DnsApplyError,
  applyDnsPlan,
  dnsPlanFingerprint,
  planDnsMigration,
  rollbackDnsSnapshot,
} from "../src/index.ts";
import type { CloudflareClient, DnsRecord, DnsRollbackSnapshot } from "../src/index.ts";
import { recordKey } from "../src/dns.ts";

const a: DnsRecord = { name: "www.example.test", type: "A", content: "192.0.2.10", ttl: 300, proxied: false };
const dev: DnsRecord = { name: "dev.example.test", type: "A", content: "192.0.2.20", ttl: 300, proxied: false };

function fakeClient(initial: DnsRecord[]) {
  let nextId = 1;
  const records = initial.map((record) => ({ id: `r${nextId++}`, record }));
  const calls: string[] = [];
  const client = {
    async listDnsRecordResources() {
      return records.map((item) => ({ ...item, record: { ...item.record } }));
    },
    async createDnsRecord(_zoneId: string, record: DnsRecord) {
      calls.push(`create:${record.name}`);
      const id = `r${nextId++}`;
      records.push({ id, record: { ...record } });
      return id;
    },
    async deleteDnsRecord(_zoneId: string, id: string) {
      const item = records.find((record) => record.id === id);
      calls.push(`delete:${item?.record.name}`);
      const index = records.findIndex((record) => record.id === id);
      if (index >= 0) records.splice(index, 1);
    },
  } as unknown as CloudflareClient;
  return { client, records, calls };
}

describe("reconciliador DNS", () => {
  test("aplica somente o diff e o rollback restaura os registros tocados", async () => {
    const fake = fakeClient([a]);
    const plan = planDnsMigration({
      zone: "example.test",
      legacyRecords: [a],
      currentRecords: [a],
      additions: [dev],
    });
    expect(plan.changes.map((change) => change.action)).toEqual(["create"]);
    const before = dnsPlanFingerprint(plan);
    const applied = await applyDnsPlan(fake.client, "zone-1", plan);
    expect(fake.records.map((item) => item.record.name).sort()).toEqual(["dev.example.test", "www.example.test"]);
    expect(applied[0]?.action).toBe("create");
    expect(dnsPlanFingerprint(plan)).toBe(before);
    const snapshot: DnsRollbackSnapshot = {
      schemaVersion: 1, site: "example", environment: "dev", createdAt: new Date().toISOString(),
      fingerprint: before, zones: [{ zone: "example.test", zoneId: "zone-1", changes: applied }],
    };
    const result = await rollbackDnsSnapshot(fake.client, snapshot);
    expect(result.restored).toBe(1);
    expect(fake.records.map((item) => item.record.name)).toEqual(["www.example.test"]);
  });

  test("plano desatualizado falha antes de criar ou apagar", async () => {
    const fake = fakeClient([a]);
    const plan = planDnsMigration({ zone: "example.test", legacyRecords: [a], currentRecords: [], additions: [] });
    const before = fake.records.length;
    await expect(applyDnsPlan(fake.client, "zone-1", plan)).rejects.toBeInstanceOf(DnsApplyError);
    expect(fake.records.length).toBe(before);
  });

  test("rollback não apaga um registro criado que foi editado depois", async () => {
    const fake = fakeClient([]);
    const plan = planDnsMigration({ zone: "example.test", legacyRecords: [], currentRecords: [], additions: [dev] });
    const applied = await applyDnsPlan(fake.client, "zone-1", plan);
    fake.records[0]!.record.content = "192.0.2.99";
    const snapshot: DnsRollbackSnapshot = {
      schemaVersion: 1, site: "example", environment: "dev", createdAt: new Date().toISOString(),
      fingerprint: dnsPlanFingerprint(plan), zones: [{ zone: "example.test", zoneId: "zone-1", changes: applied }],
    };
    await expect(rollbackDnsSnapshot(fake.client, snapshot)).rejects.toThrow("alterado depois");
    expect(fake.records[0]!.record.content).toBe("192.0.2.99");
  });

  test("fingerprint muda quando o diff muda", () => {
    const one = planDnsMigration({ zone: "example.test", legacyRecords: [a], currentRecords: [], additions: [] });
    const two = planDnsMigration({ zone: "example.test", legacyRecords: [a], currentRecords: [a], additions: [dev] });
    expect(dnsPlanFingerprint(one)).not.toBe(dnsPlanFingerprint(two));
    expect(recordKey(a)).toContain("www.example.test");
  });
});
