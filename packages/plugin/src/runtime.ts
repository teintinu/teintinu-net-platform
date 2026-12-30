import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { promisify } from "node:util";
import * as dns from "node:dns/promises";

const execFileAsync = promisify(execFile);

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface PluginRuntime {
  env: Record<string, string | undefined>;
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  sleep(ms: number): Promise<void>;
  resolveDns(name: string, type: "A" | "CNAME" | "TXT"): Promise<string[]>;
}

export function createDefaultRuntime(env: Record<string, string | undefined> = process.env): PluginRuntime {
  return {
    env,
    async exec(command, args, options = {}) {
      try {
        const result = await execFileAsync(command, args, {
          cwd: options.cwd,
          env: (options.env ?? env) as NodeJS.ProcessEnv,
          timeout: options.timeoutMs ?? 300_000,
          maxBuffer: 16 * 1024 * 1024,
          encoding: "utf8",
        });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        return {
          code: typeof failure.code === "number" ? failure.code : 1,
          stdout: failure.stdout ?? "",
          stderr: failure.stderr ?? failure.message ?? String(error),
        };
      }
    },
    readFile: (path) => readFile(path, "utf8"),
    writeFile: (path, content) => writeFile(path, content, "utf8"),
    mkdir: async (path) => { await mkdir(path, { recursive: true }); },
    async exists(path) {
      try {
        await access(path, constants.F_OK);
        return true;
      } catch {
        return false;
      }
    },
    fetch: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    async resolveDns(name, type) {
      try {
        if (type === "A") return await dns.resolve4(name);
        if (type === "CNAME") return await dns.resolveCname(name);
        return await dns.resolveTxt(name).then((rows) => rows.map((row) => row.join("")));
      } catch {
        return [];
      }
    },
  };
}
