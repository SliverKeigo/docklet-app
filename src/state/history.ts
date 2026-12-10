// Statements run from the editor, kept in docklet.db for 查询历史 (⌘Y).
import { signal } from "nsh";
import { vault } from "./native";

/** Bumped as entries are added, so an open history list reads them again. */
export const historyRevision = signal(0);

/** Keeps `sql` run on `connectionId`; a failure to keep it is not the user's concern. */
export async function recordHistory(connectionId: string, sql: string, outcome: { ms: number; rows?: number | null; error?: string | null }) {
  try {
    await vault.addHistory({ connectionId, sql, ranAt: Date.now(), ms: outcome.ms, rows: outcome.rows ?? null, error: outcome.error ?? null });
    historyRevision.set(historyRevision() + 1);
  } catch {
    // The run itself went fine; only its history entry is missing.
  }
}
