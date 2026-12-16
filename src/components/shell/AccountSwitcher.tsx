"use client";

import * as React from "react";
import { Loader2, LogOut, UserPlus, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { Avatar, Button, Modal } from "@/components/ui";
import { cn } from "@/lib/utils";
import { SwitchingOverlay, hideSwitching, isSwitching, showSwitching } from "@/components/shell/SwitchingOverlay";

/**
 * Switch account / Add account (server side: src/app/api/accounts/route.ts, src/lib/accountVault.ts).
 * Every account is its own sign-in; switching reloads the whole app so nothing from the previous
 * account (data, permissions, company, realtime channels) survives the switch.
 */

export type SavedOrg = { id: string; name: string; code: string | null; accent: string | null; logo?: string | null };
export type SavedAccount = { id: string; email: string; name: string; org: string | null; saved: number; orgs: SavedOrg[] };
export type AccountsState = { enabled: boolean; saved: SavedAccount[]; max: number };

const SWITCHED_KEY = "ghl.account.switched";
/** Fired in this tab when the saved list changes without a reload (an account removed). */
const ACCOUNTS_CHANGED = "ghl:accounts-changed";
/** A message to show after the reload that a switch causes (e.g. access to the chosen company was removed). */
export const SWITCH_NOTE_KEY = "ghl.account.note";

type PostResult = { ok: boolean; error?: string; redirect?: string; warning?: string | null; duplicate?: boolean };
async function post(body: Record<string, unknown>): Promise<PostResult> {
  try {
    const res = await fetch("/api/accounts", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => ({}))) as Omit<PostResult, "ok"> & { ok?: boolean };
    return { ok: !!j.ok, error: j.error || (res.ok ? undefined : `Request failed (${res.status})`), redirect: j.redirect, warning: j.warning, duplicate: !!j.duplicate };
  } catch {
    return { ok: false, error: "Could not reach the server. Check your connection." };
  }
}

/** Tell the other tabs of this browser that the account changed, then leave this page. */
function goAfterChange(redirect: string | undefined) {
  try { window.localStorage.setItem(SWITCHED_KEY, String(Date.now())); } catch { /* private mode */ }
  window.location.assign(redirect || "/");
}

