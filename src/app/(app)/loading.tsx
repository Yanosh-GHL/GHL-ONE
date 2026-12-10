/**
 * In-shell loading state.
 *
 * There was no `loading.tsx` anywhere, so a click on a link left the old page on screen, with no
 * feedback, until the next page's server queries had all finished — which is most of why
 * navigation felt sluggish. With this file, Next shows the skeleton the moment the link is
 * clicked (the shell, sidebar and top bar stay as they are) and streams the page in when ready.
 *
 * It is deliberately generic — a header and a few cards — so it fits every page under (app).
 * A page that wants a closer match can add its own `loading.tsx` beside it.
 */

import { Skeleton } from "@/components/ui";

export default function AppLoading() {
  return (
    <div className="page" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading…</span>
      <div className="space-y-2 mb-[var(--s5)]">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-7 w-64 max-w-full" />
        <Skeleton className="h-3 w-80 max-w-full" />
      </div>
      <div className="grid gap-[var(--s3)] sm:grid-cols-2 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="card p-[var(--s4)] space-y-3">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-5/6" />
          </div>
        ))}
      </div>
      <div className="card p-[var(--s4)] mt-[var(--s3)] space-y-3">
        {[0, 1, 2, 3, 4].map((i) => (
          <Skeleton key={i} className="h-4 w-full" />
        ))}
      </div>
    </div>
  );
}
