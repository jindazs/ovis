/** The dashboard reads git and progress files only while its view is open. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { KanbanDashboard } from "../../shared/kanban.ts";
import { ApiError, fetchKanbanDashboard } from "./api.ts";
import { REFRESH_MS } from "./useKanban.ts";

export function useKanbanDashboard(enabled: boolean): { dashboard: KanbanDashboard | null; error: string | null; reload: () => Promise<void> } {
  const [dashboard, setDashboard] = useState<KanbanDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const active = useRef(enabled);
  active.current = enabled;
  const reload = useCallback(async () => {
    if (!active.current) return;
    const request = ++generation.current;
    try {
      const next = await fetchKanbanDashboard();
      if (!active.current || request !== generation.current) return;
      setDashboard(next);
      setError(null);
    } catch (reason) {
      if (active.current && request === generation.current) setError(reason instanceof ApiError ? reason.detail : reason instanceof Error ? reason.message : String(reason));
    }
  }, []);
  useEffect(() => {
    if (!enabled) return;
    void reload();
    const timer = window.setInterval(() => void reload(), REFRESH_MS);
    return () => { window.clearInterval(timer); generation.current++; };
  }, [enabled, reload]);
  return { dashboard, error, reload };
}
