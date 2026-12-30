import { createHash, createPublicKey, randomBytes, verify as verifyJwt } from "node:crypto";

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: string;
  allowedEmails?: string[];
  allowedDomains?: string[];
}

export interface OidcTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  expiresAt: number;
}

export interface OidcClaims {
  sub: string;
  email: string;
  roles: string[];
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

interface Jwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class OidcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OidcError";
  }
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function randomToken(bytes = 32): string {
  return base64url(new Uint8Array(randomBytes(bytes)));
}

function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function rolesFrom(claims: Record<string, unknown>): string[] {
  const realm = claims.realm_access && typeof claims.realm_access === "object"
    ? (claims.realm_access as { roles?: unknown }).roles
    : undefined;
  const source = Array.isArray(claims.roles) ? claims.roles : realm;
  if (!Array.isArray(source)) return [];
  return source.filter((role): role is string => typeof role === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(role)).slice(0, 20);
}

/**
 * Cliente OIDC authorization code + PKCE. Só aceita ID token RS256 de JWKS do
 * emissor configurado; nunca aceita token sem assinatura ou `alg: none`.
 */
export class OidcProvider {
  private readonly config: OidcConfig;
  private readonly fetchImpl: FetchLike;
  private discoveryCache?: { value: Discovery; expiresAt: number };
  private jwksCache?: { value: Jwk[]; expiresAt: number };

  constructor(config: OidcConfig, fetchImpl: FetchLike = fetch) {
    const issuer = config.issuer.replace(/\/+$/, "");
    if (!validEndpoint(`${issuer}/.well-known/openid-configuration`)) throw new OidcError("OIDC_ISSUER inválido");
    if (!config.clientId || !config.clientSecret) throw new OidcError("OIDC_CLIENT_ID/SECRET ausentes");
    if (!validEndpoint(config.redirectUri)) throw new OidcError("OIDC_REDIRECT_URI inválido");
    const emails = (config.allowedEmails ?? []).map((email) => email.trim().toLowerCase()).filter(Boolean);
    const domains = (config.allowedDomains ?? []).map((domain) => domain.trim().toLowerCase()).filter(Boolean);
    if (emails.length === 0 && domains.length === 0) {
      throw new OidcError("OIDC exige allowlist explícita de e-mail ou domínio");
    }
    this.config = { ...config, issuer, allowedEmails: emails, allowedDomains: domains };
    this.fetchImpl = fetchImpl;
  }

  private async discovery(): Promise<Discovery> {
    if (this.discoveryCache && this.discoveryCache.expiresAt > Date.now()) return this.discoveryCache.value;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.config.issuer}/.well-known/openid-configuration`, {
        headers: { accept: "application/json" },
      });
    } catch {
      throw new OidcError("não foi possível consultar a descoberta OIDC");
    }
    const document = await response.json().catch(() => null) as Partial<Discovery> | null;
    if (!response.ok || !document || document.issuer !== this.config.issuer ||
      !validEndpoint(document.authorization_endpoint) || !validEndpoint(document.token_endpoint) ||
      !validEndpoint(document.jwks_uri)) {
      throw new OidcError("documento de descoberta OIDC inválido");
    }
    const value = document as Discovery;
    this.discoveryCache = { value, expiresAt: Date.now() + 300_000 };
    return value;
  }

  async begin(returnTo = "/"): Promise<{ url: string; transaction: OidcTransaction }> {
    const discovery = await this.discovery();
    const state = randomToken();
    const nonce = randomToken(24);
    const codeVerifier = randomToken(48);
    const challenge = base64url(new Uint8Array(createHash("sha256").update(codeVerifier).digest()));
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", this.config.scopes ?? "openid profile email");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return {
      url: url.toString(),
      transaction: { state, nonce, codeVerifier, returnTo, expiresAt: Math.floor(Date.now() / 1000) + 600 },
    };
  }

  private async jwks(force = false): Promise<Jwk[]> {
    if (!force && this.jwksCache && this.jwksCache.expiresAt > Date.now()) return this.jwksCache.value;
    const discovery = await this.discovery();
    const response = await this.fetchImpl(discovery.jwks_uri, { headers: { accept: "application/json" } });
    const body = await response.json().catch(() => null) as { keys?: Jwk[] } | null;
    if (!response.ok || !Array.isArray(body?.keys)) throw new OidcError("JWKS OIDC indisponível");
    this.jwksCache = { value: body.keys, expiresAt: Date.now() + 300_000 };
    return body.keys;
  }

  private async verifyIdToken(idToken: string, nonce: string, forceJwks = false): Promise<Record<string, unknown> | null> {
    const parts = idToken.split(".");
    if (parts.length !== 3) return null;
    let header: { alg?: unknown; kid?: unknown };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as typeof header;
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (header.alg !== "RS256") return null;
    const keys = await this.jwks(forceJwks);
    const candidates = keys.filter((key) => key.kty === "RSA" && key.n && key.e && key.use !== "enc" &&
      (header.kid === undefined || key.kid === header.kid));
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
    const signature = Buffer.from(parts[2]!, "base64url");
    const verified = candidates.some((key) => {
      try {
        return verifyJwt("RSA-SHA256", signingInput, createPublicKey({ key: key as never, format: "jwk" }), signature);
      } catch {
        return false;
      }
    });
    if (!verified) return null;
    const now = Math.floor(Date.now() / 1000);
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== this.config.issuer || !audience.includes(this.config.clientId) ||
      typeof claims.exp !== "number" || claims.exp <= now - 30 ||
      (typeof claims.iat === "number" && claims.iat > now + 60) ||
      claims.nonce !== nonce || typeof claims.sub !== "string" || claims.sub.length === 0) return null;
    return claims;
  }

  async complete(transaction: OidcTransaction, code: string): Promise<OidcClaims> {
    const discovery = await this.discovery();
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      code_verifier: transaction.codeVerifier,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(discovery.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
      });
    } catch {
      throw new OidcError("falha ao trocar o código OIDC");
    }
    const token = await response.json().catch(() => null) as { id_token?: unknown } | null;
    if (!response.ok || !token || typeof token.id_token !== "string") throw new OidcError("provedor OIDC não retornou ID token");
    let claims = await this.verifyIdToken(token.id_token, transaction.nonce);
    if (!claims) claims = await this.verifyIdToken(token.id_token, transaction.nonce, true);
    if (!claims) throw new OidcError("ID token inválido");

    const rawEmail = typeof claims.email === "string" ? claims.email
      : typeof claims.preferred_username === "string" ? claims.preferred_username : "";
    if (claims.email_verified === false) throw new OidcError("e-mail do ID token não foi verificado");
    const email = rawEmail.trim().toLowerCase();
    const at = email.lastIndexOf("@");
    if (!email || at <= 0 || at === email.length - 1) throw new OidcError("ID token sem e-mail");
    const domain = email.slice(at + 1);
    const allowed = (this.config.allowedEmails ?? []).includes(email) || (this.config.allowedDomains ?? []).includes(domain);
    if (!allowed) throw new OidcError("usuário fora da allowlist OIDC");
    return { sub: claims.sub as string, email, roles: rolesFrom(claims) };
  }
}
