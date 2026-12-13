import "server-only";

import { getDb } from "@/lib/db";
import { routing } from "@/i18n/routing";
import type { BannerRow } from "./banner";

/*
  The panel's write side of the homepage banner. Three fixed slots — uz, ru,
  en — never a list: the locales are code-owned (routing.ts), and the table's
  CHECK constraint refuses any other value.
*/

export type BannerSlot = {
  locale: string;
  image: string;
  width: number | null;
  height: number | null;
  alt: string;
  href: string;
  updatedAt: string | null;
};

function toSlot(locale: string, row: BannerRow | undefined): BannerSlot {
  return {
    locale,
    image: row?.image ?? "",
    width: row?.width ?? null,
    height: row?.height ?? null,
    alt: row?.alt ?? "",
    href: row?.href ?? "",
    updatedAt: row?.updated_at ?? null,
  };
}

export function listBannerSlots(): BannerSlot[] {
  const rows = getDb()
    .prepare(
      "SELECT locale, image, width, height, alt, href, updated_at FROM home_banners",
    )
    .all() as BannerRow[];
  const byLocale = new Map(rows.map((row) => [row.locale, row]));
  return routing.locales.map((locale) => toSlot(locale, byLocale.get(locale)));
}

export function getBannerSlot(locale: string): BannerSlot {
  const row = getDb()
    .prepare(
      "SELECT locale, image, width, height, alt, href, updated_at FROM home_banners WHERE locale = ?",
    )
    .get(locale) as BannerRow | undefined;
  return toSlot(locale, row);
}

/** The locales whose live banner is this stored image, e.g. ["uz", "en"]. */
export function bannerLocalesUsing(image: string): string[] {
  const rows = getDb()
    .prepare("SELECT locale FROM home_banners WHERE image = ?")
    .all(image) as { locale: string }[];
  return rows.map((row) => row.locale);
}

export function saveBannerSlot(
  locale: string,
  data: {
    image: string;
    width: number | null;
    height: number | null;
    alt: string;
    href: string;
  },
  userId: number,
): void {
  getDb()
    .prepare(
      `INSERT INTO home_banners (locale, image, width, height, alt, href, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(locale) DO UPDATE SET
         image = excluded.image,
         width = excluded.width,
         height = excluded.height,
         alt = excluded.alt,
         href = excluded.href,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    )
    .run(
      locale,
      data.image,
      data.width,
      data.height,
      data.alt,
      data.href,
      new Date().toISOString(),
      userId,
    );
}
