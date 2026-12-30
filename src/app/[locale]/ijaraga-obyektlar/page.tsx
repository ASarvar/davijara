import type { Metadata } from "next";
import { getTranslations, setRequestLocale } from "next-intl/server";

import { Breadcrumbs } from "@/components/common/breadcrumbs";
import type { Locale } from "@/i18n/routing";
import {
  buildFilterQuery,
  getListings,
  isEmptyQuery,
  parseListingQuery,
  parsePage,
  parseView,
  sortListings,
  summariseByRegion,
} from "@/lib/data/listings";
import { parseSort } from "@/lib/listings-view";
import { Section } from "@/components/layout/section";
import { SearchWidget } from "@/components/sections/search-widget";
import { ObjectsExplorer } from "@/components/sections/objects-explorer";
import { localeAlternates } from "@/lib/seo";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "objects" });
  return {
    alternates: localeAlternates(locale, "/ijaraga-obyektlar"),
    title: t("title"),
    description: t("metaDescription"),
  };
}

/**
 * Full catalogue: the same explorer as the homepage, with the search panel
 * bound to this route so filtering happens in place.
 */
export default async function ObjectsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale } = await params;
  setRequestLocale(locale as Locale);
  const t = await getTranslations("objects");

  const sp = await searchParams;
  const query = parseListingQuery(sp);
  const page = parsePage(sp);
  const result = await getListings(query);
  const { asOf } = result;
  // Saralash orders the list and the pager; the map and region totals do not
  // care about order.
  const listings = sortListings(result.listings, parseSort(sp));
  const summaries = summariseByRegion(listings, locale);

  /*
    Active filters, serialised for the pager. Passed as a STRING rather than a
    link-building function: functions cannot cross the server/client boundary,
    and doing so threw "Functions cannot be passed directly to Client
    Components" — a 500 on every request here.

    Built by `buildFilterQuery` so the pager cannot drift out of step with the
    parser again; hand-listing the keys here is what dropped `tuman` from every
    page link.
  */
  const filterParams = buildFilterQuery(sp);

  return (
    <>
      <Section tone="deep" className="pb-4">
        <Breadcrumbs items={[{ label: t("title") }]} />

        <h1
          data-enter
          className="font-heading max-w-3xl text-xl font-semibold text-balance sm:text-2xl lg:text-3xl"
        >
          {t("title")}
        </h1>
        <p
          data-enter
          style={{ "--enter-delay": 1 } as React.CSSProperties}
          className="text-muted-foreground mt-4 max-w-2xl text-sm text-pretty"
        >
          {isEmptyQuery(query) ? t("pageLede") : t("pageLedeFiltered")}
        </p>
      </Section>

      {/*
        Submits to this page, so the results below update in place.

        `auctionDay` adds the "Savdo kuni" calendar on a second row, which
        the homepage panel does not carry — the catalogue is where a date is
        worth combining with region, area and price. See search-widget.tsx.
      */}
      <SearchWidget
        action={`/${locale}/ijaraga-obyektlar`}
        values={sp}
        auctionDay
      />

      <Section tone="deep">
        <ObjectsExplorer
          showCount={!result.unavailable}
          listings={listings}
          summaries={summaries}
          asOf={asOf}
          // The catalogue always lists lots; region totals are a homepage
          // overview device, not what someone opening /obyektlar wants.
          showLots
          page={page}
          // 12 per page: four rows of three at the widest grid, which is about
          // as much as scans comfortably before the pager is wanted.
          perPage={12}
          filterQuery={filterParams.toString()}
          basePath="/ijaraga-obyektlar"
          emptyLabel={t(
            result.unavailable
              ? "unavailable"
              : isEmptyQuery(query)
                ? "none"
                : "emptyFiltered",
          )}
          /*
            THE LIST, not the map, unless the URL says otherwise. Someone who
            opens the catalogue came to read lots; the map is one tab away and
            the homepage above still leads with it.
          */
          view={parseView(sp, "royxat")}
          defaultView="royxat"
        />
      </Section>
    </>
  );
}
