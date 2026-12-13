"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { Save } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Field, FormError, FormNotice, TextInput } from "@/components/admin/field";
import { ImagePicker } from "@/components/admin/image-picker";
import { useFormFields } from "@/components/admin/use-form-fields";
import type { BannerSlot } from "@/lib/data/banner-admin";
import { saveBannerAction, type BannerFormState } from "./actions";

/*
  One locale, one form — the same shape as Rahbariyat. Replacing the Russian
  greeting must never risk the Uzbek one, and each save is its own audit
  entry.
*/
function SaveButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      <Save />
      {pending ? "Saqlanmoqda…" : "Saqlash"}
    </Button>
  );
}

export function BannerForm({
  slot,
  title,
  emptyNote,
}: {
  slot: BannerSlot;
  title: string;
  /** What the public site shows for this locale while it has no image. */
  emptyNote: string;
}) {
  const [state, formAction] = useActionState<BannerFormState, FormData>(
    saveBannerAction,
    {},
  );

  const { bind, set, fields } = useFormFields({
    image: slot.image,
    alt: slot.alt,
    href: slot.href,
  });

  const id = (field: string) => `${slot.locale}-${field}`;

  return (
    <form
      action={formAction}
      className="border-hairline space-y-4 rounded-lg border p-4"
    >
      <input type="hidden" name="locale" value={slot.locale} />

      <div>
        <h2 className="font-heading text-base font-semibold">{title}</h2>
        {slot.image && slot.width && slot.height ? (
          <p className="text-muted-foreground text-xs">
            {slot.width} × {slot.height} px
          </p>
        ) : (
          <p className="text-muted-foreground text-xs text-pretty">{emptyNote}</p>
        )}
      </div>

      <FormError>{state.error}</FormError>
      <FormNotice>{state.ok}</FormNotice>

      <div>
        <p className="mb-2 block text-sm font-medium">Rasm</p>
        <ImagePicker
          initialValue={fields.image}
          onPick={(next) => set("image", next)}
        />
        <input type="hidden" name="image" value={fields.image} />
      </div>

      <Field
        label="Rasmdagi matn"
        htmlFor={id("alt")}
        hint="Rasmda yozilgan soʻzlarni aynan koʻchiring. Ekranni oʻqiydigan dastur koʻzi ojiz foydalanuvchiga shuni oʻqib beradi."
        // Required only with an image — the action enforces the same rule.
        required={Boolean(fields.image)}
      >
        <TextInput {...bind("alt")} id={id("alt")} maxLength={300} />
      </Field>

      <Field
        label="Havola"
        htmlFor={id("href")}
        hint="Ixtiyoriy. Bosilganda ochiladigan sahifa, masalan /imtiyozlar. Tabrik uchun boʻsh qoldiring."
      >
        <TextInput
          {...bind("href")}
          id={id("href")}
          maxLength={300}
          placeholder="/imtiyozlar"
        />
      </Field>

      <SaveButton />
    </form>
  );
}
