import "server-only";

import { regions } from "@/content/regions";
import {
  documents,
  featuredListings,
  heroStats,
  impactStats,
  privilegeCategories,
  services,
  steps,
} from "@/content/homepage";
import { faq, partners } from "@/content/faq";
import { formatNumber } from "@/lib/format";
import { localizeContent } from "@/lib/i18n/content";
import {
  getListings as getLiveListings,
  getSoldCount,
} from "@/lib/data/listings";
import { within } from "@/lib/data/deadline";
import { getLeasedObjectCount } from "@/lib/data/lease-contracts";
import { getRentContracts } from "@/lib/data/rent-contracts";
import { getPrivatizationListings } from "@/lib/data/privatization";
import {
  olderOf,
  readSnapshot,
  saveIfChanged,
  snapshotKeys,
} from "@/lib/data/snapshot";
import { yearParam } from "@/lib/data/years";
import { formatFixed, tashkentYear } from "@/lib/format";
import { YEAR_KEY } from "@/lib/listings-view";
import type {
  DocItem,
  FaqItem,
  Listing,
  Region,
  Service,
  Stat,
  Step,
} from "@/types/content";

/*
  Data access for everything except privileges (which has its own module).
  Async by design — see the note in privileges.ts.
*/

export interface ListingFilter {
  region?: string;
  type?: string;
  /** Inclusive area bounds in m². */
  minArea?: number;
  maxArea?: number;
  /** Inclusive annual price bounds in so'm. */
  maxPrice?: number;
}

export async function getRegions(locale?: string): Promise<Region[]> {
  return localizeContent(regions, locale);
}

export async function getRegion(slug: string): Promise<Region | undefined> {
  return regions.find((r) => r.slug === slug);
}

export async function getListings(filter?: ListingFilter): Promise<Listing[]> {
  let result = featuredListings;
  if (!filter) return result;

  if (filter.region) result = result.filter((l) => l.region === filter.region);
  if (filter.type) result = result.filter((l) => l.type === filter.type);
  if (filter.minArea != null)
    result = result.filter((l) => l.area >= filter.minArea!);
  if (filter.maxArea != null)
    result = result.filter((l) => l.area <= filter.maxArea!);
  if (filter.maxPrice != null)
    result = result.filter((l) => l.pricePerYear <= filter.maxPrice!);

  return result;
}

export async function getFeaturedListings(limit = 3): Promise<Listing[]> {
  return featuredListings.slice(0, limit);
}

export async function getDocuments(
  limit?: number,
  locale?: string,
): Promise<DocItem[]> {
  return localizeContent(limit ? documents.slice(0, limit) : documents, locale);
}

export async function getServices(): Promise<Service[]> {
  return services;
}

export async function getSteps(locale?: string): Promise<Step[]> {
  return localizeContent(steps, locale);
}

/*
  All six hero cards are LIVE, and each narrows to whatever the search panel
  has selected — republic, region, or district.

    1. open lots                    listings feed
    2. signed contracts             rent-contracts register
    3. leased area (mln m²)         rent-contracts register
    4. objects under those contracts  the register's contract list
    5. lots sold in the year        listings feed, `sold_price > 0`
    6. privatization lots on offer  the monitoring dashboard

  EVERY ONE OF THEM DEGRADES SEPARATELY, and that is deliberate: five
  different upstream calls back this row and one being unreachable must not
  blank the others. Each card walks the same chain — see `latestFigure`:

    live  ->  the most recent stored figure for this place  ->  hidden

  and whenever a stored figure is used, the hero prints its date.

  There is no static step any more. The operator's typed totals (1 390+,
  28 075, 145,9 mln m²) used to be the last resort, printed undated under the
  current year's heading — by October 2026 the register stood at 30 419 and
  199,2, so that "fallback" was a wrong figure presented as today's. A hidden
  card says less, but nothing false (operator, 20.10.2026: the figures must
  always be right, and the latest ones during an outage).

  The register cannot resolve every district: it identifies them by a code the
  listings feed does not carry, so the two are matched by name (see
  rent-contracts.ts). When that fails, cards 2 to 4 widen to the region and
  say so instead of printing a regional total under a district's name.
*/

