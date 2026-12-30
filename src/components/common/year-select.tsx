"use client";

import { CalendarDays } from "lucide-react";

import { useRouter } from "@/i18n/navigation";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

/**
 * The dropdown half of YearSwitch. A client component because a select cannot
 * be a link; it does nothing but navigate to the address the server built.
 * `replace`, not `push`, for the reason ScopeSelect gives.
 */
export function YearSelect({
  value,
  options,
  label,
  className,
}: {
  value: string;
  options: { value: string; label: string; href: string }[];
  label: string;
  className?: string;
}) {
  const router = useRouter();

  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const target = options.find((o) => o.value === next);
        if (target) router.replace(target.href, { scroll: false });
      }}
    >
      <SelectTrigger
        aria-label={label}
        className={cn(
          "border-outline bg-card h-11 min-w-[9rem] gap-2 rounded-full px-4 text-sm font-semibold tabular-nums",
          className,
        )}
      >
        <CalendarDays
          aria-hidden="true"
          className="text-accent-foreground size-4 shrink-0"
        />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value} className="tabular-nums">
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
