import test from "node:test";
import assert from "node:assert/strict";
import { CLEAN_REQUESTS_BEFORE_EASING, MAX_DELAY_MS, createPacing, rateLimitWaitMs, retryAfterMs } from "./pacing";

test("Retry-After reads seconds and HTTP dates, and is capped", () => {
  assert.equal(retryAfterMs("7"), 7_000);
  assert.equal(retryAfterMs("3600"), MAX_DELAY_MS);
  assert.equal(retryAfterMs("Thu, 01 Jan 1970 00:00:30 GMT", 0), 30_000);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs("soon"), null);
});

test("without a Retry-After the wait doubles per attempt, from five seconds at least", () => {
  assert.equal(rateLimitWaitMs(null, 1_000, 1), 10_000);
  assert.equal(rateLimitWaitMs(null, 3_000, 2), 20_000);
  assert.equal(rateLimitWaitMs(null, 8_000, 1), 16_000);
  assert.equal(rateLimitWaitMs(4_000, 8_000, 3), 4_000, "the portal's own figure wins");
});

test("a 429 raises the pace for what follows, and only clean requests bring it down", async () => {
  let clock = 0;
  const pacing = createPacing({
    delayMs: 3_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  pacing.slowDown(40_000);
  assert.equal(pacing.currentDelayMs(), 40_000);

  for (let i = 0; i < CLEAN_REQUESTS_BEFORE_EASING - 1; i++) pacing.served();
  assert.equal(pacing.currentDelayMs(), 40_000, "nine clean requests are not yet evidence");
  pacing.served();
  assert.equal(pacing.currentDelayMs(), 30_000, "ten buy a quarter off");

  for (let i = 0; i < 200; i++) pacing.served();
  assert.equal(pacing.currentDelayMs(), 3_000, "never below the rate we chose");
});
