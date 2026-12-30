import { getLocale, getTranslations } from "next-intl/server";

import { getHeroStats, getRegions } from "@/lib/data/catalog";
import {
  AUCTION_WINDOW_KEY,
  buildFilterQuery,
  parseListingQuery,
} from "@/lib/data/listings";
import { resolveYear, yearParam } from "@/lib/data/years";
import { tashkentYear } from "@/lib/format";
import { MARKET_KEY, parseMarket, YEAR_KEY } from "@/lib/listings-view";
import { StaleNotice } from "@/components/common/stale-notice";
import { StatPanel } from "@/components/common/stat-panel";
import { YearSwitch } from "@/components/common/year-switch";
import { Container } from "@/components/layout/section";

/**
 * The masthead, and the four figures under it.
 *
 * THE FIGURES FOLLOW THE SEARCH PANEL. Picking a region or a tuman below and
 * pressing Qidirish puts `?hudud=` / `?tuman=` in the URL, and all four cards
 * recount for it. The hero reads the same `searchParams` the map and the
 * catalogue do, so there is one filter state for the whole page rather than a
 * second mechanism up here.
 *
 * The one case that cannot narrow is a district the contracts register does
 * not list under a name we can match (see rent-contracts.ts). Cards 2 and 3
 * then show the REGION's figures, and the row gains a line saying so — a
 * regional total sitting unlabelled under a district's name would read as the
 * district's own.
 */
