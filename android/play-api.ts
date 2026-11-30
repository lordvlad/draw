// Minimal Google Play Publishing API client shared by play-upload.ts and play-listing.ts.
// Credentials: a service-account JSON key whose account was invited in Play Console (Users and permissions).
//   PLAY_SERVICE_ACCOUNT_JSON  the JSON itself (CI secret), or
//   PLAY_SERVICE_ACCOUNT_FILE  path to it (default ~/.config/teeth/play-service-account.json)
//   PLAY_API_BASE              override the API host (tests only)
import { createSign } from "node:crypto";
import { homedir } from "node:os";

export const pkg = "com.github.lordvlad.draw";
export const json = { "content-type": "application/json" };

interface ServiceAccount { client_email: string; private_key: string; token_uri: string }
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export async function connect() {
  const raw = process.env.PLAY_SERVICE_ACCOUNT_JSON
    ?? await Bun.file(process.env.PLAY_SERVICE_ACCOUNT_FILE ?? `${homedir()}/.config/teeth/play-service-account.json`).text();
  const sa = JSON.parse(raw) as ServiceAccount;
  const now = Math.floor(Date.now() / 1000);
  const claim = { iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: sa.token_uri, iat: now, exp: now + 3000 };
  const unsigned = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify(claim))}`;
  const jwt = `${unsigned}.${b64(createSign("RSA-SHA256").update(unsigned).sign(sa.private_key))}`;
  const res = await fetch(sa.token_uri, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }) });
  const body = await res.json() as { access_token?: string; error?: string; error_description?: string };
  if (!body.access_token) throw new Error(`token request failed: ${body.error} ${body.error_description ?? ""}`);
  const token = body.access_token;

  const base = process.env.PLAY_API_BASE ?? "https://androidpublisher.googleapis.com";
  const api = `${base}/androidpublisher/v3/applications/${pkg}`;
  const upload = `${base}/upload/androidpublisher/v3/applications/${pkg}`;
  async function call<T>(method: string, url: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<T> {
    const r = await fetch(url, { method, body, headers: { authorization: `Bearer ${token}`, ...headers } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${url.replace(api, "").replace(upload, "")} -> ${r.status}: ${text}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
  return { api, upload, call };
}