export function useSavedAccounts(load = true) {
  const [state, setState] = React.useState<AccountsState | null>(null);
  const [round, setRound] = React.useState(0);
  React.useEffect(() => {
    if (!load) return;
    let alive = true;
    fetch("/api/accounts", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: (AccountsState & { saved: SavedAccount[] }) | null) => { if (alive && j) setState({ enabled: !!j.enabled, saved: j.saved || [], max: j.max || 3 }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [load, round]);
  React.useEffect(() => {
    if (!load) return;
    const on = () => setRound((r) => r + 1);
    window.addEventListener(ACCOUNTS_CHANGED, on);
    return () => window.removeEventListener(ACCOUNTS_CHANGED, on);
  }, [load]);
  return { state, reload: () => setRound((r) => r + 1) };
}

/** Switch to a saved account — and, optionally, straight into one of its companies. */
export async function switchToAccount(id: string, org?: string): Promise<string | null> {
  if (isSwitching()) return null;   // one switch at a time
  showSwitching("Switching account…");
  // The open page must not refresh the outgoing session while the server swaps it.
  try { await createClient().auth.stopAutoRefresh(); } catch { /* ignore */ }
  const r = await post({ action: "switch", id, org });
  if (!r.ok) {
    try { await createClient().auth.startAutoRefresh(); } catch { /* ignore */ }
    hideSwitching();
    return r.error || "Could not switch account.";
  }
  if (r.warning) { try { window.sessionStorage.setItem(SWITCH_NOTE_KEY, r.warning); } catch { /* private mode */ } }
  goAfterChange(r.redirect);
  return null;
}

/** Save the active account and go to the sign-in page for another one. Returns an error, or navigates. */
export async function addAccount(): Promise<string | null> {
  if (isSwitching()) return null;
  showSwitching("Opening sign-in…");
  try { await createClient().auth.stopAutoRefresh(); } catch { /* ignore */ }
  const r = await post({ action: "add" });
  if (!r.ok) {
    try { await createClient().auth.startAutoRefresh(); } catch { /* ignore */ }
    hideSwitching();
    return r.error || "Could not add an account.";
  }
  goAfterChange(r.redirect);
  return null;
}

export async function removeSavedAccount(id: string): Promise<string | null> {
  const r = await post({ action: "remove", id });
  // The company selector and the avatar menu both list saved accounts: let them re-read.
  if (r.ok) window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
  return r.ok ? null : r.error || "Could not remove the account.";
}

export const DUPLICATE_ACCOUNT_MESSAGE = "This account has already been added.";

/**
 * Two jobs, both once per full page load:
 *  - Another tab switched account: this tab is showing the previous one, so reload it.
 *  - Duplicate sign-in: this account is signed in AND already saved on this browser (signed in again
 *    by password, a reset link or a confirmation link instead of picking it from the list). The
 *    server keeps the session that was saved first and ends the new one, so the same account never
 *    holds two sessions here. Mounted outside the avatar menu, so it runs on every page.
 */
export function AccountSwitchWatcher() {
  React.useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (e.key === SWITCHED_KEY) window.location.reload(); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  React.useEffect(() => {
    let alive = true;
    void (async () => {
      const j = (await fetch("/api/accounts?check=1", { credentials: "include" })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)) as { duplicate?: boolean } | null;
      if (!alive || !j?.duplicate || isSwitching()) return;
      showSwitching("Switching account…");
      // The page must not refresh the session that is about to be ended.
      try { await createClient().auth.stopAutoRefresh(); } catch { /* ignore */ }
      const r = await post({ action: "reconcile" });
      if (r.ok && r.duplicate) {
        try { window.sessionStorage.setItem(SWITCH_NOTE_KEY, `${DUPLICATE_ACCOUNT_MESSAGE} You are using the sign-in that was already saved on this browser.`); } catch { /* private mode */ }
        goAfterChange(r.redirect);
        return;
      }
      try { await createClient().auth.startAutoRefresh(); } catch { /* ignore */ }
      hideSwitching();
    })();
    return () => { alive = false; };
  }, []);
  return null;
}

/*
  Remove-account confirmation. The avatar menu closes on any click inside it and is unmounted when
  closed, so a dialog owned by the menu would vanish the moment it opened. The request goes through
  this tiny store and the dialog is mounted beside the menu, outside it (AppShell).
*/
let pendingRemove: SavedAccount | null = null;
const removeListeners = new Set<() => void>();
function setPendingRemove(a: SavedAccount | null) {
  pendingRemove = a;
  removeListeners.forEach((l) => l());
}
function subscribeRemove(l: () => void) {
  removeListeners.add(l);
  return () => { removeListeners.delete(l); };
}

/** "Are you sure you want to remove this account?" — Cancel / Remove account. */
export function RemoveAccountConfirm() {
  const account = React.useSyncExternalStore(subscribeRemove, () => pendingRemove, () => null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const close = React.useCallback(() => {
    if (busy) return;
    setError(null);
    setPendingRemove(null);
  }, [busy]);
  async function confirm() {
    if (!account) return;
    setBusy(true); setError(null);
    // Ends only THIS saved account's session; the account in use and every other saved account
    // are untouched (see the "remove" action in /api/accounts).
    const err = await removeSavedAccount(account.id);
    setBusy(false);
    if (err) { setError(err); return; }
    setPendingRemove(null);
  }
  return (
    <Modal
      open={!!account}
      onClose={close}
      width={420}
      title="Remove account"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button>
          <Button variant="danger" loading={busy} onClick={confirm}>Remove account</Button>
        </>
      }
    >
      {account && (
        <div className="space-y-3">
          <p className="text-sm">Are you sure you want to remove this account?</p>
          <div className="flex items-center gap-2 rounded-[var(--radius-sm)] border px-2.5 py-2">
            <Avatar name={account.name} size={28} />
            <span className="min-w-0">
              <span className="block text-sm font-medium truncate">{account.name}</span>
              <span className="block text-[11px] text-muted truncate">{account.email}{account.org ? ` · ${account.org}` : ""}</span>
            </span>
          </div>
          <p className="text-xs text-muted">
            It is signed out and forgotten on this browser only. The account you are using now, and any other saved accounts, stay signed in. You can add it again later with its password.
          </p>
          {error && <div role="alert" className="text-xs text-danger">{error}</div>}
        </div>
      )}
    </Modal>
  );
}

/** The accounts block inside the avatar menu. Renders nothing when switching is not configured. */
export function AccountMenuSection({ currentId }: { currentId: string }) {
  const { state, reload } = useSavedAccounts();
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  if (!state || !state.enabled) return null;
  const saved = state.saved.filter((a) => a.id !== currentId);

  async function doSwitch(id: string) {
    setBusy(id); setError(null);
    const err = await switchToAccount(id);
    if (err) { setError(err); setBusy(null); reload(); }
  }
  async function add() {
    setBusy("add"); setError(null);
    const err = await addAccount();
    if (err) { setError(err); setBusy(null); }
  }
  async function signOutAll() {
    setBusy("all"); setError(null);
    showSwitching("Signing out of all accounts…");
    const r = await post({ action: "signout_all" });
    if (!r.ok) { hideSwitching(); setError(r.error || "Could not sign out."); setBusy(null); return; }
    goAfterChange(r.redirect);
  }

  return (
    <div className="border-t mt-1 pt-1">
      <div className="px-2.5 pt-1 pb-0.5 text-[10px] uppercase tracking-wide text-muted">{saved.length > 0 ? "Switch account" : "Accounts"}</div>
      {saved.map((a) => (
        <div key={a.id} className="flex items-center gap-1 rounded-[var(--radius-sm)] hover:bg-[var(--neutral-bg)]">
          <button type="button" onClick={() => doSwitch(a.id)} disabled={!!busy} className="flex-1 min-w-0 flex items-center gap-2 text-left px-2.5 py-1.5" title={`Switch to ${a.email}`}>
            {busy === a.id ? <Loader2 size={14} className="animate-spin text-muted shrink-0" /> : <Avatar name={a.name} size={22} />}
            <span className="min-w-0">
              <span className="block text-sm truncate">{a.name}</span>
              <span className="block text-[10px] text-muted truncate">{a.email}{a.org ? ` · ${a.org}` : ""}</span>
            </span>
          </button>
          <button type="button" onClick={() => setPendingRemove(a)} disabled={!!busy} className="p-1.5 mr-1 text-muted hover:text-[var(--fg)] rounded" aria-label={`Remove ${a.email} from this browser`} title="Remove from this browser">
            <X size={12} />
          </button>
        </div>
      ))}
      {saved.length < state.max && (
        <button type="button" onClick={add} disabled={!!busy} className="w-full flex items-center gap-2 text-left px-2.5 h-8 rounded-[var(--radius-sm)] text-sm hover:bg-[var(--neutral-bg)]">
          <span className="text-muted">{busy === "add" ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}</span>
          Add another account
        </button>
      )}
      {saved.length > 0 && (
        <button type="button" onClick={signOutAll} disabled={!!busy} className={cn("w-full flex items-center gap-2 text-left px-2.5 h-8 rounded-[var(--radius-sm)] text-sm hover:bg-[var(--neutral-bg)] text-danger")}>
          <span className="text-muted">{busy === "all" ? <Loader2 size={14} className="animate-spin" /> : <LogOut size={14} />}</span>
          Sign out of all accounts
        </button>
      )}
      {error && <div role="alert" className="px-2.5 py-1 text-[11px] text-danger">{error}</div>}
    </div>
  );
}

/** On the sign-in page: "Continue as …" for accounts saved on this browser, and the add-account banner. */
export function SavedAccountsOnLogin({
  adding,
  accounts,
  highlight,
}: {
  adding: boolean;
  /** The sign-in page's own copy of the saved accounts (it needs them for the duplicate check). */
  accounts?: AccountsState | null;
  /** A saved account the person just tried to sign in to again: marked "Already added". */
  highlight?: string | null;
}) {
  const own = useSavedAccounts(accounts === undefined);
  const state = accounts === undefined ? own.state : accounts;
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const saved = state?.enabled ? state.saved : [];
  if (!adding && saved.length === 0) return null;

  async function go(id: string) {
    setBusy(id); setError(null);
    const err = await switchToAccount(id);
    if (err) { setError(err); setBusy(null); }
  }

  return (
    <div className="mb-[var(--s3)] space-y-2">
      <SwitchingOverlay onTimeout={() => { setBusy(null); setError("Switching is taking longer than expected. Check your connection and try again."); }} />
      {adding && (
        <div className="rounded-[var(--radius-sm)] tone-info px-2.5 py-2 text-xs">
          Sign in to the account you want to add. {saved[0] ? <>Your account <b>{saved[0].email}</b> stays signed in on this browser.</> : null}
          {saved[0] && (
            <button type="button" onClick={() => go(saved[0].id)} disabled={!!busy} className="ml-1 underline font-medium">Cancel</button>
          )}
        </div>
      )}
      {saved.length > 0 && (
        <div>
          <div className="text-[11px] text-muted mb-1">{adding ? "Or continue as" : "Continue as"}</div>
          <div className="space-y-1">
            {saved.map((a) => (
              <button key={a.id} type="button" onClick={() => go(a.id)} disabled={!!busy} className={cn("w-full flex items-center gap-2 text-left rounded-[var(--radius-sm)] border px-2.5 py-1.5 hover:bg-[var(--neutral-bg)]", highlight === a.id && "ring-2 ring-[var(--brand-2)]")}>
                {busy === a.id ? <Loader2 size={16} className="animate-spin text-muted" /> : <Avatar name={a.name} size={24} />}
                <span className="min-w-0 flex-1">
                  <span className="block text-sm truncate">{a.name}</span>
                  <span className="block text-[11px] text-muted truncate">{a.email}{a.org ? ` · ${a.org}` : ""}</span>
                </span>
                {highlight === a.id && <span className="pill tone-info shrink-0">Already added</span>}
              </button>
            ))}
          </div>
        </div>
      )}
      {error && <div role="alert" className="text-xs text-danger">{error}</div>}
    </div>
  );
}
