import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserSession, parseProxyUrl, proxyHost } from "./browser";
import { BlockedError, RateLimitedError } from "./fetcher";

/**
 * A stand-in for Playwright's chromium: each page load takes the next answer
 * (the last one repeats), and every URL asked for is recorded.
 */
function fakeChromium(answers: { status: number; html?: string; headers?: Record<string, string> }[]) {
  const asked: string[] = [];
  const page = () => {
    const answer = answers[Math.min(asked.length, answers.length - 1)];
    return {
      goto: async (url: string) => {
        asked.push(url);
        return { status: () => answer.status, headers: () => answer.headers ?? {} };
      },
      content: async () => answer.html ?? "<html>a listing</html>",
      waitForSelector: async () => undefined,
      close: async () => undefined,
    };
  };
  const launch = async () => ({
    newContext: async () => ({ newPage: async () => page(), close: async () => undefined }),
    close: async () => undefined,
  });
  return { launch, asked };
}

/** A clock that only moves when the session sleeps, and the sleeps it took. */
function fakeTime() {
  let clock = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => clock,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
  };
}

const RAY_PAGE = "<html><body>Error 1015 You are being rate limited. Ray ID: a5ec66485875abbf</body></html>";

test("browser: a 429 is waited out and the page served — not thrown as a block", async () => {
  /**
   * 2026-11-18 to 23: Etreproprio's Cloudflare answered the runner 429, the
   * browser path threw it as a block, three in a row read as "the door is
   * shut", and six nights stored nothing.
   */
  const { launch, asked } = fakeChromium([{ status: 429, html: RAY_PAGE }, { status: 200 }]);
  const time = fakeTime();
  const session = await createBrowserSession({ delayMs: 3_000, launch, ...time });

  const html = await session.fetch("https://www.etreproprio.com/a");

  assert.match(html, /a listing/);
  assert.equal(asked.length, 2);
  assert.deepEqual(time.slept, [10_000], "the crawl delay (5 s at least) doubled, without a Retry-After");
});

test("browser: Retry-After is honoured, and the next page waits at the raised pace", async () => {
  const { launch } = fakeChromium([
    { status: 429, headers: { "retry-after": "7" } },
    { status: 200 },
  ]);
  const time = fakeTime();
  const session = await createBrowserSession({ delayMs: 3_000, launch, ...time });

  await session.fetch("https://www.etreproprio.com/a");
  assert.deepEqual(time.slept, [7_000]);

  await session.fetch("https://www.etreproprio.com/b");
  assert.deepEqual(time.slept, [7_000, 7_000], "seven seconds between requests now, not three");
});

test("browser: a 429 that never clears fails the page as rate limited, never as blocked", async () => {
  const { launch, asked } = fakeChromium([{ status: 429, html: RAY_PAGE }]);
  const time = fakeTime();
  const session = await createBrowserSession({ delayMs: 3_000, rateLimitAttempts: 3, launch, ...time });

  const err = await session.fetch("https://www.etreproprio.com/a").catch((e: unknown) => e);

  assert.ok(err instanceof RateLimitedError, `got ${String(err)}`);
  assert.ok(!(err instanceof BlockedError));
  // `isRefusal` in run.ts reads this message: "rate limited" must never count as a refusal.
  assert.match(err.message, /rate limited/);
  assert.equal(asked.length, 3);
  assert.deepEqual(time.slept, [10_000, 20_000]);
});

test("browser: a 403 is still a refusal at once, with the Ray ID kept", async () => {
  const { launch, asked } = fakeChromium([{ status: 403, html: RAY_PAGE }]);
  const time = fakeTime();
  const session = await createBrowserSession({ delayMs: 3_000, launch, ...time });

  const err = await session.fetch("https://www.etreproprio.com/a").catch((e: unknown) => e);

  assert.ok(err instanceof BlockedError, `got ${String(err)}`);
  assert.match(err.message, /HTTP 403 — Cloudflare block, Ray ID a5ec66485875abbf/);
  assert.equal(asked.length, 1, "a refusal is not retried");
  assert.deepEqual(time.slept, []);
});

/**
 * The proxy URL arrives as one environment variable and has to reach
 * Playwright as three fields — and the credentials must reach the launch and
 * never the log. Both halves are checked here because both have a failure
 * that would only show up on the night it matters.
 */

test("a provider-style url splits into server, username and password", () => {
  const p = parseProxyUrl("http://user-abc-country-fr:s3cr3t@gate.example.net:7000");
  assert.deepEqual(p, {
    server: "http://gate.example.net:7000",
    username: "user-abc-country-fr",
    password: "s3cr3t",
  });
});

test("credentials are percent-decoded, because passwords contain symbols", () => {
  const p = parseProxyUrl("http://u%40x:p%3Ass%2Fw@h.example:1");
  assert.equal(p.username, "u@x");
  assert.equal(p.password, "p:ss/w");
});

test("a bare host:port is accepted and carries no credentials", () => {
  const p = parseProxyUrl("gate.example.net:7000");
  assert.equal(p.server, "http://gate.example.net:7000");
  assert.equal("username" in p, false);
  assert.equal("password" in p, false);
});

test("socks5 is passed through with its scheme", () => {
  assert.equal(parseProxyUrl("socks5://h.example:1080").server, "socks5://h.example:1080");
});

test("an empty or hostless value is refused loudly", () => {
  assert.throws(() => parseProxyUrl("http://:@"));
  assert.throws(() => parseProxyUrl(""));
});

test("what gets logged is the host and only the host", () => {
  const raw = "http://plan-42-session-xyz:hunter2@gate.example.net:7000";
  const shown = proxyHost(parseProxyUrl(raw).server);
  assert.equal(shown, "gate.example.net:7000");
  assert.equal(shown.includes("hunter2"), false);
  assert.equal(shown.includes("session"), false);
});
