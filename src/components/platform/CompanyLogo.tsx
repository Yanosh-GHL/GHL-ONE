"use client";

import * as React from "react";
import { Building2, ImageUp, Trash2 } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Button, useToast } from "@/components/ui";
import { publicUrl, uploadFile } from "@/components/files/storage";

/* Company logos live in the public `branding` bucket, one folder per company (0083). Only PNG, JPEG
   and WebP up to 2 MB — the bucket enforces the same, this just says so before the upload starts.
   SVG is refused on purpose: it can carry script. */
export const LOGO_BUCKET = "branding";
export const LOGO_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

/** Why this file cannot be a logo, or null when it can. Decodes the image, so a renamed file is caught. */
export async function logoProblem(f: File): Promise<string | null> {
  if (!LOGO_TYPES[f.type]) return "Use a PNG, JPG or WebP image.";
  if (f.size > LOGO_MAX_BYTES) return `The image is ${(f.size / 1024 / 1024).toFixed(1)} MB — the limit is 2 MB.`;
  try {
    const bmp = await createImageBitmap(f);
    const ok = bmp.width >= 16 && bmp.height >= 16;
    bmp.close();
    if (!ok) return "The image is too small — use at least 64 × 64 pixels.";
  } catch {
    return "That file could not be read as an image.";
  }
  return null;
}

/** Upload a validated file into the company's folder and return its public URL. */
export async function uploadCompanyLogo(orgId: string, f: File): Promise<{ url: string | null; error: string | null }> {
  const supabase = createClient();
  const path = `${orgId}/logo-${Date.now()}.${LOGO_TYPES[f.type]}`;
  const up = await uploadFile(supabase, { bucket: LOGO_BUCKET, path, file: f });
  if (up.error) {
    const m = up.error.toLowerCase();
    return { url: null, error: m.includes("row-level") || m.includes("unauthorized") || m.includes("403") ? "You don't have permission to change this company's logo." : up.error };
  }
  return { url: publicUrl(supabase, LOGO_BUCKET, path), error: null };
}

/**
 * Logo picker with preview, replace and remove.
 * - With `orgId` the file is uploaded straight away and `onChange` receives its URL; the company row
 *   only changes when the surrounding form is saved, so nothing is applied without confirmation.
 * - Without `orgId` (a company that does not exist yet) the file is held in memory and handed to
 *   `onFile`; the caller uploads it once the company has been created.
 */
export function CompanyLogoField({
  orgId,
  value,
  onChange,
  onFile,
  name,
  accent,
  disabled,
}: {
  orgId?: string;
  value: string;
  onChange: (url: string) => void;
  onFile?: (f: File | null) => void;
  name?: string;
  accent?: string;
  disabled?: boolean;
}) {
  const toast = useToast();
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [busy, setBusy] = React.useState(false);
  const [localPreview, setLocalPreview] = React.useState<string | null>(null);
  const [broken, setBroken] = React.useState(false);

  React.useEffect(() => () => { if (localPreview) URL.revokeObjectURL(localPreview); }, [localPreview]);

  const shown = localPreview || value || "";

  async function pick(f: File) {
    const problem = await logoProblem(f);
    if (problem) { toast.push(problem, "danger"); return; }
    setBroken(false);
    if (!orgId) {
      setLocalPreview(URL.createObjectURL(f));
      onFile?.(f);
      return;
    }
    setBusy(true);
    try {
      const { url, error } = await uploadCompanyLogo(orgId, f);
      if (error || !url) { toast.push(error || "Upload failed", "danger"); return; }
      onChange(url);
      toast.push("Logo uploaded — save to apply it", "success");
    } catch (err) {
      toast.push(err instanceof Error ? err.message : "Upload failed", "danger");
    } finally {
      setBusy(false);
    }
  }

  function remove() {
    setLocalPreview(null);
    setBroken(false);
    onFile?.(null);
    onChange("");
  }

  return (
    <div className="flex items-center gap-[var(--s3)] min-w-0">
      <div
        className="w-16 h-16 shrink-0 rounded-[var(--radius)] border overflow-hidden flex items-center justify-center text-white font-semibold"
        style={{ background: shown && !broken ? "var(--bg-sunken)" : accent || "var(--brand)" }}
      >
        {shown && !broken ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={shown} alt={name ? `${name} logo` : "Company logo"} className="w-full h-full object-contain" onError={() => setBroken(true)} />
        ) : name ? (
          <span className="text-lg">{name.trim().slice(0, 2).toUpperCase()}</span>
        ) : (
          <Building2 size={22} />
        )}
      </div>
      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" disabled={disabled} loading={busy} onClick={() => inputRef.current?.click()}>
            <ImageUp size={14} /> {shown ? "Replace logo" : "Upload logo"}
          </Button>
          {shown && (
            <Button type="button" size="sm" variant="ghost" disabled={disabled || busy} onClick={remove}>
              <Trash2 size={14} /> Remove
            </Button>
          )}
        </div>
        <div className="text-[11px] text-muted">
          {broken ? <span className="text-danger">The current logo address does not point to an image — upload one to replace it.</span> : "PNG, JPG or WebP · up to 2 MB · square works best"}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); e.target.value = ""; }}
        />
      </div>
    </div>
  );
}
