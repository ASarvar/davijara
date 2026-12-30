import "server-only";

import { unstable_cache } from "next/cache";
import { z } from "zod";

import { toOldAlphabet } from "@/lib/alphabet";
import { TASHKENT_OFFSET_MS, tashkentToday, tashkentYear } from "@/lib/format";
import { regions } from "@/content/regions";
import { translateText } from "@/lib/i18n/content";
import { within } from "@/lib/data/deadline";
import {
  implausibleDrop,
  olderOf,
  readSnapshot,
  saveSnapshot,
  snapshotKeys,
} from "@/lib/data/snapshot";
import type {
  Listing,
  ListingQuery,
  ListingType,
  RegionSummary,
  SoldLot,
} from "@/types/content";

/*
  Listings access.

  Shaped for the e-auksion service from the start: `getListings` calls
  `LISTINGS_API_URL` when it is configured and falls back to local records
  otherwise, so switching to live data is an environment variable rather than
  a refactor. Filtering is applied either way — the API is asked to filter,
  the fallback filters in memory — so callers never learn which answered.

  `mapApiLot` is the single place upstream field names appear; nothing else in
  the app touches them. It is now written against real responses rather than a
  guessed shape — see the block comment above it for the service's contract.
*/

const LISTING_TYPES = [
  "noturar",
  "turar",
  "ishlab-chiqarish",
  "mamuriy",
] as const;

/** The sentinel the Radix Select uses for "no filter". */
const ALL = "all";

/** `"50-200"`, `"1000-"`, `"-500"`. Anything else yields no bound. */
const rangeSchema = z.string().regex(/^\d*-\d*$/);

/** First value only — `?hudud=a&hudud=b` should not crash the page. */
function first(raw: string | string[] | undefined): string | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v && v.length > 0 ? v : undefined;
}

function parseRange(
  raw: string | string[] | undefined,
): [number | undefined, number | undefined] {
  const value = first(raw);
  // `all` is the Select's "no filter" sentinel and reaches us on every submit
  // for any field the user did not touch.
  if (!value || value === ALL) return [undefined, undefined];

  const parsed = rangeSchema.safeParse(value);
  if (!parsed.success) return [undefined, undefined];

  const [lo, hi] = parsed.data.split("-");
  return [lo ? Number(lo) : undefined, hi ? Number(hi) : undefined];
}

/* ── Savdo kuni ───────────────────────────────────────────────────────── */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * URL key for the exact auction DATE — the catalogue's "Savdo kuni" field.
 *
 * `?savdo=2026-08-27`. ISO in the URL because it sorts, is unambiguous about
 * day-vs-month, and is what the data already carries; the field displays it as
 * 27.08.2026, which is what a citizen reads.
 */
export const AUCTION_DAY_KEY = "savdo";

/**
 * URL key for "Eʼlon qilingan sana" — the day a lot was PUBLISHED on
 * e-auksion, as opposed to `savdo`, the day its auction runs. ISO, like
 * `savdo`. See `fetchPublicationDays` for where the date comes from: the
 * feed carries no such field on a lot.
 */
export const PUBLISHED_DAY_KEY = "elon";

/**
 * URL key for the day WINDOW — the homepage strip's chips.
 *
 * A separate key from `savdo` on purpose. The two answer different questions
 * ("auctions on this date" vs "auctions in this stretch of days") and carry
 * different grammars, and one key holding both would have to be disambiguated
 * by inspecting the value. They are also scoped differently: `savdo` is a
 * catalogue filter carried by `FILTER_KEYS`, while `muddat` belongs to the
 * upcoming-auctions strip alone and is read nowhere else.
 */
export const AUCTION_WINDOW_KEY = "muddat";

/**
 * The windows offered in the UI.
 *
 * DISJOINT and ADJACENT: 0-1, 1-3, 3-5 days. They do not overlap, so a lot
 * falls in at most one of them and the counts never contain one another —
 * nested windows ("within 1 / within 3 / within 5") were the first shape and
 * were wrong for a filter, because "3 kun" then included everything "1 kun"
 * already showed.
 *
 * They cover the first five days only, NOT the whole future. Anything further
 * out is reachable through the "Hammasi" chip, which applies no window at all
 * — so the three counts are a subset of that one and are not meant to sum to
 * it.
 *
 * `value` is the URL value and uses the same `lo-hi` range grammar as `maydon`
 * and `narx` — `parseRange` below reads all three. `labelKey` is its message
 * key under the `auctionWindow` namespace; it lives here so the dropdown and
 * the chips cannot label the same URL value differently.
 */
export const AUCTION_WINDOWS = [
  { value: "0-1", labelKey: "upTo1" },
  { value: "1-3", labelKey: "from1to3" },
  { value: "3-5", labelKey: "from3to5" },
] as const;

/**
 * The offered window the URL currently names, or null.
 *
 * Only for the CONTROLS — which chip is current, what the dropdown shows.
 * Filtering goes through `parseListingQuery`, which accepts any range the
 * grammar allows, so a hand-edited `?savdo=7-14` still narrows the results
 * even though no control can represent it.
 */
export function activeAuctionWindow(
  searchParams: Record<string, string | string[] | undefined>,
): string | null {
  const value = first(searchParams[AUCTION_WINDOW_KEY]);
  if (!value || value === ALL) return null;
  return AUCTION_WINDOWS.some((w) => w.value === value) ? value : null;
}

/**
 * `?savdo=2026-08-27` → "2026-08-27". Anything else yields no filter.
 *
 * The round-trip check is what rejects 2026-02-31: it matches the pattern and
 * `Date` silently rolls it forward to 3 March, which would filter the
 * catalogue by a day the reader never asked for. Comparing the parsed date
 * back to the string catches every such rollover.
 */
export function parseAuctionDay(
  searchParams: Record<string, string | string[] | undefined>,
): string | undefined {
  return parseIsoDay(first(searchParams[AUCTION_DAY_KEY]));
}

/** `?elon=` → ISO day, by the same rules as `?savdo=`. */
export function parsePublishedDay(
  searchParams: Record<string, string | string[] | undefined>,
): string | undefined {
  return parseIsoDay(first(searchParams[PUBLISHED_DAY_KEY]));
}

function parseIsoDay(value: string | undefined): string | undefined {
  if (!value || value === ALL) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;

  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString().slice(0, 10) === value ? value : undefined;
}

/**
 * When a lot's auction opens, in epoch milliseconds, or null.
 *
 * Null covers all three of "no date", "an unparseable date" and — at the call
 * sites below — is paired with a check that the moment is still ahead of us.
 * Shared so the catalogue filter and the homepage strip cannot drift into
 * disagreeing about which lots count as upcoming.
 */
