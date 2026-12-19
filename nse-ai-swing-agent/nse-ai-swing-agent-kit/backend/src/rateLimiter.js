const DEFAULT_LIMITS = Object.freeze([
  { requests: 3, windowMs: 1000 },
  { requests: 180, windowMs: 60_000 },
  { requests: 5000, windowMs: 60 * 60_000 },
]);

function createRateLimiter({
  limits = DEFAULT_LIMITS,
  now = Date.now,
  sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
} = {}) {
  const requests = [];
  const normalizedLimits = limits.map(({ requests: maximum, windowMs }) => {
    if (!Number.isInteger(maximum) || maximum < 1 || !Number.isFinite(windowMs) || windowMs < 1) {
      throw new TypeError("Rate limits require a positive request count and window.");
    }
    return { maximum, windowMs };
  });

  return async function waitForRateLimit() {
    while (true) {
      const currentTime = now();
      const longestWindow = Math.max(...normalizedLimits.map(({ windowMs }) => windowMs));
      while (requests.length && currentTime - requests[0] >= longestWindow) requests.shift();

      const waitTimes = normalizedLimits.map(({ maximum, windowMs }) => {
        const recent = requests.filter((timestamp) => currentTime - timestamp < windowMs);
        return recent.length < maximum ? 0 : recent[0] + windowMs - currentTime;
      });
      const waitFor = Math.max(0, ...waitTimes);
      if (waitFor <= 0) {
        requests.push(currentTime);
        return;
      }
      await sleep(waitFor);
    }
  };
}

export { createRateLimiter, DEFAULT_LIMITS };
