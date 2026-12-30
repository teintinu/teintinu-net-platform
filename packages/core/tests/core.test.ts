import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DnsPlanError,
  buildEdgeAuthConfig,
  buildGraph,
  evaluateProductionGate,
  impactedSites,
  loadAllSites,
  loadSecretRegistry,
  missingSecretNames,
  parseZoneFile,
  planDnsMigration,
  recordKey,
  resolveBackendDeployment,
  requiredSecretNames,
  runPreflight,
  selectLegacyRecords,
  tokenSha256,
  validateRegistryCoverage,
  validateSecretRegistry,
  validateSharedServiceContracts,
  validateSiteManifest,
} from "../src/index.ts";
import { validateEdgeConfig } from "../../../infra/gateway/src/edge-auth.ts";
import type { DnsLegacySnapshot, DnsRecord, SiteManifest } from "../src/index.ts";

const root = resolve(import.meta.dir, "../../..");
const sitesDir = resolve(root, "sites");
const registryPath = resolve(root, "secrets/registry.json");
const legacyPath = resolve(root, "dns/legacy-zones.json");

async function loadSites(): Promise<SiteManifest[]> {
  return loadAllSites(sitesDir);
}

async function legacyZones(): Promise<DnsLegacySnapshot[]> {
  const snapshot = JSON.parse(await readFile(legacyPath, "utf8")) as { zones: DnsLegacySnapshot[] };
  return snapshot.zones;
}

