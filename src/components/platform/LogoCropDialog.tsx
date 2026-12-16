"use client";

import * as React from "react";
import { Check, Maximize, Minus, Plus, RotateCcw, Scissors } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { cn } from "@/lib/utils";
import { CompanyBadge } from "./CompanyBadge";

/*
  Crop a company logo before it is saved.

  Why this exists: a logo is shown in small fixed frames (CompanyBadge — 64×24 in the top bar up to
  124×48 on the company page). Logo files usually arrive with wide white margins: the Tranzlife file
  is 1080×1080 with the mark in roughly the middle half, so in the top bar the logo itself was about
  10 px tall. Trimming that margin is the single biggest improvement, so it happens automatically
  when the dialog opens; zoom, drag and the frame shape are there to adjust it.

  The model is the familiar one: a fixed frame of the chosen shape, the image moved (drag / arrow
  keys) and scaled (slider / wheel / + −) underneath it. Whatever is inside the frame is the logo.
  Zoom 100 % = the whole image fits the frame; below that leaves transparent space around it.

  Output: drawn on a canvas at the source's own resolution (never upscaled), capped at OUTPUT_MAX on
  the long side, PNG when the source was PNG (keeps transparency) and WebP otherwise. Nothing is
  uploaded here — the caller gets a File and decides.
*/

const OUTPUT_MAX = 800;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 8;
const STAGE_H = 260;
const STAGE_MARGIN = 28;

type Shape = "fit" | "wide" | "square";
const SHAPES: { key: Shape; label: string; hint: string }[] = [
  { key: "fit", label: "Fit to logo", hint: "The frame takes the logo's own shape." },
  { key: "wide", label: "Wide", hint: "8 : 3 — fills the app's logo frames." },
  { key: "square", label: "Square", hint: "1 : 1 — for a mark or icon." },
];

type Box = { x: number; y: number; w: number; h: number };

/** The rectangle of the image that holds the logo: everything not (near-)white and not transparent. */
function contentBox(img: HTMLImageElement): Box {
  const full = { x: 0, y: 0, w: img.naturalWidth, h: img.naturalHeight };
  const scale = Math.min(1, 400 / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return full;
  ctx.drawImage(img, 0, 0, w, h);
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return full; // a cross-origin image taints the canvas; keep the whole image
  }
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = data[i + 3];
      if (a < 24) continue;
      if (data[i] > 238 && data[i + 1] > 238 && data[i + 2] > 238) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return full;
  const pad = Math.round(Math.max(maxX - minX, maxY - minY) * 0.04) + 1;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad);
  maxY = Math.min(h - 1, maxY + pad);
  return { x: minX / scale, y: minY / scale, w: (maxX - minX + 1) / scale, h: (maxY - minY + 1) / scale };
}

function aspectFor(shape: Shape, content: Box) {
  if (shape === "wide") return 8 / 3;
  if (shape === "square") return 1;
  return Math.min(6, Math.max(0.5, content.w / Math.max(1, content.h)));
}

/** The frame's size on screen for a given stage width. */
function frameSize(stageW: number, aspect: number) {
  const maxW = Math.max(80, stageW - STAGE_MARGIN * 2);
  const maxH = STAGE_H - STAGE_MARGIN * 2;
  const w = Math.min(maxW, maxH * aspect);
  return { w, h: w / aspect };
}

type View = { zoom: number; cx: number; cy: number };

