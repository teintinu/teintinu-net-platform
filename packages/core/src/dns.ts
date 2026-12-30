import type { DnsChange, DnsPlan, DnsRecord } from "./types.ts";

export class DnsPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsPlanError";
  }
}

export class DnsParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DnsParseError";
  }
}

const SUPPORTED = new Set(["A", "AAAA", "CNAME", "NS", "MX", "TXT"]);

function stripComment(line: string): string {
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "\"") quoted = !quoted;
    if (char === ";" && !quoted) return line.slice(0, i);
  }
  return line;
}

function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  const push = (): void => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };
  for (const char of line) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    if (char === "\"") {
      quoted = !quoted;
      current += char;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      push();
      continue;
    }
    current += char;
  }
  push();
  return tokens;
}

function statements(contents: string): string[] {
  const result: string[] = [];
  let buffer = "";
  let depth = 0;
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    let quoted = false;
    for (const char of line) {
      if (char === "\"") quoted = !quoted;
      if (!quoted && char === "(") depth++;
      if (!quoted && char === ")") depth--;
    }
    buffer += `${buffer ? " " : ""}${line.replace(/[()]/g, " ")}`;
    if (depth <= 0) {
      result.push(buffer.trim());
      buffer = "";
      depth = 0;
    }
  }
  if (buffer.trim()) result.push(buffer.trim());
  return result;
}

function normalizeName(name: string, origin: string): string {
  const lower = name.trim().toLowerCase();
  if (lower === "@") return origin;
  if (lower.endsWith(".")) return lower.slice(0, -1);
  return `${lower}.${origin}`;
}

function decodeTxt(tokens: string[]): string {
  let result = "";
  let quoted = false;
  let current = "";
  for (const token of tokens) {
    if (token.startsWith("\"") && token.endsWith("\"") && token.length >= 2) {
      result += result && !quoted ? " " : "";
      result += token.slice(1, -1).replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
      continue;
    }
    current += `${current ? " " : ""}${token}`;
  }
  if (current) result += `${result ? " " : ""}${current}`;
  return result;
}

/**
 * Parse the subset of BIND used by the current zones and by the migration.
 * Unsupported record types fail closed instead of being silently dropped.
 */
export function parseZoneFile(zone: string, contents: string): DnsRecord[] {
  const originDefault = zone.toLowerCase().replace(/\.$/, "");
  let origin = originDefault;
  let defaultTtl = 3600;
  let lastOwner = origin;
  const records: DnsRecord[] = [];

  for (const statement of statements(contents)) {
    const tokens = tokenize(statement);
    if (tokens.length === 0) continue;
    if (tokens[0] === "$ORIGIN") {
      if (!tokens[1]) throw new DnsParseError("$ORIGIN sem valor");
      origin = tokens[1].toLowerCase().replace(/\.$/, "");
      continue;
    }
    if (tokens[0] === "$TTL") {
      const ttl = Number(tokens[1]);
      if (!Number.isInteger(ttl) || ttl <= 0) throw new DnsParseError(`$TTL inválido: ${statement}`);
      defaultTtl = ttl;
      continue;
    }

    let index = 0;
    const first = tokens[0]!.toUpperCase();
    const firstIsMeta = SUPPORTED.has(first) || first === "SOA" || first === "IN" || /^\d+$/.test(first);
    let owner = lastOwner;
    if (!firstIsMeta) {
      owner = normalizeName(tokens[0]!, origin);
      lastOwner = owner;
      index = 1;
    }

    let ttl = defaultTtl;
    if (tokens[index] && /^\d+$/.test(tokens[index]!)) {
      ttl = Number(tokens[index]);
      index++;
    }
    if (tokens[index]?.toUpperCase() === "IN" || tokens[index]?.toUpperCase() === "CH") index++;
    const type = tokens[index]?.toUpperCase();
    if (!type) throw new DnsParseError(`registro sem tipo: ${statement}`);
    index++;
    const rdata = tokens.slice(index);
    if (!ttl || ttl < 0) throw new DnsParseError(`TTL inválido em ${statement}`);

    if (type === "SOA") continue;
    if (!SUPPORTED.has(type)) throw new DnsParseError(`tipo de registro não suportado no planejador DNS: ${type}`);

    const base = { name: owner, ttl, proxied: false } as const;
    if (type === "A" || type === "AAAA") {
      if (rdata.length !== 1) throw new DnsParseError(`registro ${type} inválido em ${statement}`);
      records.push({ ...base, type, content: rdata[0]!.toLowerCase() });
    } else if (type === "CNAME" || type === "NS") {
      if (rdata.length !== 1) throw new DnsParseError(`registro ${type} inválido em ${statement}`);
      records.push({ ...base, type, content: normalizeName(rdata[0]!, origin) });
    } else if (type === "MX") {
      if (rdata.length !== 2 || !/^\d+$/.test(rdata[0]!)) throw new DnsParseError(`registro MX inválido em ${statement}`);
      records.push({ ...base, type, content: normalizeName(rdata[1]!, origin), priority: Number(rdata[0]) });
    } else if (type === "TXT") {
      if (rdata.length === 0) throw new DnsParseError(`registro TXT inválido em ${statement}`);
      records.push({ ...base, type, content: decodeTxt(rdata) });
    }
  }
  return records;
}

