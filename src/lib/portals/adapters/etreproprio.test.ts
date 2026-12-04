import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { etreproprioAdapter, pageFacts, sizesFromText } from "./etreproprio";
import { BlockedError, RateLimitedError } from "../runner/fetcher";
import { resolveCommune } from "../communes";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "../__fixtures__/etreproprio-26534913.html");
const URL_ =
  "https://www.etreproprio.com/immobilier-vente-saint-tropez-v83119/maison/immobilier-26534913-vente-saint-tropez-domaine-de-deux-villas-provencales-au-chemin-de-la-moutte-saint-tropez";

function parseFixture() {
  const html = fs.readFileSync(FIXTURE, "utf8");
  const res = etreproprioAdapter.parse(html, URL_);
  assert.notEqual(res.status, "failed", `parse failed: ${"error" in res ? res.error : ""}`);
  assert.ok("listing" in res);
  return res.listing;
}

test("the id comes from the URL, not from sku", () => {
  const l = parseFixture();
  assert.equal(l.externalId, "26534913");
  // sku here is "161366" and refers to something we cannot identify.
  assert.notEqual(l.externalId, "161366");
});

test("price and currency come from the offer", () => {
  const l = parseFixture();
  assert.equal(l.priceEur, 25_000_000);
});

test("the agency arrives with a structured postal address", () => {
  const l = parseFixture();
  assert.equal(l.agencyName, "Côte D'azur Sotheby's Int. Realty");
  assert.equal(l.agencyPostalCode, "83990");
  assert.equal(l.agencyCity, "Saint-Tropez");
});

test("area and rooms are recovered from the page — they are absent from the markup", () => {
  const l = parseFixture();
  assert.equal(l.areaM2, 412);
  assert.equal(l.rooms, 13);
  assert.equal(l.bedrooms, 8);
});

test("land area does not get mistaken for living area", () => {
  const l = parseFixture();
  // "Terrain 11 479 m²" sits next to "412 m²" in the same block.
  assert.equal(l.landM2, 11_479);
  assert.notEqual(l.areaM2, 11_479);
});

test("the commune is taken from the URL, which carries the INSEE code", () => {
  const l = parseFixture();
  // More reliable than the page: agencies write "Saint-Tropez" for Ramatuelle.
  const commune = resolveCommune(l.communeRaw, l.postalCode, l.title);
  assert.equal(commune?.insee, "83119");
});

test("availability is captured", () => {
  assert.match(parseFixture().availability ?? "", /InStock/);
});

test("a page with no Product node fails loudly rather than returning an empty listing", () => {
  const res = etreproprioAdapter.parse("<html><body>rien</body></html>", URL_);
  assert.equal(res.status, "failed");
});

// ─────────────────────────────────────────────────────────────────────────────
// The commune, from real listing URLs saved by the collector on 2026-08-29.
// The original pattern read their SEARCH url form and never matched a detail
// page, so every listing arrived with no commune — and a listing with no
// commune gets no property row and appears on no screen.
// ─────────────────────────────────────────────────────────────────────────────

const HTML = fs.readFileSync(FIXTURE, "utf8");

function communeOf(url: string): string | null {
  const res = etreproprioAdapter.parse(HTML, url);
  assert.ok("listing" in res, `parse returned no listing for ${url}`);
  return res.listing.communeRaw;
}

test("the commune is read off a real listing URL, where it is the last segment", () => {
  assert.equal(
    communeOf(
      "https://www.etreproprio.com/immobilier-24697579-vente-superbe-propriete-de-standing-neuve-a-vendre-a-ramatuelle-ramatuelle",
    ),
    "Ramatuelle",
  );
  assert.equal(
    communeOf("https://www.etreproprio.com/immobilier-25038707-vente-maison-178-m-a-ramatuelle-ramatuelle"),
    "Ramatuelle",
  );
});

test("their own office address is never mistaken for the property's", () => {
  // Every page carries addressLocality "Labège", postalCode 31670 — Etreproprio's
  // office near Toulouse. Structured, prominent, and four hundred miles wrong.
  const res = etreproprioAdapter.parse(
    HTML,
    "https://www.etreproprio.com/immobilier-25038707-vente-maison-178-m-a-ramatuelle-ramatuelle",
  );
  assert.ok("listing" in res);
  assert.notEqual(res.listing.communeRaw, "Labège");
  assert.equal(res.listing.postalCode, null);
});

test("the longest matching slug wins, so a commune is not read as part of another", () => {
  assert.equal(
    communeOf("https://www.etreproprio.com/immobilier-1-vente-villa-a-la-croix-valmer"),
    "La Croix-Valmer",
  );
});

