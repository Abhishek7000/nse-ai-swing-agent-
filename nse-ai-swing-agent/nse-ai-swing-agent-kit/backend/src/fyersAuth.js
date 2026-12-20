import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const API = "https://api-t1.fyers.in/api/v3";
const STATE_TTL = 5 * 60_000;

function readFyersConfig(env = process.env) {
  const appId = env.FYERS_APP_ID?.trim();
  const secret = env.FYERS_SECRET_KEY?.trim();
  const redirectUri = env.FYERS_REDIRECT_URI?.trim();
  if (!appId || !secret || !redirectUri) throw new Error("FYERS_APP_ID, FYERS_SECRET_KEY and FYERS_REDIRECT_URI are required.");
  let url;
  try { url = new URL(redirectUri); } catch { throw new Error("FYERS_REDIRECT_URI must be a valid URL."); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    || url.username || url.password || url.search || url.hash || url.pathname !== "/api/auth/fyers/callback") {
    throw new Error("FYERS_REDIRECT_URI must be HTTPS or localhost HTTP and use /api/auth/fyers/callback without query parameters.");
  }
  return { appId, secret, redirectUri };
}

function nextExpiry(now) {
  const local = new Date(now + 330 * 60_000);
  let cutoff = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 1, 0);
  if (cutoff <= now) cutoff += 86400_000;
  return cutoff;
}

class FyersAuth {
  constructor({ config, fetchImpl = globalThis.fetch, now = Date.now, onLogout = () => {} }) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.onLogout = onLogout;
    this.session = null;
    this.pending = null;
  }

  authorizationUrl() {
    const state = randomBytes(32).toString("hex");
    this.pending = { state, expiresAt: this.now() + STATE_TTL };
    const url = new URL(`${API}/generate-authcode`);
    url.search = new URLSearchParams({
      client_id: this.config.appId,
      redirect_uri: this.config.redirectUri,
      response_type: "code",
      state,
    }).toString();
    return url.toString();
  }

  async complete({ state, code }) {
    const pending = this.pending;
    this.pending = null;
    const expected = Buffer.from(pending?.state || "", "utf8");
    const actual = Buffer.from(typeof state === "string" ? state : "", "utf8");
    if (!pending || this.now() >= pending.expiresAt || actual.length !== expected.length
      || !timingSafeEqual(expected, actual) || typeof code !== "string" || !code || code.length > 8192) {
      throw Object.assign(new Error("Invalid or expired FYERS authorization callback."), { status: 400 });
    }
    let response;
    try {
      response = await this.fetchImpl(`${API}/validate-authcode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          appIdHash: createHash("sha256").update(`${this.config.appId}:${this.config.secret}`).digest("hex"),
          code,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw Object.assign(new Error("FYERS authorization service is unreachable."), { status: 502 });
    }
    let body;
    try { body = await response.json(); } catch { throw Object.assign(new Error("FYERS returned invalid authorization data."), { status: 502 }); }
    if (!response.ok || body?.s !== "ok" || typeof body.access_token !== "string" || !body.access_token) {
      throw Object.assign(new Error("FYERS authorization was rejected."), { status: 502 });
    }
    this.session = { token: body.access_token, expiresAt: nextExpiry(this.now()) };
    return this.getStatus();
  }

  getStatus() {
    if (this.session && this.now() >= this.session.expiresAt) this.logout();
    return { authenticated: Boolean(this.session), expiresAt: this.session ? new Date(this.session.expiresAt).toISOString() : null };
  }

  authorization() {
    if (!this.getStatus().authenticated) throw Object.assign(new Error("FYERS authentication is required."), { status: 503 });
    return `${this.config.appId}:${this.session.token}`;
  }

  logout() {
    const wasAuthenticated = Boolean(this.session);
    this.session = null;
    this.pending = null;
    if (wasAuthenticated) this.onLogout();
  }
}

export { FyersAuth, nextExpiry, readFyersConfig };