function auctionAt(listing: Listing): number | null {
  if (!listing.auctionDate) return null;
  const t = new Date(listing.auctionDate).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * True once the Tashkent day a lot was auctioned on is over.
 *
 * The status alone does not take such a lot off the list: upstream moves it a
 * day or two late. On 30.12.2026, 43 of the 48 lots still marked "arizalarni
 * qabul qilish" had been auctioned on the 29th or that morning. Nobody can
 * apply for them, so they are not on offer. The whole DAY rather than the
 * start time, because a lot being bid on right now must stay for the live
 * pins to find (live-auctions.ts). A lot with no readable date is kept: the
 * date says nothing about it, so its status decides.
 */
function isAuctionDayOver(listing: Listing, now: number): boolean {
  const at = auctionAt(listing);
  return at != null && auctionDay(at) < auctionDay(now);
}

/**
 * Whether a lot's area or price falls in a band picked from the search panel:
 * `(min, max]` — lower bound EXCLUSIVE, upper inclusive, like `muddat`.
 *
 * Both-inclusive was what shipped, and the bands share their edges ("0 — 10",
 * "10 — 50"), so a lot of exactly 10 m² was in two bands at once: summed over
 * the five lease area bands the catalogue came to 1 671 lots out of 1 606
 * (19.10.2026). Half-open, every lot is in exactly one band.
 *
 * The exclusive lower bound does a second job: a lot with no published area
 * or price is carried as 0 and is now in NO band — "0 — 10 m²" used to collect
 * every sale lot whose size the dashboard did not know.
 */
export function inBand(value: number, min?: number, max?: number): boolean {
  if (min != null && !(value > min)) return false;
  if (max != null && value > max) return false;
  return true;
}

/**
 * Raw `searchParams` → typed query.
 *
 * Each field is validated INDEPENDENTLY, and a field that fails is simply
 * dropped. That is not a style preference — it is the fix for a real bug.
 *
 * The search form submits every control on every submit, so an untouched
 * dropdown arrives as `maydon=all`. Validating the whole object at once meant
 * that single unparseable value failed the entire schema, and the
 * `if (!success) return {}` fallback then discarded the filters the user HAD
 * chosen. Picking a region and pressing Qidirish returned the full catalogue.
 *
 * Per-field parsing also holds the original intent: a hand-edited URL should
 * narrow the results or be ignored, never produce an error page.
 */
export function parseListingQuery(
  searchParams: Record<string, string | string[] | undefined>,
): ListingQuery {
  const hudud = first(searchParams.hudud);
  const tuman = first(searchParams.tuman);
  const tur = first(searchParams.tur);

  const [minArea, maxArea] = parseRange(searchParams.maydon);
  // The price filter is expressed in millions in the UI.
  const [minPriceM, maxPriceM] = parseRange(searchParams.narx);

  return {
    region: hudud && hudud !== ALL ? hudud : undefined,
    // Upstream's own district name in the old spelling, used as the URL value.
    // There is no slug to map through, so `?tuman=Jomboy tumani` is matched
    // against exactly the string mapApiLot stored.
    district: tuman && tuman !== ALL ? toOldAlphabet(tuman) : undefined,
    type:
      tur && tur !== ALL && (LISTING_TYPES as readonly string[]).includes(tur)
        ? (tur as ListingType)
        : undefined,
    minArea,
    maxArea,
    minPrice: minPriceM != null ? minPriceM * 1_000_000 : undefined,
    maxPrice: maxPriceM != null ? maxPriceM * 1_000_000 : undefined,
    auctionDate: parseAuctionDay(searchParams),
    publishedDate: parsePublishedDay(searchParams),
    /*
      Never read from the URL here. The day window is the upcoming-auctions
      strip's own filter under its own key, and `getUpcomingAuctions` sets
      these two directly — so `?muddat=` cannot narrow the catalogue behind a
      panel that has no control for it.
    */
  };
}

/**
 * Every query key the search form owns.
 *
 * Exists because it did NOT, and that caused a real bug. The list of keys to
 * carry across a navigation was written out by hand in three places — the
 * homepage "see all" link, the catalogue's pager, and the section's "Barcha
 * obyektlar" link. Adding `tuman` to the parser updated none of them, so
 * filtering to one district and paging to page 2 silently widened the results
 * from 16 lots to 116: the same page, a different search.
 *
 * Add a filter here and every link that forwards filters picks it up.
 */
export const FILTER_KEYS = [
  "hudud",
  "tuman",
  "tur",
  "maydon",
  "narx",
  AUCTION_DAY_KEY,
  PUBLISHED_DAY_KEY,
] as const;

/*
  `muddat` is deliberately NOT here. It belongs to the upcoming-auctions strip,
  which exists on one page and reads it directly; carrying it into the
  catalogue's links would put a parameter in every pager URL that nothing on
  that page can see, change or explain. The two places that do own it — the
  chips and the panel's hidden input — handle it explicitly.
*/

/*
  Re-exported, not defined here: this module is `server-only`, and the explorer
  is a client component that needs the key name. See lib/listings-view.ts.

  `buildFilterQuery` below carries the view despite it not being a filter,
  because the question that helper answers is "what must survive a
  navigation", and a second mechanism for that is exactly the drift its own
  comment warns about.
*/
export { VIEW_KEY, parseView, type ListingsView } from "@/lib/listings-view";

// A re-export does not bring the name into this module's own scope, and
// `buildFilterQuery` below writes the key.
import {
  VIEW_KEY,
  SORT_KEY,
  isListingsView,
  parseSort,
  type ListingsSort,
} from "@/lib/listings-view";

/**
 * The active filters, serialised for a link.
 *
 * `sahifa` is deliberately NOT carried: changing a filter should return the
 * reader to page 1, not to page 7 of a result set that no longer has one.
 *
 * The open tab IS carried — it is not a filter, but it has to survive the same
 * navigations, and every link built from this helper is one the reader expects
 * to leave them looking at the same thing.
 */
export function buildFilterQuery(
  searchParams: Record<string, string | string[] | undefined>,
): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = first(searchParams[key]);
    if (value && value !== ALL) params.set(key, value);
  }
  /*
    Carried verbatim, and only when it was written. The default differs
    between the homepage (map) and the catalogue (list), so this cannot
    decide which value is "the default" and drop it — a reader who opened the
    map on /ijaraga-obyektlar would be put back on the list by the pager.
    Nothing is written when the reader is on a page's own default, so those
    URLs stay clean.
  */
  const view = first(searchParams[VIEW_KEY]);
  if (isListingsView(view)) params.set(VIEW_KEY, view);
  // The order, too, and only when it is not the default.
  const sort = parseSort(searchParams);
  if (sort !== "sana") params.set(SORT_KEY, sort);
  return params;
}

/**
 * The catalogue in the order Saralash asked for (SORT_KEY).
 *
 * A lot with no published price or area is carried as 0, and goes LAST in
 * either direction of that sort — "cheapest first" opening on a page of lots
 * whose price nobody published would put the least useful results at the
 * top. Same for a lot with no auction date under the date order. Ties keep
 * the incoming order (Array.prototype.sort is stable).
 */
export function sortListings(
  listings: Listing[],
  sort: ListingsSort,
): Listing[] {
  const known = (v: number) => v > 0;
  const by =
    (value: (l: Listing) => number, dir: 1 | -1) =>
    (a: Listing, b: Listing) => {
      const va = value(a);
      const vb = value(b);
      if (!known(va) || !known(vb))
        return Number(!known(va)) - Number(!known(vb));
      return (va - vb) * dir;
    };
  const compare = {
    sana: by((l) => auctionAt(l) ?? 0, 1),
    arzon: by((l) => l.pricePerYear, 1),
    qimmat: by((l) => l.pricePerYear, -1),
    katta: by((l) => l.area, -1),
    kichik: by((l) => l.area, 1),
  }[sort];
  return [...listings].sort(compare);
}

