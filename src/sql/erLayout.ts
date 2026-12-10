// Deterministic, zero-overlap ER diagram layout and orthogonal routing engine.
// Uses connected-component clustering, cycle-safe Sugiyama topological layering,
// barycenter crossing minimization, and gutter-allocated orthogonal Manhattan
// edge routing so schemas look clean and readable out of the box.
import type { ColumnInfo, TableDetails } from "../types/database";

export type ErDirection = "LR" | "TB";
export type ErColumnMode = "keys" | "compact" | "all";

export interface ErTableInput {
  schema: string;
  name: string;
  columns: ColumnInfo[];
  details?: TableDetails | null;
}

export interface ErColumnRow {
  name: string;
  dataType: string;
  primaryKey: boolean;
  foreignKey: boolean;
  nullable: boolean;
}

export interface ErEdgeInput {
  id: string;
  constraintName: string;
  /** Parent (referenced) table name (uppercase key). */
  parentTable: string;
  parentColumn: string;
  /** Child (referencing / FK-owning) table name (uppercase key). */
  childTable: string;
  childColumn: string;
  /** True when the FK column is itself unique / PK (1:1), otherwise 1:N. */
  oneToOne: boolean;
}

export interface ErNodeLayout {
  key: string;
  schema: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  layer: number;
  cluster: number;
  isolated: boolean;
  rows: ErColumnRow[];
  hiddenCount: number;
  /** Center Y of each visible column row relative to `node.y`. */
  rowOffsets: Record<string, number>;
}

export interface ErPoint {
  x: number;
  y: number;
}

export interface ErEdgeLayout {
  id: string;
  constraintName: string;
  parentKey: string;
  parentColumn: string;
  childKey: string;
  childColumn: string;
  oneToOne: boolean;
  selfLoop: boolean;
  points: ErPoint[];
  /** Unit normal pointing away from parent/child card for crow's foot symbols. */
  parentDir: ErPoint;
  childDir: ErPoint;
  labelPos: ErPoint;
  label: string;
}

export interface ErLayoutOptions {
  direction: ErDirection;
  columnMode: ErColumnMode;
  showIsolated: boolean;
  /** Optional focus table name (case-insensitive) + hop limit (1 or 2). */
  focusTable?: string | null;
  focusHops?: 1 | 2 | null;
  /** User manual drag offsets keyed by table key (uppercase). */
  offsets?: Record<string, ErPoint>;
}

export interface ErLayoutResult {
  nodes: ErNodeLayout[];
  edges: ErEdgeLayout[];
  width: number;
  height: number;
  isolatedTotal: number;
  relatedTotal: number;
}

export const CARD_HEADER_H = 34;
export const CARD_ROW_H = 23;
export const CARD_FOOTER_H = 22;
export const CARD_PAD_Y = 4;

const LAYER_GAP_LR = 128;
const NODE_GAP_Y_LR = 28;
const LAYER_GAP_TB = 104;
const NODE_GAP_X_TB = 36;
const CLUSTER_GAP = 64;
const CANVAS_PAD = 48;

const upper = (s: string) => s.toUpperCase();

/** Extracts deduplicated FK edges from all tables' `TableDetails`. */
export function extractErEdges(tables: ErTableInput[]): ErEdgeInput[] {
  const byKey = new Map(tables.map((t) => [upper(t.name), t]));
  const edges: ErEdgeInput[] = [];
  const seen = new Set<string>();

  for (const child of tables) {
    const childKey = upper(child.name);
    const pkCols = new Set(child.columns.filter((c) => c.primaryKey).map((c) => upper(c.name)));
    const singlePk = pkCols.size === 1;
    const constraints = child.details?.constraints ?? [];

    for (const c of constraints) {
      if (c.kind !== "foreignKey" || !c.references) continue;
      const parentKey = upper(c.references.table);
      if (!byKey.has(parentKey)) continue;
      const count = Math.min(c.columns.length, c.references.columns.length);
      for (let i = 0; i < count; i++) {
        const childCol = c.columns[i];
        const parentCol = c.references.columns[i];
        const sig = `${parentKey}.${upper(parentCol)}->${childKey}.${upper(childCol)}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        const oneToOne = singlePk && pkCols.has(upper(childCol));
        edges.push({
          id: `${c.name || sig}#${i}`,
          constraintName: c.name,
          parentTable: parentKey,
          parentColumn: parentCol,
          childTable: childKey,
          childColumn: childCol,
          oneToOne,
        });
      }
    }
  }
  return edges;
}

