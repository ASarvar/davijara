import "server-only";

import type { Database } from "better-sqlite3";

/*
  Imported for the v2 seed only — the one-time copy of the hand-written news
  items into the database. Nothing at RUNTIME reads this module any more;
  lib/data/news.ts queries the tables below. Keep the import here rather than
  inlining the records: a seed that quotes its source module is checkable
  against it, and a seed that re-types 5 records is not.
*/
import { news as legacyNews, newsSeedV19, newsSeedV22 } from "@/content/news";
import { privileges as legacyPrivileges } from "@/content/privileges";
import * as legacyAbout from "@/content/about";
import * as legacyDuties from "@/content/duties";
// Migrations 13, 16 and 18 — the operator's vacancy announcements.
import {
  vacancySeeds,
  vacancySeedsV16,
  vacancySeedsV18,
  type VacancySeed,
} from "@/content/vacancy-announcements";
// Migration 17 only — draft texts for the two footer legal pages.
import { legalDrafts, YOUTUBE_PARAGRAPH } from "@/content/legal-drafts";
import { tashkentToday } from "@/lib/format";
// Migration 20 only — the translators' dictionary.
import { localizeFully, translateText } from "@/lib/i18n/content";
import { blocksSchema } from "@/types/blocks";
// Migration 9 only — read there for why a data-fix migration reads this.
import uzMessages from "../../../messages/uz.json";
import ruMessages from "../../../messages/ru.json";
import enMessages from "../../../messages/en.json";

/*
  Schema migrations.

  DELIBERATELY NOT AN ORM. The whole schema is a few tables read by a handful
  of queries; Prisma or Drizzle would add a generator step, a second source of
  schema truth and tens of megabytes to a `standalone` build that is currently
  measured in tens of megabytes total. Plain SQL against better-sqlite3 keeps
  the schema readable in one file, which for a state portal is worth more than
  type-generated query builders.

  HOW IT RUNS: `user_version` is a SQLite integer stored in the file header.
  Each migration below bumps it by one, and `migrate()` applies only the ones
  the file has not seen, inside a transaction. That means:

    * a fresh file gets every migration in order;
    * an existing file gets only what is new;
    * a half-applied migration rolls back rather than leaving the schema
      in a state no migration expects.

  Migrations are APPEND-ONLY. Never edit one that has shipped — the servers'
  files have already run it, so an edit changes what new installs get without
  touching them, and the two schemas drift apart silently. Add a new one.

  DATES ARE ISO 8601 TEXT, always UTC, always `YYYY-MM-DDTHH:MM:SS.sssZ`.
  SQLite has no date type; text in this shape sorts chronologically as a
  plain string, which is what every ORDER BY here relies on.
*/

type Migration = {
  readonly version: number;
  readonly name: string;
  readonly up: string;
  /**
   * Optional data step, run inside the SAME transaction as `up`.
   *
   * For migrations that move existing content into a new table, where the
   * source is a TypeScript module rather than something expressible as SQL
   * literals. Runs exactly once, like the schema half it belongs to.
   */
  readonly seed?: (db: Database) => void;
};

