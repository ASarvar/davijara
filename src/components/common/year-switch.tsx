import { getTranslations } from "next-intl/server";

import { YearSelect } from "@/components/common/year-select";

/*
  The year a set of figures covers, and the way to another one: a dropdown,
  also while only one year is on offer (operator, 30.12.2026).

  The year still lives in the URL (YEAR_KEY); the select only navigates, like
  ScopeSelect on /statistika. The addresses are built HERE, on the server, so
  the client part needs no knowledge of what each page has to carry along.
*/
export async function YearSwitch({
  year,
  years,
  hrefFor,
  className,
}: {
  year: number;
  /** Newest first — see resolveYear in lib/data/years.ts. */
  years: number[];
  /** The page's address for a year, keeping whatever else must survive. */
  hrefFor: (year: number) => string;
  className?: string;
}) {
  const t = await getTranslations("years");

  return (
    <YearSelect
      value={String(year)}
      options={years.map((y) => ({
        value: String(y),
        label: t("label", { year: y }),
        href: hrefFor(y),
      }))}
      label={t("choose")}
      className={className}
    />
  );
}