/** Zoom and centre that put the content box snugly inside the frame. */
function fitView(img: HTMLImageElement, frame: { w: number; h: number }, box: Box): View {
  const base = Math.min(frame.w / img.naturalWidth, frame.h / img.naturalHeight);
  const s = Math.min(frame.w / box.w, frame.h / box.h);
  return { zoom: clamp(s / base, ZOOM_MIN, ZOOM_MAX), cx: box.x + box.w / 2, cy: box.y + box.h / 2 };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Render the framed region to a canvas at source resolution. */
function renderCrop(img: HTMLImageElement, frame: { w: number; h: number }, view: View): HTMLCanvasElement {
  const base = Math.min(frame.w / img.naturalWidth, frame.h / img.naturalHeight);
  const s = base * view.zoom;
  const srcW = frame.w / s;
  const srcH = frame.h / s;
  const k = Math.min(1, OUTPUT_MAX / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * k));
  const outH = Math.max(1, Math.round(srcH * k));
  const c = document.createElement("canvas");
  c.width = outW;
  c.height = outH;
  const ctx = c.getContext("2d");
  if (!ctx) return c;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  const ratio = outW / srcW; // output pixels per source pixel
  const left = view.cx - srcW / 2;
  const top = view.cy - srcH / 2;
  ctx.drawImage(img, -left * ratio, -top * ratio, img.naturalWidth * ratio, img.naturalHeight * ratio);
  return c;
}

function toBlob(c: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob | null>((resolve) => c.toBlob(resolve, type, quality));
}