/*
  One label carries a placeholder, `{year}` (see content/homepage.ts), and
  `getHeroStats` fills it AFTER translation, because the translations are
  looked up by the Uzbek string as it is written there. The unit is a field on
  `Stat`, not part of any label.
*/

/**
 * Square metres → a figure and the unit that suits it.
 *
 * The same card carries the republic's 148 802 334 m² and Oqdaryo tumani's
 * 30 032, and no single unit serves both: in millions the tuman is "0", in
 * plain metres the republic is a fifteen-character number. So the unit moves
 * with the magnitude and the label says which one it is.
 *
 * One decimal, and grouped by `formatFixed` — Uzbek writes 148,8 and 30 032,
 * which is why this does not go near `Intl`. See lib/format.ts.
 */
export function formatLeasedArea(m2: number): { value: string; unit: string } {
  if (m2 >= 1_000_000) {
    return { value: formatFixed(m2 / 1_000_000, 1), unit: "mln m²" };
  }
  if (m2 >= 1_000) {
    return { value: formatFixed(m2 / 1_000, 1), unit: "ming m²" };
  }
  return { value: formatNumber(Math.round(m2)), unit: "m²" };
}

export interface HeroStatsResult {
  stats: Stat[];
  /** True when contracts/area are the REGION's because the district is
      absent from the register. The hero prints a line saying so. */
  contractsWidened: boolean;
  /**
   * Set when at least one card is a stored figure rather than a live one, and
   * then it is the OLDEST such figure in the row. ISO 8601; the hero prints
   * it. See lib/data/snapshot.ts for why it is never optional to show.
   */
  asOf?: string;
}

/** A card's figure, and — when it is not live — the moment it was. */
interface Figure<T> {
  data: T;
  asOf?: string;
}

interface RegisterFigure {
  contracts: number;
  areaM2: number;
  widened: boolean;
}

const isCount = (d: unknown): d is number =>
  typeof d === "number" && Number.isFinite(d) && d >= 0;

const isRegisterFigure = (d: unknown): d is RegisterFigure =>
  typeof d === "object" &&
  d !== null &&
  isCount((d as RegisterFigure).contracts) &&
  isCount((d as RegisterFigure).areaM2) &&
  typeof (d as RegisterFigure).widened === "boolean";

/**
 * How long the hero waits for any one source before using its stored figure.
 *
 * The homepage renders this row on every request, and the slowest source sets
 * the time to first byte: a cold register call for the republic is ~2.8s, the
 * sold year is fourteen requests with a 20-second timeout each, and a hung
 * service would hold the whole page for that long. Past the deadline the card
 * takes its last figure, dated.
 */
const HERO_DEADLINE_MS = 6_000;

/**
 * The figure a card should show: live when it is, else the more recent of
 * the two stored ones.
 *
 * TWO STORES, and why the hero keeps its own. The sources' snapshots are the
 * RECORDS a figure is counted from — 150KB to 2.7MB a region — so they are
 * written at most every six hours (SNAPSHOT_MIN_INTERVAL_MS). A card falling
 * back on those after a restart showed a figure up to six hours older than
 * the one on screen a minute before. The figure itself is a number, so it is
 * kept as well, per card and per place, and written whenever it moves — see
 * `saveIfChanged` for why "moves" and not "every render". Whichever store is
 * newer wins.
 *
 * `candidate` is the source's own answer: live (no `asOf`), from its
 * snapshot (`asOf` set), or null when it has nothing it can stand behind.
 */
