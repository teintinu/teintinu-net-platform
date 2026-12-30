import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBffSiteConfig } from "../../bff/src/config.ts";
import type { HostingerBuildConfig } from "../../core/src/index.ts";
import type { EnvironmentName, SiteManifest } from "../../core/src/index.ts";

export interface DeploymentArchiveInput {
  repo: string;
  sha: string;
  site: SiteManifest;
  environment: EnvironmentName;
  platformRoot: string;
}

export interface DeploymentArchive {
  bytes: Uint8Array;
  build: HostingerBuildConfig;
  bffConfigPath: string;
  script: string;
}

/**
 * Monta o artefato que o Hostinger vai construir: aplicação no commit pedido,
 * runtime do BFF e configuração derivada do manifesto. O repositório do app
 * não é modificado; tudo acontece em um diretório temporário.
 */
export async function createDeploymentArchive(input: DeploymentArchiveInput): Promise<DeploymentArchive> {
  const spec = input.site.bff.build;
  const temp = await mkdtemp(join(tmpdir(), "hostinger-release-"));
  try {
    const tarPath = join(temp, "app.tar");
    execFileSync("git", ["-C", input.repo, "archive", "--format=tar", `--output=${tarPath}`, input.sha], { stdio: "pipe" });
    const appDir = join(temp, "app");
    await mkdir(appDir, { recursive: true });
    execFileSync("tar", ["-xf", tarPath, "-C", appDir], { stdio: "pipe" });

    const buildRoot = resolve(appDir, spec.rootDirectory);
    const bffDir = resolve(buildRoot, spec.bffDirectory);
    await mkdir(bffDir, { recursive: true });
    await cp(resolve(input.platformRoot, "packages/bff/src"), join(bffDir, "src"), { recursive: true });
    await writeFile(join(bffDir, "package.json"), `${JSON.stringify({
      name: "hostinger-bff", version: "0.1.0", private: true, type: "commonjs",
    }, null, 2)}\n`);
    const bffConfig = buildBffSiteConfig(input.site, input.environment, { staticRoot: spec.staticRoot });
    const bffConfigFile = join(bffDir, "config.json");
    await writeFile(bffConfigFile, `${JSON.stringify(bffConfig, null, 2)}\n`);

    const packagePath = join(buildRoot, "package.json");
    let packageJson: { scripts?: Record<string, string> };
    try {
      packageJson = JSON.parse(await readFile(packagePath, "utf8")) as { scripts?: Record<string, string> };
    } catch {
      throw new Error(`package.json ausente ou inválido em bff.build.rootDirectory: ${spec.rootDirectory || "."}`);
    }
    const script = `${spec.baseBuildCommand} && bun build ${spec.bffDirectory}/src/server.ts --outfile ${spec.bffDirectory}/dist/server.cjs --target bun --format=cjs`;
    packageJson.scripts = { ...(packageJson.scripts ?? {}), "hostinger:build": script };
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

    const zipPath = join(temp, "site.zip");
    execFileSync("zip", ["-qr", zipPath, "."], { cwd: appDir, stdio: "pipe" });
    const bytes = new Uint8Array(await readFile(zipPath));
    const build: HostingerBuildConfig = {
      nodeVersion: spec.nodeVersion,
      appType: "other",
      rootDirectory: spec.rootDirectory || null,
      outputDirectory: null,
      buildScript: "hostinger:build",
      entryFile: `${spec.bffDirectory}/dist/server.cjs`,
      packageManager: spec.packageManager,
      runtime: "bun",
    };
    return { bytes, build, bffConfigPath: `${spec.bffDirectory}/config.json`, script };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
