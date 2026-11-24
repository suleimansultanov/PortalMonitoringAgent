/**
 * The pace one source is asked at, and what a 429 does to it.
 *
 * Shared by the HTTP fetcher and the browser session since 2026-11-23. Until
 * then only the HTTP path knew that 429 means "not this fast": the browser path
 * threw it as a block, exactly like a 403. Etreproprio, a browser source, then
 * met a Cloudflare 429 during discovery on 18 Nov, and three of them in a row on
 * the first listings read as "the door is shut" — six nights, nothing stored,
 * while the portal was only asking us to slow down. One policy in one place, so
 * the two paths cannot drift apart again.
 */

/** Ceiling on the adaptive pacing. Past this a source is not worth waiting on. */
export const MAX_DELAY_MS = 120_000;

/**
 * Clean requests before the pacing is allowed to ease. Deliberately far more
 * than the one bad request that raises it — see `served` below.
 */
export const CLEAN_REQUESTS_BEFORE_EASING = 10;

/**
 * `Retry-After` in either of its two legal forms: seconds, or an HTTP date.
 * Capped, because a server occasionally answers with an hour and nothing good
 * comes of a crawler sleeping through its own run.
 */
export function retryAfterMs(raw: string | null | undefined, now: number = Date.now()): number | null {
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, MAX_DELAY_MS);

  const date = Date.parse(raw);
  if (Number.isNaN(date)) return null;
  return Math.min(Math.max(date - now, 0), MAX_DELAY_MS);
}

/**
 * How long to wait out one 429: what the portal said, else doubling from the
 * crawl delay (five seconds at least) with each attempt on the same page.
 */
export function rateLimitWaitMs(retryAfter: number | null, delayMs: number, attempt: number): number {
  return retryAfter ?? Math.max(delayMs, 5_000) * Math.pow(2, attempt);
}

export type Pacing = {
  /** Wait for this source's next slot, then take it. */
  turn(): Promise<void>;
  /**
   * A 429: slow down for everything that follows, not just for this URL.
   *
   * A 429 is about our overall rate, so retrying this one page while continuing
   * to ask for the next at the old speed just earns another 429. The delay
   * ratchets up to at least the wait the portal asked for.
   */
  slowDown(waitMs: number): void;
  /** Wait out a 429, then hold the next request to the new pacing. */
  pause(waitMs: number): Promise<void>;
  /** A request served: on enough evidence, ease back towards the configured rate. */
  served(): void;
  /** The gap between requests now in force. */
  currentDelayMs(): number;
};

/**
 * One per source per process: the spacing is held in this closure, so a source
 * is serialised for free and parallelism only ever comes from running different
 * sources side by side.
 */
export function createPacing(opts: {
  /** From `portal_sources.crawl_delay_ms`, which comes from their robots.txt. */
  delayMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Prefix of the easing log line: "fetch" or "browser". */
  label?: string;
}): Pacing {
  const {
    delayMs,
    now = () => Date.now(),
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    label = "fetch",
  } = opts;

  let nextAllowedAt = 0;
  /**
   * The pacing actually in force, which starts at the portal's stated
   * crawl-delay and rises on every 429.
   */
  let currentDelay = delayMs;
  /**
   * Consecutive requests served without a 429, for easing the pacing back down.
   *
   * The slowdown alone would be one-way: right while a portal is saying "not
   * this fast" and wrong for every request after it has stopped saying so — and
   * on Superimmo it was most of the night. On 2026-09-07 its FIRST page,
   * Saint-Tropez, drew four 429s and took the pacing from ten seconds to a
   * hundred and twenty; every page afterwards paid that, including eleven
   * communes that never complained once. Discovery took forty-five minutes to
   * make about fifteen requests.
   *
   * So: come back down, slowly and only on evidence. Ten clean requests in a row
   * buys a 25% cut, floored at the delay we chose in the first place. That is
   * roughly a dozen good pages to undo one bad one — far more cautious than the
   * 1.5× jump up, which is the right asymmetry when the cost of being wrong is
   * annoying someone who has already asked us to slow down.
   */
  let cleanRequests = 0;

  return {
    async turn() {
      const wait = nextAllowedAt - now();
      if (wait > 0) await sleep(wait);
      nextAllowedAt = now() + currentDelay;
    },

    slowDown(waitMs) {
      currentDelay = Math.min(Math.max(currentDelay * 1.5, waitMs), MAX_DELAY_MS);
      cleanRequests = 0;
    },

    async pause(waitMs) {
      await sleep(waitMs);
      nextAllowedAt = now() + currentDelay;
    },

    served() {
      if (currentDelay <= delayMs) return;
      cleanRequests += 1;
      if (cleanRequests < CLEAN_REQUESTS_BEFORE_EASING) return;
      cleanRequests = 0;
      const eased = Math.max(delayMs, Math.round(currentDelay * 0.75));
      if (eased === currentDelay) return;
      currentDelay = eased;
      console.log(
        `[${label}] ${CLEAN_REQUESTS_BEFORE_EASING} clean requests — easing back to ` +
          `${Math.round(currentDelay / 1000)}s between requests` +
          (currentDelay === delayMs ? " (the configured rate)" : ""),
      );
    },

    currentDelayMs: () => currentDelay,
  };
}
