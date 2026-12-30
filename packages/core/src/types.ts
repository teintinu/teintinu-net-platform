export type EnvironmentName = "dev" | "production";

/** Assinatura de fetch injetável, sem depender de propriedades extras do runtime. */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type AuthMode = "public" | "session" | "service-token" | "ticket" | "access" | "app";

export interface EnvironmentSpec {
  hostname: string;
  site: string;
  workflow: string;
  trigger: "branch" | "tag";
}

export interface PageSpec {
  id: string;
  title?: string;
  services: string[];
}

export interface ServiceSpec {
  id: string;
  owner: string;
  contract: string;
  healthPath?: string;
  realtimePath?: string;
}

export interface RouteSpec {
  id: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  service: string;
  auth: AuthMode;
}

export interface BffSpec {
  runtime: "bun";
  secrets: string[];
  /** Permite que o dev emita ticket de WebSocket sem sessão BFF, pois o app autentica no próprio protocolo. Nunca vale em produção. */
  allowAnonymousTicketInDev?: boolean;
  /** Exige Basic Auth no BFF de dev, mesmo sem rotas de sessão. Nunca vale em produção. */
  basicAuthInDev?: boolean;
  /**
   * O app autentica no próprio backend (OIDC/cookies/tokens). O BFF não cria sessão
   * nem OIDC: apenas encaminha cookies, Authorization e WebSocket ao gateway.
   */
  appAuth?: boolean;
  /** Como o BFF e o frontend são montados no build gerenciado do Hostinger. */
  build: {
    rootDirectory: string;
    bffDirectory: string;
    staticRoot: string;
    baseBuildCommand: string;
    packageManager: "bun" | "pnpm" | "npm";
    nodeVersion: 18 | 20 | 22 | 24;
    /** Variáveis não secretas necessárias no build do frontend (validadas só por nome). */
    env?: string[];
  };
}

export interface BackendEnvironmentSpec {
  namespace: string;
  /** Manifestos Kubernetes relativos à raiz do repositório do app. */
  manifests: string[];
  /** Secret Kubernetes usado pelo backend do ambiente. */
  secretName?: string;
  /** Chaves geradas aleatoriamente pelo workflow quando o Secret ainda não existe. */
  secretKeys?: string[];
}

/** Contrato para construir e implantar o backend do app no cluster. */
export interface BackendSpec {
  /** Repositório OCI sem tag, por exemplo ghcr.io/teintinu/ecovila-api. */
  image: string;
  dockerfile: string;
  context?: string;
  deployment: string;
  container: string;
  environments: Partial<Record<EnvironmentName, BackendEnvironmentSpec>>;
}

export interface BackendDeployment {
  site: string;
  environment: EnvironmentName;
  namespace: string;
  deployment: string;
  container: string;
  image: string;
  imageTag: string;
  imageRef: string;
  dockerfile: string;
  context: string;
  manifests: string[];
  secretName?: string;
  secretKeys: string[];
}

export interface SiteManifest {
  schemaVersion: 1;
  id: string;
  title: string;
  repository: string;
  localPath?: string;
  productionHostname: string;
  environments: Record<EnvironmentName, EnvironmentSpec>;
  /** Ambientes mantidos apenas para referência; nenhum deploy ou plano pode provisioná-los. */
  disabledEnvironments?: EnvironmentName[];
  bff: BffSpec;
  backend?: BackendSpec;
  /** Caminhos versionados que contêm migrations; usados no gate de release. */
  migrations?: string[];
  pages: PageSpec[];
  services: ServiceSpec[];
  routes: RouteSpec[];
  notes?: string[];
}

export interface DnsLegacySnapshot {
  zone: string;
  contents: string;
  importedAt?: string;
}

export interface DnsRecord {
  name: string;
  type: "A" | "AAAA" | "CNAME" | "NS" | "MX" | "TXT";
  content: string;
  ttl: number;
  proxied: boolean;
  priority?: number;
}

export interface DnsChange {
  action: "create" | "delete";
  record: DnsRecord;
  reason: string;
}

export interface DnsPlan {
  zone: string;
  changes: DnsChange[];
  desiredCount: number;
  legacyCount: number;
  currentCount: number;
  warnings: string[];
}

export interface DevRunEvidence {
  sha: string;
  conclusion: "success" | "failure" | "cancelled" | "skipped" | "unknown";
  url?: string;
}

export interface ProductionGateInput {
  previousTag: string | null;
  candidateTag: string;
  candidateSha: string;
  devRun: DevRunEvidence | null;
  /** Apps sem dev validam produção por backup/smoke operacionais antes do corte. */
  skipDevGate?: boolean;
  migrationsAdded: boolean;
  breaking: boolean;
}

export interface ProductionGateResult {
  ok: boolean;
  bump: "initial" | "patch" | "minor" | "major" | "invalid";
  failures: string[];
  warnings: string[];
}

export interface SecretRegistryEntry {
  name: string;
  purpose: string;
  owner: string;
  environments: EnvironmentName[];
  stores: Array<"github-environment" | "hostinger-env" | "kubernetes" | "recovery-vault" | "dsh-credential">;
  scope: string;
  rotationDays: number;
  lastRotated?: string;
  nextReview?: string;
  procedure: string;
}

export interface SecretRegistry {
  schemaVersion: 1;
  secrets: SecretRegistryEntry[];
}

export interface PreflightCheck {
  id: string;
  severity: "error" | "warning";
  ok: boolean;
  detail: string;
}

export interface PreflightResult {
  ok: boolean;
  site: string;
  environment: EnvironmentName;
  checks: PreflightCheck[];
}
