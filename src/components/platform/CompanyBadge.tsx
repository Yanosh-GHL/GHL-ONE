"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

/*
  A company's identity mark wherever the app names a company: the top bar, the company switcher,
  the Platform cards and the company page.

  With a logo, the WHOLE logo is shown at the slot's height and its own width (object-contain), on a
  small white chip. The slots used to be squares with object-cover, which cut a wide logo down to a
  slice of its middle. The white chip is deliberate: most company logos are drawn for a light
  background (dark lettering), and the app also runs in dark mode, where dark lettering would vanish.
  Without a logo, or when the logo address does not load (a website URL typed into the field, a
  deleted file), it falls back to the initials on the accent colour, as before.
*/

const SIZES = {
  sm: { h: "h-6", maxW: "max-w-[84px]", pad: "px-1 py-0.5", initials: "w-6 text-[10px] rounded-[7px]" },
  md: { h: "h-7", maxW: "max-w-[96px]", pad: "px-1 py-0.5", initials: "w-7 text-[10px] rounded-[7px]" },
  lg: { h: "h-9", maxW: "max-w-[120px]", pad: "px-1.5 py-1", initials: "w-9 text-xs rounded-[9px]" },
  xl: { h: "h-12", maxW: "max-w-[168px]", pad: "px-2 py-1", initials: "w-12 text-sm rounded-[12px]" },
} as const;

export function CompanyBadge({
  name,
  logoUrl,
  accent,
  size = "sm",
  ring,
  className,
}: {
  name: string | null | undefined;
  logoUrl?: string | null;
  accent?: string | null;
  size?: keyof typeof SIZES;
  /** Orange ring: the viewer is in this company as platform staff, not as a member. */
  ring?: boolean;
  className?: string;
}) {
  const s = SIZES[size];
  const [failed, setFailed] = React.useState<string | null>(null);
  if (logoUrl && failed !== logoUrl) {
    return (
      <span
        className={cn("shrink-0 inline-flex items-center justify-center bg-white border border-[var(--line)] rounded-[7px] overflow-hidden", s.h, s.maxW, s.pad, ring && "ring-2 ring-[var(--orange)]", className)}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logoUrl} alt={name ? `${name} logo` : ""} className="h-full w-auto max-w-full object-contain" onError={() => setFailed(logoUrl)} />
      </span>
    );
  }
  return (
    <span
      className={cn("shrink-0 inline-flex items-center justify-center font-bold text-white overflow-hidden", s.h, s.initials, ring && "ring-2 ring-[var(--orange)]", className)}
      style={{ background: accent || "linear-gradient(135deg, var(--brand), #0f172a)" }}
      aria-hidden
    >
      {(name || "?").slice(0, 2).toUpperCase()}
    </span>
  );
}