test("a URL carrying no commune we watch leaves it null rather than guessing", () => {
  assert.equal(communeOf("https://www.etreproprio.com/immobilier-9-vente-maison-a-lyon"), null);
});

test("photographs come out of the DOM in the order the agency numbered them", () => {
  const l = parseFixture();
  assert.deepEqual(l.imageUrls, [
    "https://storage.etreproprio.com/classified/image/thumb/t/u/v/21a63042-b867-4198-8002-18b7f9ab048c_ptw0.webp",
    "https://storage.etreproprio.com/classified/image/thumb/i/d/m/66886831-d30f-44b3-a8b2-502b9fa3a3ea_ptw0.webp",
    "https://storage.etreproprio.com/classified/image/thumb/v/q/g/df46aca1-0790-4f5c-b933-67f60851c12a_ptw0.webp",
  ]);
  // The carousel lists photo 2 first. Document order is not the agency's order.
  assert.equal(l.imageUrl, l.imageUrls[0]);
});

test("each photograph appears once, though the page carries it twice", () => {
  const l = parseFixture();
  assert.equal(l.imageUrls.length, new Set(l.imageUrls).size);
});

test("the agency's logo is not one of the property's photographs", () => {
  const l = parseFixture();
  assert.ok(l.imageUrls.every((u) => !u.includes("/realtor/")));
});

/** The "similar listings" widget as served on 2026-11-07: another home, through Nuxt's image proxy. */
const WIDGET_IMG = (town: string, path: string) =>
  `<img onerror="this.setAttribute('data-error', 1)" width="800" height="600" alt="Photo Maison à ${town} au prix de 500 000€" loading="lazy" data-nuxt-img="" ` +
  `srcset="/_ipx/f_webp&amp;s_800x600/https://storage.etreproprio.com/classified/image/thumb/${path}_ptw0.webp 1x" class="h-full w-full object-cover" ` +
  `src="/_ipx/f_webp&amp;s_800x600/https://storage.etreproprio.com/classified/image/thumb/${path}_ptw0.webp">`;

test("the similar-listings widget's photos of other homes are not this listing's gallery", () => {
  const widget = WIDGET_IMG("Clamart", "g/n/w/aaaaaaaa-0000-0000-0000-000000000001") + WIDGET_IMG("Bolbec", "t/z/w/aaaaaaaa-0000-0000-0000-000000000002");
  const html = fs.readFileSync(FIXTURE, "utf8").replace("</body>", `<section>${widget}</section></body>`);
  const res = etreproprioAdapter.parse(html, URL_);
  assert.ok("listing" in res);
  assert.deepEqual(res.listing.imageUrls, parseFixture().imageUrls);
  assert.ok(res.listing.imageUrls.every((u) => u.startsWith("https://")));
});

test("a page whose only pictures are the widget's gets no cover, rather than a stranger's house", () => {
  const html = fs
    .readFileSync(FIXTURE, "utf8")
    .replace(/<img[^>]*classified[^>]*>/g, "")
    .replace("</body>", `${WIDGET_IMG("Istres", "t/t/o/aaaaaaaa-0000-0000-0000-000000000003")}</body>`);
  const res = etreproprioAdapter.parse(html, URL_);
  assert.ok("listing" in res);
  assert.deepEqual(res.listing.imageUrls, []);
  assert.equal(res.listing.imageUrl, null);
});

test("a listing with no photographs is left without one rather than given a placeholder", () => {
  // Forty-eight of the 1437 pages we hold are like this — nearly all bare land.
  // Their JSON-LD still advertises an `image`, but it is a redirect that serves
  // Etreproprio's own "pas de photo" graphic, which is worse than an empty card.
  const html = fs.readFileSync(FIXTURE, "utf8").replace(/<img[^>]*classified[^>]*>/g, "");
  const res = etreproprioAdapter.parse(html, URL_);
  assert.ok("listing" in res);
  assert.deepEqual(res.listing.imageUrls, []);
  assert.equal(res.listing.imageUrl, null);
});

test("listings from communes we do not watch are dropped before they are fetched", async () => {
  /**
   * Their index pages append a "nearby" block, and 130 of the 1437 pages we
   * collected on 29 August came from it — Fréjus, Hyères, Moissac-Bellevue.
   * They were never filed wrongly, they simply cost a request each, every pass,
   * for stock in a market the client does not work in.
   */
  const page = [
    '<a href="/immobilier-1-vente-villa-a-ramatuelle-ramatuelle">ours</a>',
    '<a href="/immobilier-2-vente-appartement-frejus-plage-frejus">theirs</a>',
    '<a href="/immobilier-3-vente-maison-a-moissac-bellevue-moissac-bellevue">theirs</a>',
    '<a href="/immobilier-4-vente-terrain-la-croix-valmer">ours</a>',
  ].join("\n");

  const asked: string[] = [];
  const out: string[] = [];
  for await (const item of etreproprioAdapter.discover({
    fetch: async (url: string) => {
      asked.push(url);
      return asked.length === 1 ? page : "<html></html>";
    },
    communeInsee: ["83101"],
    config: {
      host: "https://www.etreproprio.com",
      communeSlugs: { "83101": "ramatuelle" },
      types: ["maison"],
      maxPages: 2,
    },
    incomplete: () => {},
  })) {
    out.push(item.url);
  }

  assert.equal(out.length, 2, "only the two in communes we watch");
  assert.ok(out.every((u) => !u.includes("frejus") && !u.includes("moissac")));
});

