/**
 * Display formatting for Uzbek conventions: space as thousands separator,
 * comma as decimal mark.
 */

/** Non-breaking space, so "86,4 mln" never wraps mid-number. */
const NBSP = " ";

/*
  Number formatting is done by hand rather than through Intl.NumberFormat.

  Two reasons:

  1. Correctness — Uzbek groups thousands with a SPACE and marks decimals with
     a COMMA ("36 750 000", "86,4"). Several runtimes resolve `uz-UZ` to
     comma-grouping instead, which is simply wrong for this audience.
  2. Hydration — Intl output depends on the ICU data compiled into the
     runtime, and Node and the browser do not always agree. A number formatted
     one way on the server and another way on the client is a hydration
     mismatch. Doing the grouping ourselves makes it deterministic everywhere.
*/
function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
}

export function formatFixed(value: number, maxFractionDigits: number): string {
  const rounded =
    Math.round(value * 10 ** maxFractionDigits) / 10 ** maxFractionDigits;
  const [int, frac] = String(rounded).split(".");
  const grouped = group(int);
  return frac ? `${grouped},${frac}` : grouped;
}

/**
 * Compact so'm for card prices: 86_400_000 -> "86,4 mln".
 *
 * The legacy markup had these pre-rendered as strings ("86,4 mln"), which made
 * them unsortable and unfilterable. Values are numbers in the data now and
 * formatted here at the edge.
 */
export function formatSom(value: number, locale?: string): string {
  const unit = somMagnitudes(locale);
  if (value >= 1_000_000_000_000) {
    return `${formatDecimal(value / 1_000_000_000_000)}${NBSP}${unit.trillion}`;
  }
  if (value >= 1_000_000_000) {
    return `${formatDecimal(value / 1_000_000_000)}${NBSP}${unit.billion}`;
  }
  if (value >= 1_000_000) {
    return `${formatDecimal(value / 1_000_000)}${NBSP}${unit.million}`;
  }
  return formatNumber(value);
}

/*
  The magnitude words, by the reader's language. A table here rather than
  messages/: formatSom is called from client and server code alike and
  stays a plain function, deterministic on both sides, like the rest of this
  file. Only Uzbek and Russian: English is not published (i18n/routing.ts).
*/
const MAGNITUDES_UZ = { trillion: "trln", billion: "mlrd", million: "mln" };
const MAGNITUDES_RU = { trillion: "трлн", billion: "млрд", million: "млн" };

/** The magnitude words formatSom uses, for a caller that scales by hand. */
export function somMagnitudes(locale?: string) {
  return locale === "ru" ? MAGNITUDES_RU : MAGNITUDES_UZ;
}

function formatDecimal(n: number): string {
  return formatFixed(n, 1);
}

/** 36750000 -> "36 750 000" */
export function formatNumber(value: number): string {
  return formatFixed(value, 0);
}

export function formatArea(m2: number): string {
  return `${formatNumber(m2)}${NBSP}m²`;
}

/**
 * ISO date -> "02.07.2025".
 *
 * Formatted from the string's own parts rather than through `new Date()`, so
 * server and client always agree regardless of timezone — a Date-based format
 * can render a different day either side of hydration.
 */
export function formatDate(iso: string): string {
  const [y, m, d] = iso.split("T")[0].split("-");
  return `${d}.${m}.${y}`;
}

/**
 * Uzbekistan is UTC+5 all year and observes no daylight saving.
 *
 * A fixed offset rather than `toLocaleString(..., { timeZone })`: the server
 * and the browser run in different zones, and anything that resolves the zone
 * at runtime can format the same instant two different ways either side of
 * hydration. Verified against the source: the service sends
 * `2026-08-21T05:00:00.000Z` for lot 24823151 and e-auksion shows that auction
 * starting at 10:00.
 */
export const TASHKENT_OFFSET_MS = 5 * 60 * 60 * 1000;

/**
 * Today's calendar day in Tashkent, YYYY-MM-DD.
 *
 * SERVER-SIDE ONLY: it reads the clock, so rendering it in a client component
 * would differ either side of hydration. For comparing against stored
 * Tashkent days (a vacancy's deadline) — the UTC date lags Tashkent's by five
 * hours after local midnight, long enough to call a deadline still open on
 * the morning after it passed.
 */
export function tashkentToday(): string {
  return new Date(Date.now() + TASHKENT_OFFSET_MS).toISOString().slice(0, 10);
}

/** The calendar year in Tashkent. Server-side only, like `tashkentToday`. */
export function tashkentYear(): number {
  return Number(tashkentToday().slice(0, 4));
}

/** ISO instant -> "21.08.2026, 10:00" in Tashkent time. */
export function formatDateTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const local = new Date(t + TASHKENT_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${p(local.getUTCDate())}.${p(local.getUTCMonth() + 1)}.${local.getUTCFullYear()}` +
    `, ${p(local.getUTCHours())}:${p(local.getUTCMinutes())}`
  );
}
