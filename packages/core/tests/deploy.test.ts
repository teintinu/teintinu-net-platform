import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  HostingerClient,
  HostingerConfigError,
  bffEnvironmentRequirements,
  evaluateReleaseGate,
  findDevRun,
  loadAllSites,
  migrationFilesFor,
  validateBuildConfig,
} from "../src/index.ts";
import type { SiteManifest } from "../src/index.ts";

const root = resolve(import.meta.dir, "../../..");
const sha = "a".repeat(40);

describe("cliente Hostinger", () => {
  test("envia por TUS em blocos, inicia build e só declara sucesso após completed", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; bodySize: number }> = [];
    let polled = 0;
    const fakeFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const headers = new Headers(init.headers);
      const body = init.body instanceof Uint8Array ? init.body : new Uint8Array();
      calls.push({ url, method: init.method ?? "GET", headers, bodySize: body.length });
      if (url.endsWith("/api/hosting/v1/files/upload-urls")) {
        return Response.json({ data: { url: "https://upload.test/tus", auth_key: "auth", rest_auth_key: "rest" } });
      }
      if (url.startsWith("https://upload.test/tus/")) {
        if (init.method === "POST") return new Response(null, { status: 201 });
        return new Response(null, {
          status: 204,
          headers: { "upload-offset": String(Number(headers.get("upload-offset")) + body.length) },
        });
      }
      if (url.includes("/nodejs/builds") && init.method === "POST") {
        return Response.json({ data: { uuid: "build-1", state: "pending" } });
      }
      if (url.endsWith("/nodejs/builds/build-1")) {
        polled++;
        return Response.json({ data: { uuid: "build-1", state: polled > 2 ? "completed" : "running" } });
      }
      if (url.endsWith("/nodejs/builds/build-1/logs")) return Response.json({ data: { logs: "ok", lines: 1 } });
      throw new Error(`URL inesperada: ${url}`);
    }) as typeof fetch;
    const client = new HostingerClient({ token: "hostinger-secret-token", fetchImpl: fakeFetch, sleep: async () => {} });
    const upload = await client.createUploadUrl("u123", "dev.example.test");
    const bytes = new TextEncoder().encode("1234567");
    const sent = await client.uploadArchive(upload, "releases/site.zip", bytes, 3);
    expect(sent.uploadedBytes).toBe(7);
    const patches = calls.filter((call) => call.method === "PATCH");
    expect(patches.map((call) => call.headers.get("upload-offset"))).toEqual(["0", "3", "6"]);
    for (const call of patches) expect(call.headers.get("x-auth")).toBe("auth");
    const config = validateBuildConfig({
      nodeVersion: 22, appType: "other", packageManager: "bun", runtime: "bun",
      buildScript: "build", entryFile: "dist/server.js", outputDirectory: "dist",
    });
    const build = await client.startBuild("u123", "dev.example.test", config, "releases/site.zip", "deploy dev");
    expect(build.uuid).toBe("build-1");
    const finished = await client.waitForBuild("u123", "dev.example.test", "build-1", { pollMs: 1 });
    expect(finished.ok).toBe(true);
    expect(finished.build.state).toBe("completed");
  });

  test("build failed devolve logs e nunca afirma sucesso", async () => {
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/nodejs/builds/build-2")) return Response.json({ data: { uuid: "build-2", state: "failed" } });
      if (url.endsWith("/nodejs/builds/build-2/logs")) return Response.json({ data: { logs: "falhou", lines: 1 } });
      throw new Error("URL inesperada");
    }) as typeof fetch;
    const client = new HostingerClient({ token: "t", fetchImpl: fakeFetch, sleep: async () => {} });
    const result = await client.waitForBuild("u", "example.test", "build-2", { pollMs: 1 });
    expect(result.ok).toBe(false);
    expect(result.logs).toContain("falhou");
  });

  test("configuração de build inválida falha antes de qualquer chamada", () => {
    expect(() => validateBuildConfig({ nodeVersion: 16 })).toThrow(HostingerConfigError);
    expect(() => validateBuildConfig({ nodeVersion: 22, buildScript: null, outputDirectory: "dist" })).toThrow("outputDirectory exige buildScript");
  });

  test("lista somente nomes de variáveis do BFF, sem ler valores mascarados", async () => {
    const fakeFetch = (async () => Response.json({ data: { env_vars: [
      { key: "BFF_GATEWAY_TOKEN", value: "********" },
      { key: "BACKEND_BASE_URL", value: "********" },
      { key: "BFF_GATEWAY_TOKEN", value: "********" },
    ] } })) as unknown as typeof fetch;
    const client = new HostingerClient({ token: "t", fetchImpl: fakeFetch });
    expect(await client.listEnvironmentVariableNames("u123", "dev.example.test")).toEqual([
      "BACKEND_BASE_URL", "BFF_GATEWAY_TOKEN",
    ]);
  });
});