/** `basePath` with the active filters appended, if there are any. */
export function withFilters(
  basePath: string,
  searchParams: Record<string, string | string[] | undefined>,
): string {
  const qs = buildFilterQuery(searchParams).toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/** Page number from `?sahifa=`, clamped to a sane lower bound. */
export function parsePage(
  searchParams: Record<string, string | string[] | undefined>,
): number {
  const raw = first(searchParams.sahifa);
  const n = raw ? Number(raw) : 1;
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/** True when nothing narrows the set — the "show everything" case. */
export function isEmptyQuery(q: ListingQuery): boolean {
  return Object.values(q).every((v) => v === undefined);
}

function filterListings(listings: Listing[], q: ListingQuery): Listing[] {
  /*
    Both bounds resolved once, not per lot. `Date.now()` moving between
    elements would be immaterial at this scale, but a filter whose predicate
    is not constant across the array is the kind of thing that only misbehaves
    under load. Nothing here is cached — the caches sit at `fetchRegion`, on
    data with no clock in it — so reading the clock at request time is safe.
  */
  const now = Date.now();
  /*
    The bounds as instants rather than day counts, so the predicate is two
    comparisons per lot instead of a division. The MINIMUM number of days is
    the LATER instant — three days out is further away than one — which is why
    these are named for the moment, not for the bound.
  */
  const notBefore =
    q.minDaysToAuction != null ? now + q.minDaysToAuction * DAY_MS : undefined;
  const notAfter =
    q.maxDaysToAuction != null ? now + q.maxDaysToAuction * DAY_MS : undefined;

  return listings.filter((l) => {
    if (q.region && l.region !== q.region) return false;
    if (q.district && l.district !== q.district) return false;
    if (q.type && l.type !== q.type) return false;
    if (!inBand(l.area, q.minArea, q.maxArea)) return false;
    if (!inBand(l.pricePerYear, q.minPrice, q.maxPrice)) return false;
    if (q.auctionDate) {
      const at = auctionAt(l);
      // Compared as a Tashkent calendar day, not as an instant: an auction at
      // 10:00 local is 05:00Z, so a naive UTC comparison puts every early
      // morning lot on the previous day.
      if (at == null || auctionDay(at) !== q.auctionDate) return false;
    }
    if (notBefore != null || notAfter != null) {
      const at = auctionAt(l);
      // Past auctions are excluded as well as out-of-range ones: "savdosiga 3
      // kun qoldi" is a claim about the future, and a lot that has already
      // opened is not something a citizen can still prepare an application
      // for.
      if (at == null || at <= now) return false;
      // Exclusive lower, inclusive upper — that pairing is what makes 0-3 and
      // 3-5 meet exactly once, with no lot in both and none in neither.
      if (notBefore != null && at <= notBefore) return false;
      if (notAfter != null && at > notAfter) return false;
    }
    return true;
  });
}

/* ── Upstream adapter ─────────────────────────────────────────────────── */

/*
  The auction service, verified against live responses.

  POST <LISTINGS_API_URL>   HTTP Basic, body:
    { region: 1718, adate: "2026-06-01", bdate: "2026-08-07",
      lot_status: "active" }

  →  { success, title, summary: { name, total_lots, total_start_price,
       total_sold_price, total_rent_area }, data: [ ApiLot… ] }

  Three properties of the service that shape everything below:

  1. `region` is MANDATORY and single. Omitting it, or sending null/0/"",
     returns `success: false` — there is no "whole country" call, so the map's
     national view is a fan-out over all fourteen ids.
  2. The response is NOT paginated: `data.length` equalled `summary.total_lots`
     for every region checked, and `summary.total_start_price` /
     `total_rent_area` matched the sums computed from `data` exactly. That is
     also a useful integrity check if the shape ever drifts.
  3. `adate`/`bdate` bound when a lot was PUBLISHED, not when its auction runs
     — lots dated inside the window carry `auction_date`s after `bdate`.
*/
interface ApiLot {
  order_id?: string;
  lot_number?: string;
  auction_date?: string;
  name?: string;
  /** Decimal string, m². */
  rent_area?: string;
  /**
   * Decimal string, plain so'm — e.g. "1095412.50", not "1.10" mln.
   *
   * Was millions, rounded to 2 decimals (±5,000 so'm of imprecision); the
   * service switched to raw so'm at some point after this integration was
   * first verified. Confirmed both ways against the SAME lot: 24823151 sent
   * "1.10" before, sends "1095412.50" now, and e-auksion's own page for that
   * lot has always shown the exact figure, 1 095 412.50 UZS/year — so this is
   * not a guess, and the new format is strictly more precise than the old one.
   */
  start_price?: string;
  sold_price?: string | null;
  order_status?: string;
  lot_status?: string;
  /**
   * e-auksion's own category id — 41 "Davlat mulkini ijaraga berish", 7
   * "Avtotransport / Yengil", and so on. Added to this feed in October 2026;
   * older snapshots do not carry it. See isPropertyLease.
   */
  category_id?: number | string | null;
  district_name?: string;
  region_title?: string;
  /** Decimal strings, WGS84. */
  lat?: string;
  lng?: string;
  /**
   * Not sent by THIS endpoint, and that is now handled elsewhere rather than
   * being a gap. Photographs come from the order endpoint, one lot at a time
   * — see lib/data/lot-images.ts for why they cannot be derived from the lot
   * number and why they are fetched lazily instead of with the list.
   *
   * These two names are kept because they cost nothing: if the list ever does
   * start carrying a photo URL, it is picked up with no further change and
   * saves the extra request.
   */
  image?: string;
  photo_url?: string;
}

interface ApiResponse {
  success?: boolean;
  message?: string;
  summary?: { name?: string; total_lots?: number };
  data?: ApiLot[];
}

/**
 * How far back to ask for lots. Results saturate well inside this: widening
 * Samarqand's window from 68 days to two years returned the same 118 lots,
 * because `lot_status: "active"` is already a current-state filter. The margin
 * is for regions with slower turnover.
 */
const WINDOW_DAYS = 180;

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/*
  e-auksion has THREE pages per lot and they are not interchangeable.

    /lot-view?lot_id=…        the offer — terms, documents, "Ariza berish"
    /lot-game-view?lot_id=…   the bidding room, while the auction is running
    /auction-result?lots_id=… the outcome — what it went for

  Note the parameter is `lot_id` on one and `lots_id` on the other; that is
  their spelling, not a typo here. Both were checked against the live site
  (HTTP 200 for lot 24823145).

  Which one a card links to follows what the card is claiming. An open lot
  sends a citizen to the page where they can still bid; a concluded one sends
  them to the result, because /lot-view for a finished lot shows an offer they
  can no longer take up.
*/
const lotOfferUrl = (lotNumber: string | undefined) =>
  lotNumber ? `https://e-auksion.uz/lot-view?lot_id=${lotNumber}` : undefined;

const lotResultUrl = (lotNumber: string | undefined) =>
  lotNumber
    ? `https://e-auksion.uz/auction-result?lots_id=${lotNumber}`
    : undefined;

/*
  The bidding room. URL supplied by the operator (2026-09-16), same `lot_id`
  spelling as /lot-view. Built for every lot with a number; lib/auction-phase.ts
  decides when a reader is shown it.
*/
const lotGameUrl = (lotNumber: string | undefined) =>
  lotNumber
    ? `https://e-auksion.uz/lot-game-view?lot_id=${lotNumber}`
    : undefined;

/*
  Fills in URLs a SNAPSHOT row may predate.

  A snapshot holds mapped Listings as they looked when it was written, so a row
  taken before `liveAuctionUrl` existed carries every other field and not that
  one — and the bidding-room link would be missing for exactly as long as the
  feed stays down, which is the moment it is least convenient to lose a link.
  Both URLs are pure functions of the lot number, so deriving them on read adds
  nothing the row did not already imply. Nothing else is back-filled: a field
  that cannot be derived stays absent rather than guessed.
*/
function withDerivedUrls(listing: Listing): Listing {
  if (!listing.lotNumber) return listing;
  if (listing.auctionUrl && listing.liveAuctionUrl) return listing;
  return {
    ...listing,
    auctionUrl: listing.auctionUrl ?? lotOfferUrl(listing.lotNumber),
    liveAuctionUrl: listing.liveAuctionUrl ?? lotGameUrl(listing.lotNumber),
  };
}

/*
  Uzbekistan's bounding box, with roughly half a degree of margin on each side.

  The real extent is about 37.18–45.59 N and 55.99–73.17 E; this box is
  36.6–46.1 / 55.4–73.7, so a lot just across a border or on a slightly rounded
  coordinate is still kept.

  It exists because the feed occasionally sends a lot with lat/lng transposed
  or mistyped, and that pin lands in Kazakhstan or — with one axis near zero —
  the Gulf of Guinea. A SINGLE such pin makes the catalogue map's fit-to-pins
  zoom out to half of Asia (see FitToListings in listings-map.tsx). Dropped
  here for the same reason (0, 0) already is: a lot that cannot be placed
  honestly is better left off the map than shown in the wrong country.
*/
const UZ_BOUNDS = {
  minLat: 36.6,
  maxLat: 46.1,
  minLng: 55.4,
  maxLng: 73.7,
} as const;

/*
  REAL ESTATE ONLY. The feed is meant to carry leases of state property, but
  it also returns the odd vehicle sale: on 07.10.2026 seven open lots were
  cars ("Cobalt", "NEXIA-3", "Chevrolet Lacetti"), and e-auksion files the
  first of them, 25975420, under "Avtotransport → Yengil", not under rent at
  all. A car shown as a vacant state building is simply wrong.

  BY CATEGORY, now that the feed sends one. The operator added `category_id`
  at our request, and on 08.10.2026 it took seven values across the year:

    41   Davlat mulkini ijaraga berish                        (group 11)
    105  Mikromarkazlar uchun davlat mulkini ijaraga berish   (group 11/28)
    108  …telekommunikatsiya operatorlariga ijaraga berish    (group 11)
    109  Madaniy meros obyektlarini hunarmandlarga ijaraga…   (group 11)
    111  Suv havzasini ijaraga berish                         (group 29)
    174  Suv havzalari … yer uchastkalarini ijaraga berish    (group 29)
    7    Avtotransport / Yengil                               (group 2)

  So the rule EXCLUDES vehicles rather than allowing 41 alone: "only 41"
  would have dropped 72 open lots that are genuine leases (108 and 109).
  And it excludes the WHOLE "Avtotransport" group, not just 7 — the ids
  below are that group's categories as e-auksion's own dictionary lists them
  (get-confiscant-categories?cgroup_id=2), so a truck or a bus is caught the
  day one appears, not after a citizen has seen it.

  NO CATEGORY → the rental-area test. Snapshots saved before the field
  existed do not carry it, and a lease always has an area while a vehicle
  has none: on 07.10.2026 the lots without `rent_area` were exactly the cars
  (7 of 1 569 open, 9 of 5 466 auctioned in 2026). Matching names
  ("Cobalt", "avtomobil") was never an option — it misses the next model and
  catches buildings of the "Avtomobil yoʻllari bosh boshqarmasi".

  Applied to the open catalogue (mapApiLot) and to the year's results
  (fetchSoldYear) alike, so a car is neither offered nor counted as leased.
*/
const VEHICLE_CATEGORY_IDS = new Set([
  7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 66, 79, 100, 141,
]);

function isPropertyLease(lot: ApiLot): boolean {
  const category = Number(lot.category_id);
  if (
    lot.category_id != null &&
    lot.category_id !== "" &&
    Number.isFinite(category)
  ) {
    return !VEHICLE_CATEGORY_IDS.has(category);
  }
  return Number(lot.rent_area) > 0;
}

function mapApiLot(lot: ApiLot, regionSlug: string): Listing | null {
  if (!isPropertyLease(lot)) return null;

  const lat = Number(lot.lat);
  const lng = Number(lot.lng);
  // A lot with no usable coordinates cannot go on the map; skip it rather
  // than drop a pin at (0, 0) in the Gulf of Guinea.
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat === 0 && lng === 0) return null;
  if (
    lat < UZ_BOUNDS.minLat ||
    lat > UZ_BOUNDS.maxLat ||
    lng < UZ_BOUNDS.minLng ||
    lng > UZ_BOUNDS.maxLng
  ) {
    // Surprising data rather than missing data — worth a line in the journal,
    // because a whole region's coordinates breaking at once would show up here
    // as a burst rather than a silent gap in the map.
    console.warn(
      `[listings] ${regionSlug}: lot ${lot.lot_number ?? lot.order_id} at ` +
        `(${lat}, ${lng}) is outside Uzbekistan — dropped from the map`,
    );
    return null;
  }

  // `order_id` is the row; `lot_number` is what a citizen sees on e-auksion.
  const id = lot.order_id ?? lot.lot_number;
  if (!id) return null;

  return {
    id: String(id),
    lotNumber: lot.lot_number,
    /*
      Only ever `order_id` — deliberately NOT the `id` fallback above. The
      photo endpoint keys on the order id, so a lot missing one must carry
      nothing here rather than a lot number that would never match.
    */
    orderId: lot.order_id != null ? String(lot.order_id) : undefined,
    title: toOldAlphabet(lot.name?.trim() || "Nomsiz lot"),
    /*
      Region comes from the id we ASKED for, never from `region_title`. The
      service spells names its own way ("Toshkent sh.", "Farg`ona viloyati"
      with a backtick), so matching those strings against our own would fail
      for several regions and silently drop their lots.
    */
    region: regionSlug,
    district: toOldAlphabet(lot.district_name?.trim() ?? "") || undefined,
    /*
      Left empty rather than filled with the district. e-auksion does hold a
      street address for these lots ("Sherkurgon MFY Ogajon qishlogi 68-uy"),
      but this endpoint does not send it, and repeating the district under a
      field named `address` would claim a precision we do not have.
    */
    address: "",
    // No `type` — upstream does not classify lots. See the note on Listing.
    area: Number(lot.rent_area) || 0,
    // Already plain so'm — see the note on ApiLot.start_price. No scaling.
    pricePerYear: Number(lot.start_price) || 0,
    auctionDate: lot.auction_date,
    lotStatus: toOldAlphabet(lot.lot_status?.trim() ?? "") || undefined,
    image: lot.image ?? lot.photo_url,
    lat,
    lng,
    auctionUrl: lotOfferUrl(lot.lot_number),
    liveAuctionUrl: lotGameUrl(lot.lot_number),
  };
}

/**
 * One region's lots.
 *
 * Cached rather than `fetch`-cached because this is a POST, which Next's fetch
 * cache does not cover. Per region, so the fan-out and the single-region view
 * share entries: filtering to Samarqand reuses what the national map fetched.
 */
const fetchRegion = unstable_cache(
  async (slug: string, apiId: number): Promise<Listing[]> => {
    const base = process.env.LISTINGS_API_URL;
    const user = process.env.API_USER;
    const password = process.env.API_PASSWORD;
    if (!base) return [];

    const now = new Date();
    const from = new Date(now);
    from.setDate(from.getDate() - WINDOW_DAYS);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (user && password) {
      headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    }

    const res = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        region: apiId,
        adate: isoDate(from),
        bdate: isoDate(now),
        lot_status: "active",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Listings API responded ${res.status}`);

    const json = (await res.json()) as ApiResponse;
    // The service answers 200 with `success: false` for a bad region id, so
    // the status code alone is not enough to trust the body.
    if (!json.success) {
      throw new Error(json.message ?? `Region ${apiId} returned success:false`);
    }

    const mapped = (json.data ?? [])
      .map((lot) => mapApiLot(lot, slug))
      .filter((l): l is Listing => l !== null);

    /*
      Keep this answer as the region's last-known-good. Written here rather
      than in `getListings` because this is the only place that knows the call
      SUCCEEDED — by the time the caller sees a rejected promise the response
      is gone. Inside `unstable_cache`, so it costs one write per revalidation
      window rather than one per render.
    */
    /*
      An empty answer from a region that had lots is a fault (see
      implausibleDrop) unless their auctions have simply been held, so only
      stored lots STILL AHEAD count against it. Without that, a region sold
      out for the holidays was refused: on 30.12.2026 Navoiy showed 110 lots
      and Sirdaryo 41 while the feed, correctly, had none.
      Thrown before the snapshot is touched.
    */
    const fault = implausibleDrop(
      snapshotKeys.listingsRegion(slug),
      mapped.length,
      (stored) =>
        Array.isArray(stored)
          ? (stored as Listing[]).filter((l) => {
              const at = auctionAt(l);
              return at == null || at > Date.now();
            }).length
          : undefined,
      { floor: 0.01 },
    );
    if (fault) throw new Error(fault);

    /*
      The first lots after an empty answer are written at once. The six-hour
      write interval would otherwise keep "no lots" as the outage fallback for
      a region that has them.
    */
    const key = snapshotKeys.listingsRegion(slug);
    const stored = readSnapshot<unknown>(key)?.data;
    const refill =
      mapped.length > 0 && Array.isArray(stored) && stored.length === 0;
    saveSnapshot(key, mapped, refill ? 0 : undefined);

    return mapped;
  },
  // v2: names and statuses in the old spelling, see lib/alphabet.ts.
  // v3: drops entries kept alive by the refusals described above.
  ["listings-by-region-v3"],
  { revalidate: 300, tags: ["listings"] },
);

/* ── Publication day ──────────────────────────────────────────────────── */

/*
  When each lot was PUBLISHED — the "Eʼlon qilingan sana" field.

  THE FEED HAS NO SUCH FIELD on a lot (checked 19.10.2026: order_id,
  lot_number, auction_date, name, rent_area, start_price, sold_price,
  order_status, lot_status, category_id, district_name, region_title, lat,
  lng). What it has is the request's own `adate`/`bdate`, which bound the
  publication date (point 3 above). So the date is recovered by asking:
  narrow the window until each lot falls in a single day.

  Verified to be exact before it was built on: for one region, fourteen
  one-day requests returned 10+0+14+20+0+0+88+3+6+7+9+7+0+0 = 164 lots, the
  same 164 the fourteen-day request returned, with no lot in two days. A lot
  has one publication day and these requests find it.

  BISECTION, because the open lots cluster: a region's 58-170 active lots
  were published on 8-12 distinct days, so halving the window and dropping
  every empty half resolves a region in ~40-50 requests (~1-2 s) instead of
  one per day of the 180-day window. Cached per region for half an hour —
  a lot published today appears in the calendar within that — and every
  request goes through `publicationLimit`, so a cold cache across fourteen
  regions is at most eight requests at a time against the service.
*/
const PUBLICATION_CONCURRENCY = 8;
let publicationActive = 0;
const publicationQueue: Array<() => void> = [];

async function publicationLimit<T>(task: () => Promise<T>): Promise<T> {
  if (publicationActive >= PUBLICATION_CONCURRENCY) {
    await new Promise<void>((resolve) => publicationQueue.push(resolve));
  }
  publicationActive++;
  try {
    return await task();
  } finally {
    publicationActive--;
    publicationQueue.shift()?.();
  }
}

/** Lot numbers published between two days, inclusive. */
async function fetchPublishedBetween(
  apiId: number,
  from: string,
  to: string,
): Promise<string[]> {
  const base = process.env.LISTINGS_API_URL;
  const user = process.env.API_USER;
  const password = process.env.API_PASSWORD;
  if (!base) return [];

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (user && password) {
    headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  }

  return publicationLimit(async () => {
    const res = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        region: apiId,
        adate: from,
        bdate: to,
        lot_status: "active",
      }),
      signal: AbortSignal.timeout(15_000),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Listings API responded ${res.status}`);
    const json = (await res.json()) as ApiResponse;
    if (!json.success) {
      throw new Error(json.message ?? `Region ${apiId} returned success:false`);
    }
    return (
      (json.data ?? [])
        // Untrimmed, as the catalogue's own `lotNumber` is — the index is
        // looked up with that value.
        .map((lot) => lot.lot_number)
        .filter((n): n is string => Boolean(n))
    );
  });
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Lot number → publication day (ISO), for one region's open lots. */
const fetchPublicationDays = unstable_cache(
  async (apiId: number): Promise<Record<string, string>> => {
    const days: Record<string, string> = {};
    const today = tashkentToday();

    const resolve = async (from: string, to: string): Promise<void> => {
      const lots = await fetchPublishedBetween(apiId, from, to);
      if (lots.length === 0) return;
      if (from === to) {
        for (const lot of lots) days[lot] = from;
        return;
      }
      const span = Math.round(
        (Date.parse(to) - Date.parse(from)) / (24 * 60 * 60 * 1000),
      );
      const mid = addDays(from, Math.floor(span / 2));
      await Promise.all([resolve(from, mid), resolve(addDays(mid, 1), to)]);
    };

    await resolve(addDays(today, -WINDOW_DAYS), today);
    return days;
  },
  ["listing-publication-days"],
  { revalidate: 1800, tags: ["listings"] },
);

