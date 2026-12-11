import type { Metadata } from "next";
import { ExternalLink } from "lucide-react";

import { Button } from "@/components/ui/button";
import { requireUser } from "@/lib/auth/guard";
import { listBannerSlots } from "@/lib/data/banner-admin";
import { BannerForm } from "./banner-form";

export const metadata: Metadata = { title: "Banner" };
export const dynamic = "force-dynamic";

const TITLES: Record<string, string> = {
  uz: "Oʻzbekcha sahifa (/uz)",
  ru: "Ruscha sahifa (/ru)",
  en: "Inglizcha sahifa (/en)",
};

/*
  Bosh sahifa banneri — the strip under the menu on the homepage, one image
  per language. See lib/data/banner.ts for how an empty language falls back
  to the Uzbek banner.
*/
export default async function BannerPage() {
  await requireUser();

  const slots = listBannerSlots();
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-heading text-2xl font-semibold">Bosh sahifa banneri</h1>
        <p className="text-muted-foreground mt-1 text-sm text-pretty">
          Menyu ostidagi keng rasm, faqat bosh sahifada koʻrinadi. Har bir til
          uchun alohida rasm yuklash mumkin. Rasm butunligicha, kesilmasdan
          koʻrsatiladi — eni balandligidan taxminan yetti barobar katta boʻlgani
          maʼqul (masalan 2000 × 276). JPEG, PNG yoki WebP, 5 MB gacha.
        </p>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        {slots.map((slot) => (
          <BannerForm
            key={slot.locale}
            slot={slot}
            title={TITLES[slot.locale] ?? slot.locale}
            emptyNote={
              slot.locale === "uz"
                ? "Rasm yoʻq — bosh sahifada banner koʻrsatilmaydi."
                : "Rasm yoʻq — bu tilda oʻzbekcha banner koʻrsatiladi."
            }
          />
        ))}
      </div>

      <Button asChild variant="outline" size="sm">
        <a href={`${base}/uz`} target="_blank" rel="noreferrer">
          <ExternalLink />
          Saytda koʻrish
        </a>
      </Button>
    </div>
  );
}