function selectVisibleRows(table: ErTableInput, fkCols: Set<string>, mode: ErColumnMode): { rows: ErColumnRow[]; hiddenCount: number } {
  const all: ErColumnRow[] = table.columns.map((c) => ({
    name: c.name,
    dataType: c.dataType,
    primaryKey: c.primaryKey,
    foreignKey: fkCols.has(upper(c.name)),
    nullable: c.nullable,
  }));
  // Always sort PK first, then FK, then remaining columns in original order.
  const ordered = [
    ...all.filter((r) => r.primaryKey),
    ...all.filter((r) => !r.primaryKey && r.foreignKey),
    ...all.filter((r) => !r.primaryKey && !r.foreignKey),
  ];

  if (mode === "all") return { rows: ordered, hiddenCount: 0 };
  if (mode === "keys") {
    const keys = ordered.filter((r) => r.primaryKey || r.foreignKey);
    const shown = keys.length ? keys : ordered.slice(0, 3);
    return { rows: shown, hiddenCount: Math.max(0, ordered.length - shown.length) };
  }
  // Compact mode: all PK & FK plus up to 6 non-key columns (cap at 10 total unless more keys exist).
  const keyRows = ordered.filter((r) => r.primaryKey || r.foreignKey);
  const regular = ordered.filter((r) => !r.primaryKey && !r.foreignKey);
  const extraSlots = Math.max(2, 8 - keyRows.length);
  const shown = [...keyRows, ...regular.slice(0, extraSlots)];
  return { rows: shown, hiddenCount: Math.max(0, ordered.length - shown.length) };
}

function measureCardWidth(name: string, rows: ErColumnRow[]): number {
  let maxChars = name.length + 6;
  for (const r of rows) {
    const badge = (r.primaryKey ? 3 : 0) + (r.foreignKey ? 3 : 0);
    const typeLen = Math.min(18, r.dataType.length);
    maxChars = Math.max(maxChars, r.name.length + typeLen + badge + 4);
  }
  return Math.round(Math.min(310, Math.max(205, maxChars * 7.2 + 32)));
}

function cardMetrics(table: ErTableInput, fkCols: Set<string>, mode: ErColumnMode) {
  const { rows, hiddenCount } = selectVisibleRows(table, fkCols, mode);
  const width = measureCardWidth(table.name, rows);
  const rowOffsets: Record<string, number> = {};
  let y = CARD_HEADER_H + CARD_PAD_Y;
  for (const row of rows) {
    rowOffsets[upper(row.name)] = y + CARD_ROW_H / 2;
    y += CARD_ROW_H;
  }
  if (hiddenCount > 0) y += CARD_FOOTER_H;
  const height = Math.max(CARD_HEADER_H + CARD_ROW_H, y + CARD_PAD_Y);
  return { rows, hiddenCount, width, height, rowOffsets };
}

