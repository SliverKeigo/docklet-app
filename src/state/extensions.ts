// Reactive state for optional out-of-process Tool Extensions (`<data_dir>/extensions`).
// When zero extensions are installed, core menus and toolbars stay completely uncluttered.
import { signal } from "nsh";
import type { ExtensionCommandSpec, ExtensionInfo, ExtensionSlot, QueryResult } from "../types/database";
import { extensions as nativeExtensions } from "./native";

export interface ExtensionQueryContext {
  sql: string;
  dialect: string;
  result: QueryResult | null;
}

interface ExtensionContext {
  connectionId: string | null;
  schema?: string | null;
  table?: string | null;
  sql?: string | null;
  queryContext?: ExtensionQueryContext | null;
}

export interface ExtensionInvocation extends ExtensionContext {
  extension: ExtensionInfo;
  command: ExtensionCommandSpec;
}

export const installedExtensions = signal<ExtensionInfo[]>([]);
export const extensionDialog = signal<ExtensionInvocation | null>(null);

export async function loadInstalledExtensions() {
  try {
    installedExtensions.set(await nativeExtensions.list());
  } catch {
    installedExtensions.set([]);
  }
}

export function setInstalledExtensions(list: ExtensionInfo[]) {
  installedExtensions.set(list);
}

/** Ready commands registered for `slot` across all enabled extensions. */
export function extensionCommandsFor(slot: ExtensionSlot): { extension: ExtensionInfo; command: ExtensionCommandSpec }[] {
  const out: { extension: ExtensionInfo; command: ExtensionCommandSpec }[] = [];
  for (const ext of installedExtensions()) {
    if (ext.status !== "ready") continue;
    for (const cmd of ext.commands) {
      if (cmd.slot === slot) out.push({ extension: ext, command: cmd });
    }
  }
  return out;
}
