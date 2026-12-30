export type BffEnvironment = "dev" | "production";

export interface IdentityAssertionPayload {
  v: 1;
  aud: string;
  sub: string;
  roles: string[];
  site: string;
  environment: BffEnvironment;
  method: string;
  path: string;
  iat: number;
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function sign(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
}

async function verify(data: string, signature: string, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  try {
    return await crypto.subtle.verify("HMAC", key, fromBase64url(signature), encoder.encode(data));
  } catch {
    return false;
  }
}

/**
 * Cria a asserção que acompanha o token de serviço do BFF. A asserção é curta,
 * vinculada ao consumidor, método e rota, e nunca substitui o token do gateway.
 */
export async function signIdentityAssertion(payload: IdentityAssertionPayload, secret: string): Promise<string> {
  if (secret.length < 32) throw new Error("segredo de identidade precisa de pelo menos 32 caracteres");
  const body = base64url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${await sign(body, secret)}`;
}

export async function verifyIdentityAssertion(
  assertion: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<IdentityAssertionPayload | null> {
  const [body, signature] = assertion.split(".");
  if (!body || !signature) return null;
  if (!(await verify(body, signature, secret))) return null;
  let payload: IdentityAssertionPayload;
  try {
    payload = JSON.parse(decoder.decode(fromBase64url(body))) as IdentityAssertionPayload;
  } catch {
    return null;
  }
  if (payload.v !== 1 || !Number.isFinite(payload.exp) || payload.exp <= nowSeconds ||
    payload.exp > nowSeconds + 120 || typeof payload.sub !== "string" || !Array.isArray(payload.roles)) {
    return null;
  }
  return payload;
}