/** Filters tables & edges to a focus table's N-hop neighborhood. */
function filterByFocus(
  tables: ErTableInput[],
  edges: ErEdgeInput[],
  focusTable: string,
  hops: 1 | 2,
): { tables: ErTableInput[]; edges: ErEdgeInput[] } {
  const focusKey = upper(focusTable);
  const adj = new Map<string, Set<string>>();
  for (const e of edges) {
    if (!adj.has(e.parentTable)) adj.set(e.parentTable, new Set());
    if (!adj.has(e.childTable)) adj.set(e.childTable, new Set());
    adj.get(e.parentTable)!.add(e.childTable);
    adj.get(e.childTable)!.add(e.parentTable);
  }
  const kept = new Set<string>([focusKey]);
  let frontier = [focusKey];
  for (let step = 0; step < hops; step++) {
    const next: string[] = [];
    for (const k of frontier) {
      for (const nb of adj.get(k) ?? []) {
        if (!kept.has(nb)) {
          kept.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return {
    tables: tables.filter((t) => kept.has(upper(t.name))),
    edges: edges.filter((e) => kept.has(e.parentTable) && kept.has(e.childTable)),
  };
}

/** Finds connected components (undirected) among `keys`. */
function connectedComponents(keys: string[], edges: ErEdgeInput[]): string[][] {
  const adj = new Map<string, Set<string>>();
  for (const k of keys) adj.set(k, new Set());
  for (const e of edges) {
    if (e.parentTable === e.childTable) continue;
    adj.get(e.parentTable)?.add(e.childTable);
    adj.get(e.childTable)?.add(e.parentTable);
  }
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const k of keys) {
    if (visited.has(k)) continue;
    const comp: string[] = [];
    const queue = [k];
    visited.add(k);
    while (queue.length) {
      const cur = queue.shift()!;
      comp.push(cur);
      for (const nb of adj.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    components.push(comp);
  }
  return components;
}

/** Cycle-safe longest-path layer assignment (Parent -> Child flows 0 -> 1 -> 2...). */
function assignLayers(comp: string[], edges: ErEdgeInput[]): Map<string, number> {
  const set = new Set(comp);
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const k of comp) {
    outgoing.set(k, []);
    incoming.set(k, []);
  }
  for (const e of edges) {
    if (e.parentTable === e.childTable || !set.has(e.parentTable) || !set.has(e.childTable)) continue;
    if (!outgoing.get(e.parentTable)!.includes(e.childTable)) {
      outgoing.get(e.parentTable)!.push(e.childTable);
      incoming.get(e.childTable)!.push(e.parentTable);
    }
  }

  // Break cycles via DFS back-edge removal.
  const state = new Map<string, 0 | 1 | 2>();
  const dagOut = new Map<string, string[]>();
  const dagIn = new Map<string, string[]>();
  for (const k of comp) {
    state.set(k, 0);
    dagOut.set(k, []);
    dagIn.set(k, []);
  }
  // Start DFS from roots (in-degree 0) first for natural parent->child orientation.
  const rootsFirst = [...comp].sort((a, b) => incoming.get(a)!.length - incoming.get(b)!.length || a.localeCompare(b));
  function dfs(u: string) {
    state.set(u, 1);
    for (const v of outgoing.get(u)!) {
      const s = state.get(v)!;
      if (s === 1) continue; // back-edge breaks cycle
      dagOut.get(u)!.push(v);
      dagIn.get(v)!.push(u);
      if (s === 0) dfs(v);
    }
    state.set(u, 2);
  }
  for (const k of rootsFirst) if (state.get(k) === 0) dfs(k);

  // Kahn topological order + longest path layer assignment.
  const indeg = new Map(comp.map((k) => [k, dagIn.get(k)!.length]));
  const layer = new Map(comp.map((k) => [k, 0]));
  const q = comp.filter((k) => indeg.get(k) === 0).sort();
  while (q.length) {
    const u = q.shift()!;
    const lu = layer.get(u)!;
    for (const v of dagOut.get(u)!) {
      if (lu + 1 > layer.get(v)!) layer.set(v, lu + 1);
      const next = indeg.get(v)! - 1;
      indeg.set(v, next);
      if (next === 0) q.push(v);
    }
  }

  // Pull isolated root parents closer to their children so short branches don't leave huge gaps.
  for (const u of comp) {
    if (dagIn.get(u)!.length === 0 && dagOut.get(u)!.length > 0) {
      const minChild = Math.min(...dagOut.get(u)!.map((v) => layer.get(v)!));
      if (minChild > 1) layer.set(u, minChild - 1);
    }
  }
  return layer;
}

/** Runs iterative barycenter crossing minimization within each Sugiyama layer. */
function orderLayers(layers: string[][], edges: ErEdgeInput[]): string[][] {
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  for (const l of layers) {
    for (const k of l) {
      parentsOf.set(k, []);
      childrenOf.set(k, []);
    }
  }
  for (const e of edges) {
    if (e.parentTable === e.childTable) continue;
    parentsOf.get(e.childTable)?.push(e.parentTable);
    childrenOf.get(e.parentTable)?.push(e.childTable);
  }

  const ordered = layers.map((l) => [...l].sort());
  const posOf = () => {
    const map = new Map<string, number>();
    for (const l of ordered) l.forEach((k, idx) => map.set(k, idx));
    return map;
  };

  for (let sweep = 0; sweep < 6; sweep++) {
    // Forward sweep (sort layer i by average position of parents in layer < i)
    for (let i = 1; i < ordered.length; i++) {
      const pos = posOf();
      ordered[i].sort((a, b) => {
        const pa = parentsOf.get(a)!.map((p) => pos.get(p)).filter((v): v is number => v !== undefined);
        const pb = parentsOf.get(b)!.map((p) => pos.get(p)).filter((v): v is number => v !== undefined);
        const avgA = pa.length ? pa.reduce((s, v) => s + v, 0) / pa.length : pos.get(a)!;
        const avgB = pb.length ? pb.reduce((s, v) => s + v, 0) / pb.length : pos.get(b)!;
        return avgA - avgB || a.localeCompare(b);
      });
    }
    // Backward sweep (sort layer i by average position of children in layer > i)
    for (let i = ordered.length - 2; i >= 0; i--) {
      const pos = posOf();
      ordered[i].sort((a, b) => {
        const ca = childrenOf.get(a)!.map((c) => pos.get(c)).filter((v): v is number => v !== undefined);
        const cb = childrenOf.get(b)!.map((c) => pos.get(c)).filter((v): v is number => v !== undefined);
        const avgA = ca.length ? ca.reduce((s, v) => s + v, 0) / ca.length : pos.get(a)!;
        const avgB = cb.length ? cb.reduce((s, v) => s + v, 0) / cb.length : pos.get(b)!;
        return avgA - avgB || a.localeCompare(b);
      });
    }
  }
  return ordered;
}

/** Computes clean, collision-free ER diagram layout + orthogonal routed edges. */
export function computeErLayout(allTables: ErTableInput[], options: ErLayoutOptions): ErLayoutResult {
  const allEdges = extractErEdges(allTables);
  const scoped =
    options.focusTable && options.focusHops
      ? filterByFocus(allTables, allEdges, options.focusTable, options.focusHops)
      : { tables: allTables, edges: allEdges };

  const fkByTable = new Map<string, Set<string>>();
  for (const e of scoped.edges) {
    if (!fkByTable.has(e.childTable)) fkByTable.set(e.childTable, new Set());
    fkByTable.get(e.childTable)!.add(upper(e.childColumn));
  }

  const tableByKey = new Map(scoped.tables.map((t) => [upper(t.name), t]));
  const metricsByKey = new Map(
    scoped.tables.map((t) => [upper(t.name), cardMetrics(t, fkByTable.get(upper(t.name)) ?? new Set(), options.columnMode)]),
  );

  const keys = [...tableByKey.keys()].sort();
  const components = connectedComponents(keys, scoped.edges);
  const relatedComps = components
    .filter((c) => c.length > 1 || scoped.edges.some((e) => e.parentTable === c[0] && e.childTable === c[0]))
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  const isolatedKeys = components
    .filter((c) => c.length === 1 && !scoped.edges.some((e) => e.parentTable === c[0] && e.childTable === c[0]))
    .map((c) => c[0])
    .sort();

  const relatedTotal = relatedComps.reduce((s, c) => s + c.length, 0);
  const isolatedTotal = isolatedKeys.length;
  // Auto-show isolated tables when there are zero FK relationships in the schema (so canvas is never empty).
  const includeIsolated = options.showIsolated || relatedComps.length === 0;

  const nodes: ErNodeLayout[] = [];
  const nodeByKey = new Map<string, ErNodeLayout>();
  const offsets = options.offsets ?? {};

  let cursorY = CANVAS_PAD;
  let maxRight = CANVAS_PAD;

  // 1. Place each connected cluster via Sugiyama layering.
  relatedComps.forEach((comp, clusterIdx) => {
    const layerMap = assignLayers(comp, scoped.edges);
    const maxLayer = Math.max(0, ...[...layerMap.values()]);
    const rawLayers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
    for (const k of comp) rawLayers[layerMap.get(k)!].push(k);
    const orderedLayers = orderLayers(rawLayers, scoped.edges);

    if (options.direction === "LR") {
      // Compute width of each layer column and height of each layer stack.
      const colWidths = orderedLayers.map((l) => Math.max(210, ...l.map((k) => metricsByKey.get(k)!.width)));
      const colHeights = orderedLayers.map(
        (l) => l.reduce((sum, k) => sum + metricsByKey.get(k)!.height, 0) + Math.max(0, l.length - 1) * NODE_GAP_Y_LR,
      );
      const clusterHeight = Math.max(...colHeights, 100);

      let x = CANVAS_PAD;
      orderedLayers.forEach((layerKeys, layerIdx) => {
        // Center shorter columns vertically relative to the tallest layer in this cluster.
        let y = cursorY + Math.round((clusterHeight - colHeights[layerIdx]) / 2);
        for (const k of layerKeys) {
          const t = tableByKey.get(k)!;
          const m = metricsByKey.get(k)!;
          const delta = offsets[k] ?? { x: 0, y: 0 };
          const node: ErNodeLayout = {
            key: k,
            schema: t.schema,
            name: t.name,
            x: Math.round(x + delta.x),
            y: Math.round(y + delta.y),
            width: m.width,
            height: m.height,
            layer: layerIdx,
            cluster: clusterIdx,
            isolated: false,
            rows: m.rows,
            hiddenCount: m.hiddenCount,
            rowOffsets: m.rowOffsets,
          };
          nodes.push(node);
          nodeByKey.set(k, node);
          maxRight = Math.max(maxRight, node.x + node.width);
          y += m.height + NODE_GAP_Y_LR;
        }
        x += colWidths[layerIdx] + LAYER_GAP_LR;
      });
      cursorY += clusterHeight + CLUSTER_GAP;
    } else {
      // Top -> Bottom direction.
      const rowHeights = orderedLayers.map((l) => Math.max(80, ...l.map((k) => metricsByKey.get(k)!.height)));
      const rowWidths = orderedLayers.map(
        (l) => l.reduce((sum, k) => sum + metricsByKey.get(k)!.width, 0) + Math.max(0, l.length - 1) * NODE_GAP_X_TB,
      );
      const clusterWidth = Math.max(...rowWidths, 240);

      let y = cursorY;
      orderedLayers.forEach((layerKeys, layerIdx) => {
        let x = CANVAS_PAD + Math.round((clusterWidth - rowWidths[layerIdx]) / 2);
        for (const k of layerKeys) {
          const t = tableByKey.get(k)!;
          const m = metricsByKey.get(k)!;
          const delta = offsets[k] ?? { x: 0, y: 0 };
          const node: ErNodeLayout = {
            key: k,
            schema: t.schema,
            name: t.name,
            x: Math.round(x + delta.x),
            y: Math.round(y + delta.y),
            width: m.width,
            height: m.height,
            layer: layerIdx,
            cluster: clusterIdx,
            isolated: false,
            rows: m.rows,
            hiddenCount: m.hiddenCount,
            rowOffsets: m.rowOffsets,
          };
          nodes.push(node);
          nodeByKey.set(k, node);
          maxRight = Math.max(maxRight, node.x + node.width);
          x += m.width + NODE_GAP_X_TB;
        }
        y += rowHeights[layerIdx] + LAYER_GAP_TB;
      });
      cursorY = y - LAYER_GAP_TB + CLUSTER_GAP;
    }
  });

  // 2. Place isolated tables in a neat balanced grid underneath the related clusters.
  if (includeIsolated && isolatedKeys.length > 0) {
    const colsPerRow = Math.max(3, Math.min(6, Math.ceil(Math.sqrt(isolatedKeys.length))));
    const gridGapX = 28;
    const gridGapY = 24;
    let rowY = cursorY;
    for (let i = 0; i < isolatedKeys.length; i += colsPerRow) {
      const slice = isolatedKeys.slice(i, i + colsPerRow);
      let x = CANVAS_PAD;
      let rowH = 0;
      for (const k of slice) {
        const t = tableByKey.get(k)!;
        const m = metricsByKey.get(k)!;
        const delta = offsets[k] ?? { x: 0, y: 0 };
        const node: ErNodeLayout = {
          key: k,
          schema: t.schema,
          name: t.name,
          x: Math.round(x + delta.x),
          y: Math.round(rowY + delta.y),
          width: m.width,
          height: m.height,
          layer: -1,
          cluster: -1,
          isolated: true,
          rows: m.rows,
          hiddenCount: m.hiddenCount,
          rowOffsets: m.rowOffsets,
        };
        nodes.push(node);
        nodeByKey.set(k, node);
        maxRight = Math.max(maxRight, node.x + node.width);
        rowH = Math.max(rowH, m.height);
        x += m.width + gridGapX;
      }
      rowY += rowH + gridGapY;
    }
    cursorY = rowY;
  }

  // 3. Route orthogonal Manhattan edges with dedicated gutter channels so lines never collide.
  const routedEdges = routeEdges(scoped.edges, nodeByKey, nodes, options.direction);

  let maxBottom = cursorY;
  for (const n of nodes) {
    maxRight = Math.max(maxRight, n.x + n.width);
    maxBottom = Math.max(maxBottom, n.y + n.height);
  }
  for (const e of routedEdges) {
    for (const pt of e.points) {
      maxRight = Math.max(maxRight, pt.x);
      maxBottom = Math.max(maxBottom, pt.y);
    }
  }

  return {
    nodes,
    edges: routedEdges,
    width: Math.max(600, Math.round(maxRight + CANVAS_PAD)),
    height: Math.max(400, Math.round(maxBottom + CANVAS_PAD)),
    isolatedTotal,
    relatedTotal,
  };
}

function portY(node: ErNodeLayout, colName: string): number {
  const rel = node.rowOffsets[upper(colName)];
  return node.y + (rel ?? CARD_HEADER_H / 2);
}

function routeEdges(
  edges: ErEdgeInput[],
  nodeByKey: Map<string, ErNodeLayout>,
  allNodes: ErNodeLayout[],
  direction: ErDirection,
): ErEdgeLayout[] {
  const out: ErEdgeLayout[] = [];
  // Track per-gutter slot indices so parallel lines stay cleanly separated.
  const gutterSlots = new Map<string, number>();
  const nextSlot = (key: string) => {
    const n = gutterSlots.get(key) ?? 0;
    gutterSlots.set(key, n + 1);
    return n;
  };

  // Precompute cluster vertical bounds for long-span bypass lanes.
  const clusterBounds = new Map<number, { minY: number; maxY: number; minX: number; maxX: number }>();
  for (const n of allNodes) {
    if (n.cluster < 0) continue;
    const b = clusterBounds.get(n.cluster) ?? { minY: Infinity, maxY: -Infinity, minX: Infinity, maxX: -Infinity };
    b.minY = Math.min(b.minY, n.y);
    b.maxY = Math.max(b.maxY, n.y + n.height);
    b.minX = Math.min(b.minX, n.x);
    b.maxX = Math.max(b.maxX, n.x + n.width);
    clusterBounds.set(n.cluster, b);
  }

  for (const e of edges) {
    const parent = nodeByKey.get(e.parentTable);
    const child = nodeByKey.get(e.childTable);
    if (!parent || !child) continue;

    const label = `${e.childColumn} → ${e.parentColumn}`;

    // Self-referencing FK: tidy right-side loop.
    if (parent.key === child.key) {
      const py = portY(parent, e.parentColumn);
      const cy = portY(child, e.childColumn);
      const y1 = py;
      const y2 = Math.abs(cy - py) < 12 ? py + 18 : cy;
      const loopX = parent.x + parent.width + 32 + nextSlot(`self:${parent.key}`) * 14;
      const points: ErPoint[] = [
        { x: parent.x + parent.width, y: y1 },
        { x: loopX, y: y1 },
        { x: loopX, y: y2 },
        { x: child.x + child.width, y: y2 },
      ];
      out.push({
        id: e.id,
        constraintName: e.constraintName,
        parentKey: parent.key,
        parentColumn: e.parentColumn,
        childKey: child.key,
        childColumn: e.childColumn,
        oneToOne: e.oneToOne,
        selfLoop: true,
        points,
        parentDir: { x: 1, y: 0 },
        childDir: { x: 1, y: 0 },
        labelPos: { x: loopX + 6, y: (y1 + y2) / 2 },
        label,
      });
      continue;
    }

    if (direction === "LR") {
      const forward = child.x >= parent.x + parent.width - 10;
      const py = portY(parent, e.parentColumn);
      const cy = portY(child, e.childColumn);
      const span = Math.abs(child.layer - parent.layer);

      if (forward && span <= 1) {
        const gutterLeft = parent.x + parent.width + 24;
        const gutterRight = child.x - 24;
        const slot = nextSlot(`lr:${parent.cluster}:${parent.layer}->${child.layer}`);
        const mid =
          gutterRight > gutterLeft + 16
            ? Math.min(gutterRight, gutterLeft + (slot % 6) * 14)
            : (parent.x + parent.width + child.x) / 2;
        const points: ErPoint[] = [
          { x: parent.x + parent.width, y: py },
          { x: mid, y: py },
          { x: mid, y: cy },
          { x: child.x, y: cy },
        ];
        out.push({
          id: e.id,
          constraintName: e.constraintName,
          parentKey: parent.key,
          parentColumn: e.parentColumn,
          childKey: child.key,
          childColumn: e.childColumn,
          oneToOne: e.oneToOne,
          selfLoop: false,
          points,
          parentDir: { x: 1, y: 0 },
          childDir: { x: -1, y: 0 },
          labelPos: { x: mid, y: (py + cy) / 2 },
          label,
        });
      } else {
        // Long-span or backward edge: route cleanly above or below intermediate layers so it NEVER crosses a card.
        const b = clusterBounds.get(parent.cluster) ?? { minY: Math.min(parent.y, child.y), maxY: Math.max(parent.y + parent.height, child.y + child.height) };
        const slot = nextSlot(`bypass:${parent.cluster}`);
        const useTop = py + cy < b.minY + b.maxY;
        const laneY = useTop ? b.minY - 22 - slot * 14 : b.maxY + 22 + slot * 14;
        const stubOut = 22 + (slot % 4) * 10;
        const startX = forward ? parent.x + parent.width : parent.x;
        const endX = forward ? child.x : child.x + child.width;
        const pDirX = forward ? 1 : -1;
        const cDirX = forward ? -1 : 1;
        const points: ErPoint[] = [
          { x: startX, y: py },
          { x: startX + pDirX * stubOut, y: py },
          { x: startX + pDirX * stubOut, y: laneY },
          { x: endX + cDirX * stubOut, y: laneY },
          { x: endX + cDirX * stubOut, y: cy },
          { x: endX, y: cy },
        ];
        out.push({
          id: e.id,
          constraintName: e.constraintName,
          parentKey: parent.key,
          parentColumn: e.parentColumn,
          childKey: child.key,
          childColumn: e.childColumn,
          oneToOne: e.oneToOne,
          selfLoop: false,
          points,
          parentDir: { x: pDirX, y: 0 },
          childDir: { x: cDirX, y: 0 },
          labelPos: { x: (startX + endX) / 2, y: laneY },
          label,
        });
      }
    } else {
      // Top -> Bottom routing.
      const px = parent.x + parent.width / 2;
      const cx = child.x + child.width / 2;
      const forward = child.y >= parent.y + parent.height - 10;
      const slot = nextSlot(`tb:${parent.cluster}:${parent.layer}->${child.layer}`);
      if (forward && Math.abs(child.layer - parent.layer) <= 1) {
        const gutterTop = parent.y + parent.height + 22;
        const gutterBot = child.y - 22;
        const midY =
          gutterBot > gutterTop + 14
            ? Math.min(gutterBot, gutterTop + (slot % 5) * 12)
            : (parent.y + parent.height + child.y) / 2;
        const points: ErPoint[] = [
          { x: px, y: parent.y + parent.height },
          { x: px, y: midY },
          { x: cx, y: midY },
          { x: cx, y: child.y },
        ];
        out.push({
          id: e.id,
          constraintName: e.constraintName,
          parentKey: parent.key,
          parentColumn: e.parentColumn,
          childKey: child.key,
          childColumn: e.childColumn,
          oneToOne: e.oneToOne,
          selfLoop: false,
          points,
          parentDir: { x: 0, y: 1 },
          childDir: { x: 0, y: -1 },
          labelPos: { x: (px + cx) / 2, y: midY },
          label,
        });
      } else {
        const py = portY(parent, e.parentColumn);
        const cy = portY(child, e.childColumn);
        const b = clusterBounds.get(parent.cluster) ?? { minX: Math.min(parent.x, child.x), maxX: Math.max(parent.x + parent.width, child.x + child.width) };
        const laneX = b.maxX + 28 + nextSlot(`tb-bypass:${parent.cluster}`) * 14;
        const points: ErPoint[] = [
          { x: parent.x + parent.width, y: py },
          { x: laneX, y: py },
          { x: laneX, y: cy },
          { x: child.x + child.width, y: cy },
        ];
        out.push({
          id: e.id,
          constraintName: e.constraintName,
          parentKey: parent.key,
          parentColumn: e.parentColumn,
          childKey: child.key,
          childColumn: e.childColumn,
          oneToOne: e.oneToOne,
          selfLoop: false,
          points,
          parentDir: { x: 1, y: 0 },
          childDir: { x: 1, y: 0 },
          labelPos: { x: laneX, y: (py + cy) / 2 },
          label,
        });
      }
    }
  }
  return out;
}

/** Exports the ER model as clean Mermaid `erDiagram` markup. */
export function erToMermaid(tables: ErTableInput[], edges: ErEdgeInput[]): string {
  const lines = ["erDiagram"];
  for (const t of tables) {
    lines.push(`  ${t.name} {`);
    for (const c of t.columns) {
      const safeType = c.dataType.replace(/\s+/g, "_").replace(/[(),]/g, "");
      const tags = [c.primaryKey ? "PK" : ""].filter(Boolean).join(",");
      lines.push(`    ${safeType || "TEXT"} ${c.name}${tags ? ` ${tags}` : ""}`);
    }
    lines.push("  }");
  }
  for (const e of edges) {
    const rel = e.oneToOne ? "||--||" : "||--o{";
    lines.push(`  ${e.parentTable} ${rel} ${e.childTable} : "${e.childColumn} -> ${e.parentColumn}"`);
  }
  return lines.join("\n");
}

/** Exports the ER diagram as a complete Markdown document (Mermaid ER + FK summary + table schemas). */
export function erToMarkdown(schema: string, tables: ErTableInput[], edges: ErEdgeInput[]): string {
  const cell = (s: string | null | undefined) => (s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const out: string[] = [
    `# ${schema} ER 关系文档`,
    "",
    `共 **${tables.length}** 张表，**${edges.length}** 条外键关联。`,
    "",
    "## ER 关系图（Mermaid）",
    "",
    "```mermaid",
    erToMermaid(tables, edges),
    "```",
    "",
  ];
  if (edges.length) {
    out.push("## 外键关联清单", "", "| 子表 | 外键列 | 关系 | 父表 | 引用列 | 约束名 |", "| --- | --- | --- | --- | --- | --- |");
    for (const e of edges) {
      out.push(
        `| \`${cell(e.childTable)}\` | \`${cell(e.childColumn)}\` | ${e.oneToOne ? "1 : 1" : "N : 1"} | \`${cell(e.parentTable)}\` | \`${cell(e.parentColumn)}\` | ${cell(e.constraintName) || "-"} |`,
      );
    }
    out.push("");
  }
  out.push("## 表结构明细", "");
  for (const t of tables) {
    out.push(`### ${t.name}`, "");
    out.push("| 列名 | 数据类型 | 主键 | 可空 | 默认值 | 注释 |", "| --- | --- | --- | --- | --- | --- |");
    for (const c of t.columns) {
      out.push(
        `| \`${cell(c.name)}\` | \`${cell(c.dataType)}\` | ${c.primaryKey ? "PK" : ""} | ${c.nullable ? "YES" : "NO"} | ${cell(c.defaultValue) || "-"} | ${cell(c.comment) || "-"} |`,
      );
    }
    out.push("");
  }
  return out.join("\n");
}

function escXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function svgRoundedPath(pts: ErPoint[], radius = 8): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }
    const ax = curr.x - ((curr.x - prev.x) / d1) * r;
    const ay = curr.y - ((curr.y - prev.y) / d1) * r;
    const bx = curr.x + ((next.x - curr.x) / d2) * r;
    const by = curr.y + ((next.y - curr.y) / d2) * r;
    d += ` L ${ax} ${ay} Q ${curr.x} ${curr.y} ${bx} ${by}`;
  }
  const last = pts[pts.length - 1];
  d += ` L ${last.x} ${last.y}`;
  return d;
}

/** Exports the laid-out ER diagram as a clean standalone vector SVG. */
export function erToSvg(layout: ErLayoutResult, dark = false): string {
  const bg = dark ? "#1b1c1e" : "#f7f8fa";
  const card = dark ? "#232529" : "#ffffff";
  const header = dark ? "#2a2d34" : "#f0f4fa";
  const border = dark ? "#383c45" : "#d5dce6";
  const fg = dark ? "#e8eaed" : "#18191c";
  const muted = dark ? "#989da6" : "#666b75";
  const edgeColor = dark ? "#6882a6" : "#8094b0";
  const pkColor = dark ? "#e0a53c" : "#b4690e";
  const fkColor = dark ? "#38bdf8" : "#0066dc";

  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" font-family="system-ui, -apple-system, sans-serif">`,
    `  <rect width="100%" height="100%" fill="${bg}" />`,
  ];

  for (const e of layout.edges) {
    out.push(`  <path d="${svgRoundedPath(e.points)}" fill="none" stroke="${edgeColor}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />`);
  }

  for (const n of layout.nodes) {
    out.push(`  <g transform="translate(${n.x}, ${n.y})">`);
    out.push(`    <rect width="${n.width}" height="${n.height}" rx="8" fill="${card}" stroke="${border}" stroke-width="1" />`);
    out.push(`    <path d="M 0 8 Q 0 0 8 0 L ${n.width - 8} 0 Q ${n.width} 0 ${n.width} 8 L ${n.width} ${CARD_HEADER_H} L 0 ${CARD_HEADER_H} Z" fill="${header}" />`);
    out.push(`    <line x1="0" y1="${CARD_HEADER_H}" x2="${n.width}" y2="${CARD_HEADER_H}" stroke="${border}" stroke-width="1" />`);
    out.push(`    <text x="12" y="22" font-size="12.5" font-weight="600" fill="${fg}">${escXml(n.name)}</text>`);
    n.rows.forEach((row, idx) => {
      const ry = CARD_HEADER_H + CARD_PAD_Y + idx * CARD_ROW_H + 15;
      const tag = row.primaryKey ? "PK" : row.foreignKey ? "FK" : "";
      const tagColor = row.primaryKey ? pkColor : fkColor;
      if (tag) {
        out.push(`    <text x="10" y="${ry}" font-size="9.5" font-weight="700" font-family="Menlo, monospace" fill="${tagColor}">${tag}</text>`);
      }
      out.push(`    <text x="32" y="${ry}" font-size="11.5" fill="${fg}">${escXml(row.name)}</text>`);
      out.push(`    <text x="${n.width - 10}" y="${ry}" text-anchor="end" font-size="10.5" font-family="Menlo, monospace" fill="${muted}">${escXml(row.dataType.slice(0, 18))}</text>`);
    });
    if (n.hiddenCount > 0) {
      const fy = CARD_HEADER_H + CARD_PAD_Y + n.rows.length * CARD_ROW_H + 14;
      out.push(`    <text x="12" y="${fy}" font-size="10.5" fill="${muted}">+ ${n.hiddenCount} 个其他列</text>`);
    }
    out.push("  </g>");
  }

  out.push("</svg>");
  return out.join("\n");
}