describe("governança e grafo", () => {
  test("os três manifests e o registro de secrets são válidos e coerentes", async () => {
    const sites = await loadSites();
    expect(sites.map((site) => site.id)).toEqual(["ecovila", "garagestack", "portal-cvv"]);
    for (const site of sites) expect(validateSiteManifest(site)).toEqual([]);
    expect(validateSharedServiceContracts(sites)).toEqual([]);
    const registry = await loadSecretRegistry(registryPath);
    expect(validateSecretRegistry(registry)).toEqual([]);
    expect(validateRegistryCoverage(registry, sites)).toEqual([]);
  });

  test("registro de secrets rejeita valores explícitos", async () => {
    const registry = await loadSecretRegistry(registryPath);
    const copy = structuredClone(registry) as unknown as { secrets: Array<Record<string, unknown>> };
    copy.secrets[0]!.value = "do-not-store-me";
    expect(validateSecretRegistry(copy).join(" ")).toContain("não pode conter valores");
  });

  test("manifesto rejeita segredo de banco no BFF e rota ampla demais", async () => {
    const site = structuredClone((await loadSites())[0]!);
    site.bff.secrets.push("MONGO_URL");
    const broad = structuredClone((await loadSites())[0]!);
    broad.routes[0]!.path = "/api/*";
    expect(validateSiteManifest(site).join(" ")).toContain("proibido no BFF");
    expect(validateSiteManifest(broad).join(" ")).toContain("amplo demais");
  });

  test("uma página pode usar vários serviços e um serviço pode servir vários sites", async () => {
    const [ecovila] = await loadSites();
    const home = ecovila!.pages.find((page) => page.id === "home");
    expect(home?.services).toEqual(["content", "chat", "suggestions"]);
    const other = structuredClone(ecovila!);
    other.id = "ecovila-other";
    other.title = "Outro site";
    other.productionHostname = "outro.teintinu.com";
    other.environments.dev.hostname = "dev.outro.teintinu.com";
    other.environments.production.hostname = "outro.teintinu.com";
    const graph = buildGraph([ecovila!, other]);
    expect(graph.sharedServices.map((service) => service.id).sort()).toEqual(["chat", "content", "suggestions"]);
    expect(impactedSites(graph, "content")).toEqual(["ecovila", "ecovila-other"]);
  });

  test("backend resolve imagem imutável e exige namespace dev isolado", async () => {
    const ecovila = (await loadSites()).find((site) => site.id === "ecovila")!;
    const deployment = resolveBackendDeployment(ecovila, "dev", "abc1234");
    expect(deployment).toMatchObject({
      site: "ecovila",
      environment: "dev",
      namespace: "ecovila-dev",
      deployment: "ecovila-api",
      container: "api",
      image: "ghcr.io/teintinu/ecovila-api",
      imageTag: "sha-abc1234",
      imageRef: "ghcr.io/teintinu/ecovila-api:sha-abc1234",
      dockerfile: "infra/docker/Dockerfile.kubernetes",
    });
    expect(resolveBackendDeployment(ecovila, "production", "abc1234")).toMatchObject({
      environment: "production",
      namespace: "ecovila",
      manifests: ["deploy/production/kubernetes.yaml"],
    });
    expect(requiredSecretNames(ecovila)).toContain("KUBE_CONFIG_B64");
    expect(requiredSecretNames(ecovila)).toContain("GHCR_PULL_TOKEN");
  });

  test("backend rejeita namespace compartilhado, manifesto fora do repo e ausência de dev", async () => {
    const ecovila = (await loadSites()).find((site) => site.id === "ecovila")!;
    const shared = structuredClone(ecovila);
    shared.backend!.environments.dev!.namespace = "ecovila";
    expect(validateSiteManifest(shared).join(" ")).toContain("terminar com -dev");

    const traversal = structuredClone(ecovila);
    traversal.backend!.environments.dev!.manifests = ["../outro.yaml"];
    expect(validateSiteManifest(traversal).join(" ")).toContain("manifesto de backend inválido");

    const withoutDev = structuredClone(ecovila);
    delete withoutDev.backend!.environments.dev;
    expect(validateSiteManifest(withoutDev).join(" ")).toContain("backend.dev é obrigatório");
  });

  test("backend do Portal CVV resolve segredo de runtime gerado e rejeita chave inválida", async () => {
    const cvv = (await loadSites()).find((site) => site.id === "portal-cvv")!;
    const deployment = resolveBackendDeployment(cvv, "dev", "abcdef0");
    expect(deployment).toMatchObject({
      namespace: "portal-cvv-dev",
      deployment: "portal-cvv-api",
      container: "api",
      secretName: "portal-cvv-dev-secrets",
      secretKeys: ["JWT_SECRET", "VERIFY_SECRET"],
    });
    const badKey = structuredClone(cvv);
    badKey.backend!.environments.dev!.secretKeys = ["jwt-secret"];
    expect(validateSiteManifest(badKey).join(" ")).toContain("chave de secret inválida");
    const missingName = structuredClone(cvv);
    delete missingName.backend!.environments.dev!.secretName;
    expect(validateSiteManifest(missingName).join(" ")).toContain("secretName");
  });

  test("os três backends de dev têm imagem sem tag, manifesto e namespace isolado", async () => {
    const expected: Record<string, string> = {
      ecovila: "ecovila-dev",
      "portal-cvv": "portal-cvv-dev",
      garagestack: "garagestack-dev",
    };
    const sites = await loadSites();
    expect(sites).toHaveLength(3);
    for (const site of sites) {
      expect(site.backend).toBeDefined();
      const deployment = resolveBackendDeployment(site, "dev", "abc1234");
      expect(deployment.namespace).toBe(expected[site.id]);
      expect(deployment.image).not.toMatch(/:[^/]+$/);
      expect(deployment.imageRef).toBe(`${deployment.image}:sha-abc1234`);
      expect(deployment.manifests.length).toBeGreaterThan(0);
    }
  });

  test("edge-auth ignora sites com dev desativado e valida o consumidor ativo", async () => {
    const sites = await loadSites();
    const credentials = Object.fromEntries(sites.map((site) => [
      site.id,
      {
        tokenSha256: tokenSha256(`token-${site.id}-dev`),
        identitySigningSecret: `identity-${site.id}-`.padEnd(40, "x"),
      },
    ]));
    const config = buildEdgeAuthConfig(sites, "dev", credentials, {
      ticketSigningSecret: "t".repeat(40),
    });
    expect(config.consumers.map((consumer) => consumer.id)).toEqual([
      "portal-cvv-dev-bff",
    ]);
    const portal = config.consumers.find((consumer) => consumer.site === "portal-cvv")!;
    expect(portal.routes).toContainEqual({
      method: "POST",
      path: "/api/softphone/heartbeat",
    });
    expect(portal.routes).toContainEqual({ method: "POST", path: "/api/softphone/encerrar" });
    expect(portal.routes).toContainEqual({ method: "GET", path: "/api/ajuda/download" });
    expect(portal.routes.some((route) => route.requiresUser)).toBe(false);
    expect(portal.identitySigningSecret).toBe(`identity-portal-cvv-`.padEnd(40, "x"));
    expect(portal.ticketRoutes).toEqual([{ method: "GET", path: "/ws" }]);
    expect(() => validateEdgeConfig(config)).not.toThrow();
    const withoutCvv = { ...credentials };
    delete withoutCvv["portal-cvv"];
    expect(() => buildEdgeAuthConfig(sites, "dev", withoutCvv, {
      ticketSigningSecret: "t".repeat(40),
    })).toThrow("credenciais ausentes");
    const disabled = structuredClone(sites);
    disabled.find((site) => site.id === "portal-cvv")!.disabledEnvironments = ["dev"];
    expect(() => buildEdgeAuthConfig(disabled, "dev", credentials, {
      ticketSigningSecret: "t".repeat(40),
    })).toThrow("nenhum site para gerar o edge-auth");
  });

  test("manifesto só aceita ambientes conhecidos e sem repetição em disabledEnvironments", async () => {
    const site = (await loadSites()).find((item) => item.id === "portal-cvv")!;
    expect(validateSiteManifest({ ...site, disabledEnvironments: ["dev", "dev"] }).join(" ")).toContain("duplicado");
    expect(validateSiteManifest({ ...site, disabledEnvironments: ["qa"] }).join(" ")).toContain("somente dev e production");
  });
});