describe("gate de release no GitHub", () => {
  test("usa a SHA exata e não confunde execução de outro commit", async () => {
    const fakeFetch = (async () => Response.json({
      workflow_runs: [
        { id: 1, status: "completed", conclusion: "success", head_sha: "b".repeat(40), html_url: "https://github.test/run/1" },
      ],
    })) as unknown as typeof fetch;
    const run = await findDevRun({
      repository: "teintinu/condominio", workflow: "deploy-dev.yml", sha, token: "t", fetchImpl: fakeFetch,
    });
    expect(run).toBeNull();
  });

  test("migration nova em PATCH bloqueia, ainda que dev esteja verde", async () => {
    const sites = await loadAllSites(resolve(root, "sites"));
    const site = sites.find((item) => item.id === "portal-cvv") as SiteManifest;
    expect(migrationFilesFor(site, ["portal/backend/src/migrations/001-nova.ts"]).length).toBe(1);
    const result = evaluateReleaseGate({
      site,
      candidateTag: "v1.0.1",
      candidateSha: sha,
      previousTag: "v1.0.0",
      changedPaths: ["portal/backend/src/migrations/001-nova.ts"],
      devRun: { sha, conclusion: "success", url: "https://github.test/run/2" },
    });
    expect(result.ok).toBe(false);
    expect(result.migrationsAdded).toBe(true);
    expect(result.failures.join(" ")).toContain("MINOR");
  });

  test("MINOR com migration e dev verde na mesma SHA passa", async () => {
    const sites = await loadAllSites(resolve(root, "sites"));
    const site = sites.find((item) => item.id === "portal-cvv")!;
    const result = evaluateReleaseGate({
      site,
      candidateTag: "v1.1.0",
      candidateSha: sha,
      previousTag: "v1.0.0",
      changedPaths: ["portal/backend/src/migrations/001-nova.ts", "portal/frontend/src/app.tsx"],
      devRun: { sha, conclusion: "success", url: "https://github.test/run/3" },
    });
    expect(result.ok).toBe(true);
    expect(result.bump).toBe("minor");
  });

  test("site com dev desativado dispensa devRun e exige backup/smoke operacionais", async () => {
    const sites = await loadAllSites(resolve(root, "sites"));
    const site = sites.find((item) => item.id === "ecovila")!;
    const result = evaluateReleaseGate({
      site,
      candidateTag: "v1.0.0",
      candidateSha: sha,
      previousTag: null,
      changedPaths: [],
      devRun: null,
    });
    expect(result.ok).toBe(true);
    expect(result.warnings.join(" ")).toContain("backup e smoke de produção");
  });

  test("o snapshot legado permanece intacto e contém as duas zonas", async () => {
    const snapshot = JSON.parse(await readFile(resolve(root, "dns/legacy-zones.json"), "utf8")) as { zones: Array<{ zone: string }> };
    expect(snapshot.zones.map((zone) => zone.zone).sort()).toEqual(["hoda5.com", "teintinu.com"]);
  });
});

describe("requisitos de ambiente do BFF", () => {
  test("dev com sessão exige login sintético; produção exige OIDC e uma allowlist", async () => {
    const sites = await loadAllSites(resolve(root, "sites"));
    const ecovila = sites.find((site) => site.id === "ecovila")!;
    const portal = sites.find((site) => site.id === "portal-cvv")!;
    expect(bffEnvironmentRequirements(ecovila, "dev").required).not.toContain("BFF_DEV_LOGIN_TOKEN");
    expect(bffEnvironmentRequirements(portal, "dev").required).not.toContain("BFF_DEV_LOGIN_TOKEN");
    expect(bffEnvironmentRequirements(portal, "dev").required).toContain("VITE_GOOGLE_CLIENT_ID");
    expect(bffEnvironmentRequirements(portal, "dev").required).not.toContain("BFF_BASIC_AUTH_PASSWORD");
    expect(portal.bff.basicAuthInDev).toBeUndefined();
    expect(bffEnvironmentRequirements(portal, "production").required).toContain("VITE_GOOGLE_CLIENT_ID");
    expect(bffEnvironmentRequirements(portal, "production").required).not.toContain("BFF_BASIC_AUTH_PASSWORD");
    const withSession = structuredClone(portal);
    withSession.routes.push({ id: "session", method: "GET", path: "/api/session", service: "portal-core", auth: "session" });
    const dev = bffEnvironmentRequirements(withSession, "dev");
    expect(dev.required).toContain("BFF_DEV_LOGIN_TOKEN");
    expect(dev.required).toContain("VITE_WS_URL");
    expect(dev.required).toContain("VITE_GOOGLE_CLIENT_ID");
    expect(dev.required).not.toContain("OIDC_CLIENT_SECRET");
    const production = bffEnvironmentRequirements(withSession, "production");
    expect(production.required).toEqual(expect.arrayContaining(["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]));
    expect(production.oneOf).toEqual([["OIDC_ALLOWED_EMAILS", "OIDC_ALLOWED_DOMAINS"]]);
  });
});