export function LogoCropDialog({
  file,
  name,
  accent,
  onCancel,
  onDone,
}: {
  /** The image to crop; null keeps the dialog closed. */
  file: File | null;
  name?: string;
  accent?: string;
  onCancel: () => void;
  onDone: (cropped: File) => void;
}) {
  const [img, setImg] = React.useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [content, setContent] = React.useState<Box | null>(null);
  const [shape, setShape] = React.useState<Shape>("fit");
  const [view, setView] = React.useState<View>({ zoom: 1, cx: 0, cy: 0 });
  const [stageW, setStageW] = React.useState(520);
  const [preview, setPreview] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const drag = React.useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);

  /* Load the file; trim and fit once it has decoded. */
  React.useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    const el = new Image();
    let alive = true;
    el.onload = () => {
      if (!alive) return;
      const box = contentBox(el);
      setImg(el);
      setContent(box);
      setShape("fit");
      setLoadError(null);
    };
    el.onerror = () => alive && setLoadError("That file could not be read as an image.");
    el.src = url;
    return () => {
      alive = false;
      URL.revokeObjectURL(url);
      setImg(null);
      setContent(null);
      setPreview(null);
    };
  }, [file]);

  /* The stage's width follows the dialog (narrower on a phone). */
  const stageCallback = React.useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    if (!node) return;
    setStageW(node.clientWidth);
    const ro = new ResizeObserver(() => setStageW(node.clientWidth));
    ro.observe(node);
    return () => ro.disconnect();
  }, []);

  const aspect = content ? aspectFor(shape, content) : 8 / 3;
  const frame = frameSize(stageW, aspect);
  const base = img ? Math.min(frame.w / img.naturalWidth, frame.h / img.naturalHeight) : 1;
  const s = base * view.zoom;

  /* Re-fit whenever the image, the shape or the stage width changes. */
  const fitKey = img && content ? `${img.src}|${shape}|${Math.round(stageW)}` : "";
  const [fittedFor, setFittedFor] = React.useState("");
  if (fitKey && fitKey !== fittedFor) {
    setFittedFor(fitKey);
    setView(fitView(img!, frame, content!));
  }

  /* Live preview: the real crop, debounced, fed into the real badges. */
  React.useEffect(() => {
    if (!img) return;
    const t = setTimeout(() => {
      const c = renderCrop(img, frame, view);
      setPreview(c.toDataURL("image/png"));
    }, 90);
    return () => clearTimeout(t);
  }, [img, frame.w, frame.h, view]); // eslint-disable-line react-hooks/exhaustive-deps

  function moveBy(dx: number, dy: number) {
    if (!img) return;
    setView((v) => ({ ...v, cx: clamp(v.cx - dx / s, 0, img.naturalWidth), cy: clamp(v.cy - dy / s, 0, img.naturalHeight) }));
  }
  function zoomTo(z: number) {
    setView((v) => ({ ...v, zoom: clamp(z, ZOOM_MIN, ZOOM_MAX) }));
  }

  function onPointerDown(e: React.PointerEvent) {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy };
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || !img) return;
    setView((v) => ({
      ...v,
      cx: clamp(d.cx - (e.clientX - d.x) / s, 0, img.naturalWidth),
      cy: clamp(d.cy - (e.clientY - d.y) / s, 0, img.naturalHeight),
    }));
  }
  function onPointerUp() {
    drag.current = null;
  }
  function onWheel(e: React.WheelEvent) {
    zoomTo(view.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08));
  }
  function onKey(e: React.KeyboardEvent) {
    const step = e.shiftKey ? 20 : 4;
    if (e.key === "ArrowLeft") moveBy(step, 0);
    else if (e.key === "ArrowRight") moveBy(-step, 0);
    else if (e.key === "ArrowUp") moveBy(0, step);
    else if (e.key === "ArrowDown") moveBy(0, -step);
    else if (e.key === "+" || e.key === "=") zoomTo(view.zoom * 1.1);
    else if (e.key === "-") zoomTo(view.zoom / 1.1);
    else return;
    e.preventDefault();
  }

  async function apply() {
    if (!img || !file) return;
    setSaving(true);
    try {
      const c = renderCrop(img, frame, view);
      const wantPng = file.type === "image/png";
      let blob = await toBlob(c, wantPng ? "image/png" : "image/webp", 0.92);
      let type = wantPng ? "image/png" : "image/webp";
      // Older browsers cannot encode WebP and hand back PNG (or nothing).
      if (!blob || (blob.type && blob.type !== type)) {
        blob = await toBlob(c, "image/png");
        type = "image/png";
      }
      if (!blob) {
        setLoadError("The cropped logo could not be produced in this browser.");
        return;
      }
      onDone(new File([blob], `logo.${type === "image/png" ? "png" : "webp"}`, { type }));
    } finally {
      setSaving(false);
    }
  }

  const imgLeft = stageW / 2 - view.cx * s;
  const imgTop = STAGE_H / 2 - view.cy * s;

  return (
    <Modal
      open={!!file}
      onClose={onCancel}
      width={640}
      title="Adjust logo"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} disabled={!img} onClick={apply}>
            <Check size={15} /> Use this logo
          </Button>
        </div>
      }
    >
      <div className="space-y-[var(--s3)]">
        {loadError && <div className="rounded-[var(--radius-sm)] tone-danger px-3 py-2 text-[12px]">{loadError}</div>}

        {/* Frame shape */}
        <div className="flex flex-wrap items-center gap-1.5">
          {SHAPES.map((sh) => (
            <button
              key={sh.key}
              type="button"
              title={sh.hint}
              onClick={() => setShape(sh.key)}
              className={cn("pill pill-lg", shape === sh.key ? "tone-brand font-semibold" : "tone-neutral")}
            >
              {sh.label}
            </button>
          ))}
          <span className="text-[11px] text-muted ml-1">{SHAPES.find((x) => x.key === shape)?.hint}</span>
        </div>

        {/* Stage: the image under a fixed frame; outside the frame is dimmed. */}
        <div
          ref={stageCallback}
          className="relative w-full overflow-hidden rounded-[var(--radius)] border select-none touch-none cursor-grab active:cursor-grabbing focus-visible:outline-2"
          style={{
            height: STAGE_H,
            backgroundColor: "#ffffff",
            backgroundImage: "linear-gradient(45deg,#eef0f3 25%,transparent 25%),linear-gradient(-45deg,#eef0f3 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#eef0f3 75%),linear-gradient(-45deg,transparent 75%,#eef0f3 75%)",
            backgroundSize: "16px 16px",
            backgroundPosition: "0 0,0 8px,8px -8px,-8px 0",
          }}
          tabIndex={0}
          role="application"
          aria-label="Logo crop area. Drag or use the arrow keys to move, plus and minus to zoom."
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onWheel={onWheel}
          onKeyDown={onKey}
        >
          {img && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={img.src}
              alt=""
              draggable={false}
              className="absolute max-w-none pointer-events-none"
              style={{ left: imgLeft, top: imgTop, width: img.naturalWidth * s, height: img.naturalHeight * s }}
            />
          )}
          <div
            className="absolute pointer-events-none border-2 border-white rounded-[6px]"
            style={{
              left: (stageW - frame.w) / 2,
              top: (STAGE_H - frame.h) / 2,
              width: frame.w,
              height: frame.h,
              boxShadow: "0 0 0 9999px rgba(15,23,42,0.45), 0 0 0 1px rgba(15,23,42,0.6) inset",
            }}
          />
          {!img && !loadError && <div className="absolute inset-0 flex items-center justify-center text-sm text-muted">Loading…</div>}
        </div>

        {/* Zoom + quick actions */}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" icon aria-label="Zoom out" onClick={() => zoomTo(view.zoom / 1.15)} disabled={!img}>
            <Minus size={14} />
          </Button>
          <input
            type="range"
            min={Math.log(ZOOM_MIN)}
            max={Math.log(ZOOM_MAX)}
            step={0.01}
            value={Math.log(view.zoom)}
            onChange={(e) => zoomTo(Math.exp(Number(e.target.value)))}
            disabled={!img}
            className="flex-1 min-w-[120px] accent-[var(--brand)]"
            aria-label="Zoom"
          />
          <Button size="sm" variant="ghost" icon aria-label="Zoom in" onClick={() => zoomTo(view.zoom * 1.15)} disabled={!img}>
            <Plus size={14} />
          </Button>
          <span className="text-[11px] text-muted num w-11 text-right">{Math.round(view.zoom * 100)}%</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="xs" variant="secondary" disabled={!img} onClick={() => img && content && setView(fitView(img, frame, content))}>
            <Scissors size={13} /> Trim white space
          </Button>
          <Button size="xs" variant="ghost" disabled={!img} onClick={() => img && setView({ zoom: 1, cx: img.naturalWidth / 2, cy: img.naturalHeight / 2 })}>
            <Maximize size={13} /> Whole image
          </Button>
          <Button size="xs" variant="ghost" disabled={!img} onClick={() => { setShape("fit"); if (img && content) setView(fitView(img, frameSize(stageW, aspectFor("fit", content)), content)); }}>
            <RotateCcw size={13} /> Reset
          </Button>
        </div>

        {/* How it will look — the real component, at every size it is used. */}
        <div>
          <div className="eyebrow mb-1.5">How it will appear</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-[var(--s2)]">
            <PreviewPanel dark={false} name={name} accent={accent} src={preview} />
            <PreviewPanel dark name={name} accent={accent} src={preview} />
          </div>
        </div>
      </div>
    </Modal>
  );
}