/**
 * Publication days for the lots of the regions in play. A region whose index
 * cannot be built contributes nothing — its lots then match no "Eʼlon
 * qilingan sana" and offer no day in the calendar, which is the honest
 * answer, rather than failing the catalogue around them.
 */
async function publicationIndex(
  regionSlug?: string,
): Promise<Map<string, string>> {
  const wanted = regionSlug
    ? regions.filter((r) => r.slug === regionSlug)
    : regions;
  const settled = await Promise.allSettled(
    wanted.map((r) => fetchPublicationDays(r.apiId)),
  );
  const index = new Map<string, string>();
  for (const [i, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      for (const [lot, day] of Object.entries(result.value)) {
        index.set(lot, day);
      }
    } else {
      console.warn(
        `[listings] publication days unavailable for ${wanted[i].slug}:`,
        result.reason,
      );
    }
  }
  return index;
}

/** Narrows to the lots published on `day`, when one is asked for. */
async function filterByPublished(
  listings: Listing[],
  day: string | undefined,
): Promise<Listing[]> {
  if (!day || listings.length === 0) return listings;
  const regionsInPlay = new Set(listings.map((l) => l.region));
  const index = await publicationIndex(
    regionsInPlay.size === 1 ? [...regionsInPlay][0] : undefined,
  );
  return listings.filter(
    (l) => l.lotNumber != null && index.get(l.lotNumber) === day,
  );
}

/**
 * The days the "Eʼlon qilingan sana" calendar may offer, with a lot count
 * each — scoped to the rest of the active search, like `getAuctionDays`.
 */
