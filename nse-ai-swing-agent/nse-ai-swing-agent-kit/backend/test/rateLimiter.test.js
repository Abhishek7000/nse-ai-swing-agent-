import test from "node:test";
import assert from "node:assert/strict";
import { createRateLimiter } from "../src/rateLimiter.js";

test("historical request limiter enforces configured request windows", async () => {
  let now = 0;
  const waits = [];
  const limit = createRateLimiter({
    limits: [{ requests: 2, windowMs: 1000 }, { requests: 3, windowMs: 10_000 }],
    now: () => now,
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
    },
  });
  await Promise.all([limit(), limit(), limit()]);
  assert.equal(waits.length, 1);
  assert.equal(waits[0], 1000);
  await assert.rejects(
    Promise.resolve().then(() => createRateLimiter({ limits: [{ requests: 0, windowMs: 1 }] })),
    /positive request count/,
  );
});
