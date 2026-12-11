// Plain-language messages for a failed save. Supabase reports what went wrong in its own terms
// ("JWT expired", "TimeoutError: …", "new row violates row-level security policy"), which reads as
// a broken product rather than as something the person can act on.

export const NOT_SAVED_PERMISSION =
  "Nothing was saved — you don't have permission to change this record. Ask HR or an administrator.";

export function saveErrorMessage(raw: string | null | undefined): string {
  const m = (raw || "").toLowerCase();
  if (!m) return "Could not save. Please try again.";
  if (m.includes("jwt") || m.includes("401") || m.includes("refresh token") || m.includes("not authenticated"))
    return "Your session has expired. Reload the page or sign in again, then save once more.";
  if (m.includes("timeout") || m.includes("took too long") || m.includes("aborted"))
    return "The server took too long to answer. Check your connection and try again — nothing was saved.";
  if (m.includes("failed to fetch") || m.includes("networkerror") || m.includes("load failed"))
    return "Could not reach the server. Check your connection and try again — nothing was saved.";
  if (m.includes("row-level security") || m.includes("permission denied") || m.includes("42501"))
    return NOT_SAVED_PERMISSION;
  return raw!;
}
