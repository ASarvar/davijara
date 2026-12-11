import "server-only";

import { getDb } from "@/lib/db";
import { routing } from "@/i18n/routing";

/*
  The homepage banner strip — edited in the panel at /admin/banner since
  11.12.2026 (operator: "banner rasmlarini o'zgartiradigan qilib ber yuklash
  orqali"). Until then every greeting was a code change and a deploy; it lived
  in src/content/banner.ts, which this module replaces.

  ONE ROW PER LOCALE (table `home_banners`, migration 27). A locale whose row
  has no image shows the UZBEK row's banner — the artwork carries its text in
  the picture, and English has more often than not had no artwork of its own.
  An Uzbek row with no image means no banner at all on any locale that has
  none of its own.

  A DATABASE THAT CANNOT BE READ SHOWS NO BANNER. The old code file is not
  kept as a fallback on purpose: the strip is almost always a dated greeting,
  and a stale "8 dekabr" on a state portal in March is worse than an empty
  strip.
*/

export type HomeBannerArt = {
  /** `/api/media/<id>` for an upload, or a file in public/. */
  image: string;
  /** Intrinsic size, so the browser reserves the box before decoding. */
  width: number;
  height: number;
  /** Verbatim transcription of the text in the artwork. Never decorative. */
  alt: string;
  /** Optional site-relative destination, e.g. "/imtiyozlar". */
  href: string | null;
};

export type BannerRow = {
  locale: string;
  image: string;
  width: number | null;
  height: number | null;
  alt: string;
  href: string;
  updated_at: string | null;
};

const SELECT = `SELECT locale, image, width, height, alt, href, updated_at
                  FROM home_banners`;

function toArt(row: BannerRow | undefined): HomeBannerArt | null {
  if (!row || !row.image || !row.width || !row.height || !row.alt.trim()) {
    return null;
  }
  return {
    image: row.image,
    width: row.width,
    height: row.height,
    alt: row.alt,
    href: row.href || null,
  };
}

export async function getHomeBanner(
  locale: string,
): Promise<HomeBannerArt | null> {
  try {
    const rows = getDb().prepare(SELECT).all() as BannerRow[];
    const byLocale = new Map(rows.map((row) => [row.locale, row]));
    return (
      toArt(byLocale.get(locale)) ??
      toArt(byLocale.get(routing.defaultLocale))
    );
  } catch {
    // See the note above: no banner beats a stale one.
    return null;
  }
}
