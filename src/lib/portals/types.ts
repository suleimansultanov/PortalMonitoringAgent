/**
 * The adapter contract.
 *
 * Ten implementations, one interface. Everything downstream — diffing, storage,
 * deduplication, events, the product screens — is written against `RawListing`
 * and knows nothing about which portal produced it.
 *
 * TWO RULES THAT KEEP THIS HONEST
 *
 * 1. Adapters do not fetch. They are handed a `fetch` function that enforces the
 *    source's crawl delay, sets our user-agent, and records what was requested.
 *    An adapter reaching for the network directly would quietly bypass all
 *    three, and the first sign would be a portal blocking us.
 *
 * 2. Adapters do not normalise. They return what the page says — commune as
 *    written, price as published, agency name as spelled. Mapping to INSEE
 *    codes and canonical agencies happens once, centrally, in `normalize.ts`.
 *    Ten adapters each doing their own commune matching is ten places for
 *    Ramatuelle to end up filed under Saint-Tropez.
 */

/** What a listing page yields, before any normalisation. */
export type RawListing = {
  /** From the URL. Never from a `sku` field — see CLAUDE.md. */
  externalId: string;
  url: string;

  title: string | null;
  description: string | null;

  /**
   * The listing's main photograph, as the portal publishes it in `og:image`.
   *
   * We store the URL and hotlink it, rather than copying the file. Copying
   * would mean redistributing the agency's photography, which is theirs; a
   * link is what the portal publishes for exactly this purpose. It also means
   * a delisted property's image disappears on their schedule, not ours.
   */
  imageUrl: string | null;

  /**
   * The rest of the gallery, in the order the portal presents it.
   *
   * Scoped to THIS listing's gallery container, never scraped off the whole
   * page: a Superimmo detail page carries up to a hundred image URLs, and most
   * of them belong to the "similar properties" strip at the bottom. Taking them
   * all would put a neighbour's kitchen in this villa's gallery — wrong in a way
   * that looks completely fine until an agent shows a client.
   */
  imageUrls: string[];

  /**
   * Euros, from structured markup. Adapters must not read the rendered price:
   * at least one portal displays a converted USD figure over EUR source data,
   * which turns every exchange-rate move into a fake price change.
   */
  priceEur: number | null;

  areaM2: number | null;
  landM2: number | null;
  /**
   * True when the page itself states there is no plot — not merely that the
   * parser found none. A null is never written over a stored value (ingest's
   * `mergeParsed`, reparse), so without this a wrong plot could never be taken
   * back. Set by Etreproprio, whose own block names "Terrain" only when there is
   * one; until 2026-11-30 it read other homes' plots off the similar-listings
   * strip onto 1 398 of 1 730 flats.
   */
  noLandStated?: boolean;
  rooms: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  propertyType: string | null;

  /** As printed on the page. Mapped to an INSEE code later. */
  communeRaw: string | null;
  postalCode: string | null;

  /**
   * Only one portal publishes these and only to postcode precision. Captured
   * for display, never used for matching.
   */
  lat: number | null;
  lon: number | null;

  agencyName: string | null;
  agencyAddress: string | null;
  agencyPostalCode: string | null;
  agencyCity: string | null;
  agencyPhone: string | null;
  /** The agency's own mandate reference. The strongest cross-portal key we have. */
  agencyRef: string | null;

  availability: string | null;
  publishedAt: Date | null;
  sourceUpdatedAt: Date | null;

  /** Structured markup as extracted, so fields can be re-derived without refetching. */
  raw: Record<string, unknown>;
};

