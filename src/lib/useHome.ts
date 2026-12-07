/** Home is an in-memory navigation choice. Existing deep links retain their normal landing. */
import { useCallback, useEffect, useState } from "react";
import { linkSearch } from "./deepLink.ts";
import { startsAtHome } from "./home.ts";
import { pageAddress, pageSearch } from "./pageQuery.ts";

export function useHome() {
  const [shown, setShown] = useState(() => startsAtHome(pageSearch()));
  useEffect(() => {
    const pop = () => setShown(startsAtHome(pageSearch()));
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const leave = useCallback(() => setShown(false), []);
  const show = useCallback(() => {
    const search = linkSearch({ machine: "local", workspace: null, pane: null, view: null, settings: null }, pageSearch());
    window.history.replaceState(window.history.state, "", pageAddress(window.location.pathname, search, window.location.hash));
    setShown(true);
  }, []);
  return { shown, show, leave };
}
