import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDeploymentArchive } from "../src/packaging.ts";
import { loadAllSites } from "../../core/src/index.ts";

const platformRoot = resolve(import.meta.dir, "../../..");

describe("artefato de deploy com BFF", () => {
  test("adiciona runtime e configuração do BFF sem modificar o checkout", async () => {
    const repo = await mkdtemp(join(tmpdir(), "release-fixture-"));
    const output = await mkdtemp(join(tmpdir(), "release-output-"));
    try {
      await writeFile(join(repo, "package.json"), JSON.stringify({
        name: "fixture", private: true, scripts: { build: "echo frontend" },
      }, null, 2));
      await mkdir(join(repo, "apps/web/dist"), { recursive: true });
      await writeFile(join(repo, "apps/web/dist/index.html"), "<html>fixture</html>");
      execFileSync("git", ["-C", repo, "init", "-q"]);
      execFileSync("git", ["-C", repo, "config", "user.email", "test@example.test"]);
      execFileSync("git", ["-C", repo, "config", "user.name", "Teste"]);
      execFileSync("git", ["-C", repo, "add", "."]);
      execFileSync("git", ["-C", repo, "commit", "-qm", "fixture"]);
      const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const site = (await loadAllSites(join(platformRoot, "sites"))).find((item) => item.id === "ecovila")!;
      const packaged = await createDeploymentArchive({ repo, sha, site, environment: "production", platformRoot });
      expect(packaged.build.rootDirectory).toBeNull();
      expect(packaged.build.entryFile).toBe("hostinger-bff/dist/server.cjs");
      expect(packaged.build.runtime).toBe("bun");
      expect(packaged.script).toContain("hostinger-bff/src/server.ts");
      expect(packaged.script).toContain("--format=cjs");
      expect(packaged.script).toContain("--outfile hostinger-bff/dist/server.cjs");
      const zip = join(output, "artifact.zip");
      await writeFile(zip, packaged.bytes);
      const config = JSON.parse(execFileSync("unzip", ["-p", zip, "hostinger-bff/config.json"], { encoding: "utf8" })) as {
        site: string; environment: string; staticRoot: string; allowDevLogin: boolean;
      };
      expect(config).toMatchObject({
        site: "ecovila", environment: "production", staticRoot: "apps/web/dist", allowDevLogin: false,
      });
      const appPackage = JSON.parse(execFileSync("unzip", ["-p", zip, "package.json"], { encoding: "utf8" })) as {
        scripts: Record<string, string>;
      };
      expect(appPackage.scripts["hostinger:build"]).toContain("bun run --filter web build && bun build hostinger-bff");
      const original = JSON.parse(await readFile(join(repo, "package.json"), "utf8")) as { scripts: Record<string, string> };
      expect(original.scripts["hostinger:build"]).toBeUndefined();
      expect(execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" })).toContain("hostinger-bff/src/server.ts");
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(output, { recursive: true, force: true });
    }
  });
});
