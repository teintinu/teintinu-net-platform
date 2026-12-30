import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { apply } from "../src/index.ts";
import { createPluginTools, type PluginConfig } from "../src/tools.ts";
import { createDefaultRuntime, type PluginRuntime } from "../src/runtime.ts";

const platformRoot = resolve(import.meta.dir, "../../..");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("bundle DSH", () => {
  test("registra exatamente as nove tools e o dispose as remove", () => {
    const registered = new Map<string, () => void>();
    const ctx = {
      tools: {
        register(tool: { name: string }) {
          registered.set(tool.name, () => registered.delete(tool.name));
          return registered.get(tool.name)!;
        },
      },
    };
    const dispose = apply(ctx, { platformRoot, repositories: {} });
    expect([...registered.keys()]).toEqual([
      "hostinger_init", "hostinger_graph", "hostinger_preflight", "hostinger_deploy", "hostinger_status",
      "hostinger_rollback", "cloudflare_inspect", "cloudflare_apply", "cloudflare_rollback",
    ]);
    dispose();
    expect(registered.size).toBe(0);
  });

  test("graph mostra página com vários serviços e consumidores", async () => {
    const tools = createPluginTools(createDefaultRuntime(), { platformRoot });
    const graph = tools.find((tool) => tool.name === "hostinger_graph")!;
    const result = await graph.execute({ site: "ecovila" }) as { ok: boolean; sites: Array<{ pages: Array<{ id: string; services: string[] }> }> };
    expect(result.ok).toBe(true);
    expect(result.sites[0]?.pages.find((page) => page.id === "home")?.services).toContain("ecovila/content");
  });

  test("init escreve workflows e manifesto sem commit e detecta conflito", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hostinger-init-"));
    dirs.push(dir);
    const runtime = createDefaultRuntime();
    const tools = createPluginTools(runtime, { platformRoot });
    const init = tools.find((tool) => tool.name === "hostinger_init")!;
    const first = await init.execute({ site: "portal-cvv", target_dir: dir }) as { ok: boolean; written: string[] };
    expect(first.ok).toBe(true);
    expect(await readFile(join(dir, ".github/workflows/deploy-dev.yml"), "utf8")).toContain("uses: teintinu/teintinu-net-platform/.github/workflows/deploy.yml@main");
    expect(await readFile(join(dir, "deploy/hostinger.site.json"), "utf8")).toContain("\"id\": \"portal-cvv\"");
    await writeFile(join(dir, ".github/workflows/deploy-dev.yml"), "alterado manualmente\n");
    const conflict = await init.execute({ site: "portal-cvv", target_dir: dir }) as { ok: boolean; conflicts: string[] };
    expect(conflict.ok).toBe(false);
    expect(conflict.conflicts[0]).toContain("deploy-dev.yml");
  });

  test("init omite deploy-dev de site com o ambiente desativado", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hostinger-init-disabled-"));
    dirs.push(dir);
    const tools = createPluginTools(createDefaultRuntime(), { platformRoot });
    const init = tools.find((tool) => tool.name === "hostinger_init")!;
    const result = await init.execute({ site: "ecovila", target_dir: dir }) as { ok: boolean; written: string[] };
    expect(result.ok).toBe(true);
    expect(result.written.some((path) => path.endsWith("deploy-dev.yml"))).toBe(false);
    expect(result.written.some((path) => path.endsWith("deploy-prod.yml"))).toBe(true);
  });

  test("verify de DNS resolve os hostnames de produção sem usar token de escrita", async () => {
    const runtime: PluginRuntime = {
      ...createDefaultRuntime(),
      resolveDns: async () => ["187.124.248.88"],
    };
    const tools = createPluginTools(runtime, { platformRoot });
    const inspect = tools.find((tool) => tool.name === "cloudflare_inspect")!;
    const result = await inspect.execute({ mode: "verify" }) as { ok: boolean; hosts: Array<{ hostname: string }> };
    expect(result.ok).toBe(true);
    expect(result.hosts.map((host) => host.hostname)).toContain("ecovila.teintinu.com");
  });
});
