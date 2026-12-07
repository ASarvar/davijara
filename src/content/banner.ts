/**
 * The homepage banner strip, directly under the header.
 *
 * ARTWORK IS SUPPLIED BY THE OPERATOR. `<HomeBanner>` renders nothing at all
 * while `desktop` is null, so a file that has not arrived yet cannot put a
 * broken-image icon across the top of a state portal's homepage.
 *
 * `mobile` IS OPTIONAL, and when it is absent the strip simply shows the whole
 * desktop file at its own aspect ratio on every width. Nothing is cropped and
 * nothing is stretched — but a 7,2:1 image is ~52px tall on a 375px phone, so
 * the slogan inside it becomes decorative rather than readable. A second crop
 * composed for roughly 2,25:1 (e.g. 1080 × 480) is what makes it legible
 * there; drop it in `public/` and name it here.
 *
 * SAFE ZONE, if a cropped `mobile` file is ever added: everything that has to
 * be READ must sit inside the middle of the frame, because the strip is
 * full-bleed and `object-cover` trims from the sides.
 *
 * TEXT IN THE IMAGE. The artwork carries a slogan, so `alt` repeats it
 * verbatim: a screen reader, a text-only browser and a print render see
 * nothing else, and on a government portal a message only sighted visitors
 * receive is not published.
 */
export type HomeBannerArt = {
  desktop: string | null;
  /** Optional narrow crop. Falls back to `desktop` when absent — see above. */
  mobile?: string | null;
  /** Verbatim transcription of any text in the artwork. Never decorative. */
  alt: string;
  /** Optional destination if the banner is also a link. */
  href?: string;
};

/** The default banner — every locale without its own entry below. */
export const homeBanner: HomeBannerArt = {
  /*
    1440 × 199 — the Constitution Day greeting, 8 December (operator,
    07.12.2026). Shown on /uz and /en — as with the privileges banner before
    it, no English artwork was given. A greeting, not a link: there is no
    page on this site it points to.

    The privileges banner it replaces stays in public/ for when the greeting
    has run its day: `/banner-imtiyozlar-uz.jpg` (uz, en) and
    `/banner-imtiyozlar-ru.jpg` (ru), both linking to /imtiyozlar with the
    alts recorded in git history (ef466a3). A NEW NAME for each artwork
    rather than overwriting the old file, so no browser or proxy that cached
    the previous one can go on showing it under an unchanged URL.
  */
  desktop: "/banner-konstitutsiya-uz.jpg",
  mobile: null,
  // The text in the artwork, verbatim.
  alt: "8 dekabr — Oʻzbekiston Respublikasi Konstitutsiyasi kuni!",
};

/*
  PER-LOCALE ARTWORK (operator, 19.11.2026: "rus tilidagisiga shuni qo'y").
  A banner carries its slogan in the picture, so a locale may have its own
  file; a locale with no entry here shows `homeBanner`. The Russian one is
  the privileges banner in Russian, 1440 × 199, linking to /imtiyozlar.
*/
const bannerByLocale: Partial<Record<string, HomeBannerArt>> = {
  // Constitution Day greeting in Russian (07.12.2026); no link.
  ru: {
    desktop: "/banner-konstitutsiya-ru.jpg",
    mobile: null,
    // The text in the artwork, verbatim.
    alt: "8 декабря — День Конституции Республики Узбекистан!",
  },
};

export function homeBannerFor(locale: string): HomeBannerArt {
  return bannerByLocale[locale] ?? homeBanner;
}

/**
 * The intrinsic size of `desktop`, in pixels — EVERY banner's, so all of
 * them must be the same size (1440 × 199 today), or this becomes a
 * per-banner field.
 *
 * Given rather than measured because the strip is a plain `<img>`: without a
 * width and height the browser reserves no box for it, and the whole page
 * jumps down by the banner's height the moment it decodes. Update both
 * numbers together whenever the artwork is replaced.
 */
export const BANNER_SIZE = { width: 1440, height: 199 } as const;