test("a page of nothing but neighbours does not read as the end of the commune", async () => {
  /**
   * The first version of the out-of-area filter tested end-of-pagination on the
   * KEPT links. A page whose listings all happened to be in neighbouring
   * communes then looked identical to an empty page, and the walk stopped
   * there — losing every later page of a commune, silently, because an
   * ordinary ending reports nothing.
   */
  const ours = (n: number) => `<a href="/immobilier-${n}-vente-villa-a-ramatuelle-ramatuelle">x</a>`;
  const theirs = (n: number) => `<a href="/immobilier-${n}-vente-appartement-frejus-plage-frejus">x</a>`;

  const pages: Record<number, string> = {
    1: ours(1),
    2: theirs(2) + theirs(3), // nothing for us — but the commune is not over
    3: ours(4),
    4: "<html></html>",
  };

  let n = 0;
  const out: string[] = [];
  for await (const item of etreproprioAdapter.discover({
    fetch: async () => pages[++n] ?? "<html></html>",
    communeInsee: ["83101"],
    config: {
      host: "https://www.etreproprio.com",
      communeSlugs: { "83101": "ramatuelle" },
      types: ["maison"],
      maxPages: 6,
    },
    incomplete: () => {},
  })) {
    out.push(item.url);
  }

  assert.equal(out.length, 2, "the listing on page three has to survive page two");
  assert.ok(out.some((u) => u.includes("immobilier-4-")));
});

test("an advert priced N.C. has no Product node and is read from its page, price on request", () => {
  /**
   * 2026-11-30: about 24 live adverts a night failed as "no Product node in
   * JSON-LD" — Etreproprio publishes the Product only when a price is given.
   * The saved page is the real one: villa in Cavalaire, 350 m², plot 1 513 m²,
   * 7 rooms, BAC Estate, "N.C." where the price goes.
   */
  const html = fs.readFileSync(path.join(HERE, "../__fixtures__/etreproprio-16164192-nc.html"), "utf8");
  const res = etreproprioAdapter.parse(
    html,
    "https://www.etreproprio.com/immobilier-16164192-vente-super-cavalaire-villa-contemporaine-d-exception-cavalaire-sur-mer",
  );
  assert.equal(res.status, "partial", "failed" === res.status ? res.error : "");
  assert.ok("listing" in res);
  const l = res.listing;
  assert.equal(l.priceEur, null);
  assert.equal(l.raw?.priceOnRequest, true);
  assert.equal(l.title, "SUPER CAVALAIRE - Villa contemporaine d'exception.");
  assert.equal(l.propertyType, "Maison");
  assert.equal(l.agencyName, "BAC Estate");
  assert.equal(l.areaM2, 350);
  assert.equal(l.landM2, 1513);
  assert.equal(l.rooms, 7, "the advert's own block, not the 12 rooms of a Cannes villa in the similar-listings strip");
  assert.equal(l.communeRaw, "Cavalaire-sur-Mer");
  assert.ok(l.description?.startsWith("Située dans un secteur très prisé"));
  assert.ok(l.imageUrls.length > 0 && l.imageUrls.every((u) => u.startsWith("https://")));
});

test("on a priced page the same passage reads the price the Product states", () => {
  // The page reading is checked against the structured figure on a real page.
  const html = fs.readFileSync(path.join(HERE, "../__fixtures__/etreproprio-27467187-priced.html"), "utf8");
  const facts = pageFacts(html);
  assert.ok(facts);
  assert.equal(facts.priceEur, 445000);
  assert.equal(facts.priceOnRequest, false);
  assert.equal(facts.agency, "Swixim Golfe de Saint-Tropez");
  assert.deepEqual(facts.characteristics, { found: true, areaM2: 64, landM2: null, rooms: 3 });
});

