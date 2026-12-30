import "server-only";

import { regions } from "@/content/regions";
import { within } from "@/lib/data/deadline";
import { fetchSoldYearForRegions } from "@/lib/data/listings";
import { getRentContracts } from "@/lib/data/rent-contracts";
import { readSnapshot, snapshotKeys } from "@/lib/data/snapshot";
import { tashkentYear } from "@/lib/format";
import { YEAR_KEY } from "@/lib/listings-view";

/*
  Which years the year-to-date pages offer, and which one they open on.

  WHY THIS EXISTS. Contracts, leased area, sales and /statistika all count one
  calendar year, and used to take it straight from the clock. At midnight on
  1 January every one of them would have dropped to nothing, with the finished
  year unreachable: on 30.12.2026 the contracts register answered 2027 with
  "Noto'g'ri yoki kiritilmagan yil!", so two hero cards would have vanished and
  /ijara-shartnomalari would have claimed the register was down.

  So (operator, 30.12.2026): the year is a choice in the URL (`?yil=2026`). A
  new year is ON OFFER from 1 January and shows zeros until its first record;
  a page OPENS on it only once its sources hold something for it. Until then
  the bare address stays on the finished year, under that year's own number,
  and moves by itself.

  The past years are not probed: a closed year has data, and asking would cost
  a request per page view to learn nothing.
*/

/**
 * The first year on offer. Not the first the services hold: they reach back to
 * 2023, but `rent_area` is empty on every sale before 2026 and unsold lots were
 * never sent for those years, so half of /statistika could not be computed.
 * See statistics.ts, which measured it.
 */
const FIRST_YEAR = 2026;

/** Where a page's figures come from; a page may need more than one. */
export type YearSource = "register" | "sold";

/** How long a "nothing yet" answer stands before the source is asked again. */
const RETRY_MS = 5 * 60 * 1000;
/** How long a page waits for that answer before treating it as "not yet". */
const DEADLINE_MS = 6_000;

interface Probe {
  at: number;
  promise: Promise<boolean>;
}

/*
  In memory, one process (DEPLOY.md). A year that has data never loses it, so
  `true` is kept for good; `false` is retried. The promise is shared, so a full
  homepage on 1 January asks the register once every five minutes, not once
  per reader.
*/
const opened = new Set<string>();
const probes = new Map<string, Probe>();

/** Has this source ever stored a non-empty answer for the year? No network. */
function storedHas(source: YearSource, year: number): boolean {
  if (source === "register") {
    const snap = readSnapshot<{ summary?: { contracts_count?: string } }>(
      snapshotKeys.register(0, year),
    );
    return Number(snap?.data?.summary?.contracts_count) > 0;
  }
  return regions.some((r) => {
    const snap = readSnapshot<{ total?: number }>(
      snapshotKeys.soldYear(r.apiId, year),
    );
    return Number(snap?.data?.total) > 0;
  });
}

async function ask(source: YearSource, year: number): Promise<boolean> {
  /*
    The stored answer first. Mid-year, during an outage and after a restart,
    the live call fails, and without this the site would fall back to LAST
    year instead of this year's last known figures.
  */
  if (storedHas(source, year)) return true;
  if (source === "register") {
    return ((await getRentContracts(year))?.contracts ?? 0) > 0;
  }
  const { results } = await fetchSoldYearForRegions([...regions], year);
  return results.some((r) => r.total > 0);
}

async function hasYear(source: YearSource, year: number): Promise<boolean> {
  if (year <= FIRST_YEAR || year < tashkentYear()) return true;

  const key = `${source}:${year}`;
  if (opened.has(key)) return true;

  let probe = probes.get(key);
  if (!probe || Date.now() - probe.at > RETRY_MS) {
    const promise = ask(source, year)
      .catch(() => false)
      .then((yes) => {
        if (yes) opened.add(key);
        return yes;
      });
    probe = { at: Date.now(), promise };
    probes.set(key, probe);
  }
  return (await within(probe.promise, DEADLINE_MS)) ?? false;
}

export interface YearChoice {
  year: number;
  /** Every year on offer, newest first. */
  years: number[];
}

/**
 * The year a page shows: the URL's when it is on offer, else `hint` (a year
 * implied by the page's other filters), else the newest with data in EVERY
 * source named. A page that draws two sources under one year must not open
 * on a year only one of them has reached.
 */
export async function resolveYear(
  searchParams: Record<string, string | string[] | undefined>,
  sources: YearSource[],
  hint?: number,
): Promise<YearChoice> {
  const newest = Math.max(tashkentYear(), FIRST_YEAR);
  const open = (
    await Promise.all(sources.map((source) => hasYear(source, newest)))
  ).every(Boolean);

  const years: number[] = [];
  for (let y = newest; y >= FIRST_YEAR; y--) years.push(y);

  const raw = searchParams[YEAR_KEY];
  const asked = Number(Array.isArray(raw) ? raw[0] : raw);
  const year =
    [asked, hint].find((y) => y !== undefined && years.includes(y)) ??
    (open ? newest : newest - 1);
  return { year, years };
}

/**
 * The `?yil=` a link needs. Undefined only while there is a single year to
 * mean. After that the bare address moves from one year to the next when the
 * data does, so a link always names its year: one to an empty January must
 * not open December, nor one to December open June.
 */
export function yearParam(year: number): string | undefined {
  return tashkentYear() <= FIRST_YEAR ? undefined : String(year);
}
