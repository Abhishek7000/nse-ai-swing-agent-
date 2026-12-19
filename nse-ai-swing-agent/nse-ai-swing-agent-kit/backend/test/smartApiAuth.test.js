import test from "node:test";
import assert from "node:assert/strict";
import {
  generateTotp,
  SmartApiAuth,
  validateAuthProtectionKey,
} from "../src/smartApiAuth.js";

const config = {
  apiKey: "test-api-key",
  clientCode: "TEST123",
  pin: "1234",
  totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  localIp: "127.0.0.1",
  publicIp: "127.0.0.1",
  macAddress: "00:00:00:00:00:00",
};
const now = 1_767_225_600_000;
const token = (expiresAt) => `header.${Buffer.from(JSON.stringify({ exp: expiresAt })).toString("base64url")}.signature`;
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });
const loginResponse = (jwtToken = token(Math.floor(now / 1000) + 600)) => ({
  status: true,
  data: { jwtToken, refreshToken: "refresh-secret", feedToken: "feed-secret" },
});

test("SmartAPI login uses backend credentials and returns only safe session status", async () => {
  let request;
  const auth = new SmartApiAuth({
    config,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return jsonResponse(loginResponse());
    },
  });
  const status = await auth.login();
  assert.equal(request.url.endsWith("/loginByPassword"), true);
  assert.equal(request.body.clientcode, config.clientCode);
  assert.equal(request.body.password, config.pin);
  assert.match(request.body.totp, /^\d{6}$/);
  assert.equal(request.options.headers["X-PrivateKey"], config.apiKey);
  assert.equal(status.authenticated, true);
  assert.equal(Object.hasOwn(status, "jwtToken"), false);
});

test("TOTP follows RFC 6238 and auth endpoint secret comparison is timing-safe", () => {
  assert.equal(generateTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000), "287082");
  assert.equal(validateAuthProtectionKey("a".repeat(32), "a".repeat(32)), true);
  assert.equal(validateAuthProtectionKey("a".repeat(32), "b".repeat(32)), false);
  assert.equal(validateAuthProtectionKey("short", "short"), false);
});

test("near-expiry session refreshes once and keeps credentials private", async () => {
  let refreshRequests = 0;
  const auth = new SmartApiAuth({
    config,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (url) => {
      if (url.endsWith("/loginByPassword")) {
        return jsonResponse(loginResponse(token(Math.floor(now / 1000) + 30)));
      }
      refreshRequests += 1;
      return jsonResponse({
        status: true,
        data: {
          jwtToken: token(Math.floor(now / 1000) + 600),
          refreshToken: "rotated-refresh",
          feedToken: "rotated-feed",
        },
      });
    },
  });
  await auth.login();
  const session = await auth.ensureSession();
  assert.equal(refreshRequests, 1);
  assert.equal(session.refreshToken, "rotated-refresh");
  assert.equal(auth.getStatus().authenticated, true);
});

test("failed refresh invalidates expired session", async () => {
  const auth = new SmartApiAuth({
    config,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (url) => (
      url.endsWith("/loginByPassword")
        ? jsonResponse(loginResponse(token(Math.floor(now / 1000) + 30)))
        : jsonResponse({ status: false, data: null }, 401)
    ),
  });
  await auth.login();
  await assert.rejects(auth.ensureSession(), { name: "SessionExpiredError", status: 401 });
  assert.deepEqual(auth.getStatus(), { authenticated: false, expiresAt: null });
});

test("logout invalidates tokens even when the provider request fails", async () => {
  const auth = new SmartApiAuth({
    config,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (url) => (
      url.endsWith("/loginByPassword")
        ? jsonResponse(loginResponse())
        : jsonResponse({ status: false, data: null }, 502)
    ),
  });
  await auth.login();
  await assert.rejects(auth.logout(), /authentication request failed/);
  assert.equal(auth.getStatus().authenticated, false);
});

test("logout accepts SmartAPI success responses with null data", async () => {
  const auth = new SmartApiAuth({
    config,
    now: () => now,
    rateLimit: async () => {},
    fetchImpl: async (url) => (
      url.endsWith("/loginByPassword")
        ? jsonResponse(loginResponse())
        : jsonResponse({ status: true, data: null })
    ),
  });
  await auth.login();
  assert.deepEqual(await auth.logout(), { loggedOut: true });
  assert.equal(auth.getStatus().authenticated, false);
});
