import territorialData from "@/content/territorial.json";
import { localizeContent, translateText } from "@/lib/i18n/content";

/*
  Hududiy boshqarmalar — the 14 territorial administrations' current heads.

  Two sources, merged deliberately field-by-field, not one replacing the
  other:

    - the operator's "Hududiy boshqarmalar.docx" (2026-08-27): name, title,
      phone, e-mail and a real photo per region, extracted from its table;
    - the operator's own reference build (localhost:3008/regionals,
      2026-08-27): ADDRESS (this one carries the postal index the docx
      lacked, and the operator asked for it by name as the map source),
      reception hours, and an appeals ("Murojaat") link.

  Names, titles, numbers and e-mail user names are verbatim from the docx —
  including where they read oddly (Toshkent viloyati's row has no phone at
  all) and including local parts that don't match their region's
  spelling (jizzah_, not jizzax_). Spelling was normalised to the site's own
  oʻ/gʻ convention and addresses lightly tidied (shahar→shahri, kuchasi→
  koʻchasi) in both sources for the same reason — never a change of
  substance.

  Changed since, at the operator's word: Andijon's head is vacant
  (15.10.2026); Fargʻona's entry, which was the deputy head Usmanov
  Rustamjon Mansurovich, now names the head, Yulchiyev Sardorbek
  Turobjonovich, with his photo (26.10.2026); Surxondaryo's head is vacant
  (18.12.2026).

  `appeals`: the regionals reference page links every region's "Murojaat"
  to a per-region Telegram bot, but 13 of the 14 are the literal placeholder
  "https://t.me/undefined_ijara_bot" — evidently unfinished on the reference
  site itself. Only Qoraqalpogʻiston's is a real, distinct bot username, so
  only that one is populated here; the rest are `null` and the page hides
  the row rather than publish a dead link (CLAUDE.md: never invent facts —
  an unset placeholder is not a verified value). Fill the rest in once the
  operator has real bot usernames for them.

  `lat`/`lng`: a THIRD source, the operator's own JSON export of the same
  reference page's 14 rows (2026-08-27), each carrying a Google Maps embed
  URL (`location_id`). The pin coordinate lives in that URL's `!2d…!3d…`
  pair (longitude, then latitude) — extracted once here rather than stored
  as the full embed URL, since the page only ever needs a link out, not an
  embedded iframe (see the page's own note on why it does not embed a map).
  Every region has a coordinate, so the page's map link always uses it; the
  address-text Google Maps search is kept as the fallback in code for a
  future region added without one.

  VACANT POSTS (operator, 2026-10-15, for Andijon's head): `fullName` is
  "Vakant" and `photo` is null, the way workers.json marks the vacant deputy
  director — the card stays, because the office, its phone, e-mail and
  address still serve citizens; only the person is gone. The former head's
  photo was deleted from public/ rather than left reachable by URL.

  This unit is drawn OUTSIDE the central apparatus on the org chart itself
  (a dashed box — see structure.ts) — it is not part of workers.ts's list.
*/

export type TerritorialOffice = {
  regionId: string;
  region: string;
  fullName: string;
  title: string;
  address: string;
  lat: number | null;
  lng: number | null;
  phone: string | null;
  email: string;
  receptionHours: string | null;
  appeals: string | null;
  photo: string | null;
};

type Entry = Omit<TerritorialOffice, "regionId">;

const DATA = territorialData as Record<string, Entry>;

/**
 * The source document's own row order: Qoraqalpogʻiston, then the 12
 * viloyats, then Toshkent shahar last. Exported because it is also the
 * canonical region order for OTHER region-indexed content on the site
 * (e.g. lib/data/min-rates.ts) — one list, so two pages that both walk
 * "all 14 regions" list them in the same order.
 */
export const REGION_ORDER = [
  "qoraqalpogiston",
  "andijon",
  "buxoro",
  "jizzax",
  "qashqadaryo",
  "navoiy",
  "namangan",
  "samarqand",
  "sirdaryo",
  "surxondaryo",
  "fargona",
  "toshkent-viloyati",
  "xorazm",
  "toshkent-shahar",
];

export async function getTerritorialOffices(
  locale?: string,
): Promise<TerritorialOffice[]> {
  const offices = REGION_ORDER.filter((id) => DATA[id]?.fullName?.trim()).map(
    (regionId) => ({ regionId, ...DATA[regionId]! }),
  );
  return localizeContent(offices, locale);
}

/** A region's display name, e.g. for content that lists regions but isn't about the office itself. */
export function regionName(
  regionId: string,
  locale?: string,
): string | undefined {
  const name = DATA[regionId]?.region;
  return name && translateText(name, locale);
}