describe("SemVer e gate de produção", () => {
  const base = {
    previousTag: "v1.0.0",
    candidateTag: "v1.1.0",
    candidateSha: "abc123",
    devRun: { sha: "abc123", conclusion: "success" as const, url: "https://example.test/run/1" },
    migrationsAdded: false,
    breaking: false,
  };

  test("MINOR com migration é permitido quando dev está verde na mesma SHA", () => {
    expect(evaluateProductionGate({ ...base, migrationsAdded: true }).ok).toBe(true);
  });

  test("PATCH com migration falha", () => {
    const result = evaluateProductionGate({ ...base, candidateTag: "v1.0.1", migrationsAdded: true });
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toContain("migration");
  });

  test("tag de pré-lançamento não é promovida para produção estável", () => {
    const result = evaluateProductionGate({
      previousTag: "v1.0.0",
      candidateTag: "v1.1.0-rc.1",
      candidateSha: "abc",
      devRun: { sha: "abc", conclusion: "success", url: "https://example.test/run/rc" },
      migrationsAdded: false,
      breaking: false,
    });
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toContain("pré-lançamento");
  });

  test("dev de outra SHA ou vermelho bloqueia", () => {
    expect(evaluateProductionGate({ ...base, devRun: { sha: "other", conclusion: "success" } }).ok).toBe(false);
    expect(evaluateProductionGate({ ...base, devRun: { sha: "abc123", conclusion: "failure" } }).ok).toBe(false);
  });

  test("primeiro release precisa ser v1.0.0 e breaking exige MAJOR", () => {
    expect(evaluateProductionGate({ ...base, previousTag: null, candidateTag: "v1.1.0" }).ok).toBe(false);
    expect(evaluateProductionGate({ ...base, previousTag: "v1.0.0", candidateTag: "v1.1.0", breaking: true }).ok).toBe(false);
    expect(evaluateProductionGate({ ...base, previousTag: "v1.0.0", candidateTag: "v2.0.0", breaking: true }).ok).toBe(true);
  });
});