const migrations: Migration[] = [
  {
    version: 1,
    name: "auth, audit log",
    up: `
      /*
        Editors. There is no public registration route and no self-service
        password reset — the legacy site shipped an open /register page, which
        on a state portal is an open door. Accounts are created by an admin,
        or by scripts/create-admin.mjs for the very first one.
      */
      CREATE TABLE users (
        id            INTEGER PRIMARY KEY,
        username      TEXT    NOT NULL UNIQUE,
        full_name     TEXT    NOT NULL,
        -- scrypt, self-describing: see lib/auth/password.ts for the format.
        password_hash TEXT    NOT NULL,
        role          TEXT    NOT NULL CHECK (role IN ('admin', 'editor')),
        is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
        created_at    TEXT    NOT NULL,
        last_login_at TEXT
      );

      /*
        Sessions, server-side and revocable.

        NOT JWT: a signed token cannot be withdrawn before it expires, so
        deactivating a compromised account would not actually log it out. A
        row that can be deleted can.

        The id column is the SHA-256 of the cookie value, never the value —
        someone reading this table (a backup, a support dump) still cannot
        impersonate anyone with what they find.
      */
      CREATE TABLE sessions (
        id         TEXT NOT NULL PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        ip         TEXT,
        user_agent TEXT
      );
      CREATE INDEX sessions_user_idx    ON sessions(user_id);
      CREATE INDEX sessions_expires_idx ON sessions(expires_at);

      /*
        Login attempts, for rate limiting. Recorded per username AND per IP so
        neither a single account nor a single source can be hammered. Pruned
        by the same sweep that clears expired sessions.
      */
      CREATE TABLE login_attempts (
        id       INTEGER PRIMARY KEY,
        username TEXT    NOT NULL,
        ip       TEXT    NOT NULL,
        at       TEXT    NOT NULL,
        ok       INTEGER NOT NULL CHECK (ok IN (0, 1))
      );
      CREATE INDEX login_attempts_at_idx ON login_attempts(at);

      /*
        The audit log — the reason statutory text can safely be editable.

        The privileges, the org chart and the two Markaz pages are verbatim
        transcriptions of binding documents (PQ-239, VM-23 …). Once they are
        editable from a browser instead of by a reviewed git diff, the only
        thing standing between a mistyped legalBasis and a citizen reading
        it is this table. So it stores the FULL before and after of every
        change, not a description of one: that is what makes a bad edit
        reversible rather than merely traceable.

        The username column is denormalised on purpose. Its foreign key is
        nullable and ON DELETE SET NULL: deleting a user must not erase what
        they did — but a NULL user_id with no name beside it would be an audit
        log that has forgotten its own subject.
      */
      CREATE TABLE audit_log (
        id          INTEGER PRIMARY KEY,
        at          TEXT NOT NULL,
        user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
        username    TEXT NOT NULL,
        action      TEXT NOT NULL,
        entity      TEXT NOT NULL,
        entity_id   TEXT,
        summary     TEXT NOT NULL,
        before_json TEXT,
        after_json  TEXT
      );
      CREATE INDEX audit_log_at_idx     ON audit_log(at);
      CREATE INDEX audit_log_entity_idx ON audit_log(entity, entity_id);
    `,
  },

  {
    version: 2,
    name: "news",
    up: `
      /*
        A news item's language-independent facts. Everything a reader sees as
        WORDS lives in news_translations; what lives here is what is true of
        the item regardless of which language it is read in.

        published_at is a DATE (YYYY-MM-DD), not a timestamp, and is NULL
        while the item is a draft. The public ordering depends on it, and a
        NULL is what keeps an unpublished item from having a position in a
        list it is not in.

        The slug is shared across all three locales rather than translated.
        /uz/yangiliklar/<slug> and /ru/yangiliklar/<slug> are the same
        article, so the language switcher can stay on the page the reader is
        looking at — a per-locale slug would send them to the section index
        instead, every time.
      */
      CREATE TABLE news (
        id           INTEGER PRIMARY KEY,
        slug         TEXT    NOT NULL UNIQUE,
        category     TEXT    NOT NULL,
        status       TEXT    NOT NULL CHECK (status IN ('draft', 'published')),
        published_at TEXT,
        image        TEXT,
        created_at   TEXT    NOT NULL,
        updated_at   TEXT,
        created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX news_published_idx ON news(status, published_at DESC);

      /*
        One row per language that HAS been written.

        A missing row means "not translated yet" and the reader falls back to
        Uzbek — which is exactly how messages/ru.json and en.json already
        behave (see src/i18n/request.ts). Modelling that as an absent row
        rather than a NULL column makes "which languages is this available
        in?" a question the editor UI can answer with a COUNT, and lets a
        fourth locale arrive without four more columns on the parent table.

        uz is required by the application, not by the schema: a CHECK cannot
        express "at least one row must have locale = uz", so createNews()
        enforces it.
      */
      CREATE TABLE news_translations (
        news_id INTEGER NOT NULL REFERENCES news(id) ON DELETE CASCADE,
        locale  TEXT    NOT NULL CHECK (locale IN ('uz', 'ru', 'en')),
        title   TEXT    NOT NULL,
        excerpt TEXT    NOT NULL,
        -- JSON array of blocks; see src/types/blocks.ts. Never HTML.
        blocks  TEXT    NOT NULL DEFAULT '[]',
        PRIMARY KEY (news_id, locale)
      );
    `,

    /*
      Carry across the five items that were in src/content/news.ts.

      They are not placeholder copy: each states something checkable — a lot
      number that can be looked up on e-auksion.uz, a count the site prints
      elsewhere, or a portal feature the reader can go and use (the file's own
      header explains the sourcing). Dropping them to start the table empty
      would throw away real, verified content and leave the operator with a
      blank news section on day one.

      The TypeScript module STAYS as the source of this seed and is not
      deleted, so what was imported remains readable in git. After this
      migration the application reads the database and nothing else.
    */
    seed(db) {
      const insertItem = db.prepare(
        `INSERT INTO news (slug, category, status, published_at, image, created_at, updated_at)
         VALUES (?, ?, 'published', ?, ?, ?, ?)`,
      );
      const insertText = db.prepare(
        `INSERT INTO news_translations (news_id, locale, title, excerpt, blocks)
         VALUES (?, 'uz', ?, ?, ?)`,
      );

      for (const item of legacyNews) {
        /*
          `body?: string[]` was one string per paragraph — which is precisely
          a list of paragraph blocks, so the conversion is total and loses
          nothing. An item with no body keeps none: its excerpt IS its
          content, which the article page already renders as the lead.
        */
        const blocks = (item.body ?? []).map((text) => ({
          type: "paragraph" as const,
          text,
        }));

        const info = insertItem.run(
          item.slug,
          item.category,
          item.publishedAt,
          item.image ?? null,
          new Date().toISOString(),
          item.updatedAt ?? null,
        );

        insertText.run(
          Number(info.lastInsertRowid),
          item.title,
          item.excerpt,
          JSON.stringify(blocks),
        );
      }
    },
  },

  {
    version: 3,
    name: "media",
    up: `
      /*
        Uploaded images.

        The id is the SHA-256 of the file's bytes, so the same photograph
        uploaded twice is one row and one file — and the URL built from it can
        be cached forever, because those bytes cannot become different bytes.

        The FILE ITSELF is not here. SQLite would happily hold a 5 MB blob,
        but then every backup carries every photograph, the page cache holds
        image data it will never look inside, and a single file grows without
        limit. The bytes live under DATA_DIR/uploads; this table is the index
        that says which of them may be served, and as what.

        The mime column is the SNIFFED type, never the browser's claim: it
        becomes the Content-Type header when the file is served, so a wrong
        value here is a wrong value on the wire. See lib/media/sniff.ts.

        No foreign key from news.image to this table, deliberately: that
        column also holds paths to files in public/ and, in principle, an
        external URL. A constraint would forbid both.
      */
      CREATE TABLE media (
        id            TEXT    NOT NULL PRIMARY KEY,
        mime          TEXT    NOT NULL,
        bytes         INTEGER NOT NULL,
        width         INTEGER,
        height        INTEGER,
        alt           TEXT    NOT NULL DEFAULT '',
        original_name TEXT    NOT NULL,
        created_at    TEXT    NOT NULL,
        created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX media_created_idx ON media(created_at DESC);
    `,
  },

  {
    version: 4,
    name: "pages",
    up: `
      /*
        Editor-written pages.

        TWO KINDS OF ROW, ONE TABLE.

        1. A route that ALREADY EXISTS as a file under app/[locale]/ and is
           currently rendering the "being prepared" placeholder. Its nav_key
           is set, and that key is what the placeholder component matches on.
           Its TITLE is not stored here at all — it comes from messages/nav,
           the same string the menu item uses, so the menu and the page it
           opens cannot end up disagreeing about their own name.

        2. A page invented in the panel, at a path no route file covers. Its
           nav_key is NULL and the title comes from the translation row.
           Served by the catch-all route, which only runs when nothing more
           specific matched.

        The path column carries NO leading slash and NO locale prefix: it is
        between /uz/ and the end. Storing the locale would make one page three
        rows that could drift apart.

        Deleting a row of kind 1 does not delete anything an editor can see: it
        returns the route to its placeholder. That is the intended way to
        "unpublish permanently", and it is why there is no separate archive
        state.
      */
      CREATE TABLE pages (
        id         INTEGER PRIMARY KEY,
        path       TEXT    NOT NULL UNIQUE,
        nav_key    TEXT    UNIQUE,
        status     TEXT    NOT NULL CHECK (status IN ('draft', 'published')),
        created_at TEXT    NOT NULL,
        updated_at TEXT,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX pages_status_idx ON pages(status);

      /*
        Same shape and same fallback rule as news_translations: a missing row
        means "not translated yet" and the reader gets Uzbek.

        The title may be empty for a nav-key page, where messages/nav supplies
        it. The description is the meta description — a sentence for search
        results and link previews, not shown on the page itself.
      */
      CREATE TABLE page_translations (
        page_id     INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
        locale      TEXT    NOT NULL CHECK (locale IN ('uz', 'ru', 'en')),
        title       TEXT    NOT NULL DEFAULT '',
        description TEXT    NOT NULL DEFAULT '',
        blocks      TEXT    NOT NULL DEFAULT '[]',
        PRIMARY KEY (page_id, locale)
      );
    `,
  },

  {
    version: 5,
    name: "privileges",
    up: `
      /*
        The 24 statutory rent privileges.

        ┌────────────────────────────────────────────────────────────────────┐
        │ NO TRANSLATIONS TABLE, AND THAT IS THE POINT.                      │
        │                                                                    │
        │ News and pages get one row per language. These do not, because     │
        │ they are not prose about a subject — they are a transcription of   │
        │ what binding documents say (PQ-239, PF-93, VM-626, PQ-3782 …).     │
        │ CLAUDE.md has said from the start that UI chrome may be translated │
        │ and legal text may not: a machine-translated legalBasis is a       │
        │ citation to a document that does not exist under that name.        │
        │                                                                    │
        │ So there is exactly one Uzbek text per field, shown to every       │
        │ reader in every locale. Adding a translations table here later     │
        │ would need a decision about who is authorised to translate a legal │
        │ citation, which is not a schema question.                          │
        └────────────────────────────────────────────────────────────────────┘

        TWO NUMBERS, AND ONLY ONE IS STORED. The public list shows a badge —
        01, 02, 03 — which used to be the record's own id in the TypeScript
        module. Now that an editor can delete one, an id-based badge would
        leave a visible gap (…06, 08…) that looks like a missing privilege
        rather than a renumbered list. So the position column is what orders
        the list, and the badge is the 1-based index computed at read time;
        the id is a stable key that is never displayed.
      */
      CREATE TABLE privileges (
        id          INTEGER PRIMARY KEY,
        position    INTEGER NOT NULL,
        category    TEXT    NOT NULL
                    CHECK (category IN ('ijtimoiy', 'talim', 'it', 'boshqa')),
        tag         TEXT    NOT NULL,
        title       TEXT    NOT NULL,
        description TEXT    NOT NULL,
        subject     TEXT    NOT NULL,
        duration    TEXT    NOT NULL,
        legal_basis TEXT    NOT NULL,
        updated_at  TEXT,
        updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX privileges_position_idx ON privileges(position);
    `,

    /*
      Carry across all 24 records from src/content/privileges.ts, verbatim.

      This is the migration that ends non-negotiable 1 in CLAUDE.md as it was
      originally written ("statutory content is verbatim, and lives in
      src/content/"). The operator decided these should be editable from the
      panel; the audit log's complete before/after snapshots are what replaces
      the reviewed git diff that used to be the only way this text could
      change. The TypeScript module stays on disk as the seed's source, so
      what was imported remains readable in git for ever.
    */
    seed(db) {
      const insert = db.prepare(
        `INSERT INTO privileges
           (position, category, tag, title, description, subject, duration, legal_basis)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      legacyPrivileges.forEach((privilege, index) => {
        insert.run(
          index + 1,
          privilege.category,
          privilege.tag,
          privilege.title,
          privilege.description,
          privilege.subject,
          privilege.duration,
          privilege.legalBasis,
        );
      });
    },
  },
  {
    version: 6,
    name: "statutory documents",
    up: `
      /*
        The two statutory documents whose shape is neither a record list nor
        free prose: Markaz haqida and Vazifa va funksiyalar.

        ONE ROW EACH, keyed by name, with the whole document as validated
        JSON. The alternative — six normalised tables for three official
        names, seven duties and seven lettered function groups — would be
        joined back together on every read and never queried into separately.
        See src/types/documents.ts for the schemas, and for why these are
        modelled rather than flattened into blocks.

        The org chart (src/content/structure.ts) is deliberately NOT here.
        It comes from the director's order, its nested reporting lines were
        read out of the source PDF's vector paths rather than guessed, and
        the operator asked for it to stay in code.
      */
      CREATE TABLE documents (
        key        TEXT NOT NULL PRIMARY KEY,
        data       TEXT NOT NULL,
        updated_at TEXT,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
    `,

    /*
      Copy both documents out of src/content/about.ts and duties.ts, verbatim.

      Shaped here to match the schemas in types/documents.ts rather than the
      modules' own export names, so the stored JSON is what the reader and the
      editor both expect. Those modules stay on disk as this seed's source.
    */
    seed(db) {
      const insert = db.prepare(
        "INSERT INTO documents (key, data) VALUES (?, ?)",
      );

      insert.run(
        "about",
        JSON.stringify({
          establishmentOrder: legacyAbout.establishmentOrder,
          establishment: legacyAbout.establishment,
          officialNaming: legacyAbout.officialNaming,
        }),
      );

      insert.run(
        "duties",
        JSON.stringify({
          order: legacyDuties.dutiesOrder,
          duties: {
            heading: legacyDuties.dutiesHeading,
            intro: legacyDuties.dutiesIntro,
            items: legacyDuties.duties,
          },
          functions: {
            heading: legacyDuties.functionsHeading,
            intro: legacyDuties.functionsIntro,
            groups: legacyDuties.functionGroups,
          },
        }),
      );
    },
  },
  {
    version: 7,
    name: "menu placement",
    up: `
      /*
        Where a panel-created page appears in the site's menu.

        Until now a custom page was reachable only by typing its URL: the
        catch-all route served it, and nothing linked to it. A page nobody can
        navigate to is not published in any sense that matters to a citizen.

        menu_parent is either a key from mainNav in src/content/site.ts (the
        six institutional sections, which stay in code) or a key from
        menu_sections below (a section the operator invented). NULL means the
        page exists at its URL but is deliberately not in the menu — a policy
        document linked only from another page, for instance.

        NOT a foreign key, because the two possible targets live in two
        different places and only one of them is a table. An orphaned value —
        a section deleted while pages still point at it — is handled where the
        menu is assembled: the page simply drops out of the menu and keeps its
        URL. See lib/data/navigation.ts.
      */
      ALTER TABLE pages ADD COLUMN menu_parent TEXT;
      ALTER TABLE pages ADD COLUMN menu_position INTEGER NOT NULL DEFAULT 0;

      /*
        Top-level menu sections the operator adds themselves.

        The six that ship in src/content/site.ts are the portal's information
        architecture and stay in code — they were laid out deliberately, they
        carry translated labels from messages/nav, and a state portal whose
        top-level navigation can be rearranged by accident is worse off for
        it. What this table adds is the ability to append a NEW section
        alongside them.

        Labels are three columns rather than a translations table: a menu
        label is one short string, there are at most a handful of these rows,
        and ru/en are NULL when untranslated so the same Uzbek fallback the
        rest of the site uses applies without a join.

        A section with no pages under it renders nothing at all — see the
        note in lib/data/navigation.ts about why an empty section is skipped
        rather than shown as a dead menu entry.
      */
      CREATE TABLE menu_sections (
        key        TEXT    NOT NULL PRIMARY KEY,
        label_uz   TEXT    NOT NULL,
        label_ru   TEXT,
        label_en   TEXT,
        position   INTEGER NOT NULL DEFAULT 0,
        created_at TEXT    NOT NULL,
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
    `,
  },
  {
    version: 8,
    name: "built-in menus become editable",
    up: `
      /*
        The operator's decision reverses migration 7's own design: the five
        institutional sections (Markaz, Faoliyat, Hujjatlar, Ochiq
        maʼlumotlar, Yangiliklar) move from being hard-coded, unrenamable
        rows in the header into ordinary menu_sections rows an editor can
        rename, reorder or delete — same table, same actions, no special
        case in the UI any more.

        NO SCHEMA CHANGE IS NEEDED for this — menu_sections already has
        everything a row needs. What this migration does is SEED it with one
        row per institutional section, and existing operator-created rows
        are shifted after them so the five keep their historical position at
        the front of the menu.

        The row's key column is the SAME string mainNav has always used for
        that section ("centre", "activity", …) — not a fresh slug. That is what
        lets lib/data/navigation.ts recognise these five as still carrying
        their original hard-coded children (the 26 registered site routes)
        merely by matching key, with no extra column and no special flag.
        Renaming the label later never touches the key, so those children
        stay attached no matter what the row is called.
      */
      UPDATE menu_sections SET position = position + 5;
    `,
    seed(db) {
      /*
        Labels are seeded from the exact strings messages/*.json already
        carry for these keys — not retyped, not reworded. Where a locale has
        no translation (ru/en are partial by design), the column stays NULL
        and falls back to the Uzbek label at render time, the same rule
        every other menu row already follows.
      */
      const builtins: Array<{
        key: string;
        uz: string;
        ru: string | null;
        en: string | null;
      }> = [
        { key: "centre", uz: "Markaz", ru: "Центр", en: "Centre" },
        { key: "activity", uz: "Faoliyat", ru: null, en: null },
        { key: "documentsSection", uz: "Hujjatlar", ru: null, en: null },
        {
          key: "openData",
          uz: "Ochiq maʼlumotlar",
          ru: null,
          en: null,
        },
        { key: "news", uz: "Yangiliklar", ru: "Новости", en: "News" },
      ];

      const insert = db.prepare(
        `INSERT INTO menu_sections
           (key, label_uz, label_ru, label_en, position, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      );

      builtins.forEach((section, index) => {
        insert.run(
          section.key,
          section.uz,
          section.ru,
          section.en,
          index,
          new Date().toISOString(),
        );
      });
    },
  },
  {
    version: 9,
    name: "fix openData key drift",
    /*
      Migration 8 seeded this row with the key "openData" — accurate at the
      moment that migration was written, but src/content/site.ts had already
      been restructured underneath it by the time it actually ran: the
      top-level key for this section is now "Data" ("Ochiq maʼlumotlar" was
      demoted to one of ITS children, alongside "statistics"). The mismatch
      meant lib/data/navigation.ts could never match this row back to
      mainNav, so it carried none of its hard-coded children and vanished
      from the header the moment an operator's edit made its DB-attached
      page count read zero — which is exactly what happened in production.

      This is a data fix, not a schema change, and it is written narrowly:
      rename the one row this actually affects, carry any pages already
      pointed at the old key across with it, and do nothing if the site has
      moved on again since (the row is simply absent, or "Data" already
      exists because an operator got there first through the panel) rather
      than risk clobbering whatever an operator has since done by hand.

      THE LABEL IS RENAMED TOO, from messages/uz.json's own current
      nav.Data — read verbatim, not retyped — because the site.ts edit that
      caused this drift was itself a rename ("Ochiq maʼlumotlar" →
      "Maʼlumotlar"). Migration 8's seed had already copied the OLD label
      into this row before that edit landed; leaving it there would silently
      revert the operator's own rename the moment this fix runs.
    */
    up: "",
    seed(db) {
      const OLD_KEY = "openData";
      const NEW_KEY = "Data";

      const old = db
        .prepare("SELECT 1 FROM menu_sections WHERE key = ?")
        .get(OLD_KEY);
      const clash = db
        .prepare("SELECT 1 FROM menu_sections WHERE key = ?")
        .get(NEW_KEY);
      if (!old || clash) return;

      const nav = uzMessages.nav as Record<string, string | undefined>;
      const navRu = (ruMessages.nav ?? {}) as Record<
        string,
        string | undefined
      >;
      const navEn = (enMessages.nav ?? {}) as Record<
        string,
        string | undefined
      >;

      db.prepare(
        "UPDATE menu_sections SET key = ?, label_uz = ?, label_ru = ?, label_en = ? WHERE key = ?",
      ).run(
        NEW_KEY,
        nav[NEW_KEY] ?? NEW_KEY,
        navRu[NEW_KEY] ?? null,
        navEn[NEW_KEY] ?? null,
        OLD_KEY,
      );
      db.prepare("UPDATE pages SET menu_parent = ? WHERE menu_parent = ?").run(
        NEW_KEY,
        OLD_KEY,
      );
    },
  },
  {
    version: 10,
    name: "leadership",
    up: `
      /*
        Rahbariyat — who currently holds each of the three roles the org
        chart names, and their reception details.

        role_id IS NOT GENERATED. It is one of "director", "first-deputy",
        "deputy" — the exact ids src/content/structure.ts already uses for
        the director and the two deputies (orgHead / orgBranches[].id). The
        ROLES themselves stay in code, same reasoning as the org chart itself
        (see structure.ts's own header comment): who reports to whom is a
        fact about the organisation's own founding order, not something an
        editor should be able to invent a fourth of by mistake. What the
        panel edits is only which PERSON currently holds a role — three rows,
        never more, never fewer, and this table enforces that by having no
        way to insert a fourth id the public page would ever read.

        No seed. A freshly migrated install has three roles and nobody named
        against any of them, which is the honest state until an editor fills
        one in — see lib/data/leadership.ts for how the public page treats a
        role with no name yet (skipped, not shown half-empty).

        full_name is the ONLY required field, deliberately — the operator
        asked for this to be as simple as typing a name. photo, phone and
        reception_hours are all optional and the public card omits whichever
        of the three is blank.
      */
      CREATE TABLE leadership (
        role_id         TEXT    NOT NULL PRIMARY KEY,
        full_name       TEXT    NOT NULL DEFAULT '',
        photo           TEXT,
        phone           TEXT,
        reception_hours TEXT,
        updated_at      TEXT    NOT NULL,
        updated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
    `,
  },
  {
    version: 11,
    name: "visitor counter",
    up: `
      /*
        The footer's visitor counter — "Onlayn", "Amallar", "Tashriflar",
        "Veb-saytdagi oʻrtacha vaqt".

        ┌────────────────────────────────────────────────────────────────────┐
        │ NO RAW IP, NO COOKIE, SO NO CONSENT BANNER.                        │
        │                                                                    │
        │ A visitor is identified only by                                    │
        │   sha256(ip + "\\n" + user-agent + "\\n" + that day's salt)         │
        │ truncated to 16 hex chars — see src/app/api/hit/route.ts. The salt │
        │ is 16 random bytes generated on the first hit of each calendar day │
        │ and never leaves the server, so the hash cannot be reversed to an  │
        │ address and the same person's hash does not match across days.     │
        │ Nothing is written to the browser, so this sits outside the        │
        │ cookie-consent question entirely.                                  │
        └────────────────────────────────────────────────────────────────────┘

        TWO TABLES:

        · traffic_visit — one row per (day, visitor). first_ts/last_ts bound
          the visit, hits counts its page views. This one table answers three
          of the four figures:
            - "Onlayn"    — rows with last_ts within the last 5 minutes;
            - "Tashriflar"— rows for today (== traffic_day.visitors, kept there
              too so the count survives this table being pruned);
            - "oʻrtacha vaqt" — AVG(last_ts - first_ts) over today's rows with
              hits >= 2, capped at 30 min per visit.
          Pruned after three days — none of those questions reach further back.

        · traffic_day — one row per calendar day, kept for ever (a few dozen
          bytes each): that day's salt, the running page-view count ("Amallar")
          and the running unique-visitor count ("Tashriflar").

        Days are TASHKENT calendar days (YYYY-MM-DD), the same convention
        lib/data/statistics.ts uses — the figures roll over at local midnight,
        not at 05:00Z.
      */
      CREATE TABLE traffic_visit (
        day      TEXT    NOT NULL,
        visitor  TEXT    NOT NULL,
        first_ts INTEGER NOT NULL,
        last_ts  INTEGER NOT NULL,
        hits     INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (day, visitor)
      );
      CREATE INDEX traffic_visit_last_ts_idx ON traffic_visit(last_ts);

      CREATE TABLE traffic_day (
        day      TEXT    NOT NULL PRIMARY KEY,
        salt     TEXT    NOT NULL,
        hits     INTEGER NOT NULL DEFAULT 0,
        visitors INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    version: 12,
    name: "upstream snapshots",
    up: `
      /*
        The last answer each upstream service gave successfully.

        ┌────────────────────────────────────────────────────────────────────┐
        │ WHY THIS EXISTS: SAMPLE LOTS WERE THE FALLBACK.                    │
        │                                                                    │
        │ Three services back this site — the listings feed, the sold-lot    │
        │ window and the rent-contracts register — and all three live on the │
        │ ministry's internal network. When one was unreachable the          │
        │ catalogue fell through to GENERATED sample lots and the hero to    │
        │ hand-typed totals. The sample set carried a visible notice, but a  │
        │ portal whose degraded state is invented records is the wrong       │
        │ shape for a state service: the honest answer to "the feed is down" │
        │ is the last real answer it gave, with the date it was given.       │
        │                                                                    │
        │ So every successful upstream response is written here, and the     │
        │ read path falls back live -> snapshot -> (sample/static). The date │
        │ travels with the data and the page prints it — see                 │
        │ src/lib/data/snapshot.ts for why serving it unlabelled would be a  │
        │ CLAUDE.md non-negotiable 6 violation rather than a UI choice.      │
        └────────────────────────────────────────────────────────────────────┘

        BOUNDED WITHOUT PRUNING. The key names a scope, not a moment —
        "listings:region:samarqand", "register:1718:2026" — so a refresh
        REPLACES a row rather than appending one. The table holds one row per
        region per feed (about 45 today), and only a new calendar year adds
        any. That is why there is no sweep here and no fetched_at index:
        nothing accumulates.

        REPLACED AT MOST EVERY SIX HOURS, which is a different clock from the
        one that keeps the SITE fresh — see SNAPSHOT_MIN_INTERVAL_MS in
        lib/data/snapshot.ts for why the two are deliberately separate. Rows
        are ~150KB each, so the throttle is the difference between rewriting
        the whole table 288 times a day and 4.

        The data column is JSON of the MAPPED domain objects, not the raw body:
        the shapes in types/content.ts are this project's own and change far
        less often than the service's field names. A snapshot that no longer
        parses is discarded on read and the caller drops to its next fallback,
        so a shape change degrades rather than throws.
      */
      CREATE TABLE api_snapshot (
        key        TEXT NOT NULL PRIMARY KEY,
        data       TEXT NOT NULL,
        fetched_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 13,
    name: "vacancies",
    up: `
      /*
        Vakansiya eʼlonlari — the Markaz's own job announcements, shown as
        expandable cards under /markaz/bosh-ish-orinlari.

        TWO STATES, AND "closed" MEANS OFF THE SITE. The operator's rule
        (2026-09-14): when a competition ends an editor closes it, and the
        announcement stops being shown. No third "archived" state, and no
        date closes one automatically — the deadline is printed, and a card
        past it says so, but taking it down is a person's decision: a
        competition can be extended, and a page that silently dropped a
        still-running one would be the worse error.

        A NEW row starts 'closed', like a news draft: saving and making
        something public are separate acts in this panel.

        ONE LANGUAGE, so no translations table. The announcement is published
        in Uzbek, in the Latin script (see content/vacancy-announcements.ts);
        the page chrome around it is translated through messages/.

        deadline / test_date are Tashkent calendar days, YYYY-MM-DD, like
        news.published_at. blocks is the plain-text block JSON news uses
        (types/blocks.ts) — no HTML, rendered by BlockContent.
      */
      CREATE TABLE vacancies (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        status      TEXT    NOT NULL DEFAULT 'closed'
                            CHECK (status IN ('open', 'closed')),
        title       TEXT    NOT NULL,
        unit        TEXT    NOT NULL DEFAULT '',
        deadline    TEXT,
        test_date   TEXT,
        email       TEXT    NOT NULL DEFAULT '',
        blocks      TEXT    NOT NULL DEFAULT '[]',
        created_at  TEXT    NOT NULL,
        created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_at  TEXT,
        updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX vacancies_status_idx ON vacancies(status);
    `,
    /*
      The announcement the operator supplied with this feature. Seeded 'open'
      only while its deadline is still ahead: an install restored after the
      competition has ended must not bring a finished announcement back onto
      the site.
    */
    seed(db) {
      const today = tashkentToday();
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT INTO vacancies
           (status, title, unit, deadline, test_date, email, blocks, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const v of vacancySeeds) {
        insert.run(
          v.deadline >= today ? "open" : "closed",
          v.title,
          v.unit,
          v.deadline,
          v.testDate,
          v.email,
          JSON.stringify(v.blocks),
          now,
        );
      }
    },
  },
  {
    version: 14,
    name: "cadastre names",
    up: `
      /*
        Building names and addresses from the cadastre, for /ijara-shartnomalari.

        The contracts register (list-reg) identifies each leased object only
        by its cadastre number. The NAME and ADDRESS a citizen recognises come
        from a second service, one request per number — and the register
        carries about 17 000 distinct numbers a year. Asking for all of them
        on every page view is not an option, so each answer is kept here and
        a page only asks for the numbers it is about to show that are not.

        ONLY THESE TEXT FIELDS ARE KEPT. The cadastre's answer also carries
        "subjects" — the registered owners, with passport, PINFL and INN.
        None of that is read, and none of it may ever be added to this table:
        the building is public, its owner is not the page's business.

        found = 0 records a number the cadastre did not recognise (a malformed
        register entry such as "23:79:"), so it is not asked about again on
        every view. Those rows are retried after a day; found rows are
        refreshed after 90 days, since a building's registered name rarely
        changes. See lib/data/cadastre.ts.
      */
      CREATE TABLE cadastre_objects (
        cad        TEXT    NOT NULL PRIMARY KEY,
        found      INTEGER NOT NULL,
        name       TEXT    NOT NULL DEFAULT '',
        address    TEXT    NOT NULL DEFAULT '',
        fetched_at TEXT    NOT NULL
      );
    `,
  },
  {
    version: 15,
    name: "privileges: operator list of 22.09.2026",
    /*
      No schema change — the whole of this migration is its data step.
    */
    up: `SELECT 1;`,
    /*
      Replace the privileges with the operator's list of 22.09.2026
      (Imtiyozlar.xlsx, 29 rows): seven added, two removed because the list
      no longer carries them (PF-87, the 90% rural women's-employment
      privilege, and VM-132, rural school kitchens), the other 22
      re-transcribed from the list — several of their citations
      change with it (PQ-239 is now its 3-band, PQ-87 / PQ-376 / PF-6208 /
      VM-834 fill bases the old records gave as "Tegishli hukumat qarorlari
      asosida" or had wrong). The text is src/content/privileges.ts, whose
      header records the few mechanical changes made to the cells.

      THROUGH THE AUDIT LOG, as CLAUDE.md non-negotiable 1 requires of any
      write to this table: one entry with the COMPLETE list before and after,
      so whatever the table held — including any edit made in the panel since
      the last deploy — can be read back and restored from /admin/audit. The
      entry is written with SQL here rather than through audit(), which opens
      its own connection; this runs inside the migration's transaction, so
      the replacement and its record land together or not at all.

      On a fresh install migration 5 has already seeded this same list from
      the same module, and this replaces it with itself — harmless, and the
      audit entry then shows identical before and after.
    */
    seed(db) {
      const select = db.prepare(
        `SELECT id, position, category, tag, title, description, subject,
                duration, legal_basis, updated_at, updated_by
           FROM privileges ORDER BY position, id`,
      );
      const before = select.all();

      db.prepare("DELETE FROM privileges").run();
      const insert = db.prepare(
        `INSERT INTO privileges
           (position, category, tag, title, description, subject, duration, legal_basis)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      legacyPrivileges.forEach((privilege, index) => {
        insert.run(
          index + 1,
          privilege.category,
          privilege.tag,
          privilege.title,
          privilege.description,
          privilege.subject,
          privilege.duration,
          privilege.legalBasis,
        );
      });
      const after = select.all();

      db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, ?, 'update', 'privilege', NULL, ?, ?, ?)`,
      ).run(
        new Date().toISOString(),
        "migratsiya",
        `Imtiyozlar roʻyxati operatorning 22.09.2026 dagi roʻyxati (Imtiyozlar.xlsx) boʻyicha yangilandi: ${before.length} ta → ${after.length} ta`,
        JSON.stringify(before),
        JSON.stringify(after),
      );
    },
  },
  {
    version: 16,
    name: "vacancy: Surxondaryo, 24.09.2026",
    up: `SELECT 1;`,
    /*
      The operator's second announcement, added the way migration 13 added
      the first — 'open' only while its deadline is ahead, by the same rule.
      Unlike 13, it also writes a 'create' entry to the audit log: this table
      has had one for every panel write since it existed, and a row that
      appeared without one would be the only unexplained change in it.
    */
    seed(db) {
      seedVacancies(db, vacancySeedsV16);
    },
  },
  {
    version: 17,
    name: "legal pages: draft texts",
    up: `SELECT 1;`,
    /*
      Maxfiylik siyosati and Foydalanish shartlari, written into the panel
      as DRAFTS — see content/legal-drafts.ts for why they are not published
      here and what every claim in them was checked against.

      A page an editor has already started for either route is LEFT ALONE:
      the row is skipped if the path or the nav key is taken, so this can
      never overwrite someone's work. Each insert gets a 'create' entry in
      the audit log, like a page saved from the panel.
    */
    seed(db) {
      const now = new Date().toISOString();
      const taken = db.prepare(
        "SELECT 1 FROM pages WHERE path = ? OR nav_key = ?",
      );
      const insertPage = db.prepare(
        `INSERT INTO pages (path, nav_key, status, created_at)
         VALUES (?, ?, 'draft', ?)`,
      );
      const insertText = db.prepare(
        `INSERT INTO page_translations (page_id, locale, title, description, blocks)
         VALUES (?, 'uz', '', ?, ?)`,
      );
      const log = db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, ?, 'create', 'page', ?, ?, NULL, ?)`,
      );
      for (const draft of legalDrafts) {
        if (taken.get(draft.path, draft.navKey)) continue;
        const { lastInsertRowid } = insertPage.run(
          draft.path,
          draft.navKey,
          now,
        );
        const id = Number(lastInsertRowid);
        insertText.run(id, draft.description, JSON.stringify(draft.blocks));
        log.run(
          now,
          "migratsiya",
          String(id),
          `Sahifa yaratildi (qoralama): /${draft.path}`,
          JSON.stringify({
            id,
            path: draft.path,
            navKey: draft.navKey,
            status: "draft",
            translations: {
              uz: { description: draft.description, blocks: draft.blocks },
            },
          }),
        );
      }
    },
  },
  {
    version: 18,
    name: "vacancy: Surxondaryo, 12.10.2026",
    up: `SELECT 1;`,
    /*
      The Surxondaryo post announced again with new dates, as a NEW row:
      the 24.09 row is the record of that competition and stays as it is —
      closing it is an editor's act from /admin/vakansiyalar, like any other.
    */
    seed(db) {
      seedVacancies(db, vacancySeedsV18);
    },
  },
  {
    version: 19,
    name: "news: VM 563, ijara tartibiga oʻzgartirishlar, 26.10.2026",
    up: `SELECT 1;`,
    /*
      An operator-supplied news item (content/news.ts has its source note),
      inserted the way the panel would: a published row, its Uzbek text, and
      an audit entry with the full after-snapshot, so the record of who
      published what does not start with a gap.

      SKIPPED if the slug is already taken — an editor may have entered the
      same item by hand before this deploy, and a UNIQUE violation here
      would stop the migration and with it the site. The blocks are checked
      against the panel's own schema first, so a malformed seed fails loudly
      at this point rather than rendering as an empty article.
    */
    seed(db) {
      const item = newsSeedV19;
      const taken = db
        .prepare("SELECT 1 FROM news WHERE slug = ?")
        .get(item.slug);
      if (taken) return;

      const blocks = JSON.stringify(blocksSchema.parse(item.blocks));
      const now = new Date().toISOString();
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO news (slug, category, status, published_at, image, created_at, updated_at)
           VALUES (?, ?, 'published', ?, ?, ?, ?)`,
        )
        .run(item.slug, item.category, item.publishedAt, item.image, now, now);
      const id = Number(lastInsertRowid);
      db.prepare(
        `INSERT INTO news_translations (news_id, locale, title, excerpt, blocks)
         VALUES (?, 'uz', ?, ?, ?)`,
      ).run(id, item.title, item.excerpt, blocks);
      db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, 'migratsiya', 'create', 'news', ?, ?, NULL, ?)`,
      ).run(
        now,
        String(id),
        `Yangilik yaratildi: ${item.title}`,
        JSON.stringify({ id, ...item, status: "published" }),
      );
    },
  },
  {
    version: 20,
    name: "ru/en: tarjimonlar faylidan yangiliklar, sahifalar, menyu, 08.11.2026",
    up: `SELECT 1;`,
    /*
      The translators' workbook (lib/i18n/content.ts has its story) covers
      the panel's own content too: the news items, the pages and the menu
      section names that existed when it was built on 22.10.2026. Those are
      written here as the panel's ru/en rows, so an editor finds them in the
      panel and can correct them there, like anything they typed themselves.

      Each one is matched by its UZBEK TEXT as it stands in this database,
      not as it stood in the workbook, so an item edited since then is
      handled correctly either way:

        news, pages  ALL OR NOTHING. A record is copied only if every prose
                     string in it has a translation; otherwise it gets no
                     row and keeps falling back to Uzbek as a whole, rather
                     than reading half in each language.
        menu         a label is filled only where the panel has none yet.

      NEVER OVERWRITES. A ru/en row or label that already exists was written
      by an editor and wins. Each write gets an audit entry with its full
      after-snapshot, the way every panel write does.
    */
    seed(db) {
      seedTranslations(db);
    },
  },
  {
    version: 21,
    name: "ru: 22.10 dan keyingi matnlar (vaqtinchalik tarjima), 08.11.2026",
    up: `SELECT 1;`,
    /*
      Migration 20 again, unchanged, for what it could not translate the
      first time it ran in production: the VM 563 item, whose excerpt an
      editor had re-dated in the panel ("2023-yil 14-dekabrdagi") so it
      matched nothing in the dictionary and, all or nothing, got no ru row.
      The dictionary now holds that wording (ru.interim.json). Safe to run
      twice by construction: it never overwrites a row or a label, so
      everything migration 20 wrote is left as it is.
    */
    seed(db) {
      seedTranslations(db);
    },
  },
  {
    version: 22,
    name: "news: rieltorlar gildiyasi bilan memorandum, 12.11.2026",
    up: `SELECT 1;`,
    /*
      Migration 19's recipe (content/news.ts has the source note): a
      published row, its translations, and an audit entry with the full
      after-snapshot. This time the operator supplied the Russian text too,
      so the ru row is written here directly rather than through the
      dictionary of migrations 20-21.

      SKIPPED if the slug is already taken (an editor may have entered it by
      hand first). Both texts are checked against the panel's own block
      schema before anything is written, so a malformed seed fails here, not
      as an empty article.
    */
    seed(db) {
      const item = newsSeedV22;
      const taken = db
        .prepare("SELECT 1 FROM news WHERE slug = ?")
        .get(item.slug);
      if (taken) return;

      const texts = (["uz", "ru"] as const).map((locale) => ({
        locale,
        ...item[locale],
        json: JSON.stringify(blocksSchema.parse(item[locale].blocks)),
      }));
      const now = new Date().toISOString();
      const { lastInsertRowid } = db
        .prepare(
          `INSERT INTO news (slug, category, status, published_at, image, created_at, updated_at)
           VALUES (?, ?, 'published', ?, ?, ?, ?)`,
        )
        .run(item.slug, item.category, item.publishedAt, item.image, now, now);
      const id = Number(lastInsertRowid);
      const insert = db.prepare(
        `INSERT INTO news_translations (news_id, locale, title, excerpt, blocks)
         VALUES (?, ?, ?, ?, ?)`,
      );
      for (const t of texts)
        insert.run(id, t.locale, t.title, t.excerpt, t.json);
      db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, 'migratsiya', 'create', 'news', ?, ?, NULL, ?)`,
      ).run(
        now,
        String(id),
        `Yangilik yaratildi: ${item.uz.title}`,
        JSON.stringify({ id, ...item, status: "published" }),
      );
    },
  },
  {
    version: 23,
    name: "en: tarjimonlarning inglizcha fayli, 16.11.2026",
    up: `SELECT 1;`,
    /*
      Migration 20 again, for English this time: the translators' English
      workbook came back on 16.11.2026 with all three sheets filled, and
      src/content/translations/en.json now holds it. Same rules — matched by
      the Uzbek text as it stands in this database, all or nothing per
      record, and it NEVER OVERWRITES a row or a label an editor wrote. The
      Russian rows are therefore left exactly as they are.
    */
    seed(db) {
      seedTranslations(db);
    },
  },
  {
    version: 24,
    name: "maxfiylik va shartlar e'lon qilindi, 17.11.2026",
    up: `SELECT 1;`,
    /*
      The operator published Maxfiylik siyosati and Foydalanish shartlari
      for everyone (17.11.2026: "hammaga och") — the migration-17 drafts,
      with the ru/en rows migrations 20/23 gave them.

      First the privacy policy gets the YouTube paragraph it was missing
      (content/legal-drafts.ts, YOUTUBE_PARAGRAPH): the homepage Shorts
      arrived after the draft was written, and a published policy must say
      what the site does. Inserted after the OpenStreetMap paragraph, per
      locale row; a row that already mentions YouTube, or has no
      OpenStreetMap paragraph to anchor on (an editor rewrote it), is left
      for the editor rather than guessed at.

      Then each page that is still a draft is set to published; one that is
      already published is left alone. Every write gets an audit entry with
      before/after, like a panel save.
    */
    seed(db) {
      const now = new Date().toISOString();
      const log = db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, 'migratsiya', ?, 'page', ?, ?, ?, ?)`,
      );
      const page = db.prepare("SELECT id, status FROM pages WHERE path = ?");

      const privacy = page.get("maxfiylik") as
        | { id: number; status: string }
        | undefined;
      if (privacy) {
        const rows = db
          .prepare(
            "SELECT locale, blocks FROM page_translations WHERE page_id = ?",
          )
          .all(privacy.id) as Array<{ locale: "uz" | "ru" | "en"; blocks: string }>;
        const update = db.prepare(
          "UPDATE page_translations SET blocks = ? WHERE page_id = ? AND locale = ?",
        );
        for (const row of rows) {
          const blocks = storedBlocks(row.blocks);
          const text = YOUTUBE_PARAGRAPH[row.locale];
          if (!blocks || !text) continue;
          if (row.blocks.includes("YouTube")) continue;
          const at = blocks.findIndex(
            (b) => b.type === "paragraph" && b.text.includes("OpenStreetMap"),
          );
          if (at < 0) continue;
          const after = [
            ...blocks.slice(0, at + 1),
            { type: "paragraph" as const, text },
            ...blocks.slice(at + 1),
          ];
          const json = JSON.stringify(blocksSchema.parse(after));
          update.run(json, privacy.id, row.locale);
          log.run(
            now,
            "update",
            String(privacy.id),
            `Sahifa tahrirlandi (${row.locale}): /maxfiylik — YouTube bandi`,
            JSON.stringify({ locale: row.locale, blocks }),
            JSON.stringify({ locale: row.locale, blocks: after }),
          );
        }
      }

      for (const path of ["maxfiylik", "shartlar"]) {
        const row = page.get(path) as { id: number; status: string } | undefined;
        if (!row || row.status !== "draft") continue;
        db.prepare(
          "UPDATE pages SET status = 'published', updated_at = ? WHERE id = ?",
        ).run(now, row.id);
        log.run(
          now,
          "publish",
          String(row.id),
          `Sahifa eʼlon qilindi: /${path}`,
          JSON.stringify({ id: row.id, path, status: "draft" }),
          JSON.stringify({ id: row.id, path, status: "published" }),
        );
      }
    },
  },
  {
    version: 25,
    name: "en: vaqtinchalik inglizcha tarjima, 17.11.2026",
    up: `SELECT 1;`,
    /*
      Migration 23 again, now that src/content/translations/en.interim.json
      (Claude's English, the operator's choice when /en opened) is part of
      the English dictionary: it gives the VM 563 and memorandum news items
      their en rows. Same rules — all or nothing per record, never
      overwrites.
    */
    seed(db) {
      seedTranslations(db);
    },
  },
  {
    version: 26,
    name: "news: rasmsiz to'rt yangilikka rasm, 19.11.2026",
    up: `SELECT 1;`,
    /*
      The four news items migrated from content/news.ts had no cover (item 2
      of "Предложения по сайту 3"); the operator supplied one each on
      19.11.2026, 1774 × 887, cropped to the site's 1280 × 720 from the
      centre and kept in public/yangiliklar/ like the two before them.

      Only a row whose image is still empty is touched: a cover an editor
      has since uploaded in the panel wins. Each change is audited.
    */
    seed(db) {
      const now = new Date().toISOString();
      const covers = [
        "ijara-imtiyozlari-bolimi",
        "joriy-yilda-ijaraga-berilgan-obyektlar",
        "namangan-36600-kv-m-obyekt",
        "portal-sinov-rejimida",
      ];
      const find = db.prepare("SELECT id, image FROM news WHERE slug = ?");
      const set = db.prepare(
        "UPDATE news SET image = ?, updated_at = ? WHERE id = ?",
      );
      const log = db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, 'migratsiya', 'update', 'news', ?, ?, ?, ?)`,
      );
      for (const slug of covers) {
        const row = find.get(slug) as
          | { id: number; image: string | null }
          | undefined;
        if (!row || row.image) continue;
        const image = `/yangiliklar/${slug}.jpg`;
        set.run(image, now, row.id);
        log.run(
          now,
          String(row.id),
          `Yangilik rasmi qoʻshildi: ${slug}`,
          JSON.stringify({ id: row.id, slug, image: row.image }),
          JSON.stringify({ id: row.id, slug, image }),
        );
      }
    },
  },
  {
    version: 27,
    name: "bosh sahifa banneri panelga, 11.12.2026",
    up: `
      /*
        The homepage banner, one row per locale — edited at /admin/banner
        (operator, 11.12.2026). Until now it was src/content/banner.ts and
        every greeting needed a deploy. See lib/data/banner.ts for how a
        locale without an image falls back to the Uzbek row.

        width and height are the image's intrinsic size, stored with it
        because the strip is a plain <img> that must reserve its box before
        the file decodes. The panel takes them from the upload's own record
        (media.width / media.height), never from the form.
      */
      CREATE TABLE home_banners (
        locale     TEXT    NOT NULL PRIMARY KEY CHECK (locale IN ('uz', 'ru', 'en')),
        image      TEXT    NOT NULL DEFAULT '',
        width      INTEGER,
        height     INTEGER,
        alt        TEXT    NOT NULL DEFAULT '',
        href       TEXT    NOT NULL DEFAULT '',
        updated_at TEXT    NOT NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
    `,
    /*
      Seeded with the New Year 2027 greeting the operator sent with the same
      request, 2000 × 276 each, in public/. The text of each artwork is
      transcribed verbatim into alt. No link: a greeting points nowhere.
    */
    seed(db) {
      const now = new Date().toISOString();
      const banners = [
        {
          locale: "uz",
          image: "/banner-yangi-yil-2027-uz.jpg",
          alt: "Kirib kelayotgan 2027-yil muborak boʻlsin!",
        },
        {
          locale: "ru",
          image: "/banner-yangi-yil-2027-ru.jpg",
          alt: "С наступающим Новым 2027 годом!",
        },
        {
          locale: "en",
          image: "/banner-yangi-yil-2027-en.jpg",
          alt: "Happy New Year 2027!",
        },
      ];
      const insert = db.prepare(
        `INSERT INTO home_banners (locale, image, width, height, alt, href, updated_at, updated_by)
         VALUES (?, ?, 2000, 276, ?, '', ?, NULL)`,
      );
      const log = db.prepare(
        `INSERT INTO audit_log
           (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
         VALUES (?, NULL, 'migratsiya', 'create', 'banner', ?, ?, NULL, ?)`,
      );
      for (const b of banners) {
        insert.run(b.locale, b.image, b.alt, now);
        log.run(
          now,
          b.locale,
          `Banner: yangi yil tabrigi (${b.locale})`,
          JSON.stringify({ ...b, width: 2000, height: 276, href: "" }),
        );
      }
    },
  },
];

