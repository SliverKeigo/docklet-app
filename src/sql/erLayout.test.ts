import { expect, test } from "nsh/test";
import { computeErLayout, erToMarkdown, erToMermaid, erToSvg, extractErEdges, type ErTableInput } from "./erLayout";
import type { ColumnInfo, TableDetails } from "../types/database";

const EMPTY_STATS = { numRows: null, sizeBytes: null, tablespace: null, partitioned: false, temporary: false, created: null, lastDdl: null, lastAnalyzed: null };
const col = (name: string, dataType: string, primaryKey = false): ColumnInfo => ({
  name,
  dataType,
  nullable: !primaryKey,
  defaultValue: null,
  primaryKey,
  comment: null,
});

function fkDetails(fks: { name: string; col: string; refTable: string; refCol: string }[]): TableDetails {
  return {
    comment: null,
    indexes: [],
    constraints: fks.map((f) => ({
      name: f.name,
      kind: "foreignKey",
      columns: [f.col],
      enabled: true,
      validated: true,
      generatedName: false,
      condition: null,
      references: { schema: "APP", table: f.refTable, columns: [f.refCol], onDelete: "NO ACTION" },
    })),
    referencedBy: [],
    triggers: [],
    stats: EMPTY_STATS,
    viewQuery: null,
  };
}

const SAMPLE_TABLES: ErTableInput[] = [
  { schema: "APP", name: "DEPARTMENTS", columns: [col("ID", "NUMBER", true), col("NAME", "VARCHAR2(100)")] },
  {
    schema: "APP",
    name: "EMPLOYEES",
    columns: [col("ID", "NUMBER", true), col("DEPT_ID", "NUMBER"), col("MANAGER_ID", "NUMBER"), col("NAME", "VARCHAR2(100)")],
    details: fkDetails([
      { name: "FK_EMP_DEPT", col: "DEPT_ID", refTable: "DEPARTMENTS", refCol: "ID" },
      { name: "FK_EMP_MGR", col: "MANAGER_ID", refTable: "EMPLOYEES", refCol: "ID" },
    ]),
  },
  {
    schema: "APP",
    name: "ORDERS",
    columns: [col("ID", "NUMBER", true), col("EMP_ID", "NUMBER"), col("TOTAL", "NUMBER")],
    details: fkDetails([{ name: "FK_ORD_EMP", col: "EMP_ID", refTable: "EMPLOYEES", refCol: "ID" }]),
  },
  { schema: "APP", name: "AUDIT_LOGS", columns: [col("ID", "NUMBER", true), col("MSG", "VARCHAR2(500)")] },
];

test("computeErLayout orders parent->child layers cleanly with zero card overlaps and separates isolated tables", () => {
  const layout = computeErLayout(SAMPLE_TABLES, { direction: "LR", columnMode: "compact", showIsolated: false });
  expect(layout.relatedTotal).toBe(3);
  expect(layout.isolatedTotal).toBe(1);
  // Isolated AUDIT_LOGS is hidden when showIsolated=false.
  expect(layout.nodes.map((n) => n.name)).toEqual(["DEPARTMENTS", "EMPLOYEES", "ORDERS"]);

  const byName = new Map(layout.nodes.map((n) => [n.name, n]));
  // Parent tables sit strictly to the left of their child tables.
  expect(byName.get("DEPARTMENTS")!.x + byName.get("DEPARTMENTS")!.width).toBeLessThan(byName.get("EMPLOYEES")!.x);
  expect(byName.get("EMPLOYEES")!.x + byName.get("EMPLOYEES")!.width).toBeLessThan(byName.get("ORDERS")!.x);

  // Self-referencing FK produces a tidy self-loop edge.
  const selfEdge = layout.edges.find((e) => e.selfLoop);
  expect(selfEdge?.parentKey).toBe("EMPLOYEES");
  expect(selfEdge?.points.length).toBe(4);

  // Zero bounding-box overlap between any pair of cards.
  for (let i = 0; i < layout.nodes.length; i++) {
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const overlaps = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
      expect(overlaps).toBe(false);
    }
  }
});

test("computeErLayout supports 1-hop focus mode and SVG/Mermaid exports", () => {
  const focused = computeErLayout(SAMPLE_TABLES, {
    direction: "TB",
    columnMode: "keys",
    showIsolated: true,
    focusTable: "ORDERS",
    focusHops: 1,
  });
  // Only ORDERS and its 1-hop parent EMPLOYEES appear.
  expect(focused.nodes.map((n) => n.name).sort()).toEqual(["EMPLOYEES", "ORDERS"]);

  const svg = erToSvg(focused, false);
  expect(svg).toContain("<svg");
  expect(svg).toContain("ORDERS");
  expect(svg).toContain("<path");

  const mermaid = erToMermaid(SAMPLE_TABLES, extractErEdges(SAMPLE_TABLES));
  expect(mermaid).toContain("erDiagram");
  expect(mermaid).toContain("DEPARTMENTS ||--o{ EMPLOYEES");

  const md = erToMarkdown("APP", SAMPLE_TABLES, extractErEdges(SAMPLE_TABLES));
  expect(md).toContain("# APP ER 关系文档");
  expect(md).toContain("```mermaid");
  expect(md).toContain("## 外键关联清单");
  expect(md).toContain("### DEPARTMENTS");
});