function latestFigure<T>(
  card: string,
  scope: string,
  candidate: Figure<T> | null,
  valid: (d: unknown) => d is T,
): Figure<T> | null {
  const key = snapshotKeys.heroFigure(card, scope);
  if (candidate && !candidate.asOf) {
    saveIfChanged(key, candidate.data);
    return candidate;
  }
  const stored = readSnapshot<unknown>(key);
  if (!stored || !valid(stored.data)) return candidate;
  if (candidate?.asOf && candidate.asOf >= stored.fetchedAt) return candidate;
  return { data: stored.data, asOf: stored.fetchedAt };
}

/**
 * `year` narrows contracts, area and leased lots. The two "on offer now"
 * cards (open lots, privatization) have no past to show: they are today's
 * whichever year is chosen, and the hero says so when that is not this one.
 */
export async function getHeroStats(
  year: number,
  regionSlug?: string,
  districtName?: string,
  locale?: string,
): Promise<HeroStatsResult> {
  const result = localizeContent(
    await heroStatsFor(year, regionSlug, districtName),
    locale,
  );
  return {
    ...result,
    stats: result.stats.map((s) => ({
      ...s,
      label: s.label.replace("{year}", String(year)),
    })),
  };
}

async function heroStatsFor(
  year: number,
  regionSlug?: string,
  districtName?: string,
): Promise<HeroStatsResult> {
  const [objectsStat, contractsStat, areaStat, leasedStat, soldStat, saleStat] =
    heroStats;
  /*
    The place the row describes, and the year: the year-to-date figures
    restart on 1 January, and December's must not stand in for January's.
    The cards that count what is open now are filed under the calendar year,
    so looking at 2026 in 2027 does not overwrite 2026's last row.
  */
  const district = regionSlug ? districtName : undefined;
  const place = `${regionSlug ?? "all"}:${district ?? ""}`;
  const scope = `${year}:${place}`;
  const nowScope = `${tashkentYear()}:${place}`;

  /*
    The object count needs the register's own name for a district, and takes
    the whole region when the register had none, as the two cards before it do.
  */
  const registerCall = getRentContracts(year, regionSlug, districtName);
  const leasedCall = district
    ? registerCall.then((r) =>
        r ? getLeasedObjectCount(year, regionSlug, r.districtName) : null,
      )
    : getLeasedObjectCount(year, regionSlug);

  const [lease, sold, register, leased, sales] = await Promise.all([
    within(
      getLiveListings({ region: regionSlug, district: districtName }),
      HERO_DEADLINE_MS,
    ),
    within(getSoldCount(year, regionSlug, districtName), HERO_DEADLINE_MS),
    within(registerCall, HERO_DEADLINE_MS),
    within(leasedCall, HERO_DEADLINE_MS),
    within(
      getPrivatizationListings({ region: regionSlug, district: districtName }),
      HERO_DEADLINE_MS,
    ),
  ]);

  /*
    `mock` is never a figure — a count over generated sample lots must not
    reach this row — and neither is `incomplete`: a region that failed with
    nothing stored is missing from the sum, and thirteen regions' total is not
    the country's.
  */
  const objects = latestFigure(
    "objects",
    nowScope,
    lease && lease.source !== "mock" && !lease.incomplete
      ? {
          data: lease.listings.length,
          asOf: lease.source === "snapshot" ? lease.asOf : undefined,
        }
      : null,
    isCount,
  );
  const contracts = latestFigure(
    "register",
    scope,
    register
      ? {
          data: {
            contracts: register.contracts,
            areaM2: register.areaM2,
            widened: register.widened,
          },
          asOf: register.asOf,
        }
      : null,
    isRegisterFigure,
  );
  const leasedFigure = latestFigure(
    "leased",
    scope,
    leased ? { data: leased.count, asOf: leased.asOf } : null,
    isCount,
  );
  const soldFigure = latestFigure(
    "sold",
    scope,
    sold ? { data: sold.count, asOf: sold.asOf } : null,
    isCount,
  );
  /*
    Unconfigured means the site has no sale section at all, so no card — not
    even a stored one. Unavailable is an outage, and walks the chain.
  */
  const sale =
    sales && !sales.configured
      ? null
      : latestFigure(
          "sale",
          nowScope,
          sales && !sales.unavailable
            ? { data: sales.listings.length, asOf: sales.asOf }
            : null,
          isCount,
        );

  /*
    EVERY CARD OPENS THE PAGE IT COUNTS, narrowed to the place the hero is
    showing:

      open lots          -> /ijaraga-obyektlar   (region + district)
      signed contracts   -> /ijara-shartnomalari (region only)
      leased area        -> /ijara-shartnomalari (region only)
      leased objects     -> /ijara-shartnomalari (region only)
      leased at auction  -> /sotilgan-obyektlar  (region + district)
      privatization      -> /xususiylashtirish   (region + district)

    The four year-to-date cards carry the year too, or a card reading 32 392
    for 2026 would open a page counting 2027.

    The listings pages take the district as the hero has it — they read the
    same feed and its Latin names. The register page takes the region only:
    its districts are transliterated from Cyrillic, so the two do not always
    spell a place alike, and a carried `tuman` that did not match would open
    an empty page under a figure that says otherwise.
  */
  const scoped = (path: string, withDistrict: boolean, withYear = false) => {
    const params = new URLSearchParams();
    const yil = withYear ? yearParam(year) : undefined;
    if (yil) params.set(YEAR_KEY, yil);
    if (regionSlug) params.set("hudud", regionSlug);
    if (regionSlug && districtName && withDistrict) {
      params.set("tuman", districtName);
    }
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  };

  const stats: Stat[] = [];
  if (objects) {
    stats.push({
      ...objectsStat,
      value: formatNumber(objects.data),
      href: scoped("/ijaraga-obyektlar", true),
    });
  }
  if (contracts) {
    const area = formatLeasedArea(contracts.data.areaM2);
    stats.push(
      {
        ...contractsStat,
        value: formatNumber(contracts.data.contracts),
        href: scoped("/ijara-shartnomalari", false, true),
      },
      {
        ...areaStat,
        // The unit rides alongside the figure rather than inside the label.
        value: area.value,
        unit: area.unit,
        href: scoped("/ijara-shartnomalari", false, true),
      },
    );
  }
  if (leasedFigure) {
    stats.push({
      ...leasedStat,
      value: formatNumber(leasedFigure.data),
      href: scoped("/ijara-shartnomalari", false, true),
    });
  }
  if (soldFigure) {
    stats.push({
      ...soldStat,
      value: formatNumber(soldFigure.data),
      href: scoped("/sotilgan-obyektlar", true, true),
    });
  }
  // Last in the row, after every lease figure (operator, 09.10.2026).
  if (sale) {
    stats.push({
      ...saleStat,
      value: formatNumber(sale.data),
      href: scoped("/xususiylashtirish", true),
    });
  }

  /*
    ONE DATE FOR THE ROW, and it is the oldest of whichever cards fell back.
    Five sources feed these cards and they fail independently, so a row can
    be part live and part stored. Dating it by the freshest part would put a
    current timestamp over a figure that is a day old; the oldest is the only
    claim every card on screen actually supports.
  */
  const asOf = [objects, contracts, leasedFigure, soldFigure, sale].reduce<
    string | undefined
  >((oldest, figure) => olderOf(oldest, figure?.asOf), undefined);

  return {
    stats,
    contractsWidened: contracts?.data.widened ?? false,
    asOf,
  };
}

export async function getImpactStats(): Promise<Stat[]> {
  return impactStats;
}

export async function getPrivilegeCategoryCards(locale?: string) {
  return localizeContent(privilegeCategories, locale);
}

export async function getFaq(
  limit?: number,
  locale?: string,
): Promise<FaqItem[]> {
  return localizeContent(limit ? faq.slice(0, limit) : faq, locale);
}

export async function getPartners() {
  return partners;
}

/** Region options for the search widget's <select>. */
export async function getRegionOptions(
  locale?: string,
): Promise<Array<{ value: string; label: string }>> {
  const all = await getRegions(locale);
  return all.map((r) => ({ value: r.slug, label: r.name }));
}