describe("DNS-first", () => {
  test("parser preserva registros e expande nomes relativos conforme o BIND", async () => {
    const zones = await legacyZones();
    const hoda = zones.find((zone) => zone.zone === "hoda5.com")!;
    const parsed = selectLegacyRecords("hoda5.com", parseZoneFile("hoda5.com", hoda.contents));
    expect(parsed.length).toBe(5);
    expect(parsed.some((record) => record.type === "NS" && record.name === "hoda5.com")).toBe(false);
    expect(parsed.find((record) => record.name === "k8s.hoda5.com")?.content).toBe("187.124.248.88");

    const teintinu = zones.find((zone) => zone.zone === "teintinu.com")!;
    const parsedTin = selectLegacyRecords("teintinu.com", parseZoneFile("teintinu.com", teintinu.contents));
    expect(parsedTin.some((record) => record.name === "portal-cvv.teintinu.com")).toBe(true);
    // O arquivo legado usa nomes parecidos com FQDN sem ponto final; o BIND os torna relativos.
    expect(parsedTin.some((record) => record.name === "ns1.hoda5.com.teintinu.com")).toBe(true);
    expect(parsedTin.some((record) => record.type === "NS" || record.name === "teintinu.com")).toBe(false);
  });

  test("plano inicial só cria registros legados e não remove nem altera alvos", async () => {
    const zones = await legacyZones();
    const zone = zones.find((item) => item.zone === "teintinu.com")!;
    const legacy = parseZoneFile("teintinu.com", zone.contents);
    const plan = planDnsMigration({ zone: "teintinu.com", legacyRecords: legacy, currentRecords: [] });
    expect(plan.desiredCount).toBe(plan.legacyCount);
    expect(plan.changes.every((change) => change.action === "create")).toBe(true);
    expect(plan.changes.some((change) => change.record.type === "NS" && change.record.name === "teintinu.com")).toBe(false);
    const legacySet = new Set(selectLegacyRecords("teintinu.com", legacy).map(recordKey));
    for (const record of selectLegacyRecords("teintinu.com", legacy)) {
      expect(plan.changes.some((change) => change.action === "create" && recordKey(change.record) === recordKey(record))).toBe(true);
    }
    expect(legacySet.size).toBe(plan.legacyCount);
  });

  test("adicionar dev.portal-cvv não altera registros legados", async () => {
    const zones = await legacyZones();
    const legacy = parseZoneFile("teintinu.com", zones.find((zone) => zone.zone === "teintinu.com")!.contents);
    const addition: DnsRecord = {
      name: "dev.portal-cvv.teintinu.com",
      type: "CNAME",
      content: "example.hostingersite.com",
      ttl: 300,
      proxied: false,
    };
    const plan = planDnsMigration({ zone: "teintinu.com", legacyRecords: legacy, currentRecords: [], additions: [addition] });
    expect(plan.desiredCount).toBe(plan.legacyCount + 1);
    expect(plan.changes.some((change) => change.record.name === "dev.portal-cvv.teintinu.com")).toBe(true);
    expect(plan.changes.filter((change) => change.action === "delete")).toEqual([]);
  });

  test("addition conflitante com registro legado é rejeitada", async () => {
    const zones = await legacyZones();
    const legacy = parseZoneFile("teintinu.com", zones.find((zone) => zone.zone === "teintinu.com")!.contents);
    expect(() => planDnsMigration({
      zone: "teintinu.com",
      legacyRecords: legacy,
      currentRecords: [],
      additions: [{ name: "portal-cvv.teintinu.com", type: "A", content: "203.0.113.10", ttl: 300, proxied: false }],
    })).toThrow(DnsPlanError);
  });

  test("registros atuais fora do escopo geram aviso, não exclusão", async () => {
    const zones = await legacyZones();
    const legacy = parseZoneFile("hoda5.com", zones.find((zone) => zone.zone === "hoda5.com")!.contents);
    const current: DnsRecord[] = [{ name: "outro.hoda5.com", type: "A", content: "203.0.113.9", ttl: 300, proxied: false }];
    const plan = planDnsMigration({ zone: "hoda5.com", legacyRecords: legacy, currentRecords: current });
    expect(plan.changes.filter((change) => change.action === "delete")).toEqual([]);
    expect(plan.warnings.join(" ")).toContain("outro.hoda5.com");
  });
});

describe("preflight", () => {
  test("dev exige árvore limpa, secrets por nome e plano Cloudflare verificado", async () => {
    const site = (await loadSites()).find((item) => item.id === "portal-cvv")!;
    const availableSecretNames = requiredSecretNames(site);
    const deps = {
      git: { clean: true, branch: "main", head: "abc123" },
      availableSecretNames,
      cloudflare: { ok: true, detail: "plano sem alteração de alvos legados" },
      registryIssues: [],
    };
    expect(runPreflight(site, "dev", deps).ok).toBe(true);
    expect(missingSecretNames(availableSecretNames, availableSecretNames.slice(1))).toEqual([availableSecretNames[0]!]);
    const broken = runPreflight(site, "dev", {
      ...deps,
      availableSecretNames: availableSecretNames.filter((name) => name !== "HOSTINGER_API_TOKEN"),
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.find((check) => check.id === "secrets")?.ok).toBe(false);
    expect(broken.checks.find((check) => check.id === "bff-env")?.ok).toBe(false);
    const disabled = runPreflight(site, "dev", deps);
    const blocked = structuredClone(site);
    blocked.disabledEnvironments = ["dev"];
    expect(runPreflight(blocked, "dev", deps).checks.find((check) => check.id === "environment-enabled")?.ok).toBe(false);
    expect(disabled.ok).toBe(true);
  });

  test("produção exige tag, v1.0.0 inicial e dev verde na mesma SHA", async () => {
    const site = (await loadSites()).find((item) => item.id === "portal-cvv")!;
    const deps = {
      git: { clean: true, branch: "main", head: "abc123" },
      availableSecretNames: requiredSecretNames(site),
      cloudflare: { ok: true },
      registryIssues: [],
      candidateTag: "v1.0.0",
      previousTag: null,
      devRun: { sha: "abc123", conclusion: "success" as const, url: "https://example.test/run/1" },
      migrationsAdded: true,
      breaking: false,
    };
    expect(runPreflight(site, "production", deps).ok).toBe(true);
    expect(runPreflight(site, "production", { ...deps, devRun: { ...deps.devRun, sha: "stale" } }).ok).toBe(false);
    expect(runPreflight(site, "production", { ...deps, candidateTag: "v0.9.0" }).ok).toBe(false);
  });
});