export function normalizeDnsRecord(record: DnsRecord, zone: string): DnsRecord {
  const origin = zone.toLowerCase().replace(/\.$/, "");
  const name = record.name === "@" ? origin : record.name.toLowerCase().replace(/\.$/, "");
  const content = record.type === "CNAME" || record.type === "NS" || record.type === "MX"
    ? record.content.toLowerCase().replace(/\.$/, "")
    : record.content;
  return {
    name,
    type: record.type,
    content,
    ttl: record.ttl,
    proxied: record.proxied,
    ...(record.type === "MX" ? { priority: record.priority ?? 10 } : {}),
  };
}

export function recordKey(record: DnsRecord): string {
  return JSON.stringify([record.name, record.type, record.content, record.priority ?? null]);
}

export function selectLegacyRecords(zone: string, records: DnsRecord[]): DnsRecord[] {
  const origin = zone.toLowerCase().replace(/\.$/, "");
  return records
    .map((record) => normalizeDnsRecord(record, zone))
    .filter((record) => !(record.type === "NS" && record.name === origin))
    .sort((a, b) => recordKey(a).localeCompare(recordKey(b)));
}

export interface DnsPlanInput {
  zone: string;
  legacyRecords: DnsRecord[];
  currentRecords?: DnsRecord[];
  additions?: DnsRecord[];
}

export function planDnsMigration(input: DnsPlanInput): DnsPlan {
  const zone = input.zone.toLowerCase().replace(/\.$/, "");
  if (!zone || zone.includes("/")) throw new DnsPlanError("zona inválida");
  const legacy = selectLegacyRecords(zone, input.legacyRecords);
  const additions = (input.additions ?? []).map((record) => normalizeDnsRecord(record, zone));
  const warnings: string[] = [];
  const legacyKeys = new Set(legacy.map(recordKey));
  const managedNames = new Set([...legacy, ...additions].map((record) => record.name));

  for (const addition of additions) {
    const sameNameType = [...legacy, ...additions]
      .filter((record) => record !== addition && record.name === addition.name && record.type === addition.type)
      .map(recordKey);
    if (sameNameType.length > 0 && !legacyKeys.has(recordKey(addition))) {
      const legacyAtName = legacy.filter((record) => record.name === addition.name && record.type === addition.type);
      if (legacyAtName.length > 0 && !legacyAtName.some((record) => recordKey(record) === recordKey(addition))) {
        throw new DnsPlanError(`addition alteraria registro legado: ${addition.name} ${addition.type}`);
      }
    }
  }

  const desiredMap = new Map<string, DnsRecord>();
  for (const record of [...legacy, ...additions]) {
    if (record.type === "NS" && record.name === zone) {
      throw new DnsPlanError("o plano não pode gravar NS do ápice; nameservers são do Cloudflare");
    }
    desiredMap.set(recordKey(record), record);
  }
  const current = (input.currentRecords ?? []).map((record) => normalizeDnsRecord(record, zone));
  const currentMap = new Map<string, DnsRecord>();
  for (const record of current) {
    if (record.type === "NS" && record.name === zone) continue;
    currentMap.set(recordKey(record), record);
  }

  for (const key of legacyKeys) {
    if (!desiredMap.has(key)) throw new DnsPlanError(`registro legado não preservado: ${key}`);
  }

  const changes: DnsChange[] = [];
  for (const [key, record] of desiredMap) {
    if (!currentMap.has(key)) {
      changes.push({ action: "create", record, reason: legacyKeys.has(key) ? "preserva registro legado" : "adiciona registro de dev" });
    }
  }
  for (const [key, record] of currentMap) {
    if (desiredMap.has(key)) continue;
    if (managedNames.has(record.name)) {
      changes.push({ action: "delete", record, reason: "registro fora do estado desejado em nome gerenciado" });
    } else {
      warnings.push(`registro atual fora do escopo não será tocado: ${record.name} ${record.type} ${record.content}`);
    }
  }
  changes.sort((a, b) => `${a.action}:${recordKey(a.record)}`.localeCompare(`${b.action}:${recordKey(b.record)}`));

  return {
    zone,
    changes,
    desiredCount: desiredMap.size,
    legacyCount: legacy.length,
    currentCount: currentMap.size,
    warnings,
  };
}
