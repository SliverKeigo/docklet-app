// Simple AND-joined WHERE clause parser used by the in-memory test database.
import type { Filter, FilterOp } from "./select";

export const NAME = String.raw`(?:[A-Za-z_][\w$#]*\.)?[A-Za-z_][\w$#]*`;
export const LITERAL = String.raw`'(?:[^']|'')*'|-?\d+(?:\.\d+)?|NULL`;

export function unquote(literal: string): string {
  return literal.startsWith("'") ? literal.slice(1, -1).replace(/''/g, "'") : literal;
}

/** `col` without its table or alias. */
export const bare = (name: string) => name.split(".").pop()!.toUpperCase();

/** Parses AND-joined `column op literal` predicates, or returns null for complex expressions. */
export function parseConditions(where: string): Filter[] | null {
  const filters: Filter[] = [];
  for (const part of where.split(/\s+AND\s+/i)) {
    const match = new RegExp(String.raw`^(${NAME})\s*(=|<>|!=|>=|<=|>|<|NOT\s+LIKE|LIKE|IS\s+NOT\s+NULL|IS\s+NULL)\s*(${LITERAL})?$`, "i").exec(part.trim());
    if (!match) return null;
    const op = match[2].toUpperCase().replace(/\s+/g, " ").replace("!=", "<>") as FilterOp;
    const isNull = op === "IS NULL" || op === "IS NOT NULL";
    if (isNull !== (match[3] === undefined)) return null;
    filters.push({ column: bare(match[1]), op, value: isNull ? "" : unquote(match[3]) });
  }
  return filters;
}