/*
  A stored row's blocks, or undefined if they do not parse — migrations
  20 and 21 skip such a row rather than throwing, because a throw here stops the
  migration and with it every page of the site.
*/
function storedBlocks(json: string) {
  try {
    const parsed = blocksSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/*
  Migrations 20 and 21: ru/en rows for the panel's news, pages and menu
  labels from the translators' dictionary. The rules are in migration 20's
  note.
*/
function seedTranslations(db: Database): void {
  const now = new Date().toISOString();
  const log = db.prepare(
    `INSERT INTO audit_log
       (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
     VALUES (?, NULL, 'migratsiya', 'update', ?, ?, ?, ?, ?)`,
  );
  const LOCALES = ["ru", "en"] as const;

  /*
    News and pages are the same shape (a parent row, a translations table
    with title + one text column + blocks), so one loop handles both. The
    identifiers below are these literals only, never input.
  */
  const RECORDS = [
    {
      entity: "news",
      parent: "news",
      table: "news_translations",
      fk: "news_id",
      ref: "slug",
      text: "excerpt",
    },
    {
      entity: "page",
      parent: "pages",
      table: "page_translations",
      fk: "page_id",
      ref: "path",
      text: "description",
    },
  ] as const;

  for (const spec of RECORDS) {
    const rows = db
      .prepare(
        `SELECT p.id, p.${spec.ref} AS ref, t.title, t.${spec.text} AS text, t.blocks
           FROM ${spec.parent} p
           JOIN ${spec.table} t ON t.${spec.fk} = p.id AND t.locale = 'uz'`,
      )
      .all() as Array<{
      id: number;
      ref: string;
      title: string;
      text: string;
      blocks: string;
    }>;
    const has = db.prepare(
      `SELECT 1 FROM ${spec.table} WHERE ${spec.fk} = ? AND locale = ?`,
    );
    const add = db.prepare(
      `INSERT INTO ${spec.table} (${spec.fk}, locale, title, ${spec.text}, blocks)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const row of rows) {
      for (const locale of LOCALES) {
        if (has.get(row.id, locale)) continue;
        const blocks = storedBlocks(row.blocks);
        if (!blocks) continue;
        const tr = localizeFully(
          { title: row.title, text: row.text, blocks },
          locale,
        );
        if (!tr) continue;
        // A record with nothing in it has nothing to translate.
        if (!tr.title.trim() && tr.blocks.length === 0) continue;
        /*
          The Uzbek blocks passed the schema; their translation need not.
          Russian runs longer, and a heading, alt text or caption that
          crosses its limit (300; a table header or cite, 200) would store a
          row parseBlocks rejects, which /ru renders as an EMPTY article,
          never Uzbek, and nothing here would ever replace it.
        */
        if (!blocksSchema.safeParse(tr.blocks).success) continue;
        add.run(row.id, locale, tr.title, tr.text, JSON.stringify(tr.blocks));
        log.run(
          now,
          spec.entity,
          String(row.id),
          `Tarjima qoʻshildi (${locale}): ${row.title || row.ref}`,
          null,
          JSON.stringify({
            id: row.id,
            [spec.ref]: row.ref,
            locale,
            title: tr.title,
            [spec.text]: tr.text,
            blocks: tr.blocks,
          }),
        );
      }
    }
  }

  const menu = db
    .prepare("SELECT key, label_uz, label_ru, label_en FROM menu_sections")
    .all() as Array<{
    key: string;
    label_uz: string;
    label_ru: string | null;
    label_en: string | null;
  }>;
  const setLabel = {
    ru: db.prepare("UPDATE menu_sections SET label_ru = ? WHERE key = ?"),
    en: db.prepare("UPDATE menu_sections SET label_en = ? WHERE key = ?"),
  };
  for (const row of menu) {
    for (const locale of LOCALES) {
      const current = locale === "ru" ? row.label_ru : row.label_en;
      if (current?.trim()) continue;
      const label = translateText(row.label_uz, locale);
      if (label === row.label_uz) continue;
      setLabel[locale].run(label, row.key);
      log.run(
        now,
        "menu",
        row.key,
        `Menyu nomi tarjimasi (${locale}): ${row.label_uz} → ${label}`,
        JSON.stringify(row),
        JSON.stringify({
          ...row,
          [locale === "ru" ? "label_ru" : "label_en"]: label,
        }),
      );
    }
  }
}

/*
  Inserts operator-supplied announcements (migrations 16 and 18) — 'open'
  only while the deadline is ahead, by migration 13's rule, and each with a
  'create' entry in the audit log: that table has one for every panel write
  since it existed, and a row that appeared without one would be the only
  unexplained change in it.
*/
function seedVacancies(db: Database, seeds: VacancySeed[]): void {
  const today = tashkentToday();
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO vacancies
       (status, title, unit, deadline, test_date, email, blocks, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const log = db.prepare(
    `INSERT INTO audit_log
       (at, user_id, username, action, entity, entity_id, summary, before_json, after_json)
     VALUES (?, NULL, ?, 'create', 'vacancy', ?, ?, NULL, ?)`,
  );
  for (const v of seeds) {
    const status = v.deadline >= today ? "open" : "closed";
    const { lastInsertRowid } = insert.run(
      status,
      v.title,
      v.unit,
      v.deadline,
      v.testDate,
      v.email,
      JSON.stringify(v.blocks),
      now,
    );
    const id = Number(lastInsertRowid);
    log.run(
      now,
      "migratsiya",
      String(id),
      `Vakansiya yaratildi: ${v.title}`,
      JSON.stringify({ id, status, ...v }),
    );
  }
}

export function migrate(db: Database): void {
  const current = (db.pragma("user_version", { simple: true }) as number) ?? 0;

  for (const migration of migrations) {
    if (migration.version <= current) continue;

    /*
      `db.transaction()` wraps the callback in BEGIN/COMMIT and rolls back on
      a throw. The `user_version` bump is INSIDE it, so a migration that fails
      halfway leaves the file at its previous version and can be retried once
      the cause is fixed — rather than being skipped for ever because the
      counter moved before the statements ran.

      It is set with a template literal because PRAGMA does not accept bound
      parameters; the value is an integer literal from the table above, never
      anything a request can influence.
    */
    db.transaction(() => {
      db.exec(migration.up);
      migration.seed?.(db);
      db.pragma(`user_version = ${migration.version}`);
    })();
  }
}

/** Highest migration this build knows about — surfaced on the admin health view. */
export const SCHEMA_VERSION = migrations[migrations.length - 1].version;
