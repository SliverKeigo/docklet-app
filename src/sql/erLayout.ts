// Deterministic, zero-overlap ER diagram layout and orthogonal routing engine.
// Splits Sugiyama base layout (`computeBaseErLayout`) from fast drag-offset
// application (`applyErOffsets`) so card dragging is O(V + E) (~0.05ms).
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
  parentTable: string;
  parentColumn: string;
  childTable: string;
  childColumn: string;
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
  parentDir: ErPoint;
  childDir: ErPoint;
  labelPos: ErPoint;
  label: string;
}

export interface ErLayoutOptions {
  direction: ErDirection;
  columnMode: ErColumnMode;
  showIsolated: boolean;
  focusTable?: string | null;
  focusHops?: 1 | 2 | null;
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

/** Pre-offset Sugiyama layout & pre-routed edges cached across drag frames. */
export interface ErBaseLayout {
  nodes: ErNodeLayout[];
  edges: ErEdgeInput[];
  routedEdges: ErEdgeLayout[];
  width: number;
  height: number;
  direction: ErDirection;
  isolatedTotal: number;
  relatedTotal: number;
}

export const CARD_HEADER_H = 34;
export const CARD_ROW_H = 23;
const CARD_FOOTER_H = 22;
export const CARD_PAD_Y = 4;

const LAYER_GAP_LR = 128;
const NODE_GAP_Y_LR = 28;
const LAYER_GAP_TB = 104;
const NODE_GAP_X_TB = 36;
const CLUSTER_GAP = 84;
const CANVAS_PAD = 48;

const upper = (s: string) => s.toUpperCase();

/** Extracts deduplicated same-schema FK edges from all tables' `TableDetails`. */
export function extractErEdges(tables: ErTableInput[]): ErEdgeInput[] {
  const byKey = new Map(tables.map((t) => [upper(t.name), t]));
  const edges: ErEdgeInput[] = [];
  const seen = new Set<string>();

  for (const child of tables) {
    const childKey = upper(child.name);
    const pkCols = new Set(child.columns.filter((c) => c.primaryKey).map((c) => upper(c.name)));
    const singlePk = pkCols.size === 1;
    const constraints = child.details?.constraints ?? [];
    const uniqueSingleCols = new Set(
      constraints
        .filter((c) => c.kind === "unique" && c.columns.length === 1)
        .map((c) => upper(c.columns[0])),
    );

    for (const c of constraints) {
      if (c.kind !== "foreignKey" || !c.references) continue;
      const parentKey = upper(c.references.table);
      const parentTable = byKey.get(parentKey);
      if (!parentTable) continue;
      if (c.references.schema && parentTable.schema && upper(c.references.schema) !== upper(parentTable.schema)) continue;
      const count = Math.min(c.columns.length, c.references.columns.length);
      for (let i = 0; i < count; i++) {
        const childCol = c.columns[i];
        const parentCol = c.references.columns[i];
        const sig = `${parentKey}.${upper(parentCol)}->${childKey}.${upper(childCol)}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        const childColUpper = upper(childCol);
        const oneToOne = (singlePk && pkCols.has(childColUpper)) || uniqueSingleCols.has(childColUpper);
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
  const pks: ErColumnRow[] = [];
  const fks: ErColumnRow[] = [];
  const rest: ErColumnRow[] = [];
  for (const c of table.columns) {
    const row: ErColumnRow = { name: c.name, dataType: c.dataType, primaryKey: c.primaryKey, foreignKey: fkCols.has(upper(c.name)), nullable: c.nullable };
    if (row.primaryKey) pks.push(row);
    else if (row.foreignKey) fks.push(row);
    else rest.push(row);
  }
  const ordered = [...pks, ...fks, ...rest];
  if (mode === "all") return { rows: ordered, hiddenCount: 0 };
  const keys = [...pks, ...fks];
  if (mode === "keys") {
    const shown = keys.length ? keys : ordered.slice(0, 3);
    return { rows: shown, hiddenCount: Math.max(0, ordered.length - shown.length) };
  }
  const shown = [...keys, ...rest.slice(0, Math.max(2, 8 - keys.length))];
  return { rows: shown, hiddenCount: Math.max(0, ordered.length - shown.length) };
}

function cardMetrics(table: ErTableInput, fkCols: Set<string>, mode: ErColumnMode) {
  const { rows, hiddenCount } = selectVisibleRows(table, fkCols, mode);
  let maxChars = table.name.length + 6;
  const rowOffsets: Record<string, number> = {};
  let y = CARD_HEADER_H + CARD_PAD_Y;
  for (const r of rows) {
    const badge = (r.primaryKey ? 3 : 0) + (r.foreignKey ? 3 : 0);
    maxChars = Math.max(maxChars, r.name.length + Math.min(18, r.dataType.length) + badge + 4);
    rowOffsets[upper(r.name)] = y + CARD_ROW_H / 2;
    y += CARD_ROW_H;
  }
  if (hiddenCount > 0) y += CARD_FOOTER_H;
  return {
    rows,
    hiddenCount,
    width: Math.round(Math.min(310, Math.max(205, maxChars * 7.2 + 32))),
    height: Math.max(CARD_HEADER_H + CARD_ROW_H, y + CARD_PAD_Y),
    rowOffsets,
  };
}

function filterByFocus(tables: ErTableInput[], edges: ErEdgeInput[], focusTable: string, hops: 1 | 2) {
  const focusKey = upper(focusTable);
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    (adj.get(e.parentTable) ?? (adj.set(e.parentTable, []), adj.get(e.parentTable)!)).push(e.childTable);
    (adj.get(e.childTable) ?? (adj.set(e.childTable, []), adj.get(e.childTable)!)).push(e.parentTable);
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

function connectedComponents(keys: string[], edges: ErEdgeInput[]): string[][] {
  const adj = new Map<string, string[]>(keys.map((k) => [k, []]));
  for (const e of edges) {
    if (e.parentTable === e.childTable) continue;
    adj.get(e.parentTable)?.push(e.childTable);
    adj.get(e.childTable)?.push(e.parentTable);
  }
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const k of keys) {
    if (visited.has(k)) continue;
    const queue = [k];
    visited.add(k);
    for (let head = 0; head < queue.length; head++) {
      for (const nb of adj.get(queue[head]) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    components.push(queue);
  }
  return components;
}

/** Cycle-safe longest-path layer assignment in $O(V + E)$. */
function assignLayers(comp: string[], edges: ErEdgeInput[]): Map<string, number> {
  const set = new Set(comp);
  const outgoing = new Map<string, Set<string>>(comp.map((k) => [k, new Set()]));
  const inCount = new Map<string, number>(comp.map((k) => [k, 0]));
  for (const e of edges) {
    if (e.parentTable === e.childTable || !set.has(e.parentTable) || !set.has(e.childTable)) continue;
    const out = outgoing.get(e.parentTable)!;
    if (!out.has(e.childTable)) {
      out.add(e.childTable);
      inCount.set(e.childTable, inCount.get(e.childTable)! + 1);
    }
  }

  const state = new Map<string, 0 | 1 | 2>(comp.map((k) => [k, 0]));
  const dagOut = new Map<string, string[]>(comp.map((k) => [k, []]));
  const dagIn = new Map<string, number>(comp.map((k) => [k, 0]));
  const rootsFirst = [...comp].sort((a, b) => inCount.get(a)! - inCount.get(b)! || a.localeCompare(b));
  function dfs(u: string) {
    state.set(u, 1);
    for (const v of outgoing.get(u)!) {
      const s = state.get(v)!;
      if (s === 1) continue;
      dagOut.get(u)!.push(v);
      dagIn.set(v, dagIn.get(v)! + 1);
      if (s === 0) dfs(v);
    }
    state.set(u, 2);
  }
  for (const k of rootsFirst) if (state.get(k) === 0) dfs(k);

  const indeg = new Map(dagIn);
  const layer = new Map<string, number>(comp.map((k) => [k, 0]));
  const q = comp.filter((k) => indeg.get(k) === 0).sort();
  for (let head = 0; head < q.length; head++) {
    const u = q[head];
    const lu = layer.get(u)!;
    for (const v of dagOut.get(u)!) {
      if (lu + 1 > layer.get(v)!) layer.set(v, lu + 1);
      const next = indeg.get(v)! - 1;
      indeg.set(v, next);
      if (next === 0) q.push(v);
    }
  }
  for (const u of comp) {
    const kids = dagOut.get(u)!;
    if (dagIn.get(u) === 0 && kids.length > 0) {
      let minChild = Infinity;
      for (const v of kids) minChild = Math.min(minChild, layer.get(v)!);
      if (minChild > 1) layer.set(u, minChild - 1);
    }
  }
  return layer;
}

/** Precomputes barycenters once per layer before `.sort()` (no comparator allocations). */
function sweepLayer(layer: string[], neighbors: Map<string, string[]>, pos: Map<string, number>) {
  const score = new Map<string, number>();
  for (let i = 0; i < layer.length; i++) {
    const k = layer[i];
    const nbs = neighbors.get(k)!;
    let sum = 0;
    let count = 0;
    for (let j = 0; j < nbs.length; j++) {
      const p = pos.get(nbs[j]);
      if (p !== undefined) {
        sum += p;
        count++;
      }
    }
    score.set(k, count ? sum / count : i);
  }
  layer.sort((a, b) => score.get(a)! - score.get(b)! || a.localeCompare(b));
  for (let i = 0; i < layer.length; i++) pos.set(layer[i], i);
}

function orderLayers(layers: string[][], edges: ErEdgeInput[]): string[][] {
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();
  const ordered = layers.map((l) => [...l].sort());
  const pos = new Map<string, number>();
  for (const l of ordered) {
    for (let i = 0; i < l.length; i++) {
      parentsOf.set(l[i], []);
      childrenOf.set(l[i], []);
      pos.set(l[i], i);
    }
  }
  for (const e of edges) {
    if (e.parentTable === e.childTable) continue;
    parentsOf.get(e.childTable)?.push(e.parentTable);
    childrenOf.get(e.parentTable)?.push(e.childTable);
  }
  for (let sweep = 0; sweep < 6; sweep++) {
    for (let i = 1; i < ordered.length; i++) sweepLayer(ordered[i], parentsOf, pos);
    for (let i = ordered.length - 2; i >= 0; i--) sweepLayer(ordered[i], childrenOf, pos);
  }
  return ordered;
}

/** Computes the Sugiyama base node placement (independent of user drag offsets). */
export function computeBaseErLayout(allTables: ErTableInput[], options: Omit<ErLayoutOptions, "offsets">): ErBaseLayout {
  const allEdges = extractErEdges(allTables);
  const scoped =
    options.focusTable && options.focusHops
      ? filterByFocus(allTables, allEdges, options.focusTable, options.focusHops)
      : { tables: allTables, edges: allEdges };

  const fkByTable = new Map<string, Set<string>>();
  const selfLoops = new Set<string>();
  for (const e of scoped.edges) {
    if (e.parentTable === e.childTable) selfLoops.add(e.parentTable);
    const set = fkByTable.get(e.childTable) ?? (fkByTable.set(e.childTable, new Set()), fkByTable.get(e.childTable)!);
    set.add(upper(e.childColumn));
  }

  const tableByKey = new Map(scoped.tables.map((t) => [upper(t.name), t]));
  const metricsByKey = new Map(
    scoped.tables.map((t) => [upper(t.name), cardMetrics(t, fkByTable.get(upper(t.name)) ?? new Set(), options.columnMode)]),
  );

  const keys = [...tableByKey.keys()].sort();
  const components = connectedComponents(keys, scoped.edges);
  const relatedComps: string[][] = [];
  const isolatedKeys: string[] = [];
  for (const c of components) {
    if (c.length > 1 || selfLoops.has(c[0])) relatedComps.push(c);
    else isolatedKeys.push(c[0]);
  }
  relatedComps.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
  isolatedKeys.sort();

  const relatedTotal = relatedComps.reduce((s, c) => s + c.length, 0);
  const isolatedTotal = isolatedKeys.length;
  const includeIsolated = options.showIsolated || relatedComps.length === 0;

  const nodes: ErNodeLayout[] = [];
  const makeNode = (k: string, x: number, y: number, layer: number, cluster: number, isolated: boolean): ErNodeLayout => {
    const t = tableByKey.get(k)!;
    const m = metricsByKey.get(k)!;
    return { key: k, schema: t.schema, name: t.name, x: Math.round(x), y: Math.round(y), width: m.width, height: m.height, layer, cluster, isolated, rows: m.rows, hiddenCount: m.hiddenCount, rowOffsets: m.rowOffsets };
  };

  let cursorY = CANVAS_PAD;
  relatedComps.forEach((comp, clusterIdx) => {
    const layerMap = assignLayers(comp, scoped.edges);
    let maxLayer = 0;
    for (const v of layerMap.values()) if (v > maxLayer) maxLayer = v;
    const rawLayers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
    for (const k of comp) rawLayers[layerMap.get(k)!].push(k);
    const orderedLayers = orderLayers(rawLayers, scoped.edges);

    if (options.direction === "LR") {
      const colWidths = orderedLayers.map((l) => Math.max(210, ...l.map((k) => metricsByKey.get(k)!.width)));
      const colHeights = orderedLayers.map((l) => l.reduce((s, k) => s + metricsByKey.get(k)!.height, 0) + Math.max(0, l.length - 1) * NODE_GAP_Y_LR);
      const clusterHeight = Math.max(...colHeights, 100);
      let x = CANVAS_PAD;
      orderedLayers.forEach((layerKeys, layerIdx) => {
        let y = cursorY + Math.round((clusterHeight - colHeights[layerIdx]) / 2);
        for (const k of layerKeys) {
          nodes.push(makeNode(k, x, y, layerIdx, clusterIdx, false));
          y += metricsByKey.get(k)!.height + NODE_GAP_Y_LR;
        }
        x += colWidths[layerIdx] + LAYER_GAP_LR;
      });
      cursorY += clusterHeight + CLUSTER_GAP;
    } else {
      const rowHeights = orderedLayers.map((l) => Math.max(80, ...l.map((k) => metricsByKey.get(k)!.height)));
      const rowWidths = orderedLayers.map((l) => l.reduce((s, k) => s + metricsByKey.get(k)!.width, 0) + Math.max(0, l.length - 1) * NODE_GAP_X_TB);
      const clusterWidth = Math.max(...rowWidths, 240);
      let y = cursorY;
      orderedLayers.forEach((layerKeys, layerIdx) => {
        let x = CANVAS_PAD + Math.round((clusterWidth - rowWidths[layerIdx]) / 2);
        for (const k of layerKeys) {
          nodes.push(makeNode(k, x, y, layerIdx, clusterIdx, false));
          x += metricsByKey.get(k)!.width + NODE_GAP_X_TB;
        }
        y += rowHeights[layerIdx] + LAYER_GAP_TB;
      });
      cursorY = y - LAYER_GAP_TB + CLUSTER_GAP;
    }
  });

  if (includeIsolated && isolatedKeys.length > 0) {
    const colsPerRow = Math.max(3, Math.min(6, Math.ceil(Math.sqrt(isolatedKeys.length))));
    let rowY = cursorY;
    for (let i = 0; i < isolatedKeys.length; i += colsPerRow) {
      let x = CANVAS_PAD;
      let rowH = 0;
      for (const k of isolatedKeys.slice(i, i + colsPerRow)) {
        const m = metricsByKey.get(k)!;
        nodes.push(makeNode(k, x, rowY, -1, -1, true));
        rowH = Math.max(rowH, m.height);
        x += m.width + 28;
      }
      rowY += rowH + 24;
    }
  }

  const baseNodeByKey = new Map(nodes.map((n) => [n.key, n]));
  const activeEdges = scoped.edges.filter((e) => baseNodeByKey.has(e.parentTable) && baseNodeByKey.has(e.childTable));
  const routedEdges = routeEdges(activeEdges, baseNodeByKey, nodes, options.direction);
  let minX = Infinity, minY = Infinity, maxRight = CANVAS_PAD, maxBottom = CANVAS_PAD;
  for (const n of nodes) {
    if (n.x < minX) minX = n.x;
    if (n.y < minY) minY = n.y;
    if (n.x + n.width > maxRight) maxRight = n.x + n.width;
    if (n.y + n.height > maxBottom) maxBottom = n.y + n.height;
  }
  for (const e of routedEdges) {
    for (const pt of e.points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxRight) maxRight = pt.x;
      if (pt.y > maxBottom) maxBottom = pt.y;
    }
  }
  if (nodes.length > 0 && (minX < CANVAS_PAD || minY < CANVAS_PAD)) {
    const dx = minX < CANVAS_PAD ? Math.round(CANVAS_PAD - minX) : 0;
    const dy = minY < CANVAS_PAD ? Math.round(CANVAS_PAD - minY) : 0;
    for (const n of nodes) { n.x += dx; n.y += dy; }
    for (const e of routedEdges) {
      for (const pt of e.points) { pt.x += dx; pt.y += dy; }
      e.labelPos = { x: e.labelPos.x + dx, y: e.labelPos.y + dy };
    }
    maxRight += dx;
    maxBottom += dy;
  }

  return {
    nodes,
    edges: activeEdges,
    routedEdges,
    width: Math.max(600, Math.round(maxRight + CANVAS_PAD)),
    height: Math.max(400, Math.round(maxBottom + CANVAS_PAD)),
    direction: options.direction,
    isolatedTotal,
    relatedTotal,
  };
}

/** Fast incremental offset application: O(1) when un-offset; only re-routes edges touching moved nodes on drag. */
export function applyErOffsets(base: ErBaseLayout, offsets?: Record<string, ErPoint>): ErLayoutResult {
  const movedKeys = new Set<string>();
  if (offsets) {
    for (const k in offsets) {
      const d = offsets[k];
      if (d && (d.x || d.y)) movedKeys.add(k);
    }
  }
  if (movedKeys.size === 0) {
    return {
      nodes: base.nodes,
      edges: base.routedEdges,
      width: base.width,
      height: base.height,
      isolatedTotal: base.isolatedTotal,
      relatedTotal: base.relatedTotal,
    };
  }

  let maxRight = base.width - CANVAS_PAD;
  let maxBottom = base.height - CANVAS_PAD;
  const nodes = base.nodes.slice();
  const nodeByKey = new Map<string, ErNodeLayout>();
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (movedKeys.has(n.key)) {
      const d = offsets![n.key];
      const moved = { ...n, x: Math.round(n.x + d.x), y: Math.round(n.y + d.y) };
      nodes[i] = moved;
      nodeByKey.set(moved.key, moved);
      if (moved.x + moved.width > maxRight) maxRight = moved.x + moved.width;
      if (moved.y + moved.height > maxBottom) maxBottom = moved.y + moved.height;
    } else {
      nodeByKey.set(n.key, n);
    }
  }

  // Only re-route edges incident to a moved node; untouched edges reuse their cached geometry directly.
  const dirtyInputs: ErEdgeInput[] = [];
  const dirtySlots: number[] = [];
  for (let i = 0; i < base.edges.length; i++) {
    const e = base.edges[i];
    if (movedKeys.has(e.parentTable) || movedKeys.has(e.childTable)) {
      dirtyInputs.push(e);
      dirtySlots.push(i);
    }
  }
  const routedEdges = dirtyInputs.length ? base.routedEdges.slice() : base.routedEdges;
  if (dirtyInputs.length) {
    const fresh = routeEdges(dirtyInputs, nodeByKey, nodes, base.direction);
    for (let j = 0; j < fresh.length; j++) {
      routedEdges[dirtySlots[j]] = fresh[j];
      for (const pt of fresh[j].points) {
        if (pt.x > maxRight) maxRight = pt.x;
        if (pt.y > maxBottom) maxBottom = pt.y;
      }
    }
  }

  return {
    nodes,
    edges: routedEdges,
    width: Math.max(600, Math.round(maxRight + CANVAS_PAD)),
    height: Math.max(400, Math.round(maxBottom + CANVAS_PAD)),
    isolatedTotal: base.isolatedTotal,
    relatedTotal: base.relatedTotal,
  };
}

/** Computes clean, collision-free ER diagram layout + orthogonal routed edges. */
export function computeErLayout(allTables: ErTableInput[], options: ErLayoutOptions): ErLayoutResult {
  return applyErOffsets(computeBaseErLayout(allTables, options), options.offsets);
}

const portY = (node: ErNodeLayout, colName: string) => node.y + (node.rowOffsets[upper(colName)] ?? CARD_HEADER_H / 2);

function routeEdges(edges: ErEdgeInput[], nodeByKey: Map<string, ErNodeLayout>, allNodes: ErNodeLayout[], direction: ErDirection): ErEdgeLayout[] {
  const out: ErEdgeLayout[] = [];
  const gutterSlots = new Map<string, number>();
  const nextSlot = (key: string) => {
    const n = gutterSlots.get(key) ?? 0;
    gutterSlots.set(key, n + 1);
    return n;
  };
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
  const push = (e: ErEdgeInput, parent: ErNodeLayout, child: ErNodeLayout, selfLoop: boolean, points: ErPoint[], parentDir: ErPoint, childDir: ErPoint, labelPos: ErPoint) =>
    out.push({
      id: e.id, constraintName: e.constraintName, parentKey: parent.key, parentColumn: e.parentColumn,
      childKey: child.key, childColumn: e.childColumn, oneToOne: e.oneToOne, selfLoop,
      points, parentDir, childDir, labelPos, label: `${e.childColumn} → ${e.parentColumn}`,
    });

  for (const e of edges) {
    const parent = nodeByKey.get(e.parentTable), child = nodeByKey.get(e.childTable);
    if (!parent || !child) continue;
    if (parent.key === child.key) {
      const py = portY(parent, e.parentColumn), cy = portY(child, e.childColumn);
      const y2 = Math.abs(cy - py) < 12 ? py + 18 : cy;
      const loopX = parent.x + parent.width + 32 + nextSlot(`self:${parent.key}`) * 14;
      push(e, parent, child, true, [{ x: parent.x + parent.width, y: py }, { x: loopX, y: py }, { x: loopX, y: y2 }, { x: child.x + child.width, y: y2 }], { x: 1, y: 0 }, { x: 1, y: 0 }, { x: loopX + 6, y: (py + y2) / 2 });
    } else if (direction === "LR") {
      const forward = child.x >= parent.x + parent.width - 10, py = portY(parent, e.parentColumn), cy = portY(child, e.childColumn);
      if (forward && Math.abs(child.layer - parent.layer) <= 1) {
        const gL = parent.x + parent.width + 24, gR = child.x - 24, slot = nextSlot(`lr:${parent.cluster}:${parent.layer}->${child.layer}`);
        const mid = gR > gL + 16 ? Math.min(gR, gL + (slot % 6) * 14) : (parent.x + parent.width + child.x) / 2;
        push(e, parent, child, false, [{ x: parent.x + parent.width, y: py }, { x: mid, y: py }, { x: mid, y: cy }, { x: child.x, y: cy }], { x: 1, y: 0 }, { x: -1, y: 0 }, { x: mid, y: (py + cy) / 2 });
      } else {
        const b = clusterBounds.get(parent.cluster) ?? { minY: Math.min(parent.y, child.y), maxY: Math.max(parent.y + parent.height, child.y + child.height) };
        const useTop = py + cy < b.minY + b.maxY, slot = nextSlot(`bypass:${parent.cluster}:${useTop ? "t" : "b"}`);
        const laneOffset = 18 + (slot % 4) * 10, laneY = useTop ? b.minY - laneOffset : b.maxY + laneOffset, stub = 20 + (slot % 4) * 8;
        const startX = forward ? parent.x + parent.width : parent.x, endX = forward ? child.x : child.x + child.width;
        const pDirX = forward ? 1 : -1, cDirX = forward ? -1 : 1;
        push(e, parent, child, false, [{ x: startX, y: py }, { x: startX + pDirX * stub, y: py }, { x: startX + pDirX * stub, y: laneY }, { x: endX + cDirX * stub, y: laneY }, { x: endX + cDirX * stub, y: cy }, { x: endX, y: cy }], { x: pDirX, y: 0 }, { x: cDirX, y: 0 }, { x: (startX + endX) / 2, y: laneY });
      }
    } else {
      const px = parent.x + parent.width / 2, cx = child.x + child.width / 2, forward = child.y >= parent.y + parent.height - 10;
      const slot = nextSlot(`tb:${parent.cluster}:${parent.layer}->${child.layer}`);
      if (forward && Math.abs(child.layer - parent.layer) <= 1) {
        const gT = parent.y + parent.height + 22, gB = child.y - 22;
        const midY = gB > gT + 14 ? Math.min(gB, gT + (slot % 5) * 12) : (parent.y + parent.height + child.y) / 2;
        push(e, parent, child, false, [{ x: px, y: parent.y + parent.height }, { x: px, y: midY }, { x: cx, y: midY }, { x: cx, y: child.y }], { x: 0, y: 1 }, { x: 0, y: -1 }, { x: (px + cx) / 2, y: midY });
      } else {
        const b = clusterBounds.get(parent.cluster) ?? { minX: Math.min(parent.x, child.x), maxX: Math.max(parent.x + parent.width, child.x + child.width) };
        const laneX = b.maxX + 28 + nextSlot(`tb-bypass:${parent.cluster}`) * 14, startY = parent.y + parent.height, endY = child.y;
        push(e, parent, child, false, [{ x: px, y: startY }, { x: px, y: startY + 18 }, { x: laneX, y: startY + 18 }, { x: laneX, y: endY - 18 }, { x: cx, y: endY - 18 }, { x: cx, y: endY }], { x: 0, y: 1 }, { x: 0, y: -1 }, { x: laneX, y: (startY + endY) / 2 });
      }
    }
  }
  return out;
}

const mermaidId = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_") || "TABLE";

/** Exports the ER model as valid Mermaid `erDiagram` with consistent entity casing. */
export function erToMermaid(tables: ErTableInput[], edges: ErEdgeInput[]): string {
  const idByKey = new Map<string, string>();
  const lines = ["erDiagram"];
  for (const t of tables) {
    const id = mermaidId(t.name);
    idByKey.set(upper(t.name), id);
    lines.push(`  ${id} {`);
    for (const c of t.columns) {
      const safeType = c.dataType.replace(/\s+/g, "_").replace(/[(),]/g, "");
      lines.push(`    ${safeType || "TEXT"} ${mermaidId(c.name)}${c.primaryKey ? " PK" : ""}`);
    }
    lines.push("  }");
  }
  for (const e of edges) {
    const pId = idByKey.get(e.parentTable) ?? mermaidId(e.parentTable);
    const cId = idByKey.get(e.childTable) ?? mermaidId(e.childTable);
    lines.push(`  ${pId} ${e.oneToOne ? "||--||" : "||--o{"} ${cId} : "${e.childColumn} -> ${e.parentColumn}"`);
  }
  return lines.join("\n");
}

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
      out.push(`| \`${cell(e.childTable)}\` | \`${cell(e.childColumn)}\` | ${e.oneToOne ? "1 : 1" : "N : 1"} | \`${cell(e.parentTable)}\` | \`${cell(e.parentColumn)}\` | ${cell(e.constraintName) || "-"} |`);
    }
    out.push("");
  }
  out.push("## 表结构明细", "");
  for (const t of tables) {
    out.push(`### ${t.name}`, "", "| 列名 | 数据类型 | 主键 | 可空 | 默认值 | 注释 |", "| --- | --- | --- | --- | --- | --- |");
    for (const c of t.columns) {
      out.push(`| \`${cell(c.name)}\` | \`${cell(c.dataType)}\` | ${c.primaryKey ? "PK" : ""} | ${c.nullable ? "YES" : "NO"} | ${cell(c.defaultValue) || "-"} | ${cell(c.comment) || "-"} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

const escXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function svgRoundedPath(pts: ErPoint[], radius = 8): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], curr = pts[i], next = pts[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) d += ` L ${curr.x} ${curr.y}`;
    else d += ` L ${curr.x - ((curr.x - prev.x) / d1) * r} ${curr.y - ((curr.y - prev.y) / d1) * r} Q ${curr.x} ${curr.y} ${curr.x + ((next.x - curr.x) / d2) * r} ${curr.y + ((next.y - curr.y) / d2) * r}`;
  }
  return `${d} L ${pts[pts.length - 1].x} ${pts[pts.length - 1].y}`;
}

export function erToSvg(layout: ErLayoutResult, dark = false): string {
  const [bg, card, header, border, fg, muted, edgeColor, pkColor, fkColor] = dark
    ? ["#1b1c1e", "#232529", "#2a2d34", "#383c45", "#e8eaed", "#989da6", "#6882a6", "#e0a53c", "#38bdf8"]
    : ["#f7f8fa", "#ffffff", "#f0f4fa", "#d5dce6", "#18191c", "#666b75", "#8094b0", "#b4690e", "#0066dc"];

  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" font-family="system-ui, -apple-system, sans-serif">`,
    `  <rect width="100%" height="100%" fill="${bg}" />`,
  ];
  for (const e of layout.edges) {
    out.push(`  <path d="${svgRoundedPath(e.points)}" fill="none" stroke="${edgeColor}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />`);
  }
  for (const n of layout.nodes) {
    out.push(
      `  <g transform="translate(${n.x}, ${n.y})">`,
      `    <rect width="${n.width}" height="${n.height}" rx="8" fill="${card}" stroke="${border}" stroke-width="1" />`,
      `    <path d="M 0 8 Q 0 0 8 0 L ${n.width - 8} 0 Q ${n.width} 0 ${n.width} 8 L ${n.width} ${CARD_HEADER_H} L 0 ${CARD_HEADER_H} Z" fill="${header}" />`,
      `    <line x1="0" y1="${CARD_HEADER_H}" x2="${n.width}" y2="${CARD_HEADER_H}" stroke="${border}" stroke-width="1" />`,
      `    <text x="12" y="22" font-size="12.5" font-weight="600" fill="${fg}">${escXml(n.name)}</text>`,
    );
    n.rows.forEach((row, idx) => {
      const ry = CARD_HEADER_H + CARD_PAD_Y + idx * CARD_ROW_H + 15;
      const tag = row.primaryKey ? "PK" : row.foreignKey ? "FK" : "";
      if (tag) out.push(`    <text x="10" y="${ry}" font-size="9.5" font-weight="700" font-family="Menlo, monospace" fill="${row.primaryKey ? pkColor : fkColor}">${tag}</text>`);
      out.push(
        `    <text x="32" y="${ry}" font-size="11.5" fill="${fg}">${escXml(row.name)}</text>`,
        `    <text x="${n.width - 10}" y="${ry}" text-anchor="end" font-size="10.5" font-family="Menlo, monospace" fill="${muted}">${escXml(row.dataType.slice(0, 18))}</text>`,
      );
    });
    if (n.hiddenCount > 0) {
      out.push(`    <text x="12" y="${CARD_HEADER_H + CARD_PAD_Y + n.rows.length * CARD_ROW_H + 14}" font-size="10.5" fill="${muted}">+ ${n.hiddenCount} 个其他列</text>`);
    }
    out.push("  </g>");
  }
  out.push("</svg>");
  return out.join("\n");
}