export async function Hero({
  searchParams = {},
  /**
   * Rendered inside the hero's own section, under the stat cards.
   *
   * This is where the homepage puts `<SearchWidget nested>`. A prop rather
   * than an import, so the PAGE still decides what the masthead contains and
   * in what order — the hero does not reach out and compose the search panel
   * on its own — while the panel still lands inside this section's background
   * and gradient instead of starting a new band below it.
   */
  children,
}: {
  searchParams?: Record<string, string | string[] | undefined>;
  children?: React.ReactNode;
} = {}) {
  const locale = await getLocale();
  const t = await getTranslations("hero");
  const { region, district } = parseListingQuery(searchParams);
  // Both, because one year stands over the contracts AND the leased lots.
  const { year, years } = await resolveYear(searchParams, ["register", "sold"]);
  const [{ stats, contractsWidened, asOf }, regions] = await Promise.all([
    getHeroStats(year, region, district, locale),
    region ? getRegions(locale) : Promise.resolve([]),
  ]);
  const regionName = region
    ? (regions.find((r) => r.slug === region)?.name ?? null)
    : null;

  /** The same homepage view, counting another year. */
  const yearHref = (y: number) => {
    const params = buildFilterQuery(searchParams);
    const market = parseMarket(searchParams);
    if (market !== "ijara") params.set(MARKET_KEY, market);
    const muddat = searchParams[AUCTION_WINDOW_KEY];
    if (typeof muddat === "string") params.set(AUCTION_WINDOW_KEY, muddat);
    const yil = yearParam(y);
    if (yil) params.set(YEAR_KEY, yil);
    const qs = params.toString();
    return qs ? `/?${qs}` : "/";
  };

  return (
    <section
      data-tone="deep"
      className="bg-background relative isolate overflow-hidden"
    >
      {/* Decorative layers — ported verbatim from legacy .hero-bg /
          .hero-accent / .hero-pattern (styles.css:268-311). Purely
          presentational, hidden from the a11y tree. */}
      {/*
        `data-parallax` drifts these gradient layers against the scroll. This
        is the one place scroll-LINKED motion is right — the whole effect is
        that it tracks the scroll — which is why the provider uses `scrub`
        here and a triggered animation everywhere else.

        Applied to the decorative layer only, never to the headline: text that
        moves at a different rate than the page is harder to read, and this
        block is already `aria-hidden`.

        `-mt-[10%] h-[120%]` gives the layer room to travel without exposing
        the section background at either end of its range.
      */}
      <div
        aria-hidden="true"
        data-parallax="0.12"
        className="pointer-events-none absolute inset-x-0 -top-[10%] -z-10 h-[120%]"
      >
        {/*
          Colours come from tokens, not literals, so the same markup serves
          both themes — the alphas that read as a glow on navy read as a stain
          on white. See --hero-* in globals.css.
        */}
        <div
          className="absolute inset-0"
          style={{
            background:
              "radial-gradient(ellipse 70% 60% at 60% 30%, var(--hero-wash) 0%, transparent 70%), radial-gradient(ellipse 50% 40% at 20% 80%, var(--hero-gold) 0%, transparent 60%)",
          }}
        />
        <div
          className="absolute top-0 right-0 h-full w-[45%]"
          style={{
            background:
              "radial-gradient(ellipse 80% 80% at 80% 40%, var(--hero-wash-soft) 0%, transparent 70%)",
          }}
        />
        <div
          className="absolute inset-0"
          style={{
            opacity: "var(--hero-grid-opacity)",
            backgroundImage:
              "repeating-linear-gradient(60deg, var(--hero-grid-line) 0, var(--hero-grid-line) 1px, transparent 0, transparent 50%), repeating-linear-gradient(120deg, var(--hero-grid-line) 0, var(--hero-grid-line) 1px, transparent 0, transparent 50%), repeating-linear-gradient(0deg, var(--hero-grid-line) 0, var(--hero-grid-line) 1px, transparent 0, transparent 50%)",
            backgroundSize: "60px 60px",
          }}
        />
      </div>

      {/* Shorter than the 20/28 this ran at: the headline block that used to
          fill the top of the hero is gone (see the h1 below), so the same
          padding would have left a tall empty band above the stat cards. */}
      <Container className="py-10 sm:py-14">
        {/*
          THE VISIBLE HEADLINE AND EYEBROW WERE REMOVED at the operator's
          request — the banner strip above now carries the masthead message,
          and two competing statements stacked on one screen read as a
          duplicate.

          The <h1> ITSELF STAYS, as `sr-only`. A page with no h1 is not a
          styling choice: it is what a screen reader announces as the
          document's subject, what a search engine indexes as the page title,
          and what "skip to content" lands a keyboard reader on. Deleting the
          element rather than hiding it would have cost all three to remove
          something no sighted visitor sees either way.

          The word rotator went with the visible text. It was an animation of
          three synonyms and has no meaning to read aloud, so the sr-only
          heading states the page's subject plainly instead.
        */}
        <h1 className="sr-only">
          {t("titleLead")} {t("rotator.third")}
        </h1>

        {/*
          No figure from any source, live or stored — a server that has never
          once reached them. The heading alone, over nothing, would be an empty
          promise, so the whole block goes.
        */}
        {stats.length > 0 ? (
          <div>
            {/*
            `data-enter` moved off this wrapper and onto the heading row and
            each card separately. Nested on the wrapper it composed with the
            cards' own transforms, so every card travelled twice as far as
            intended; separate elements let the row and the four cards
            cascade instead.
          */}
            <div
              data-enter
              style={{ "--enter-delay": 2 } as React.CSSProperties}
              className="mb-5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1"
            >
              {/*
              h2, not h1. The page's own <h1> is the sr-only line above — this
              names the figures beneath it, which is a section of the page
              rather than its subject. Two h1s, or an h1 here and none above,
              would both misdescribe the document to a screen reader.
            */}
              <h2 className="font-heading text-xl font-semibold sm:text-2xl">
                {t("statsTitle")}
              </h2>

              {/*
              THE PERIOD, ONCE, rather than inside three of the labels. Plain
              text while one year is on offer, a choice from the second on —
              see years.ts for when a year opens.
            */}
              <YearSwitch year={year} years={years} hrefFor={yearHref} />
            </div>

            <StatPanel stats={stats} />

            {/*
            Only when the register could not resolve the district — which is
            the only state in which the row can be misread. Everywhere else all
            four cards describe the same place and the line would be noise.
          */}
            {contractsWidened && district ? (
              <p className="text-muted-foreground mt-4 text-xs">
                {t.rich("statScope", {
                  district,
                  region: regionName ?? "",
                  strong: (chunks) => (
                    <span className="text-foreground font-semibold">
                      {chunks}
                    </span>
                  ),
                })}
              </p>
            ) : null}

            {/*
            Two of the cards count what is on offer TODAY and have no past, so
            under a finished year's label they would claim to be that year's.
          */}
            {year !== tashkentYear() ? (
              <p className="text-muted-foreground mt-4 text-xs">
                {t("yearScope", { year })}
              </p>
            ) : null}

            {/*
            Any card showing a STORED figure dates the row — the oldest such
            figure, see getHeroStats. Not optional: a stored count in the place
            a live one sits claims something about today unless it says when
            it was true (lib/data/snapshot.ts).
          */}
            {asOf ? <StaleNotice asOf={asOf} className="mt-4" /> : null}
          </div>
        ) : null}

        {children}
      </Container>
    </section>
  );
}