export async function getPublishedDays(
  query: ListingQuery = {},
): Promise<Array<{ date: string; count: number }>> {
  const { listings } = await getListings({
    ...query,
    publishedDate: undefined,
  });
  if (listings.length === 0) return [];
  const index = await publicationIndex(query.region);

  const counts = new Map<string, number>();
  for (const listing of listings) {
    const day = listing.lotNumber ? index.get(listing.lotNumber) : undefined;
    if (day) counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/* ── Lot status ───────────────────────────────────────────────────────── */

/*
  `lot_status: "active"` is not "still biddable" — 22 of the 1 319 lots it
  returns nationally have in fact concluded. Listing those as available state
  property would send a citizen to bid on something that is already gone, so
  they are excluded from the catalogue.

  Matched on distinctive words rather than whole strings, because upstream
  writes the status as a sentence and punctuation drifts:

    Auksion/Tanlov yakunlandi              13
    Arizalarni qabul qilish yakunlandi      7
    Zaxiradagi g'olibga taklif              1   (offered to the reserve winner)
    Mol-mulk (obyekt) sotilmadi             1

  Deliberately NOT an allowlist of the one open status. An allowlist fails
  closed — reword the open status upstream and the portal shows an empty
  country. This fails open, so the worst case is a concluded lot reappearing,
  and `reportUnknownStatuses` below makes that visible in the logs instead of
  silent. The lots themselves are kept on the Listing with `lotStatus` intact,
  ready for the "so'nggi o'tib ketgan lotlar" section.
*/
const CLOSED_STATUS_MARKERS = ["yakunlandi", "sotilmadi", "zaxiradagi"];

/** The status every open lot currently carries; used only to detect drift. */
const KNOWN_OPEN_STATUS = "arizalarni qabul qilish";

/*
  A status brought to one spelling before it is matched. On 16.12.2026 the
  privatization dashboard moved to the amended alphabet ("qabul qiliş"), and
  every one of its 778 open lots stopped matching "qabul qilish", so
  /xususiylashtirish showed 0. See lib/alphabet.ts.
*/
export function statusText(status: string): string {
  return toOldAlphabet(status).toLowerCase();
}

export function isOpenForApplications(listing: Listing): boolean {
  // No status sent: nothing says it is closed.
  if (!listing.lotStatus) return true;
  const status = statusText(listing.lotStatus);
  return !CLOSED_STATUS_MARKERS.some((marker) => status.includes(marker));
}

/**
 * Logs statuses that are neither recognisably open nor recognisably closed.
 *
 * This is the tripwire for the fail-open choice above: if upstream introduces
 * a new terminal status, its lots stay visible but the wording shows up here
 * rather than nowhere.
 */
function reportUnknownStatuses(listings: Listing[]): void {
  const unknown = new Set<string>();
  for (const l of listings) {
    if (!l.lotStatus) continue;
    const s = statusText(l.lotStatus);
    if (s.includes(KNOWN_OPEN_STATUS)) continue;
    if (CLOSED_STATUS_MARKERS.some((m) => s.includes(m))) continue;
    unknown.add(l.lotStatus);
  }
  if (unknown.size > 0) {
    console.warn(
      "[listings] unrecognised lot_status, shown as available:",
      [...unknown].join(" | "),
    );
  }
}

/* ── Public API ───────────────────────────────────────────────────────── */

export interface ListingsResult {
  listings: Listing[];
  /**
   * Where the records came from.
   *
   * `snapshot` means the feed was unreachable and these are the last real lots
   * it sent — genuine records, but not necessarily today's. Whenever it is
   * set, `asOf` is too, and the page must print the date: see snapshot.ts.
   */
  source: "api" | "snapshot";
  /** When the snapshot was taken — ISO, and only set for `source: "snapshot"`. */
  asOf?: string;
  /**
   * True when at least one region failed with nothing stored, so `listings`
   * is missing that region entirely. The records shown are still real and the
   * map may show them; a COUNT must not be printed from them, because it
   * would state thirteen regions' total as the country's. See getHeroStats.
   */
  incomplete?: boolean;
  /**
   * True when `listings` is empty and at least one region asked for could not
   * be read, or no feed is configured. The lots may be in the unread region,
   * so the page must say it has no answer rather than "no lots".
   */
  unavailable?: boolean;
}

export async function getListings(
  query: ListingQuery = {},
): Promise<ListingsResult> {
  if (process.env.LISTINGS_API_URL) {
    /*
      Ask only for the region in play. With no region filter that is all
      fourteen, in parallel — the service has no national endpoint, so this is
      the national view. Each leg is cached separately, so the expensive case
      warms the cheap one.
    */
    const wanted = query.region
      ? regions.filter((r) => r.slug === query.region)
      : regions;

    const settled = await Promise.allSettled(
      wanted.map((r) => fetchRegion(r.slug, r.apiId)),
    );

    const listings: Listing[] = [];
    const failed: string[] = [];
    /*
      PER REGION, not all-or-nothing. A failed leg falls back to that region's
      own last good answer, so one unreachable region is replaced with its real
      lots from an hour ago while the other thirteen stay live. Dating the view
      by the OLDEST snapshot in it is what stops a single stale region from
      being hidden behind thirteen fresh ones.
    */
    let asOf: string | undefined;
    for (const [i, result] of settled.entries()) {
      if (result.status === "fulfilled") {
        listings.push(...result.value);
        continue;
      }

      const slug = wanted[i].slug;
      const snap = readSnapshot<Listing[]>(snapshotKeys.listingsRegion(slug));
      // An empty stored answer is an answer: the region had no lots.
      if (snap && Array.isArray(snap.data)) {
        listings.push(...snap.data.map(withDerivedUrls));
        asOf = olderOf(asOf, snap.fetchedAt);
      } else {
        failed.push(slug);
      }
    }

    if (failed.length > 0) {
      console.error(
        "[listings] region request(s) failed with no snapshot:",
        failed.join(", "),
      );
    }

    reportUnknownStatuses(listings);
    const now = Date.now();
    const open = listings.filter(
      (l) => isOpenForApplications(l) && !isAuctionDayOver(l, now),
    );
    const matching = await filterByPublished(
      filterListings(open, query),
      query.publishedDate,
    );
    return {
      listings: matching,
      source: asOf ? "snapshot" : "api",
      asOf,
      incomplete: failed.length > 0,
      unavailable: failed.length > 0 && matching.length === 0,
    };
  }

  /*
    No feed configured. Never sample lots: until 30.12.2026 a set of invented
    ones stood in here, and because an EMPTY region also ended up here, the
    live site offered nine of them as Qashqadaryo's state property.
  */
  return { listings: [], source: "api", incomplete: true, unavailable: true };
}

interface UpcomingLot {
  listing: Listing;
  /** When its auction opens, epoch ms. Parsed once and carried. */
  at: number;
}

/** Lots whose auction is still ahead, with their timestamps resolved. */
function upcomingLots(listings: Listing[], now: number): UpcomingLot[] {
  const out: UpcomingLot[] = [];
  for (const listing of listings) {
    const at = auctionAt(listing);
    if (at == null || at <= now) continue;
    out.push({ listing, at });
  }
  return out;
}

/** The Tashkent calendar day an auction falls on, as "YYYY-MM-DD". */
export function auctionDay(at: number): string {
  return new Date(at + TASHKENT_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Lots from the next auction day, or from an explicit window, as a pool for
 * the homepage rotator.
 *
 * "Next" means the soonest day that still has an auction ahead of it —
 * including today. A day is only ever considered because a lot is actually
 * scheduled on it, so weekends need no special handling: the service simply
 * never returns Saturday or Sunday auctions, and those days fall out on their
 * own rather than by a rule here that could drift out of step with the
 * calendar the auctions actually run on.
 *
 * By default only that one day is returned. Mixing "in 1 day" with "in 12
 * days" made the three cards look arbitrary — the point of the section is
 * imminence, and a card twelve days out is not imminent.
 *
 * WHY A POOL AND NOT THREE
 * The caller shows three at a time and rotates. Sending a pool lets that
 * rotation happen without another request, and the pool is capped because the
 * nearest day can hold hundreds of lots — every one of them would otherwise be
 * serialised into the page.
 *
 * WHY THE SHUFFLE IS SEEDED
 * The legacy site shuffled its region markers with `Math.random()` on every
 * page load, so the page rearranged itself on every refresh and nothing could
 * be pointed at. The seed here is a five-minute bucket — the same window the
 * upstream fetch is cached for — so the pool is stable for as long as the data
 * behind it is, every visitor in that window sees the same thing, and there is
 * no hydration risk.
 *
 * ORDER: SOONEST FIRST, TIES SHUFFLED — one path, whether a window is set or
 * not. The two rules are doing different jobs and neither replaces the other:
 *
 * - Sorting by time is the information. Burying tomorrow's auction below next
 *   week's would answer "what is coming up" backwards.
 * - Shuffling the ties is the variety. Most lots on a given day carry the
 *   SAME timestamp — upstream schedules them all at 10:00 — so without it the
 *   rotator would cycle the same twelve rows of one morning forever, in
 *   whatever order the service happened to return them.
 *
 * The shuffle runs first and the sort is stable (guaranteed since ES2019), so
 * equal timestamps keep their shuffled order while unequal ones are put right.
 *
 * The window is applied by `getListings` rather than here, so the strip and
 * the catalogue decide "is this lot in the 1-3 day bucket" with one predicate
 * instead of two that can disagree at the boundary.
 */
export async function getUpcomingAuctions(
  poolSize = 12,
  /**
   * One of `AUCTION_WINDOWS`’ values, e.g. `"1-3"`. Omit (or pass null) for
   * every upcoming lot — the "Hammasi" chip. Taken as the raw URL value
   * rather than parsed bounds so the range grammar stays inside this module.
   */
  window?: string | null,
  /**
   * Lots from outside this feed to put in the same pool — the privatization
   * lots (lib/data/privatization.ts), passed in by the caller rather than
   * imported here, because that module already imports this one. Windowed by
   * the same filter as the feed's own lots. A promise is accepted so the
   * caller need not wait for it before this function's own fetch starts.
   */
  extra: Listing[] | Promise<Listing[]> = [],
): Promise<ListingsResult> {
  const [minDays, maxDays] = window
    ? parseRange(window)
    : [undefined, undefined];
  const windowed = minDays != null || maxDays != null;
  const windowQuery = { minDaysToAuction: minDays, maxDaysToAuction: maxDays };
  const [{ listings: feed, source, asOf }, extraLots] = await Promise.all([
    getListings(windowed ? windowQuery : {}),
    extra,
  ]);
  const listings = [
    ...feed,
    ...(windowed ? filterListings(extraLots, windowQuery) : extraLots),
  ];

  const now = Date.now();
  const pool = upcomingLots(listings, now);
  if (pool.length === 0) {
    return { listings: [], source, asOf };
  }

  /* Mulberry32 — small, fast, and identical everywhere it runs. */
  let state = Math.floor(now / 300_000) >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Fisher-Yates in place; sorting by a random comparator is biased.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  // Stable, so the shuffle above survives among equal timestamps — which is
  // most of them, since a day's lots are all scheduled at the same hour.
  pool.sort((a, b) => a.at - b.at);

  const picked = pool.slice(0, poolSize).map((u) => u.listing);
  return {
    listings: picked,
    source,
    asOf,
  };
}

/**
 * How many lots each filter chip would show, keyed by window value.
 *
 * Printed ON the chips, and that is the point rather than decoration: the one
 * real risk with a window filter is pressing a chip, landing on an empty
 * section, and having no way to tell a broken filter from a quiet week. A
 * visible `0` answers that before the click.
 *
 * Counted through `filterListings` rather than by a predicate of its own, so
 * a chip can never advertise a number the results then disagree with.
 *
 * Reads the same cached listing set the section itself does, so this is a few
 * extra passes over an array already in memory — no additional upstream
 * request.
 */
export async function getUpcomingAuctionCounts(
  /** Same as `getUpcomingAuctions`' `extra` — counted with the feed's lots. */
  extra: Listing[] | Promise<Listing[]> = [],
): Promise<{
  byWindow: Record<string, number>;
}> {
  const [{ listings: feed }, extraLots] = await Promise.all([
    getListings(),
    extra,
  ]);
  const listings = [...feed, ...extraLots];

  const byWindow: Record<string, number> = {};
  for (const window of AUCTION_WINDOWS) {
    const [minDays, maxDays] = parseRange(window.value);
    byWindow[window.value] = filterListings(listings, {
      minDaysToAuction: minDays,
      maxDaysToAuction: maxDays,
    }).length;
  }

  return { byWindow };
}

/* ── Sold lots ────────────────────────────────────────────────────────── */

/*
  How many lots actually went to a buyer in a calendar year.

  A DIFFERENT QUERY from everything else in this file, in two ways:

  1. No `lot_status`. The catalogue asks for "active" and then drops the
     concluded ones; here the concluded ones ARE the answer.
  2. A window that starts three months before the year. `adate`/`bdate` bound
     the PUBLICATION date, not the auction, so a lot announced in December and
     auctioned in January would fall outside a same-year window. Measured
     against the live service, widening from 2026-01-01 to 2024-01-01 returned
     the identical count (2 977) — so nothing is currently published that far
     ahead — but the lead keeps that true across a new year for 512ms and
     2.7MB instead of 352ms and 2.0MB.

  A SALE is `sold_price > 0`, not a status string. Of 4 468 lots auctioned in
  2026, 2 977 carry a price and the rest concluded without one — unsold,
  withdrawn, or still being formalised. Reading the status instead would mean
  matching nine different Uzbek phrases and re-matching them whenever upstream
  rewords one; a price is unambiguous and it is the thing being claimed.
*/
const SOLD_LEAD_MONTHS = 3;

/**
 * How far back the sold-lot DETAIL is kept from the same response.
 *
 * The hero only needs counts, but "So'nggi savdo kunida sotilgan obyektlar"
 * needs the lots themselves — and it would be absurd to fetch the same 2.7MB
 * twice for that. So one request feeds both.
 *
 * THE WHOLE YEAR, not a rolling window. A six-week cut was tried and was the
 * wrong shape: the hero counts the year, so a results page that quietly
 * covered the last six weeks of it disagreed with the figure directly above
 * it. The cost is small because these entries are PER REGION — a region sells
 * on the order of 200 lots a year, so an entry holds ~50KB rather than the
 * megabyte the national total suggests.
 */
export interface SoldYear {
  total: number;
  /** Lots whose auction has not been held yet. */
  pending: number;
  /** Lots whose auction concluded without a buyer. */
  unsold: number;
  byDistrict: Record<string, number>;
  sales: SoldLot[];
}

export const fetchSoldYear = unstable_cache(
  async (apiId: number, year: number): Promise<SoldYear> => {
    const base = process.env.LISTINGS_API_URL;
    if (!base)
      return { total: 0, pending: 0, unsold: 0, byDistrict: {}, sales: [] };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const user = process.env.API_USER;
    const password = process.env.API_PASSWORD;
    if (user && password) {
      headers.Authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
    }

    const lead = new Date(Date.UTC(year, -SOLD_LEAD_MONTHS, 1));

    const res = await fetch(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        region: apiId,
        adate: isoDate(lead),
        bdate: `${year}-12-31`,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`Listings API responded ${res.status}`);

    const json = (await res.json()) as ApiResponse;
    if (!json.success) {
      throw new Error(json.message ?? `Region ${apiId} returned success:false`);
    }

    /*
    Counted per district as well as in total, because the hero narrows to a
    tuman and re-fetching the same 2.7MB once per district would be absurd.
    The key is upstream's own `district_name` in the old spelling — the same
    string `?tuman=` carries, so the two cannot disagree about spelling.
  */
    const slug = regions.find((r) => r.apiId === apiId)?.slug ?? String(apiId);

    let sold = 0;
    let pending = 0;
    let unsold = 0;
    const byDistrict: Record<string, number> = {};
    const sales: SoldLot[] = [];
    // Upstream has been observed repeating the same order_id verbatim within
    // one response (same lot, same price, same row) — reproduced live for a
    // Qashqadaryo lot that then rendered twice, back to back, in the carousel.
    // `id` is what `key={lot.id}` in RecentlySold keys on, so this is not
    // cosmetic: a repeated id is a repeated card.
    const seenIds = new Set<string>();
    for (const lot of json.data ?? []) {
      // Vehicles are not leases — see isPropertyLease.
      if (!isPropertyLease(lot)) continue;
      if (!lot.auction_date) continue;
      const at = new Date(lot.auction_date).getTime();
      if (!Number.isFinite(at)) continue;
      // The Tashkent calendar year, for the same reason the day filter uses
      // Tashkent: a 10:00 auction on 1 January is 05:00Z, still the 1st, but
      // a 10:00 auction on 31 December is 05:00Z on the 31st either way —
      // it is the January edge that a UTC year would file under the previous
      // one.
      if (auctionDay(at).slice(0, 4) !== String(year)) continue;
      const price = Number(lot.sold_price);

      /*
        THREE OUTCOMES, and conflating any two of them produces a wrong
        headline. Measured over the 4 518 lots the 2026 window returns:

          3 034  sold                 `sold_price > 0`
          1 454  still taking bids    lot_status "…elektron arizalarni qabul
                                      qilish", auction date in the future
             30  ended with no buyer  concluded, no price

        The obvious shortcut — "not sold" — makes the other 1 484 one bucket
        and yields a 67% sale rate, which is simply the wrong number: it
        counts auctions that HAVE NOT HAPPENED YET as failures. Among lots
        that actually concluded the rate is 3 034 of 3 064, or 99.0%.

        Pending is identified by `lot_status` rather than by comparing the
        auction date to now, because a cached entry outlives the moment it
        was computed — a date comparison inside a day-long cache would keep
        answering as though it were still yesterday.
      */
      if (!Number.isFinite(price) || price <= 0) {
        if (
          lot.lot_status &&
          statusText(lot.lot_status).includes(KNOWN_OPEN_STATUS)
        )
          pending++;
        else unsold++;
        continue;
      }

      const id = lot.order_id ?? lot.lot_number;
      if (!id) continue;
      // A repeated id would otherwise double the sold count, the district
      // tally, and the card — see the note on `seenIds` above.
      if (seenIds.has(String(id))) continue;
      seenIds.add(String(id));

      sold++;
      const district =
        toOldAlphabet(lot.district_name?.trim() ?? "") || undefined;
      if (district) byDistrict[district] = (byDistrict[district] ?? 0) + 1;

      const start = Number(lot.start_price);
      sales.push({
        id: String(id),
        title: toOldAlphabet(lot.name?.trim() || "Nomsiz lot"),
        // The region we ASKED for, never `region_title` — upstream spells
        // those its own way. Same rule as `mapApiLot`.
        region: slug,
        district,
        area: Number(lot.rent_area) || 0,
        startPrice: Number.isFinite(start) ? start : 0,
        soldPrice: price,
        auctionDate: lot.auction_date,
        lotNumber: lot.lot_number,
        orderId: lot.order_id != null ? String(lot.order_id) : undefined,
        // The RESULT page, not the offer: this lot is already sold.
        auctionUrl: lotResultUrl(lot.lot_number),
      });
    }
    const answer = { total: sold, pending, unsold, byDistrict, sales };

    // A year-to-date total only grows; a fall of a tenth is a short answer.
    const fault = implausibleDrop(
      snapshotKeys.soldYear(apiId, year),
      sold,
      (stored) => {
        const total = (stored as { total?: unknown } | null)?.total;
        return typeof total === "number" ? total : undefined;
      },
      { floor: 0.9 },
    );
    if (fault) throw new Error(fault);

    // The region's last-known-good sold year. Same reasoning as fetchRegion's.
    saveSnapshot(snapshotKeys.soldYear(apiId, year), answer);
    return answer;
  },
  // v3: `recent` (six weeks) became `sales` (the whole year).
  // v4: added `pending` / `unsold` for the statistics page.
  // v5: names in the old spelling, see lib/alphabet.ts.
  ["listings-sold-v5"],
  /*
    THE SAME FIVE MINUTES the catalogue uses, not a day.

    It used to be a day, on the theory that a year-to-date total moves by only
    a few lots a day — true looking backward, false about TODAY: a sitting
    that opens at 10:00 produces lots at 10:15, 11:00, and on through the
    afternoon, and "So'nggi savdo kunida sotilgan obyektlar" is exactly the
    section promising to show what just happened. A day-long cache held the
    first lot or two of a sitting and hid the rest until the following day.

    Still the heaviest query the app makes — 14 regions, ~2.7MB — but that cost
    is paid once per five minutes across every reader, the same trade the
    catalogue already makes for listings that move far less.
  */
  { revalidate: 600, tags: ["listings"] },
);

export interface SoldYearFanOut {
  results: SoldYear[];
  /** Oldest snapshot in the set, when any leg fell back to one. */
  asOf?: string;
  /** Regions that failed AND had nothing stored — the set is incomplete. */
  missing: string[];
}

/**
 * One sold-year per region, falling back per region to its last good answer.
 *
 * Shared by `getSoldCount` and the statistics page so the two can never
 * disagree about which regions answered: they used to fan out separately, one
 * with `Promise.allSettled` and one with `Promise.all`, so the same outage
 * dropped a hero card on one page and threw on the other.
 *
 * `missing` is what callers must check. A region that failed with no snapshot
 * contributes NOTHING to these totals, and a sum over thirteen regions
 * presented as the country's is a wrong number stated as a fact — so callers
 * refuse rather than under-report. See `getSoldCount`.
 */
export async function fetchSoldYearForRegions(
  wanted: Array<{ slug: string; apiId: number }>,
  year: number,
): Promise<SoldYearFanOut> {
  const settled = await Promise.allSettled(
    wanted.map((r) => fetchSoldYear(r.apiId, year)),
  );

  const results: SoldYear[] = [];
  const missing: string[] = [];
  let asOf: string | undefined;

  for (const [i, result] of settled.entries()) {
    if (result.status === "fulfilled") {
      results.push(result.value);
      continue;
    }

    const { slug, apiId } = wanted[i];
    const snap = readSnapshot<SoldYear>(snapshotKeys.soldYear(apiId, year));
    // `total` is the field every caller sums; its absence means the row
    // predates a shape change and cannot be trusted to add up.
    if (snap && typeof snap.data?.total === "number") {
      results.push(snap.data);
      asOf = olderOf(asOf, snap.fetchedAt);
    } else {
      missing.push(slug);
    }
  }

  if (missing.length > 0) {
    console.error(
      "[listings] sold-year request(s) failed with no snapshot:",
      missing.join(", "),
    );
  }

  return { results, asOf, missing };
}

export interface SoldCountResult {
  count: number;
  /** Set when any region's figure came from a snapshot. The page prints it. */
  asOf?: string;
}

/**
 * Lots sold at auction in `year` — nationally, in one region, or in one
 * district of one region.
 *
 * Null rather than a number when the service is not configured, or when any
 * region both fails AND has no snapshot. A partial sum would be a wrong figure
 * presented as a fact on a state portal, which is worse than the card not
 * being there — so the caller drops the card instead of showing a total it
 * cannot stand behind. A region answered from its snapshot is NOT partial: it
 * is a complete real figure from a stated moment, which is why it counts and
 * only sets `asOf`.
 *
 * `districtName` is upstream's own string and needs no region to be given
 * with it, but passing one avoids fanning out over fourteen.
 */
export async function getSoldCount(
  year: number,
  regionSlug?: string,
  districtName?: string,
): Promise<SoldCountResult | null> {
  if (!process.env.LISTINGS_API_URL) return null;

  const wanted = regionSlug
    ? regions.filter((r) => r.slug === regionSlug)
    : regions;
  if (wanted.length === 0) return null;

  const { results, asOf, missing } = await fetchSoldYearForRegions(
    wanted,
    year,
  );
  if (missing.length > 0) return null;

  const count = districtName
    ? results.reduce((sum, r) => sum + (r.byDistrict[districtName] ?? 0), 0)
    : results.reduce((sum, r) => sum + r.total, 0);

  return { count, asOf };
}

/**
 * URL keys for the sold-lot date RANGE.
 *
 * A range, not the catalogue's single `savdo` day, because the two pages are
 * asked different questions. "What is being sold on the 27th" is a plan; "what
 * went in July" is a record, and a record is read across a stretch of days.
 * Same ISO grammar either way, so a date means the same thing on both pages.
 */
export const SOLD_FROM_KEY = "dan";
export const SOLD_TO_KEY = "gacha";

export interface SoldQuery {
  /** Calendar year; the current one when absent. See lib/data/years.ts. */
  year?: number;
  region?: string;
  district?: string;
  /** Inclusive, "YYYY-MM-DD" in Tashkent time. */
  from?: string;
  to?: string;
}

/** Reads the sold page's filters, dropping anything unparseable. */
export function parseSoldQuery(
  searchParams: Record<string, string | string[] | undefined>,
): SoldQuery {
  const hudud = first(searchParams.hudud);
  const tuman = first(searchParams.tuman);
  const from = parseAuctionDay({
    [AUCTION_DAY_KEY]: searchParams[SOLD_FROM_KEY],
  });
  const to = parseAuctionDay({ [AUCTION_DAY_KEY]: searchParams[SOLD_TO_KEY] });

  return {
    region: hudud && hudud !== ALL ? hudud : undefined,
    district: tuman && tuman !== ALL ? toOldAlphabet(tuman) : undefined,
    /*
      Swapped rather than rejected when the reader picks them the wrong way
      round. Two calendars invite exactly that, and a page that answers "no
      results" to a range it could obviously have read is worse than one that
      simply reads it.
    */
    from: from && to && from > to ? to : from,
    to: from && to && from > to ? from : to,
  };
}

/**
 * Every sale of one year (the current one unless named), newest auction first.
 *
 * The list page's source. `getRecentlySold` below picks one day out of the
 * same data for the homepage strip — one upstream fetch serves both, and the
 * two can never disagree about what sold for how much, nor about how many.
 *
 * Date bounds are matched on the TASHKENT calendar day, the same way the
 * catalogue's `savdo` filter is: a 10:00 auction is 05:00Z, so a UTC
 * comparison would file every morning sitting under the previous date.
 */
export async function getSoldLots(query: SoldQuery = {}): Promise<SoldLot[]> {
  if (!process.env.LISTINGS_API_URL) return [];

  const year = query.year ?? tashkentYear();
  const wanted = query.region
    ? regions.filter((r) => r.slug === query.region)
    : regions;
  if (wanted.length === 0) return [];

  const settled = await Promise.allSettled(
    wanted.map((r) => fetchSoldYear(r.apiId, year)),
  );

  const failed = wanted
    .filter((_, i) => settled[i].status === "rejected")
    .map((r) => r.slug);
  if (failed.length > 0) {
    console.error("[listings] sold-lot request(s) failed:", failed.join(", "));
  }

  return settled
    .flatMap((r) => (r.status === "fulfilled" ? r.value.sales : []))
    .filter((lot) => {
      if (query.district && lot.district !== query.district) return false;
      if (!query.from && !query.to) return true;
      const day = auctionDay(new Date(lot.auctionDate).getTime());
      if (query.from && day < query.from) return false;
      if (query.to && day > query.to) return false;
      return true;
    })
    .sort((a, b) => {
      const byDate =
        new Date(b.auctionDate).getTime() - new Date(a.auctionDate).getTime();
      // Same sitting: the biggest sale leads, as on the homepage strip.
      return byDate !== 0 ? byDate : b.soldPrice - a.soldPrice;
    });
}

/**
 * Every day that produced a sale, with how many, ascending.
 *
 * What the two calendars on the sold page grey out against. Its own function
 * rather than `getAuctionDays`, which answers the opposite question — the days
 * that have lots still FOR sale.
 *
 * Scoped by region and district but NOT by the dates themselves: a picker that
 * only offered the days already inside the chosen range could never widen it.
 */
export async function getSoldDays(
  query: SoldQuery = {},
): Promise<Array<{ date: string; count: number }>> {
  const lots = await getSoldLots({
    year: query.year,
    region: query.region,
    district: query.district,
  });

  const counts = new Map<string, number>();
  for (const lot of lots) {
    const day = auctionDay(new Date(lot.auctionDate).getTime());
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Districts that produced a sale in the year, keyed by region slug. */
export async function getSoldDistrictsByRegion(
  year?: number,
): Promise<Record<string, string[]>> {
  const lots = await getSoldLots({ year });
  const byRegion = new Map<string, Set<string>>();
  for (const lot of lots) {
    if (!lot.district) continue;
    const set = byRegion.get(lot.region) ?? new Set<string>();
    set.add(lot.district);
    byRegion.set(lot.region, set);
  }
  return Object.fromEntries(
    [...byRegion.entries()].map(([slug, set]) => [
      slug,
      // Uzbek collation, same as getDistricts — "sh" and "ch" sort after "t".
      [...set].sort((a, b) => a.localeCompare(b, "uz")),
    ]),
  );
}

/**
 * The most recent auction day that produced sales, and what went on it.
 *
 * WHY A WHOLE DAY rather than "the last N sales": the auction calendar runs in
 * sittings, not continuously — 55 lots went on 21 August, none on the 20th,
 * five on the 19th. "The last 12 sales" would silently splice two or three
 * different sittings together and the section's heading would stop being true.
 *
 * WHAT IS NOT HERE, and must not be added: the order endpoint returns the
 * winner's full name, passport number, PINFL, phone and home address for every
 * one of these lots. None of it is on `SoldLot`, and publishing any of it on a
 * public portal would be a personal-data breach. The sale is public; the buyer
 * is not.
 *
 * NO BID COUNT EITHER. Neither service reports how many raises a lot took —
 * there is no bid history, participant count or step field anywhere in either
 * response. The card shows the rise from the start price instead, which is
 * arithmetic on two published numbers rather than an inference about how the
 * auction ran. (The raises do land on a 10%-of-start grid in 906 of 997 sales,
 * so a step count could be reverse-engineered — but 91 sales do not fit it,
 * and a derived number printed as fact is not something this portal does.)
 *
 * Reads the same cached per-region fetch the hero's sold counter does, so this
 * section costs no additional upstream request.
 */
export async function getRecentlySold(
  limit = 12,
): Promise<{ day: string; lots: SoldLot[] } | null> {
  if (!process.env.LISTINGS_API_URL) return null;

  const salesOf = async (year: number) => {
    const settled = await Promise.allSettled(
      regions.map((r) => fetchSoldYear(r.apiId, year)),
    );
    return {
      sales: settled.flatMap((r) =>
        r.status === "fulfilled" ? r.value.sales : [],
      ),
      complete: settled.every((r) => r.status === "fulfilled"),
    };
  };

  /*
    Until the new year's first sitting, the latest one is in December, and the
    section prints its date. Only when EVERY region answered "none yet": an
    outage in June must not present December's sales as the latest.
  */
  const year = tashkentYear();
  const { sales: current, complete } = await salesOf(year);
  const sales =
    current.length === 0 && complete
      ? (await salesOf(year - 1)).sales
      : current;
  if (sales.length === 0) return null;

  /*
    Grouped by the TASHKENT calendar day. A 10:00 auction is 05:00Z, so a UTC
    day would file every morning sitting under the previous date — and the
    heading names that date.
  */
  const withDay = sales.map((lot) => ({
    lot,
    at: new Date(lot.auctionDate).getTime(),
  }));
  const latest = withDay.reduce(
    (max, s) => (auctionDay(s.at) > max ? auctionDay(s.at) : max),
    auctionDay(withDay[0].at),
  );

  const lots = withDay
    .filter((s) => auctionDay(s.at) === latest)
    // Biggest sale first: on a day of 55 lots the ones worth showing are the
    // ones that actually went somewhere.
    .sort((a, b) => b.lot.soldPrice - a.lot.soldPrice)
    .slice(0, limit)
    .map((s) => s.lot);

  return { day: latest, lots };
}

/**
 * Every day that has at least one lot, with how many, ascending.
 *
 * What the "Savdo kuni" calendar renders. e-auksion lets a citizen pick any
 * square on the calendar and most of them return nothing — auctions cluster on
 * the working days the service schedules them for. Passing the real days lets
 * the picker grey out the rest, so the control cannot produce an empty result
 * at all.
 *
 * `query` is the REST of the active search, so the days offered are the days
 * that have lots matching it. Its own `auctionDate` is dropped: a picker that
 * only offered the day already chosen could never be changed.
 *
 * Reads through the same cached per-region fetches the results do.
 */
export async function getAuctionDays(
  query: ListingQuery = {},
): Promise<Array<{ date: string; count: number }>> {
  const { listings } = await getListings({ ...query, auctionDate: undefined });

  const counts = new Map<string, number>();
  for (const listing of listings) {
    const at = auctionAt(listing);
    if (at == null) continue;
    const day = auctionDay(at);
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }

  // ISO dates sort correctly as plain strings — that is most of why the URL
  // carries them in this form rather than as 27.08.2026.
  return [...counts.entries()]
    .map(([date, count]) => ({ date, count }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Districts for every region at once, keyed by region slug.
 *
 * The search panel needs this to narrow the tuman dropdown the instant a
 * region is picked, without a round-trip. It is ~200 short strings (a few KB)
 * and comes from the same cached per-region fetches the results use, so the
 * fan-out costs nothing extra.
 */
export async function getDistrictsByRegion(): Promise<
  Record<string, string[]>
> {
  const entries = await Promise.all(
    regions.map(async (r) => [r.slug, await getDistricts(r.slug)] as const),
  );
  return Object.fromEntries(entries.filter(([, list]) => list.length > 0));
}

/*
  One district, however its apostrophes were typed. The feed changed them
  between years: 2025 sales say "Do`stlik tumani" where 2026 says "Do'stlik
  tumani", 54 names in all, and one 2025 "Xonobod" has a Cyrillic "о" in it.
*/
const districtKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\u043e/g, "o")
    .replace(/[^a-z ]/g, "");

/** How long the known districts wait for the year's results. */
const KNOWN_DISTRICTS_DEADLINE_MS = 6_000;

/**
 * Every district the feed has named lately: those with an open lot, plus those
 * that leased one this year or last. Both years, always: in January this year
 * alone would be the two or three districts that have had an auction.
 *
 * For uses that must not shrink with the catalogue. Before the 2027 holidays
 * one open lot was left in the country, and a list built from open lots alone
 * would have taken the tuman choice away from the hero's contract figures, and
 * the city names away from the privatization lots (`placeName`). All of it is
 * the one feed; where its spelling changed over time, the latest is used.
 *
 * A panel that only searches the catalogue keeps `getDistrictsByRegion`.
 */
export async function getKnownDistrictsByRegion(): Promise<
  Record<string, string[]>
> {
  // Not getSoldDistrictsByRegion: that one has no stored fallback, and an
  // outage is when the open list is empty too.
  const sold = async (year: number) => {
    const answer = await within(
      fetchSoldYearForRegions([...regions], year),
      KNOWN_DISTRICTS_DEADLINE_MS,
    );
    const names: Record<string, Set<string>> = {};
    for (const { sales } of answer?.results ?? []) {
      for (const { region, district } of sales) {
        if (district) (names[region] ??= new Set()).add(district);
      }
    }
    return names;
  };
  const year = tashkentYear();
  const [open, current, previous] = await Promise.all([
    getDistrictsByRegion(),
    sold(year),
    sold(year - 1),
  ]);

  const out: Record<string, string[]> = {};
  for (const { slug } of regions) {
    // Newest source first: the first spelling met is the one kept.
    const names = new Map<string, string>();
    for (const name of [
      ...(open[slug] ?? []),
      ...(current[slug] ?? []),
      ...(previous[slug] ?? []),
    ]) {
      const key = districtKey(name);
      if (!names.has(key)) names.set(key, name);
    }
    if (names.size > 0) {
      out[slug] = [...names.values()].sort((a, b) => a.localeCompare(b, "uz"));
    }
  }
  return out;
}

/**
 * Tumans/shahars that currently have lots in a region.
 *
 * Derived from the lots themselves rather than from a static list, so the
 * dropdown can never offer a district with nothing behind it. Region-scoped
 * because the country has ~200 districts — one flat list would be unusable,
 * and the per-region fetch it reads from is already cached.
 */
export async function getDistricts(regionSlug: string): Promise<string[]> {
  const { listings } = await getListings({ region: regionSlug });
  const names = new Set(
    listings.map((l) => l.district).filter((d): d is string => Boolean(d)),
  );
  /*
    Sorted with the Uzbek collation, not the default one. In the Uzbek Latin
    alphabet `sh` and `ch` are single letters placed after `t`, so
    "Samarqand shahri" correctly follows "Samarqand tumani". That looks like a
    sorting bug next to English expectations and is not one — leave it.
  */
  return [...names].sort((a, b) => a.localeCompare(b, "uz"));
}

/**
 * Collapses a set of lots into one row per region.
 *
 * This is what the "Ro'yxat" tab shows: a region-level overview rather than a
 * wall of individual cards. Regions with no matching lot are dropped, so the
 * list always reflects the active filters.
 */
export function summariseByRegion(
  listings: Listing[],
  locale?: string,
): RegionSummary[] {
  const byRegion = new Map<string, Listing[]>();
  for (const l of listings) {
    const arr = byRegion.get(l.region);
    if (arr) arr.push(l);
    else byRegion.set(l.region, [l]);
  }

  const summaries: RegionSummary[] = [];

  for (const region of regions) {
    const lots = byRegion.get(region.slug);
    if (!lots || lots.length === 0) continue;

    const prices = lots.map((l) => l.pricePerYear);

    /*
      `topType` only exists where the source classifies lots — the live service
      does not, so for API data this is undefined and the row falls back to the
      district count. Counting only lots that HAVE a type keeps the label
      honest: "mostly Ma'muriy bino" must not be decided by three typed sample
      records standing in for ninety untyped real ones.
    */
    const typeCounts = new Map<ListingType, number>();
    for (const l of lots) {
      if (!l.type) continue;
      typeCounts.set(l.type, (typeCounts.get(l.type) ?? 0) + 1);
    }
    const topType = [...typeCounts.entries()].sort(
      (a, b) => b[1] - a[1],
    )[0]?.[0];

    const districts = new Set(
      lots.map((l) => l.district).filter((d): d is string => Boolean(d)),
    );

    summaries.push({
      slug: region.slug,
      name: translateText(region.name, locale),
      lat: region.lat,
      lng: region.lng,
      count: lots.length,
      totalArea: lots.reduce((s, l) => s + l.area, 0),
      minPrice: Math.min(...prices),
      maxPrice: Math.max(...prices),
      avgPrice: Math.round(prices.reduce((s, p) => s + p, 0) / prices.length),
      topType,
      districtCount: districts.size || undefined,
    });
  }

  // Busiest regions first — that is the useful ordering when scanning.
  return summaries.sort((a, b) => b.count - a.count);
}
