// Compares two tables' columns and indexes and generates dialect-accurate
// migration SQL (emitting DROP INDEX before CREATE INDEX so same-name index
// changes apply cleanly without collision).
import { qualifyTable, quoteIdentifier } from "./ddl";
import { quoteSqlString } from "./literals";
import { columnCommentSql, createIndexSql, dropIndexSql } from "./objects";
import type { ColumnInfo, DatabaseKind, IndexInfo, TableDetails } from "../types/database";

export interface ColumnDiff {
  kind: "add" | "drop" | "modify";
  name: string;
  source?: ColumnInfo;
  target?: ColumnInfo;
  changes: string[];
  sql: string[];
}

export interface IndexDiff {
  kind: "add" | "drop";
  name: string;
  summary: string;
  sql: string[];
}

export interface SchemaDiffResult {
  columnDiffs: ColumnDiff[];
  indexDiffs: IndexDiff[];
  migrationSql(includeDrops?: boolean): string;
}

const normType = (t: string) => t.trim().replace(/\s+/g, " ").replace(/\s*,\s*/g, ",").toUpperCase();
const normDefault = (d: string | null | undefined) => (d ?? "").trim().replace(/\s+/g, " ");
const normComment = (c: string | null | undefined) => (c ?? "").trim();

function columnDef(col: ColumnInfo, dialect: DatabaseKind, nameOverride?: string): string {
  const parts = [quoteIdentifier(nameOverride ?? col.name, dialect), col.dataType.trim()];
  const def = normDefault(col.defaultValue);
  if (def) parts.push(`DEFAULT ${def}`);
  if (!col.nullable) parts.push("NOT NULL");
  const comment = normComment(col.comment);
  if (dialect === "mysql" && comment) parts.push(`COMMENT ${quoteSqlString(comment, dialect)}`);
  return parts.join(" ");
}

function addColumnSql(schema: string, table: string, col: ColumnInfo, dialect: DatabaseKind): string[] {
  const fq = qualifyTable(schema, table, dialect);
  const out = [
    dialect === "oracle"
      ? `ALTER TABLE ${fq} ADD (${columnDef(col, dialect)});`
      : `ALTER TABLE ${fq} ADD COLUMN ${columnDef(col, dialect)};`,
  ];
  const comment = normComment(col.comment);
  if (comment && (dialect === "oracle" || dialect === "postgres")) {
    out.push(columnCommentSql(schema, table, col.name, comment, dialect));
  }
  return out;
}

function modifyColumnSql(
  schema: string,
  table: string,
  source: ColumnInfo,
  target: ColumnInfo,
  dialect: DatabaseKind,
): string[] {
  const fq = qualifyTable(schema, table, dialect);
  const colIdent = quoteIdentifier(target.name, dialect);
  const typeChanged = normType(source.dataType) !== normType(target.dataType);
  const nullChanged = source.nullable !== target.nullable;
  const defChanged = normDefault(source.defaultValue) !== normDefault(target.defaultValue);
  const commentChanged = normComment(source.comment) !== normComment(target.comment);
  const out: string[] = [];

  if (dialect === "oracle") {
    const parts = [colIdent];
    if (typeChanged) parts.push(source.dataType.trim());
    if (defChanged) parts.push(`DEFAULT ${normDefault(source.defaultValue) || "NULL"}`);
    if (nullChanged) parts.push(source.nullable ? "NULL" : "NOT NULL");
    if (parts.length > 1) out.push(`ALTER TABLE ${fq} MODIFY (${parts.join(" ")});`);
    if (commentChanged) out.push(columnCommentSql(schema, table, target.name, normComment(source.comment), dialect));
  } else if (dialect === "postgres") {
    if (typeChanged) out.push(`ALTER TABLE ${fq} ALTER COLUMN ${colIdent} TYPE ${source.dataType.trim()};`);
    if (defChanged) {
      const def = normDefault(source.defaultValue);
      out.push(def ? `ALTER TABLE ${fq} ALTER COLUMN ${colIdent} SET DEFAULT ${def};` : `ALTER TABLE ${fq} ALTER COLUMN ${colIdent} DROP DEFAULT;`);
    }
    if (nullChanged) out.push(`ALTER TABLE ${fq} ALTER COLUMN ${colIdent} ${source.nullable ? "DROP NOT NULL" : "SET NOT NULL"};`);
    if (commentChanged) out.push(columnCommentSql(schema, table, target.name, normComment(source.comment), dialect));
  } else if (dialect === "mysql") {
    out.push(`ALTER TABLE ${fq} MODIFY COLUMN ${columnDef(source, dialect, target.name)};`);
  } else {
    out.push(`-- SQLite 不支持原地修改列 ${colIdent}，需通过新建表迁移`);
  }
  return out;
}

function indexKey(idx: IndexInfo): string {
  const cols = idx.columns.map((c) => `${c.expression ? c.name.trim() : c.name.toUpperCase()}:${c.descending ? "D" : "A"}`).join(",");
  return `${idx.unique ? "U" : "N"}|${idx.indexType.toUpperCase()}|${cols}`;
}

