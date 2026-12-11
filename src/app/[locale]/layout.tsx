import type { Metadata } from "next";
import { ViewTransition } from "react";
import { notFound } from "next/navigation";
import { hasLocale, NextIntlClientProvider } from "next-intl";
import {
  getMessages,
  getTranslations,
  setRequestLocale,
} from "next-intl/server";

import { fontVariables } from "../fonts";
import { routing, type Locale } from "@/i18n/routing";
import { site } from "@/content/site";
import { OrganizationJsonLd } from "@/components/json-ld";
import { withBasePath } from "@/lib/base-path";
import { AccessibilityScript } from "@/components/layout/accessibility-script";
import { MotionArmScript } from "@/components/motion/motion-arm-script";
import { MotionProvider } from "@/components/motion/motion-provider";
import { SkipLink } from "@/components/layout/skip-link";
import { TrafficBeacon } from "@/components/layout/traffic-beacon";
import { YandexMetrica } from "@/components/layout/yandex-metrica";
import { HomeBanner } from "@/components/sections/home-banner";
import { getHomeBanner } from "@/lib/data/banner";
import { ReadAloud } from "@/components/layout/read-aloud";
import { SiteHeader } from "@/components/layout/site-header";
import { Footer } from "@/components/layout/footer";
import { BottomNav } from "@/components/layout/bottom-nav";
import { ScrollToTop } from "@/components/layout/scroll-to-top";
import "../globals.css";

/*
  Every page under this layout is revalidated at least this often.

  The header renders the MENU, and the menu now includes pages added in the
  admin panel — a database read, in a layout, on every page of the site. The
  build must not open that database (lib/db/index.ts returns an in-memory
  handle during the production build), so a page prerendered at build time
  carries a menu with none of the panel's pages in it.

  Publishing revalidates the layout immediately, which fixes it within the
  running server. What this window fixes is the DEPLOY: a fresh release ships
  those build-time menus, and without a revalidate they would stay wrong until
  somebody happened to edit a page. Five minutes is the same figure the
  API-backed pages already use.

  Per the route segment config, the LOWEST revalidate in a route wins, so the
  pages that already declare 300 are unaffected and any page may still ask for
  a shorter window.
*/
export const revalidate = 300;

/**
 * Prerender all three locales at build time. Without this the pages would be
 * rendered on demand, since `[locale]` is a dynamic segment.
 */
