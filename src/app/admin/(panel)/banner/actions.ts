"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { audit } from "@/lib/auth/audit";
import { NotAuthorisedError, requireUserForAction } from "@/lib/auth/guard";
import { getBannerSlot, saveBannerSlot } from "@/lib/data/banner-admin";
import { getMedia } from "@/lib/media/store";
import { routing } from "@/i18n/routing";

export type BannerFormState = { error?: string; ok?: string };

const LOCALE_NAMES: Record<string, string> = {
  uz: "oʻzbekcha",
  ru: "ruscha",
  en: "inglizcha",
};

const MEDIA_PATH = /^\/api\/media\/([0-9a-f]{64})$/;

/*
  "/uz/imtiyozlar" copied from the address bar. The banner renders its href
  through next-intl's Link, which adds the locale itself — kept as typed, it
  would become /uz/uz/imtiyozlar and 404. So a leading locale is stripped.
*/
const LOCALE_PREFIX = new RegExp(`^/(?:${routing.locales.join("|")})(?=/|$)`);

const saveSchema = z.object({
  // Validated against the code-owned list, never trusted from the form.
  locale: z.enum(routing.locales),
  image: z.string().trim().max(500),
  alt: z.string().trim().max(300, "Matn juda uzun (eng koʻpi 300 belgi)."),
  /*
    Site-relative only: "/imtiyozlar", never "https://…" or "//host" — the
    strip is the first thing on the state portal's homepage, and an outbound
    link there is not something a typo should be able to create.
  */
  href: z
    .string()
    .trim()
    .max(300)
    .refine(
      // No "//host", and no backslash anywhere: browsers read "/\\host" as
      // "//host" too.
      (v) => v === "" || /^\/(?!\/)[^\s\\]*$/.test(v),
      "Havola sayt ichidagi manzil boʻlishi kerak, masalan /imtiyozlar.",
    )
    .transform((v) => (v ? v.replace(LOCALE_PREFIX, "") || "/" : v)),
});

export async function saveBannerAction(
  _prev: BannerFormState,
  formData: FormData,
): Promise<BannerFormState> {
  let user;
  try {
    user = await requireUserForAction();
  } catch (error) {
    if (error instanceof NotAuthorisedError) return { error: error.message };
    throw error;
  }

  const parsed = saveSchema.safeParse({
    locale: formData.get("locale"),
    image: formData.get("image") ?? "",
    alt: formData.get("alt") ?? "",
    href: formData.get("href") ?? "",
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Maʼlumotlar notoʻgʻri." };
  }

  const { locale, image, alt, href } = parsed.data;
  const before = getBannerSlot(locale);

  /*
    The size is never taken from the form. An upload's comes from its own
    media record (read from the file's bytes at upload time); a file that is
    already the banner — the seeded ones in public/ — keeps the size stored
    with it. Anything else is refused rather than drawn at a guessed size.
  */
  let width: number | null = null;
  let height: number | null = null;
  if (image) {
    const match = MEDIA_PATH.exec(image);
    if (match) {
      const item = getMedia(match[1]!);
      if (!item) return { error: "Rasm topilmadi. Qaytadan yuklang." };
      if (!item.width || !item.height) {
        return { error: "Rasm oʻlchamini aniqlab boʻlmadi. Boshqa faylni yuklang." };
      }
      width = item.width;
      height = item.height;
    } else if (image === before.image && before.width && before.height) {
      width = before.width;
      height = before.height;
    } else if (image === before.image) {
      return { error: "Rasm oʻlchami saqlanmagan. Rasmni qaytadan yuklang." };
    } else {
      return { error: "Rasmni shu yerda yuklang yoki kutubxonadan tanlang." };
    }

    // Every banner so far has carried its message as text in the picture.
    if (!alt) {
      return { error: "Rasmdagi yozuvni “Rasmdagi matn” maydoniga kiriting." };
    }
  }

  saveBannerSlot(locale, { image, width, height, alt, href }, user.id);
  const after = getBannerSlot(locale);

  audit({
    user,
    action: "update",
    entity: "banner",
    entityId: locale,
    summary: image
      ? `Banner yangilandi (${LOCALE_NAMES[locale]}): ${alt}`
      : `Banner olib tashlandi (${LOCALE_NAMES[locale]})`,
    before,
    after,
  });

  // The strip is read in the locale layout, so the layout is what goes stale.
  revalidatePath("/", "layout");

  return { ok: "Saqlandi." };
}
