interface AccessConfig {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUDIENCE?: string;
}

interface AccessKey extends JsonWebKey {
  kid: string;
}

const rsa = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
let cachedKeys:
  { issuer: string; until: number; keys: Map<string, CryptoKey> } | undefined;

function decodeBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid JWT segment");
  return Uint8Array.from(
    atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (character) => character.charCodeAt(0),
  );
}

function isAccessKey(key: unknown): key is AccessKey {
  return (
    typeof key === "object" &&
    key !== null &&
    "kid" in key &&
    typeof key.kid === "string" &&
    "kty" in key &&
    key.kty === "RSA" &&
    "alg" in key &&
    key.alg === "RS256" &&
    "use" in key &&
    key.use === "sig"
  );
}

async function signingKey(issuer: string, kid: string) {
  if (cachedKeys?.issuer === issuer && cachedKeys.until > Date.now()) {
    return cachedKeys.keys.get(kid);
  }
  // Only public keys are cached. Never forward the caller's JWT or cookies.
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {
    redirect: "error",
  });
  if (!response.ok) return undefined;
  const { keys } = (await response.json()) as { keys?: unknown };
  if (!Array.isArray(keys)) return undefined;
  const imported = new Map<string, CryptoKey>();
  for (const key of keys as unknown[]) {
    if (!isAccessKey(key)) continue;
    imported.set(
      key.kid,
      await crypto.subtle.importKey("jwk", key, rsa, false, ["verify"]),
    );
  }
  cachedKeys = { issuer, until: Date.now() + 60_000, keys: imported };
  return imported.get(kid);
}

export async function accessEmail(request: Request, config: AccessConfig) {
  const team = config.ACCESS_TEAM_DOMAIN?.toLowerCase();
  const domain =
    /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com)$/.exec(
      team ?? "",
    )?.[1];
  const audience = config.ACCESS_AUDIENCE;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!domain || !audience?.trim() || !token) return null;
  const issuer = `https://${domain}`;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedClaims, encodedSignature] = parts;

  try {
    const header = JSON.parse(
      decoder.decode(decodeBase64Url(encodedHeader)),
    ) as Record<string, unknown>;
    if (
      header.alg !== "RS256" ||
      typeof header.kid !== "string" ||
      !header.kid ||
      "crit" in header
    ) {
      return null;
    }
    const claims = JSON.parse(
      decoder.decode(decodeBase64Url(encodedClaims)),
    ) as Record<string, unknown>;
    const now = Date.now() / 1000;
    if (
      claims.iss !== issuer ||
      claims.type !== "app" ||
      !(
        claims.aud === audience ||
        (Array.isArray(claims.aud) && claims.aud.includes(audience))
      ) ||
      typeof claims.exp !== "number" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= now ||
      (claims.nbf !== undefined &&
        (typeof claims.nbf !== "number" ||
          !Number.isSafeInteger(claims.nbf) ||
          claims.nbf > now)) ||
      // Cloudflare's signed application `email` is verified by the identity provider.
      // Service tokens have no email; the standard application token need not carry email_verified.
      typeof claims.email !== "string" ||
      !/^[^\s@]+@[^\s@]+$/.test(claims.email) ||
      (claims.email_verified !== undefined && claims.email_verified !== true)
    ) {
      return null;
    }
    const signature = decodeBase64Url(encodedSignature);
    const key = await signingKey(issuer, header.kid);
    if (
      !key ||
      !(await crypto.subtle.verify(
        rsa,
        key,
        signature,
        encoder.encode(`${encodedHeader}.${encodedClaims}`),
      ))
    ) {
      return null;
    }
    return claims.exp > Date.now() / 1000 ? claims.email : null;
  } catch {
    return null;
  }
}