test("a priced flat takes its own figures, not a neighbour's plot from the similar-listings strip", () => {
  /**
   * Stored before 2026-11-30 as 6 rooms and a 377 m² plot: the page-wide
   * reading found both in the strip of other homes. Its own block says
   * "Surface 64 m² Pièces 3" and names no plot.
   */
  const html = fs.readFileSync(path.join(HERE, "../__fixtures__/etreproprio-27467187-priced.html"), "utf8");
  const res = etreproprioAdapter.parse(
    html,
    "https://www.etreproprio.com/immobilier-27467187-vente-cavalaire-sur-mer-ravissant-t3-contemporain-au-calme-proche-mer-cavalaire-sur-mer",
  );
  assert.ok("listing" in res);
  assert.equal(res.listing.priceEur, 445000);
  assert.equal(res.listing.areaM2, 64);
  assert.equal(res.listing.rooms, 3);
  assert.equal(res.listing.landM2, null);
  assert.equal(res.listing.noLandStated, true, "a stated absence, so a stored stranger's plot can be taken back");
});

test("a page with neither a Product nor an advert still fails", () => {
  const res = etreproprioAdapter.parse(
    "<html><head><title>Êtreproprio</title></head><body><h1>Page introuvable</h1></body></html>",
    "https://www.etreproprio.com/immobilier-1-vente-maison-cogolin",
  );
  assert.equal(res.status, "failed");
});

test("a rate limit that would not clear stops the walk; a block only cuts its commune short", async () => {
  /**
   * 2026-11-23: Cloudflare answered 429 from the eighteenth index page on, and
   * the walk carried on through 33 more, each refused. With the fetcher now
   * waiting a 429 out for about five minutes a page, carrying on would cost
   * that again for every commune left — so the limit ends discovery, and the
   * run reads a discovery that threw as incomplete: nothing delisted.
   */
  const ctx = (err: Error) => ({
    fetch: async (url: string) => {
      if (url.includes("ramatuelle")) return '<a href="/immobilier-1-vente-villa-a-ramatuelle-ramatuelle">x</a>';
      throw err;
    },
    communeInsee: ["83101", "83119"],
    config: {
      host: "https://www.etreproprio.com",
      communeSlugs: { "83101": "ramatuelle", "83119": "saint-tropez" },
      types: ["maison"],
      maxPages: 1,
    },
    incomplete: () => {},
  });

  const walk = async (err: Error) => {
    const out: string[] = [];
    for await (const item of etreproprioAdapter.discover(ctx(err))) out.push(item.externalId);
    return out;
  };

  await assert.rejects(() => walk(new RateLimitedError("https://www.etreproprio.com/x", 6)), RateLimitedError);
  assert.deepEqual(await walk(new BlockedError("https://www.etreproprio.com/x", "HTTP 403")), ["1"]);
});

// ─────────────────────────────────────────────────────────────────────────────
// TELLING THE FLOOR AREA FROM THE PLOT
//
// Ninety-eight listings across two portals were storing the plot as the floor
// area on 2026-09-04. Nothing rejects 2168 m²; it is an ordinary number. It
// shows up only in the price per square metre, twenty times too low, averaged
// into a client's report.
// ─────────────────────────────────────────────────────────────────────────────

test("the plot named AFTER its number is still the plot", () => {
  // "Sainte Maxime Villa T3 avec logement T2 indépendant sur 2168 m² de terrain"
  const s = sizesFromText(
    "Sainte Maxime Villa T3 avec logement T2 indépendant sur 2168 m² de terrain, 95 m² habitables",
  );
  assert.equal(s.landM2, 2168);
  assert.equal(s.areaM2, 95);
});

test("the plot named BEFORE its number still works", () => {
  const s = sizesFromText("Villa de 240 m² sur un terrain de 1 100 m²");
  assert.equal(s.landM2, 1100);
  assert.equal(s.areaM2, 240);
});

test("a number may not start in the middle of a word", () => {
  // "maison t6 110m²" was read as 6110 m², because French writes thousands with
  // a space and the pattern had to allow one inside a number.
  const s = sizesFromText("A vendre : maison t6 110m² - grimaud");
  assert.equal(s.areaM2, 110);
});

test("a French thousands separator is still a thousands separator", () => {
  const s = sizesFromText("Propriété de 1 250 m² au calme");
  assert.equal(s.areaM2, 1250);
});

test("a comma in front of the number is punctuation, not a decimal point", () => {
  // This one was live: "…de terrain, 95 m²" matched from the comma, and the
  // number parser read ", 95" as 0.95. It is where the 0,655 m² house and the
  // 0,2006 m² house in the data came from.
  const s = sizesFromText("Villa sur 2168 m² de terrain, 95 m² habitables");
  assert.equal(s.areaM2, 95);
});

test("a real decimal is still a decimal", () => {
  const s = sizesFromText("Appartement de 47,25 m² au centre");
  assert.equal(s.areaM2, 47.25);
});
