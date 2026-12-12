"use client";

import * as React from "react";

/**
 * Local state that starts from a server prop and follows it when the server sends a new one.
 *
 * `useState(initialRows)` reads its argument once. When the page is refreshed in the background
 * (`router.refresh()`, which `LiveDataProvider` does whenever data the viewer can see changes), the
 * server sends new rows and a plain `useState` ignores them, so the list only changed on a hard reload.
 * This keeps the local copy (so optimistic edits still work) and replaces it whenever the prop's
 * identity changes. A server prop's identity changes only when a new server payload arrives.
 *
 * Do not pass a value the parent builds on every render (`rows.filter(...)`): its identity changes
 * each render and would wipe local edits. Use it for props that come straight from a server component.
 * Do not use it for editors either: a refresh would overwrite what someone is typing.
 */
export function useServerState<T>(server: T): [T, React.Dispatch<React.SetStateAction<T>>] {
  const [state, setState] = React.useState<T>(server);
  const [seen, setSeen] = React.useState<T>(server);
  if (seen !== server) {
    setSeen(server);
    setState(server);
  }
  return [state, setState];
}