export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "meta" });

  return {
    metadataBase: new URL(site.url),
    title: {
      default: t("title"),
      template: `%s — ${site.name}`,
    },
    description: t("description"),
    /*
      No `alternates` and no `openGraph.url` here: both are per-PAGE values,
      and a layout cannot see the pathname, so whatever it declared was
      inherited by every page. It declared `/${locale}`, which made all 47
      inner pages canonicalise to the home page. Each page now sets its own
      through `localeAlternates()` (lib/seo.ts).
    */
    openGraph: {
      type: "website",
      siteName: site.name,
      locale,
      title: t("title"),
      description: t("description"),
    },
    twitter: {
      card: "summary_large_image",
      title: t("title"),
      description: t("description"),
    },
    /*
      `withBasePath` on every one of these: Next does NOT apply `basePath` to
      icon URLs given in metadata — verified by scanning the built HTML, where
      these were the only root-absolute paths left after the basePath build
      (144 occurrences across 50 pages, all pointing at the domain root, which
      on this server is a different project).
    */
    icons: {
      icon: [
        { url: withBasePath("/favicon.ico"), sizes: "any" },
        /*
          The short mark, not the wordmark — a 4.5:1 lockup letterboxes down to
          a few unreadable pixels at 16px — and drawn on a NAVY TILE. The first
          version used logo-short-light.svg as is: a white mark on nothing,
          invisible on a light browser tab and on Google's light results page,
          and 57x69 where Google requires a square favicon. favicon.ico (16/32/
          48), icon-192.png and apple-touch-icon.png are rendered from
          public/icon.svg; regenerate them together if the mark changes.
        */
        { url: withBasePath("/icon.svg"), type: "image/svg+xml" },
        {
          url: withBasePath("/icon-192.png"),
          type: "image/png",
          sizes: "192x192",
        },
      ],
      // iOS ignores SVG here; it needs a PNG, and draws its own rounded mask.
      apple: withBasePath("/apple-touch-icon.png"),
    },
    robots: { index: true, follow: true },
    /*
      Search-console ownership proofs. Both are optional and OFF by default:
      with the env vars unset — all of local development — no verification
      <meta> is emitted at all.

      Set in shared/.env on the server, exported by deploy.sh before
      `next build` alongside every other NEXT_PUBLIC_ / build-time value, so
      changing one is a rebuild. They are the token halves of
      "google-site-verification" / "yandex-verification" — the string the
      console shows, not the whole tag.

      Yandex first, deliberately: it carries a large share of search in
      Uzbekistan, so Yandex Webmaster is the registration that matters most
      here. Google Search Console second. Bing can import from Google and
      needs nothing of its own.
    */
    verification: {
      /*
        `.trim()` for the same reason yandex-metrica.tsx trims its id: a stray
        space from shared/.env would emit content="abcd1234 " and the console
        would reject it with a message identical to "tag not found".
      */
      google: process.env.GOOGLE_SITE_VERIFICATION?.trim() || undefined,
      yandex: process.env.YANDEX_VERIFICATION?.trim() || undefined,
    },
  };
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}) {
  // Next.js 16: route params are async and must be awaited.
  const { locale } = await params;

  if (!hasLocale(routing.locales, locale)) {
    notFound();
  }

  // Opts this request into static rendering; required when using
  // generateStaticParams together with next-intl.
  setRequestLocale(locale as Locale);

  // The homepage strip, from the panel (/admin/banner). Read here because
  // the banner sits in this layout; it draws itself on "/" only.
  const banner = await getHomeBanner(locale);

  /*
    Send only the namespaces that CLIENT components actually read.

    Left to itself, NextIntlClientProvider serialises the entire message
    catalog into the HTML of every page — but almost everything here is a
    Server Component that resolves its strings during render and ships plain
    text. Only these client components need messages at runtime:

      nav-links            -> nav
      mobile-nav           -> nav, common
      bottom-nav           -> nav, common
      accessibility-dialog -> topbar
      home-banner          -> (none; route check only)
      traffic-beacon       -> (none; pathname only)
      site-traffic-live    -> (none; polls /api/traffic)
      yandex-metrica-hit   -> (none; fires ym('hit') on navigation)
      office-map-panel     -> common
      objects-explorer     -> objects
      lot-card             -> listings   (rendered inside objects-explorer)
      rent-calculator      -> calculator

      lang-switcher        -> topbar

    Everything else (hero, listings, privileges, footer …) is server-rendered.
    Scoping this keeps the payload flat as the catalog grows.
  */
  const messages = await getMessages();
  const clientMessages = {
    nav: messages.nav,
    common: messages.common,
    topbar: messages.topbar,
    objects: messages.objects,
    listings: messages.listings,
    calculator: messages.calculator,
  };

  return (
    /*
      No height class on <html>. Capping the root element at viewport height
      while the body overflows it is a common source of scroll-container
      confusion — including for scroll-driven animations, which resolve
      `view()` against the nearest scrollport. `min-h-dvh` on the body gives
      the same "footer sits at the bottom on short pages" result without
      constraining the root.
    */
    /*
      `suppressHydrationWarning` is required, not cosmetic: two inline scripts
      in <head> deliberately write to <html> BEFORE React hydrates —
      AccessibilityScript sets `data-contrast` / `data-text-size`, and
      MotionArmScript adds `motion-armed`. React then compares the DOM it finds
      against the HTML the server sent, sees attributes it did not write, and
      logs a mismatch on every single page load.

      Scoped to this one element and one level deep, which is exactly the
      pre-paint writes above and nothing else. Both scripts have to run before
      paint — that is the whole point of them — so the alternative is a flash
      of the wrong palette and a flash of un-hidden content on every
      navigation.
    */
    /*
      `data-theme="light"` printed here, on the server, is what makes light
      the DEFAULT theme — see AccessibilityScript for why the flip lives in
      the markup rather than in globals.css. The script below removes this
      attribute before paint for a reader who chose dark.

      It must be a literal on the server response, not something the script
      adds: a reader with no stored preference would otherwise get one frame
      of the navy palette on every single page load.
    */
    /*
      `data-scroll-behavior="smooth"` tells Next to switch the page's
      `scroll-behavior: smooth` (globals.css, for in-page anchors) off while
      it moves the window on a route change. Next 16 stopped doing that by
      default, so going to a new page became a smooth ANIMATION from wherever
      the old page was — and ScrollTrigger's refresh on the new page stops an
      animation in flight, leaving a reader who clicked "Statistika" at the
      foot of the home page at the foot of /statistika (operator, 10.11.2026).
      See node_modules/next/dist/docs/01-app/02-guides/upgrading/version-16.md.
    */
    <html
      lang={locale}
      data-theme="light"
      data-scroll-behavior="smooth"
      className={fontVariables}
      suppressHydrationWarning
    >
      <head>
        {/* Both must run before paint — see each component for why. */}
        <AccessibilityScript />
        <MotionArmScript />
      </head>
      <body className="flex min-h-dvh flex-col">
        <OrganizationJsonLd />
        {/*
          Analytics. Renders nothing unless YANDEX_METRICA_ID is set — see the
          component. Outside the intl provider: it reads no messages and tracks
          the real locale-prefixed URL, which is not the provider's concern.
        */}
        <YandexMetrica />
        <NextIntlClientProvider messages={clientMessages}>
          {/*
            One client island drives every animation on the site off the
            `data-reveal` / `data-split` / `data-clip` / `data-parallax`
            attributes the Server Components already render, so no section has
            to become a client component to move.

            Inside the intl provider because it re-runs on route change via
            `usePathname` from @/i18n/navigation, which reads that context.
          */}
          <MotionProvider />
          {/*
            One sendBeacon per page view, for the footer visitor counter.
            Inside the provider so `usePathname` resolves; renders nothing.
          */}
          <TrafficBeacon />
          <SkipLink />
          <SiteHeader />
          {/*
            UNDER the header, at the operator's request (10.11.2026); it sat
            above it until then. Menu first, then the banner, so the page
            opens on the site's own chrome.

            It renders itself only on the homepage (see home-banner.tsx). It
            stays here rather than moving into `page.tsx` so its place on the
            page does not depend on which route renders it, and so a later
            request to move it back above the header is a swap of two lines.
          */}
          <HomeBanner art={banner} />
          {/*
            Skip-link target. Wrapped in <ViewTransition> so route navigations
            cross-fade instead of snapping; the chrome around it stays put,
            which is what makes the transition read as "same site, new page".
          */}
          {/*
            <main>, not a <div id="main">, which is what this was until the
            read-aloud player needed a content root to read from. The skip
            link has always pointed here, so the element a keyboard user is
            sent to is now also the landmark a screen reader announces — and
            everything outside it (header, footer, the player itself) is
            thereby excluded from the reading.
          */}
          <main id="main" className="flex flex-1 flex-col">
            <ViewTransition default="cross-fade">{children}</ViewTransition>
          </main>
          <Footer />
          <ScrollToTop />
          {/*
            Renders nothing until text is selected inside <main>, and nothing
            then unless a speech service can speak it — see
            components/layout/read-aloud.tsx.
          */}
          <ReadAloud />
          <BottomNav />
          {/* Clears the fixed bottom nav so it never covers footer content. */}
          <div aria-hidden="true" className="h-16 lg:hidden" />
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
