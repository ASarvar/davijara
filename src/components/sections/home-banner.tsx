"use client";

import { Link, usePathname } from "@/i18n/navigation";
import type { HomeBannerArt } from "@/lib/data/banner";
import { mediaSrc } from "@/lib/media/src";
import { Container } from "@/components/layout/section";

/**
 * The banner strip directly UNDER the header, on the homepage only. It sat
 * above the header until the operator moved it below the menu (10.11.2026).
 *
 * ── WHY THIS IS A CLIENT COMPONENT ────────────────────────────────────────
 *
 * It is rendered next to `<SiteHeader>`, which lives in the locale layout — so
 * the banner lives there too. But the layout wraps every route, and the
 * banner belongs to the homepage alone: a decorative strip repeated above
 * every document list and search result costs ~200px of reading room on
 * thirty pages to say something the reader already saw on the way in.
 *
 * A layout is a Server Component and cannot ask which route it is wrapping,
 * so the route check happens here, on `usePathname` from @/i18n/navigation
 * (which returns the path WITHOUT the locale prefix, hence a bare "/").
 *
 * Being a client component costs nothing that matters: Next still renders it
 * on the server, so the image is in the initial HTML and there is no pop-in.
 *
 * CONTAINED AND ROUNDED, not full-bleed — the same treatment e-auksion gives
 * its own banner, which is the site a citizen most often arrives here from.
 * It sits inside the page's 1200px measure with the section gutters, so its
 * edges line up with the search panel and the cards below rather than running
 * out to the window. Full bleed was the first version and read as a second
 * header rather than as content: pinned edge to edge under an edge-to-edge nav
 * bar, there was nothing to say where the chrome stopped.
 *
 * NOT PART OF THE HEADER. It renders once, here, rather than in `SiteHeader`
 * — a decorative strip repeated above every article, document list and search
 * result would cost ~200px of reading room on thirty pages to say something
 * the reader has already seen on the way in.
 *
 * WHAT IT SHOWS comes from the panel (/admin/banner, lib/data/banner.ts):
 * the locale layout reads it on the server and passes it in, so this
 * component imports no content of its own. `null` renders nothing.
 *
 * ONE FILE, shown whole at its own aspect ratio on every width. Nothing is
 * cropped: `object-cover` into a taller mobile box would have to guess which
 * part of the artwork matters, and the greeting text usually runs across the
 * whole strip. (A separate narrow crop was supported in code until the
 * banner moved to the panel; no operator ever supplied one.)
 */
export function HomeBanner({ art }: { art: HomeBannerArt | null }) {
  const pathname = usePathname();

  // Homepage only. `usePathname` here is locale-stripped, so "/" covers
  // /uz, /ru and /en alike.
  if (pathname !== "/") return null;
  if (!art) return null;

  const { image: src, width, height, alt, href } = art;

  const image = (
    /*
      A plain <img>, not next/image: the file is either an upload served by
      /api/media or a public/ file, at a size stored with it, and the
      optimiser would re-encode artwork whose text must stay crisp.
    */
    // eslint-disable-next-line @next/next/no-img-element
    <img
      /*
        `mediaSrc`, not the bare value: an upload is /api/media/<id> and a
        seeded file is in public/, and both are raw <img> attributes that
        Next's basePath rewriting does not cover.
      */
      src={mediaSrc(src)}
      alt={alt}
      // The file's own size, stored with it, so the box is reserved before
      // it decodes and nothing below jumps.
      width={width}
      height={height}
      /*
        Eager and high priority: this sits directly under the header, above
        the fold on every viewport, so lazy-loading it would guarantee a
        visible pop-in on the one image every visitor sees first.
      */
      loading="eager"
      fetchPriority="high"
      decoding="async"
      className="block h-auto w-full"
    />
  );

  return (
    /*
      `bg-background` and `data-tone="deep"`, matching the nav bar above and
      the hero below — so this reads as a band of the page rather than as its
      own surface. The strip's only edges are the image's own rounded corners.
    */
    <section data-tone="deep" className="bg-background">
      {/* `pt-4`: under the menu bar now, and flush against its border the
          strip read as part of the chrome. */}
      <Container className="pt-4">
        {/*
          The radius lives on this wrapper with `overflow-hidden`, not on the
          <img>. A rounded <img> is clipped by the browser at paint time and
          the corners fringe against the page; clipping the box instead is
          what the card primitives do, and it keeps the corners correct for
          an uploaded image of any aspect ratio.
        */}
        <div className="overflow-hidden">
          {href ? (
            <Link href={href} className="block">
              {image}
            </Link>
          ) : (
            image
          )}
        </div>
      </Container>
    </section>
  );
}