export type DiscoveredListing = {
  externalId: string;
  url: string;
  /** Commune as the discovery step understood it, for filtering before fetch. */
  communeHint?: string;
  /**
   * The portal this advert was syndicated FROM, when the index says so.
   *
   * Vizzit's index (2026-10-16) carries adverts from idealista, SeLoger,
   * Rightmove, Belles Demeures and Lux-Résidences, with that portal printed
   * where the agency goes — and the GitHub runner is answered 410 for every
   * one of them. Set, the runner still counts the listing as discovered (it
   * is in the index, so nothing known is delisted for its sake) but does not
   * fetch it unless it already holds it. The name as `portalOf` would show it.
   */
  syndicatedFrom?: string;
  /**
   * When the PORTAL says this listing last changed, if its index page says so.
   *
   * Optional, and absent on most sources: an adapter supplies it only where the
   * listing list carries a per-listing timestamp. Figaro's Nuxt payload does;
   * Superimmo's sitemap has `lastmod` and could.
   *
   * WHAT IT IS FOR, AND IT IS NOT A NICETY. Refreshing is the larger half of a
   * settled night: pages older than REFRESH_AFTER_DAYS are re-fetched whether or
   * not anything changed, because until the page is downloaded there is no way
   * to know — the content hash in ingest.ts is only reached after the request.
   * On 2026-09-15 Figaro spent 387 of its 919 fetches on exactly that, and
   * almost all of those pages were identical to the copies we held.
   *
   * Where the portal states a date on the index, it has answered the question
   * for free, in a page we were going to read anyway. `run.ts` uses it to drop
   * those listings from the refresh queue.
   *
   * THE HONEST CAVEAT: this is the portal's claim about itself. A site that
   * forgets to touch the field when a price changes would have us holding a
   * stale price indefinitely, so the skip is bounded — see
   * REFRESH_HARD_CEILING_DAYS in run.ts. Never let a portal's timestamp be the
   * only thing standing between us and a page we have not read in a month.
   */
  sourceUpdatedAt?: Date | null;
  /**
   * The listing's full record, when the index already returned it. Added
   * 2026-09-28 for Bien'ici, whose search endpoint answers with complete
   * JSON records — description, photos, agency, dates — so fetching each
   * listing page afterwards would be a second request for the same bytes.
   * When present, ingest stores and parses THIS instead of fetching `url`;
   * `url` stays the human page, which is what the dashboard links to.
   */
  document?: string;
};

/**
 * Partial is a first-class outcome, not a soft failure.
 *
 * Several portals publish price and agency in their markup but leave floor area
 * only in prose. A listing with a price, an agency and no area is still worth
 * having — it deduplicates, it appears in Listings, it carries price history.
 * Refusing it because one field is missing would discard most of two portals.
 */
export type ParseResult =
  | { status: "ok"; listing: RawListing }
  | { status: "partial"; listing: RawListing; missing: string[] }
  | { status: "failed"; error: string };

/** Fetch provided by the runner: applies crawl delay, user-agent and logging. */
/**
 * An API request instead of a page: a method, a JSON body, extra headers.
 * Added 2026-10-06 for Stream.Estate, whose search is a POST. Absent, the
 * fetch is the plain GET of a page it has always been. Only the plain fetcher
 * honours it — the browser loads pages, and an adapter that needs `init` runs
 * in plain mode.
 */
export type FetchInit = {
  method?: "GET" | "POST";
  /** Sent as is; set `json` for a JSON body and a JSON answer. */
  body?: string;
  /** Merged over the defaults. API keys travel here, read from the environment by the adapter. */
  headers?: Record<string, string>;
  /** The answer is JSON from an API: ask for it, and do not scan it for block pages. */
  json?: boolean;
};

export type PoliteFetch = (url: string, init?: FetchInit) => Promise<string>;

