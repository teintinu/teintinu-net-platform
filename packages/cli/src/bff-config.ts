import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { buildBffSiteConfig } from "../../bff/src/config.ts";
import { isEnvironmentDisabled, loadAllSites } from "../../core/src/index.ts";
import type { EnvironmentName } from "../../core/src/index.ts";

interface Flags {
  [key: string]: string | boolean | undefined;
}

const SITES = resolve(import.meta.dir, "../../../sites");

function stringFlag(flags: Flags, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] as string : undefined;
}

export async function bffConfigCommand(flags: Flags): Promise<number> {
  const siteId = stringFlag(flags, "site");
  const environment = stringFlag(flags, "env") as EnvironmentName | undefined;
  if (!siteId || (environment !== "dev" && environment !== "production")) {
    console.error("bff config exige --site <id> --env dev|production [--out <arquivo>]");
    return 2;
  }
  const site = (await loadAllSites(SITES)).find((item) => item.id === siteId);
  if (!site) {
    console.error(`site não encontrado: ${siteId}`);
    return 2;
  }
  if (isEnvironmentDisabled(site, environment)) {
    console.error(`ambiente ${environment} desativado no manifesto do site ${site.id}`);
    return 1;
  }
  const config = buildBffSiteConfig(site, environment);
  const output = `${JSON.stringify(config, null, 2)}\n`;
  const out = stringFlag(flags, "out");
  if (out) {
    await mkdir(dirname(resolve(out)), { recursive: true });
    await writeFile(resolve(out), output, "utf8");
    console.log(JSON.stringify({ ok: true, site: site.id, environment, output: resolve(out), routes: config.routes.length }));
  } else {
    process.stdout.write(output);
  }
  return 0;
}
