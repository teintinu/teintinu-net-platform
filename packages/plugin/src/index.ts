import { createDefaultRuntime } from "./runtime.ts";
import { createPluginTools, type PluginConfig } from "./tools.ts";

export const name = "hostinger-platform";
export const inject = ["tools"];

/**
 * Plugin de Host do DSH. As nove tools são registradas no contexto atual e
 * removidas pelos disposers devolvidos por ctx.tools.register.
 */
export function apply(ctx: any, config?: Partial<PluginConfig>): () => void {
  if (!config?.platformRoot) {
    throw new Error("hostinger-platform exige config.platformRoot apontando para o projeto hostinger-platform");
  }
  const runtime = createDefaultRuntime();
  const tools = createPluginTools(runtime, config as PluginConfig);
  const disposers: Array<() => void> = [];
  for (const tool of tools) {
    disposers.push(ctx.tools.register(tool));
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose();
      } catch {
        // A descarga continua mesmo se um registro já tiver sido removido.
      }
    }
  };
}

export { createPluginTools, createDefaultRuntime };
export type { PluginConfig };
