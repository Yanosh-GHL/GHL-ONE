"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { Loader2 } from "lucide-react";

/**
 * A light, full-screen "Switching company… / Switching account…" layer.
 *
 * - Shown the moment a switch starts; it covers the page, so nothing else can be clicked while a
 *   switch is in flight (no double switches, no clicks on the company that is leaving).
 * - An account switch ends in a full page load, so the layer simply goes with the old page.
 *   A company switch refreshes in place, and the caller hides it when the refresh has finished.
 * - On failure the caller hides it and shows the error. As a last resort the layer hides itself
 *   after SAFETY_MS, so it can never be left spinning forever.
 *
 * One module-level store, so the selector, the avatar menu and the sign-in page share one layer.
 */
type State = { message: string; at: number } | null;
const SAFETY_MS = 25_000;
let state: State = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function showSwitching(message: string) {
  state = { message, at: Date.now() };
  emit();
}
export function hideSwitching() {
  if (!state) return;
  state = null;
  emit();
}
export function isSwitching() {
  return state !== null;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function SwitchingOverlay({ onTimeout }: { onTimeout?: () => void }) {
  const s = React.useSyncExternalStore(subscribe, () => state, () => null);
  React.useEffect(() => {
    if (!s) return;
    const t = setTimeout(() => {
      if (state && state.at === s.at) { hideSwitching(); onTimeout?.(); }
    }, SAFETY_MS);
    return () => clearTimeout(t);
  }, [s, onTimeout]);
  if (!s || typeof document === "undefined") return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center anim-fade-in"
      style={{ background: "color-mix(in oklab, var(--bg) 55%, transparent)", backdropFilter: "blur(2px)" }}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="card anim-pop flex items-center gap-2.5 px-4 py-3" style={{ boxShadow: "var(--shadow-lg)" }}>
        <Loader2 size={18} className="animate-spin text-[var(--brand-2)]" />
        <span className="text-sm font-medium">{s.message}</span>
      </div>
    </div>,
    document.body
  );
}