function PreviewPanel({ dark, name, accent, src }: { dark: boolean; name?: string; accent?: string; src: string | null }) {
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const muted = dark ? "#94a3b8" : "#64748b";
  return (
    <div className="rounded-[var(--radius-sm)] border p-2.5 space-y-2 min-w-0" style={{ background: dark ? "#0f172a" : "#f8fafc", color: fg }}>
      <div className="text-[10px] uppercase tracking-wide" style={{ color: muted }}>
        {dark ? "Dark mode" : "Light mode"}
      </div>
      <Sample label="Top bar" muted={muted}>
        <CompanyBadge name={name} logoUrl={src} accent={accent} size="sm" />
        <span className="text-[12px] font-medium truncate">{name || "Company name"}</span>
      </Sample>
      <Sample label="Company switcher" muted={muted}>
        <CompanyBadge name={name} logoUrl={src} accent={accent} size="md" />
        <span className="text-[12px] truncate">{name || "Company name"}</span>
      </Sample>
      <Sample label="Company card · page" muted={muted}>
        <CompanyBadge name={name} logoUrl={src} accent={accent} size="lg" />
        <CompanyBadge name={name} logoUrl={src} accent={accent} size="xl" />
      </Sample>
    </div>
  );
}

function Sample({ label, muted, children }: { label: string; muted: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] mb-0.5" style={{ color: muted }}>
        {label}
      </div>
      <div className="flex items-center gap-2 min-w-0">{children}</div>
    </div>
  );
}
