import { createHmac, timingSafeEqual } from "node:crypto";
import { createRateLimiter } from "./rateLimiter.js";

const API_BASE = "https://apiconnect.angelone.in";

class SessionExpiredError extends Error {
  constructor(message = "Angel One session expired. Authenticate again.") {
    super(message);
    this.name = "SessionExpiredError";
    this.status = 401;
  }
}

function decodeBase32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const normalized = value.toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  if (!normalized || [...normalized].some((character) => !alphabet.includes(character))) {
    throw new TypeError("ANGEL_ONE_TOTP_SECRET must be a valid base32 secret.");
  }
  let bits = "";
  for (const character of normalized) {
    bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    bytes.push(Number.parseInt(bits.slice(index, index + 8), 2));
  }
  return Buffer.from(bytes);
}

function generateTotp(secret, timestamp = Date.now(), periodSeconds = 30, digits = 6) {
  if (!Number.isFinite(timestamp) || !Number.isInteger(periodSeconds) || periodSeconds < 1) {
    throw new TypeError("TOTP timestamp and period must be valid.");
  }
  const counter = Math.floor(timestamp / 1000 / periodSeconds);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % (10 ** digits);
  return String(code).padStart(digits, "0");
}

function parseTokenExpiry(jwtToken) {
  try {
    const payload = JSON.parse(Buffer.from(jwtToken.split(".")[1], "base64url").toString("utf8"));
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function readAngelOneConfig(environment = process.env) {
  const required = [
    "ANGEL_ONE_API_KEY",
    "ANGEL_ONE_CLIENT_CODE",
    "ANGEL_ONE_PIN",
    "ANGEL_ONE_TOTP_SECRET",
  ];
  const missing = required.filter((name) => !environment[name]?.trim());
  if (missing.length) {
    throw new Error(`Missing required backend environment variables: ${missing.join(", ")}.`);
  }
  return {
    apiKey: environment.ANGEL_ONE_API_KEY.trim(),
    clientCode: environment.ANGEL_ONE_CLIENT_CODE.trim(),
    pin: environment.ANGEL_ONE_PIN.trim(),
    totpSecret: environment.ANGEL_ONE_TOTP_SECRET.trim(),
    localIp: environment.ANGEL_ONE_LOCAL_IP?.trim() || "127.0.0.1",
    publicIp: environment.ANGEL_ONE_PUBLIC_IP?.trim() || "127.0.0.1",
    macAddress: environment.ANGEL_ONE_MAC_ADDRESS?.trim() || "00:00:00:00:00:00",
  };
}

class SmartApiAuth {
  constructor({
    config = readAngelOneConfig(),
    fetchImpl = globalThis.fetch,
    now = Date.now,
    baseUrl = API_BASE,
    onSessionExpired = () => {},
    rateLimit = createRateLimiter({ limits: [{ requests: 1, windowMs: 1000 }] }),
  } = {}) {
    if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required.");
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.onSessionExpired = onSessionExpired;
    this.rateLimit = rateLimit;
    this.session = null;
    this.refreshing = null;
  }

  getStatus() {
    const valid = Boolean(this.session && this.session.expiresAt > this.now());
    return {
      authenticated: valid,
      expiresAt: valid ? new Date(this.session.expiresAt).toISOString() : null,
    };
  }

  async login() {
    const response = await this.#request(
      "/rest/auth/angelbroking/user/v1/loginByPassword",
      {
        clientcode: this.config.clientCode,
        password: this.config.pin,
        totp: generateTotp(this.config.totpSecret, this.now()),
      },
    );
    const data = response.data;
    if (!data?.jwtToken || !data?.refreshToken || !data?.feedToken) {
      throw new Error("Angel One authentication response was missing required session tokens.");
    }
    const expiresAt = parseTokenExpiry(data.jwtToken);
    if (expiresAt === null || expiresAt <= this.now()) {
      throw new Error("Angel One returned an invalid or expired JWT token.");
    }
    this.session = {
      jwtToken: data.jwtToken,
      refreshToken: data.refreshToken,
      feedToken: data.feedToken,
      expiresAt,
    };
    return this.getStatus();
  }

  async ensureSession() {
    if (!this.session) throw new SessionExpiredError("Angel One session is not authenticated.");
    if (this.session.expiresAt <= this.now()) {
      await this.#refreshSession();
    } else if (this.session.expiresAt - this.now() <= 60_000) {
      await this.#refreshSession();
    }
    if (!this.session || this.session.expiresAt <= this.now()) {
      this.#expire();
      throw new SessionExpiredError();
    }
    return { ...this.session };
  }

  async logout() {
    if (!this.session) return { loggedOut: true };
    const jwtToken = this.session.jwtToken;
    try {
      await this.#request(
        "/rest/secure/angelbroking/user/v1/logout",
        { clientcode: this.config.clientCode },
        jwtToken,
        false,
      );
      return { loggedOut: true };
    } finally {
      this.#expire();
    }
  }

  invalidateSession() {
    this.#expire();
  }

  async #refreshSession() {
    if (this.refreshing) return this.refreshing;
    const previous = this.session;
    this.refreshing = (async () => {
      try {
        const response = await this.#request(
          "/rest/auth/angelbroking/jwt/v1/generateTokens",
          { refreshToken: previous.refreshToken },
          previous.jwtToken,
        );
        const data = response.data;
        const jwtToken = data?.jwtToken;
        const expiresAt = jwtToken && parseTokenExpiry(jwtToken);
        if (!jwtToken || !data?.feedToken || expiresAt === null || expiresAt <= this.now()) {
          throw new SessionExpiredError("Angel One token refresh returned an invalid session.");
        }
        if (this.session !== previous) {
          throw new SessionExpiredError("Angel One session changed while token refresh was pending.");
        }
        this.session = {
          jwtToken,
          refreshToken: data.refreshToken || previous.refreshToken,
          feedToken: data.feedToken,
          expiresAt,
        };
      } catch (error) {
        this.#expire();
        if (error instanceof SessionExpiredError) throw error;
        throw new SessionExpiredError("Angel One token refresh failed; authenticate again.");
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  #expire() {
    this.session = null;
    this.onSessionExpired();
  }

  async #request(path, body, jwtToken, requireData = true) {
    await this.rateLimit();
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-PrivateKey": this.config.apiKey,
      "X-SourceID": "WEB",
      "X-ClientLocalIP": this.config.localIp,
      "X-ClientPublicIP": this.config.publicIp,
      "X-MACAddress": this.config.macAddress,
    };
    if (jwtToken) headers.Authorization = `Bearer ${jwtToken}`;
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Unable to reach the Angel One authentication service.");
    }
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error("Angel One authentication service returned an invalid response.");
    }
    if (!response.ok || result?.status === false || (requireData && !result?.data)) {
      const status = response.status === 401 || response.status === 403 ? 401 : 502;
      const error = new Error(
        status === 401
          ? "Angel One authentication was rejected or the session expired."
          : "Angel One authentication request failed.",
      );
      error.status = status;
      throw error;
    }
    return result;
  }
}

function validateAuthProtectionKey(expected, supplied) {
  if (typeof expected !== "string" || expected.length < 24 || typeof supplied !== "string") {
    return false;
  }
  const expectedBuffer = Buffer.from(expected);
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length === suppliedBuffer.length
    && timingSafeEqual(expectedBuffer, suppliedBuffer);
}

export {
  SmartApiAuth,
  SessionExpiredError,
  generateTotp,
  parseTokenExpiry,
  readAngelOneConfig,
  validateAuthProtectionKey,
};