export type DiscoverContext = {
  fetch: PoliteFetch;
  /** INSEE codes the caller cares about. Adapters map these to their own slugs. */
  communeInsee: string[];
  /** Adapter-specific settings from `portal_sources.config`. */
  config: Record<string, unknown>;

  /**
   * Report that a commune could not be enumerated to the end.
   *
   * Discovery has exactly two ways of stopping — the results ran out, or
   * something went wrong — and from the outside they produce an identical
   * short list. Nothing downstream can tell them apart, so it believes the
   * list, and every listing discovery never reached is delisted. A 502 on page
   * four of seven empties half a commune, plausibly and silently, and the
   * report that says so is a week away.
   *
   * So a `break` out of a pagination loop is never allowed to speak for
   * itself. Every one of them either means "that was the last page" or calls
   * this first.
   *
   * Scoped to a single commune because that is the true blast radius. Marking
   * the whole pass incomplete would be safe and useless: one flaky page would
   * freeze delisting across eleven healthy communes, and a portal that is
   * flaky most nights would freeze it permanently — at which point the
   * suppression is no longer protecting the data, it is hiding it.
   */
  incomplete(communeInsee: string, reason: string): void;

  /**
   * The source itself says this listing is gone — an API that reports
   * expiries. The runner delists it by name, even on a pass that did not see
   * the market whole. Absent for sources that only show what exists.
   */
  gone?(externalId: string): void;

  /**
   * The delta stop, present only on a pass that is allowed to end early.
   *
   * WHY THE ADAPTER AND NOT THE RUNNER. The runner sees one flat stream of
   * listings and cannot tell where one commune ends and the next begins; the
   * adapter owns the pagination and knows exactly. When the runner tried to do
   * it — counting known listings globally and breaking out of the stream — the
   * break killed the whole generator, so discovery stopped on the FIRST commune
   * and the other eleven were never opened.
   *
   * That ran on 2026-09-06 and reported `ok` in twenty-three seconds: 17
   * listings seen out of 2831, one commune touched, eleven silently frozen. A
   * fast green night that checks a twelfth of the market is worse than a slow
   * red one, because nothing about it asks to be looked at.
   *
   * So: count `knows()` hits consecutively WITHIN a commune, stop paginating
   * THAT commune when the count reaches `after`, report it through
   * `incomplete()` so nothing there is delisted, and carry on to the next one.
   *
   * Absent on a full sweep, and absent on every source whose list is not
   * genuinely newest-first — where it would skip a new listing sitting in the
   * middle of an unordered list, on a night that reports success.
   */
  delta?: {
    /** True when this listing is already held, so it is not news. */
    knows(externalId: string): boolean;
    /** Consecutive known listings that mean the rest of this commune is older. */
    after: number;
  };
};

export type PortalAdapter = {
  /** Matches `portal_sources.key`. */
  key: string;
  name: string;
  /** All hosts this adapter handles — one source is often several brands. */
  hosts: string[];
  discoveryMode: "sitemap" | "index";
  /** Taken from the portal's robots.txt. The runner honours it. */
  defaultCrawlDelayMs: number;

  /**
   * How many held listings the index no longer shows to re-read each night by
   * their stored URL (see `unseenToVerify` in runner/diff.ts). For an adapter
   * whose `parse` reads the listing's own page; never for one that parses a
   * record discovery hands over (Bien'ici, Stream.Estate). Absent is off. The
   * source row's `verifyUnseenPerNight` overrides it, 0 included.
   */
  verifyUnseenPerNight?: number;

  /**
   * Minutes of listing fetches a pass may spend before the rest roll over to
   * the next night (see `fetchBudgetMs` in runner/run.ts). The source row's
   * `fetchBudgetMinutes` overrides it. Absent is no budget.
   */
  fetchBudgetMinutes?: number;

  /**
   * Enumerate what is live right now. Async iterable rather than an array so a
   * paginated crawl streams instead of buffering thousands of URLs, and so the
   * runner can stop early when a source is clearly misbehaving.
   */
  discover(ctx: DiscoverContext): AsyncIterable<DiscoveredListing>;

  /** Pure: HTML in, listing out. No network, no database, trivially testable. */
  parse(html: string, url: string): ParseResult;
};

/** Empty listing with the required identity fields, for adapters to fill in. */
export function emptyListing(externalId: string, url: string): RawListing {
  return {
    externalId,
    url,
    title: null,
    description: null,
    imageUrl: null,
    imageUrls: [],
    priceEur: null,
    areaM2: null,
    landM2: null,
    rooms: null,
    bedrooms: null,
    bathrooms: null,
    propertyType: null,
    communeRaw: null,
    postalCode: null,
    lat: null,
    lon: null,
    agencyName: null,
    agencyAddress: null,
    agencyPostalCode: null,
    agencyCity: null,
    agencyPhone: null,
    agencyRef: null,
    availability: null,
    publishedAt: null,
    sourceUpdatedAt: null,
    raw: {},
  };
}
