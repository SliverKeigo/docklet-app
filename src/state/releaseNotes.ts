// Lightweight Markdown release-notes parser for GitHub Releases shown in 设置 → 更新.
// Converts headings, bullets, inline formatting and GitHub's `**Full Changelog**: <url>`
// line into structured UI blocks without pulling in a full Markdown runtime.

export type ReleaseNoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "paragraph"; text: string };

export interface ParsedReleaseNotes {
  blocks: ReleaseNoteBlock[];
  compareUrl: string | null;
  compareRange: string | null;
}

const COMPARE_LINE =
  /^\s*(?:\*{1,2})?\s*full\s+changelog\s*(?:\*{1,2})?\s*[:：]\s*(?:\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/\S+))\s*$/i;

function cleanInlineMarkdown(raw: string): string {
  return raw
    // Convert `[label](url)` into readable `label`.
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1")
    // Convert GitHub auto-generated `by @author in https://.../pull/12` into `(#12)`.
    .replace(/\s+by\s+@[\w-]+\s+in\s+https?:\/\/github\.com\/[^\s]+\/pull\/(\d+)\s*$/i, " (#$1)")
    // Strip bold/italic/code wrappers cleanly.
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function extractCompareRange(url: string, label?: string): string | null {
  if (label?.trim()) return label.trim();
  const match = /\/compare\/([^\s?#]+)$/i.exec(url);
  if (!match) return null;
  return match[1].replace("...", " → ");
}

/** Parses GitHub Release Markdown body into clean UI blocks and an optional compare link. */
export function parseReleaseNotes(raw: string | null | undefined): ParsedReleaseNotes {
  if (!raw?.trim()) return { blocks: [], compareUrl: null, compareRange: null };

  const blocks: ReleaseNoteBlock[] = [];
  let compareUrl: string | null = null;
  let compareRange: string | null = null;

  for (const rawLine of raw.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line || /^[-*_]{3,}$/.test(line)) continue;

    const cmp = COMPARE_LINE.exec(line);
    if (cmp) {
      const url = cmp[2] ?? cmp[3];
      compareUrl = url;
      compareRange = extractCompareRange(url, cmp[1]);
      continue;
    }

    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      const text = cleanInlineMarkdown(heading[1]);
      if (text) blocks.push({ kind: "heading", text });
      continue;
    }

    const bullet = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (bullet) {
      const text = cleanInlineMarkdown(bullet[1]);
      if (text) blocks.push({ kind: "bullet", text });
      continue;
    }

    const text = cleanInlineMarkdown(line);
    if (text) blocks.push({ kind: "paragraph", text });
  }

  // Drop trailing orphan heading (e.g. a lone "What's Changed" followed only by Full Changelog).
  while (blocks.length > 0 && blocks[blocks.length - 1].kind === "heading") {
    blocks.pop();
  }

  return { blocks, compareUrl, compareRange };
}
