import type { DevRunEvidence, FetchLike } from "./types.ts";

interface ActionsRun {
  id: number;
  status: string;
  conclusion: string | null;
  head_sha: string;
  html_url?: string;
}

export class GitHubApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

/**
 * Procura uma execução de deploy de dev concluída com sucesso para a SHA exata.
 * Ausência de execução retorna null; o gate de produção falha fechado.
 */
export async function findDevRun(options: {
  repository: string;
  workflow: string;
  sha: string;
  token: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}): Promise<DevRunEvidence | null> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repository)) throw new GitHubApiError("repositório GitHub inválido", 0);
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(options.workflow)) throw new GitHubApiError("workflow inválido", 0);
  if (!/^[0-9a-f]{40}$/.test(options.sha)) throw new GitHubApiError("SHA inválida", 0);
  const base = (options.baseUrl ?? "https://api.github.com").replace(/\/$/, "");
  const response = await (options.fetchImpl ?? fetch)(
    `${base}/repos/${options.repository}/actions/workflows/${encodeURIComponent(options.workflow)}/runs?head_sha=${options.sha}&status=completed&per_page=30`,
    {
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  const body = await response.json().catch(() => null) as { workflow_runs?: ActionsRun[] } | null;
  if (!response.ok || !Array.isArray(body?.workflow_runs)) {
    throw new GitHubApiError(`GitHub API ${response.status} ao consultar execuções de dev`, response.status);
  }
  const matching = body.workflow_runs.filter((run) => run.head_sha === options.sha);
  const successful = matching.find((run) => run.conclusion === "success");
  if (successful) {
    return { sha: options.sha, conclusion: "success", ...(successful.html_url ? { url: successful.html_url } : {}) };
  }
  const failed = matching.find((run) => run.conclusion === "failure" || run.conclusion === "cancelled" || run.conclusion === "skipped");
  if (failed && (failed.conclusion === "failure" || failed.conclusion === "cancelled" || failed.conclusion === "skipped")) {
    return { sha: options.sha, conclusion: failed.conclusion, ...(failed.html_url ? { url: failed.html_url } : {}) };
  }
  return null;
}
