import type { ProductionGateInput, ProductionGateResult } from "./types.ts";

export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export function parseTag(tag: string): SemVer | null {
  const match = TAG_RE.exec(tag);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

export function classifyBump(previous: string, candidate: string): ProductionGateResult["bump"] {
  const a = parseTag(previous);
  const b = parseTag(candidate);
  if (!a || !b) return "invalid";
  if (b.major > a.major) return "major";
  if (b.major < a.major) return "invalid";
  if (b.minor > a.minor) return "minor";
  if (b.minor < a.minor) return "invalid";
  if (b.patch > a.patch) return "patch";
  return "invalid";
}

/**
 * Production promotion gate. A dev run is valid only for the exact same SHA.
 * A migration needs at least MINOR; a declared breaking change needs MAJOR.
 */
export function evaluateProductionGate(input: ProductionGateInput): ProductionGateResult {
  const failures: string[] = [];
  const warnings: string[] = [];
  const candidate = parseTag(input.candidateTag);
  const previous = input.previousTag ? parseTag(input.previousTag) : null;

  if (!candidate) {
    return { ok: false, bump: "invalid", failures: ["tag de produção inválida; use vMAJOR.MINOR.PATCH"], warnings };
  }
  if (candidate.prerelease) {
    failures.push("produção estável não aceita tag de pré-lançamento");
  }
  if (input.previousTag && !previous) {
    failures.push(`tag de produção anterior inválida: ${input.previousTag}`);
  }

  let bump: ProductionGateResult["bump"] = "initial";
  if (previous && candidate) {
    bump = classifyBump(input.previousTag!, input.candidateTag);
    if (bump === "invalid") {
      failures.push("a nova tag precisa ser maior que a anterior e compatível com a regra SemVer");
    }
  } else if (input.candidateTag !== "v1.0.0") {
    failures.push("o primeiro release de produção deve ser v1.0.0");
  }

  if (input.skipDevGate) {
    warnings.push("site sem ambiente dev: promoção condicionada a backup e smoke de produção antes do corte");
  } else if (!input.devRun) {
    failures.push("não há evidência de execução de dev para este commit");
  } else {
    if (input.devRun.sha !== input.candidateSha) {
      failures.push("o teste de dev é de outro commit/SHA");
    }
    if (input.devRun.conclusion !== "success") {
      failures.push(`dev não está verde (resultado: ${input.devRun.conclusion})`);
    }
    if (!input.devRun.url) warnings.push("execução de dev sem URL de evidência");
  }

  if (input.migrationsAdded && bump === "patch") {
    failures.push("há migration nova: o incremento mínimo é MINOR");
  }
  if (input.breaking && bump !== "major" && bump !== "initial") {
    failures.push("mudança declarada como incompatível exige MAJOR");
  }

  return { ok: failures.length === 0, bump, failures, warnings };
}