export function diffTables(
  source: { schema: string; table: string; columns: ColumnInfo[]; details?: TableDetails | null },
  target: { schema: string; table: string; columns: ColumnInfo[]; details?: TableDetails | null },
  dialect: DatabaseKind = "oracle",
): SchemaDiffResult {
  const colKey = (name: string) => (dialect === "oracle" ? name.toUpperCase() : name);
  const columnDiffs: ColumnDiff[] = [];
  const srcByName = new Map(source.columns.map((c) => [colKey(c.name), c]));
  const dstByName = new Map(target.columns.map((c) => [colKey(c.name), c]));

  for (const sCol of source.columns) {
    const tCol = dstByName.get(colKey(sCol.name));
    if (!tCol) {
      columnDiffs.push({
        kind: "add",
        name: sCol.name,
        source: sCol,
        changes: [`新增列 ${sCol.dataType}${sCol.nullable ? "" : " NOT NULL"}`],
        sql: addColumnSql(target.schema, target.table, sCol, dialect),
      });
      continue;
    }
    const changes: string[] = [];
    if (normType(sCol.dataType) !== normType(tCol.dataType)) changes.push(`类型：${tCol.dataType} → ${sCol.dataType}`);
    if (sCol.nullable !== tCol.nullable) changes.push(`可空：${tCol.nullable ? "NULL" : "NOT NULL"} → ${sCol.nullable ? "NULL" : "NOT NULL"}`);
    if (normDefault(sCol.defaultValue) !== normDefault(tCol.defaultValue)) {
      changes.push(`默认值：${normDefault(tCol.defaultValue) || "无"} → ${normDefault(sCol.defaultValue) || "无"}`);
    }
    if (normComment(sCol.comment) !== normComment(tCol.comment)) {
      changes.push(`注释：${normComment(tCol.comment) || "无"} → ${normComment(sCol.comment) || "无"}`);
    }
    if (changes.length) {
      columnDiffs.push({
        kind: "modify",
        name: tCol.name,
        source: sCol,
        target: tCol,
        changes,
        sql: modifyColumnSql(target.schema, target.table, sCol, tCol, dialect),
      });
    }
  }

  for (const tCol of target.columns) {
    if (!srcByName.has(colKey(tCol.name))) {
      columnDiffs.push({
        kind: "drop",
        name: tCol.name,
        target: tCol,
        changes: [`目标表多余列 (${tCol.dataType})`],
        sql: [`ALTER TABLE ${qualifyTable(target.schema, target.table, dialect)} DROP COLUMN ${quoteIdentifier(tCol.name, dialect)};`],
      });
    }
  }

  const indexDiffs: IndexDiff[] = [];
  if (source.details && target.details) {
    const srcIndexes = source.details.indexes.filter((i) => !i.constraint);
    const dstIndexes = target.details.indexes.filter((i) => !i.constraint);
    const dstKeys = new Set(dstIndexes.map(indexKey));
    const srcKeys = new Set(srcIndexes.map(indexKey));
    for (const idx of srcIndexes) {
      if (!dstKeys.has(indexKey(idx))) {
        const colSummary = idx.columns.map((c) => (c.descending ? `${c.name} DESC` : c.name)).join(", ");
        indexDiffs.push({
          kind: "add",
          name: idx.name,
          summary: `新增${idx.unique ? "唯一" : ""}索引 (${colSummary})`,
          sql: [
            createIndexSql(
              target.schema,
              target.table,
              {
                name: idx.name,
                unique: idx.unique,
                bitmap: idx.indexType.toUpperCase() === "BITMAP",
                columns: idx.columns.map((c) => ({ name: c.name, descending: c.descending, expression: c.expression })),
              },
              dialect,
            ),
          ],
        });
      }
    }
    for (const idx of dstIndexes) {
      if (!srcKeys.has(indexKey(idx))) {
        const colSummary = idx.columns.map((c) => (c.descending ? `${c.name} DESC` : c.name)).join(", ");
        indexDiffs.push({
          kind: "drop",
          name: idx.name,
          summary: `目标表多余索引 (${colSummary})`,
          sql: [dropIndexSql(target.schema, idx.name, dialect, target.table)],
        });
      }
    }
  }

  return {
    columnDiffs,
    indexDiffs,
    migrationSql(includeDrops = false) {
      const lines: string[] = [];
      for (const d of columnDiffs) {
        if (d.kind === "drop" && !includeDrops) continue;
        lines.push(...d.sql);
      }
      // Emit DROP INDEX before CREATE INDEX so modifying an index while keeping its name succeeds.
      if (includeDrops) {
        for (const d of indexDiffs) if (d.kind === "drop") lines.push(...d.sql);
      }
      for (const d of indexDiffs) if (d.kind === "add") lines.push(...d.sql);
      return lines.join("\n");
    },
  };
}
