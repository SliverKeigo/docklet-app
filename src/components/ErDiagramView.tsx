// Interactive GPU-accelerated ER Diagram view powered by NSH <Canvas>.
// Splits Sugiyama layout from drag offsets, culls offscreen cards/edges to the
// viewport AABB, and batches dot-grid & background-edge draw calls for 120 FPS.
import { Canvas, cleanup, colorScheme, computed, effect, OffscreenCanvas, Path2D, signal, Text, token, untracked, View, type CanvasRenderingContext2D, type CanvasSize } from "nsh";
import { Menu } from "nsh/desktop";
import {
  applyErOffsets,
  CARD_HEADER_H,
  CARD_PAD_Y,
  CARD_ROW_H,
  computeBaseErLayout,
  erToMarkdown,
  erToMermaid,
  erToSvg,
  extractErEdges,
  type ErBaseLayout,
  type ErColumnMode,
  type ErDirection,
  type ErEdgeLayout,
  type ErLayoutResult,
  type ErNodeLayout,
  type ErPoint,
  type ErTableInput,
} from "../sql/erLayout";
import { copyText } from "../state/commands";
import { cachedColumns, cachedDetails, ensureColumns, ensureDetails, errorText, loadSchemaObjects, schemaObjects } from "../state/live";
import { files } from "../state/native";
import { openTableOf, status } from "../state/store";
import { Button, IconButton } from "../ui/Button";
import { SearchField, Segmented } from "../ui/form";
import { Badge, Empty, ToolbarSeparator } from "../ui/surface";

const DIRECTIONS: { value: ErDirection; label: string; menuLabel: string }[] = [
  { value: "LR", label: "左→右", menuLabel: "横向排版（左→右）" },
  { value: "TB", label: "上→下", menuLabel: "纵向排版（上→下）" },
];
const COLUMN_MODES: { value: ErColumnMode; label: string; menuLabel: string }[] = [
  { value: "keys", label: "主外键", menuLabel: "字段：仅显示主外键" },
  { value: "compact", label: "核心列", menuLabel: "字段：核心列" },
  { value: "all", label: "全部列", menuLabel: "字段：全部列" },
];

// Cached horizontal dashed-line Path2D for the viewport dot grid: 1 stroke call per frame instead of 6,000+ fillRects.
let cachedGridKey = "";
let cachedGridPath: Path2D | null = null;
function dotGridPath(width: number, height: number, step: number): Path2D {
  const w = Math.ceil(width / 64) * 64 + step * 2;
  const h = Math.ceil(height / 64) * 64 + step * 2;
  const key = `${w}:${h}:${step}`;
  if (cachedGridPath && cachedGridKey === key) return cachedGridPath;
  const path = new Path2D();
  for (let y = 0; y <= h; y += step) {
    path.moveTo(0, y);
    path.lineTo(w, y);
  }
  cachedGridKey = key;
  cachedGridPath = path;
  return path;
}

function roundedRectPath(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, topOnly = false) {
  const rad = Math.min(r, w / 2, topOnly ? h : h / 2);
  cx.beginPath();
  cx.moveTo(x + rad, y);
  cx.lineTo(x + w - rad, y);
  cx.arcTo(x + w, y, x + w, y + rad, rad);
  if (topOnly) {
    cx.lineTo(x + w, y + h);
    cx.lineTo(x, y + h);
  } else {
    cx.lineTo(x + w, y + h - rad);
    cx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
    cx.lineTo(x + rad, y + h);
    cx.arcTo(x, y + h, x, y + h - rad, rad);
  }
  cx.lineTo(x, y + rad);
  cx.arcTo(x, y, x + rad, y, rad);
  cx.closePath();
}

function appendOrthogonalPath(cx: CanvasRenderingContext2D, pts: ErPoint[], radius = 8) {
  if (pts.length < 2) return;
  cx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], curr = pts[i], next = pts[i + 1];
    const r = Math.min(radius, Math.hypot(curr.x - prev.x, curr.y - prev.y) / 2, Math.hypot(next.x - curr.x, next.y - curr.y) / 2);
    if (r < 1) cx.lineTo(curr.x, curr.y);
    else cx.arcTo(curr.x, curr.y, next.x, next.y, r);
  }
  cx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
}

function appendEndpointMarker(cx: CanvasRenderingContext2D, pt: ErPoint, dir: ErPoint, many: boolean) {
  const px = -dir.y, py = dir.x;
  if (many) {
    const bx = pt.x + dir.x * 11, by = pt.y + dir.y * 11;
    cx.moveTo(bx, by);
    cx.lineTo(pt.x + px * 5.5, pt.y + py * 5.5);
    cx.moveTo(bx, by);
    cx.lineTo(pt.x - px * 5.5, pt.y - py * 5.5);
    cx.moveTo(bx + px * 4.5, by + py * 4.5);
    cx.lineTo(bx - px * 4.5, by - py * 4.5);
  } else {
    for (const d of [6, 10]) {
      const mx = pt.x + dir.x * d, my = pt.y + dir.y * d;
      cx.moveTo(mx + px * 5, my + py * 5);
      cx.lineTo(mx - px * 5, my - py * 5);
    }
  }
}

const truncateText = (text: string, maxChars: number) =>
  text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0, b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2] + alphabet[((b0 & 3) << 4) | (b1 >> 4)] + (i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)] : "=") + (i + 2 < bytes.length ? alphabet[b2 & 63] : "=");
  }
  return out;
}

interface ErPalette {
  dark: boolean;
  bgColor: string;
  cardBg: string;
  borderCol: string;
  fgCol: string;
  mutedFg: string;
  signalCol: string;
  warningCol: string;
  headerBg: string;
  headerSelBg: string;
  dotCol: string;
  edgeBase: string;
}

function readErPalette(dark: boolean): ErPalette {
  return {
    dark,
    bgColor: token("muted"),
    cardBg: token("card"),
    borderCol: token("border"),
    fgCol: token("foreground"),
    mutedFg: token("muted-foreground"),
    signalCol: token("signal"),
    warningCol: token("warning"),
    headerBg: dark ? "#2a2d36" : "#f2f5fa",
    headerSelBg: dark ? "#1d314d" : "#e3efff",
    dotCol: dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.08)",
    edgeBase: dark ? "#5b6d85" : "#8fa1b8",
  };
}

interface WorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function edgeVisible(e: ErEdgeLayout, cull: WorldRect | null): boolean {
  if (!cull) return true;
  let ex0 = Infinity, ey0 = Infinity, ex1 = -Infinity, ey1 = -Infinity;
  for (const pt of e.points) {
    if (pt.x < ex0) ex0 = pt.x;
    if (pt.y < ey0) ey0 = pt.y;
    if (pt.x > ex1) ex1 = pt.x;
    if (pt.y > ey1) ey1 = pt.y;
  }
  return ex1 >= cull.minX && ex0 <= cull.maxX && ey1 >= cull.minY && ey0 <= cull.maxY;
}

function drawErWorld(cx: CanvasRenderingContext2D, l: ErLayoutResult, pal: ErPalette, sel: string | null, cull: WorldRect | null = null) {
  const activeEdges = new Set<string>();
  const activeNodes = new Set<string>();
  if (sel) {
    activeNodes.add(sel);
    for (const e of l.edges) {
      if (e.parentKey === sel || e.childKey === sel) {
        activeEdges.add(e.id);
        activeNodes.add(e.parentKey);
        activeNodes.add(e.childKey);
      }
    }
  }

  // Batch all non-highlighted visible edges into ONE path + ONE stroke call.
  cx.save();
  cx.globalAlpha = sel ? 0.16 : 0.78;
  cx.strokeStyle = pal.edgeBase;
  cx.lineWidth = 1.4;
  cx.lineCap = "round";
  cx.lineJoin = "round";
  cx.beginPath();
  for (const e of l.edges) {
    if (activeEdges.has(e.id) || !edgeVisible(e, cull)) continue;
    appendOrthogonalPath(cx, e.points, 9);
    appendEndpointMarker(cx, e.points[0], e.parentDir, false);
    appendEndpointMarker(cx, e.points[e.points.length - 1], e.childDir, !e.oneToOne);
  }
  cx.stroke();
  cx.restore();

  // Draw highlighted edges + labels on top.
  if (activeEdges.size) {
    cx.save();
    cx.strokeStyle = pal.signalCol;
    cx.lineWidth = 2.2;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.beginPath();
    for (const e of l.edges) {
      if (!activeEdges.has(e.id) || !edgeVisible(e, cull)) continue;
      appendOrthogonalPath(cx, e.points, 9);
      appendEndpointMarker(cx, e.points[0], e.parentDir, false);
      appendEndpointMarker(cx, e.points[e.points.length - 1], e.childDir, !e.oneToOne);
    }
    cx.stroke();
    cx.font = "500 10px Menlo, monospace";
    cx.textAlign = "center";
    cx.textBaseline = "middle";
    cx.lineWidth = 1;
    for (const e of l.edges) {
      if (!activeEdges.has(e.id) || !edgeVisible(e, cull)) continue;
      const textW = e.label.length * 6.2 + 12;
      cx.fillStyle = pal.cardBg;
      roundedRectPath(cx, e.labelPos.x - textW / 2, e.labelPos.y - 9, textW, 18, 4);
      cx.fill();
      cx.stroke();
      cx.fillStyle = pal.signalCol;
      cx.fillText(e.label, e.labelPos.x, e.labelPos.y);
    }
    cx.restore();
  }

  const useShadow = l.nodes.length <= 45;
  for (const n of l.nodes) {
    if (cull && (n.x + n.width < cull.minX || n.x > cull.maxX || n.y + n.height < cull.minY || n.y > cull.maxY)) continue;
    const isSelected = sel === n.key;
    const isNeighbor = sel ? activeNodes.has(n.key) : false;

    cx.save();
    if (sel && !isNeighbor) cx.globalAlpha = 0.28;
    if (useShadow) {
      cx.shadowColor = pal.dark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.09)";
      cx.shadowBlur = isSelected ? 16 : 8;
    }
    cx.fillStyle = pal.cardBg;
    roundedRectPath(cx, n.x, n.y, n.width, n.height, 8);
    cx.fill();
    if (useShadow) cx.shadowBlur = 0;

    cx.fillStyle = isSelected ? pal.headerSelBg : pal.headerBg;
    roundedRectPath(cx, n.x, n.y, n.width, CARD_HEADER_H, 8, true);
    cx.fill();

    cx.strokeStyle = isSelected ? pal.signalCol : pal.borderCol;
    cx.lineWidth = 1;
    cx.beginPath();
    cx.moveTo(n.x, n.y + CARD_HEADER_H);
    cx.lineTo(n.x + n.width, n.y + CARD_HEADER_H);
    cx.stroke();

    roundedRectPath(cx, n.x, n.y, n.width, n.height, 8);
    cx.strokeStyle = isSelected || isNeighbor ? pal.signalCol : pal.borderCol;
    cx.lineWidth = isSelected ? 2 : isNeighbor ? 1.4 : 1;
    cx.stroke();

    cx.font = "600 12.5px system-ui";
    cx.fillStyle = isSelected ? pal.signalCol : pal.fgCol;
    cx.textAlign = "left";
    cx.textBaseline = "middle";
    cx.fillText(truncateText(n.name, Math.floor((n.width - 42) / 7.5)), n.x + 11, n.y + CARD_HEADER_H / 2);

    cx.font = "500 10px Menlo, monospace";
    cx.fillStyle = pal.mutedFg;
    cx.textAlign = "right";
    cx.fillText(`${n.rows.length + n.hiddenCount}`, n.x + n.width - 10, n.y + CARD_HEADER_H / 2);

    n.rows.forEach((row, idx) => {
      const ry = n.y + CARD_HEADER_H + CARD_PAD_Y + idx * CARD_ROW_H + CARD_ROW_H / 2;
      if (idx > 0) {
        cx.strokeStyle = pal.dark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.045)";
        cx.lineWidth = 1;
        cx.beginPath();
        cx.moveTo(n.x + 8, n.y + CARD_HEADER_H + CARD_PAD_Y + idx * CARD_ROW_H);
        cx.lineTo(n.x + n.width - 8, n.y + CARD_HEADER_H + CARD_PAD_Y + idx * CARD_ROW_H);
        cx.stroke();
      }
      if (row.primaryKey || row.foreignKey) {
        cx.font = "700 9.5px Menlo, monospace";
        cx.fillStyle = row.primaryKey ? pal.warningCol : pal.signalCol;
        cx.textAlign = "left";
        cx.fillText(row.primaryKey && row.foreignKey ? "PF" : row.primaryKey ? "PK" : "FK", n.x + 10, ry);
      }
      cx.font = row.primaryKey ? "600 11.5px system-ui" : "400 11.5px system-ui";
      cx.fillStyle = pal.fgCol;
      cx.textAlign = "left";
      cx.fillText(truncateText(row.name, Math.max(8, Math.floor((n.width - 110) / 7))), n.x + 31, ry);
      cx.font = "400 10.5px Menlo, monospace";
      cx.fillStyle = pal.mutedFg;
      cx.textAlign = "right";
      cx.fillText(truncateText(row.dataType, 16), n.x + n.width - 10, ry);
    });

    if (n.hiddenCount > 0) {
      cx.font = "400 10.5px system-ui";
      cx.fillStyle = pal.mutedFg;
      cx.textAlign = "left";
      cx.fillText(`+ ${n.hiddenCount} 个其他列`, n.x + 11, n.y + CARD_HEADER_H + CARD_PAD_Y + n.rows.length * CARD_ROW_H + 11);
    }
    cx.restore();
  }
}

export function ErDiagramView(props: { connectionId: string; schema: string; initialFocus?: string | null }) {
  const direction = signal<ErDirection>("LR");
  const columnMode = signal<ErColumnMode>("compact");
  const showIsolated = signal(false);
  const focusTable = signal<string | null>(props.initialFocus ?? null);
  const focusHops = signal<1 | 2 | null>(props.initialFocus ? 2 : null);
  const selectedKey = signal<string | null>(props.initialFocus ? props.initialFocus.toUpperCase() : null);
  const search = signal("");
  const offsets = signal<Record<string, ErPoint>>({});
  const zoom = signal(1);
  const pan = signal<ErPoint>({ x: 24, y: 24 });
  const viewport = signal<CanvasSize>({ width: 900, height: 600 });
  const hasFitted = signal(false);
  const loadState = signal<{ done: number; total: number; loading: boolean }>({ done: 0, total: 0, loading: true });

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  effect(() => {
    const { connectionId: connId, schema } = props;
    void (async () => {
      await loadSchemaObjects(connId, schema);
      if (disposed) return;
      const loaded = schemaObjects()[`${connId}/${schema}`];
      const names = loaded?.state === "ready" ? loaded.value.tables : [];
      loadState.set({ done: 0, total: names.length, loading: names.length > 0 });
      for (let i = 0; i < names.length; i += 6) {
        if (disposed) return;
        const slice = names.slice(i, i + 6);
        await Promise.all(slice.flatMap((name) => [ensureColumns(connId, schema, name), ensureDetails(connId, schema, name)]));
        const done = Math.min(names.length, i + slice.length);
        if (!disposed) loadState.set({ done, total: names.length, loading: done < names.length });
      }
      if (!disposed) loadState.set({ done: names.length, total: names.length, loading: false });
    })();
  });

  const tables = computed<ErTableInput[]>(() => {
    const { connectionId: connId, schema } = props;
    const loaded = schemaObjects()[`${connId}/${schema}`];
    const names = loaded?.state === "ready" ? loaded.value.tables : [];
    const out: ErTableInput[] = [];
    for (const name of names) {
      const cols = cachedColumns(connId, schema, name);
      if (cols?.state !== "ready") continue;
      const det = cachedDetails(connId, schema, name);
      out.push({ schema, name, columns: cols.value, details: det?.state === "ready" ? det.value : null });
    }
    return out;
  });

  // Heavy Sugiyama layout runs ONLY when schema/direction/mode/focus changes — NEVER on card drag!
  const baseLayout = computed<ErBaseLayout>(() =>
    computeBaseErLayout(tables(), {
      direction: direction(),
      columnMode: columnMode(),
      showIsolated: showIsolated(),
      focusTable: focusTable(),
      focusHops: focusHops(),
    }),
  );
  // Dragging a card only translates coordinates & routes edges (~0.05ms).
  const layout = computed<ErLayoutResult>(() => applyErOffsets(baseLayout(), offsets()));

  function fitToView(targetLayout = untracked(layout)) {
    const vp = untracked(viewport);
    if (!targetLayout.nodes.length || vp.width < 100 || vp.height < 100) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of targetLayout.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height);
    }
    const nextZoom = Math.min(1.05, Math.max(0.32, Math.min(vp.width / Math.max(100, maxX - minX + 96), vp.height / Math.max(100, maxY - minY + 96))));
    zoom.set(Number(nextZoom.toFixed(2)));
    pan.set({ x: Math.round(vp.width / 2 - ((minX + maxX) / 2) * nextZoom), y: Math.round(vp.height / 2 - ((minY + maxY) / 2) * nextZoom) });
  }

  function applyLayoutChange(mutate: () => void, resetOffsets = false) {
    mutate();
    if (resetOffsets) offsets.set({});
    setTimeout(() => fitToView(), 0);
  }

  effect(() => {
    const ls = loadState(), l = layout();
    if (!ls.loading && l.nodes.length > 0 && !untracked(hasFitted)) {
      hasFitted.set(true);
      fitToView(l);
    }
  });

  function centerOnNode(node: ErNodeLayout) {
    const vp = untracked(viewport);
    const z = Math.max(0.85, untracked(zoom));
    zoom.set(z);
    pan.set({ x: Math.round(vp.width / 2 - (node.x + node.width / 2) * z), y: Math.round(vp.height / 2 - (node.y + node.height / 2) * z) });
    selectedKey.set(node.key);
  }

  function applyZoom(factor: number, anchor?: ErPoint) {
    const prev = untracked(zoom);
    const next = Math.min(2.2, Math.max(0.25, Number((prev * factor).toFixed(3))));
    if (next === prev) return;
    const vp = untracked(viewport), p = untracked(pan);
    const ax = anchor?.x ?? vp.width / 2, ay = anchor?.y ?? vp.height / 2;
    zoom.set(next);
    pan.set({ x: ax - ((ax - p.x) / prev) * next, y: ay - ((ay - p.y) / prev) * next });
  }

  const screenToWorld = (pt: ErPoint): ErPoint => {
    const p = untracked(pan), z = untracked(zoom);
    return { x: (pt.x - p.x) / z, y: (pt.y - p.y) / z };
  };

  function hitNode(worldPt: ErPoint): ErNodeLayout | null {
    const list = untracked(layout).nodes;
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i];
      if (worldPt.x >= n.x && worldPt.x <= n.x + n.width && worldPt.y >= n.y && worldPt.y <= n.y + n.height) return n;
    }
    return null;
  }

  let drag: { mode: "pan"; startScreen: ErPoint; startPan: ErPoint; moved: boolean } | { mode: "node"; key: string; startScreen: ErPoint; startOffset: ErPoint; moved: boolean } | null = null;

  function onPressDown(e: { position: ErPoint }) {
    const hit = hitNode(screenToWorld(e.position));
    drag = hit
      ? { mode: "node", key: hit.key, startScreen: e.position, startOffset: untracked(offsets)[hit.key] ?? { x: 0, y: 0 }, moved: false }
      : { mode: "pan", startScreen: e.position, startPan: untracked(pan), moved: false };
  }

  function onMouseMove(e: { position: ErPoint; pressedButton: string | null }) {
    if (!drag || e.pressedButton !== "left") return;
    const dx = e.position.x - drag.startScreen.x, dy = e.position.y - drag.startScreen.y;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    if (drag.mode === "pan") {
      pan.set({ x: drag.startPan.x + dx, y: drag.startPan.y + dy });
    } else {
      const z = untracked(zoom);
      offsets.set({ ...untracked(offsets), [drag.key]: { x: drag.startOffset.x + dx / z, y: drag.startOffset.y + dy / z } });
    }
  }

  function onPress(e: { position: ErPoint; clickCount: number }) {
    const moved = drag?.moved;
    drag = null;
    if (moved) return;
    const hit = hitNode(screenToWorld(e.position));
    if (!hit) return selectedKey.set(null);
    if (e.clickCount >= 2) return openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "data");
    selectedKey.set(selectedKey() === hit.key ? null : hit.key);
  }

  function onContextMenu(e: { position: ErPoint; pagePosition: ErPoint }) {
    const hit = hitNode(screenToWorld(e.position));
    if (!hit) {
      void Menu.popup(
        [
          { label: "适应窗口", onSelect: () => fitToView() },
          { label: "重新自动排版", onSelect: () => applyLayoutChange(() => {}, true) },
        ],
        e.pagePosition,
      );
      return;
    }
    selectedKey.set(hit.key);
    void Menu.popup(
      [
        { label: `打开表「${hit.name}」数据`, onSelect: () => openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "data") },
        { label: `查看「${hit.name}」结构`, onSelect: () => openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "columns") },
        { type: "separator" },
        ...([1, 2] as const).map((hops) => ({
          label: `聚焦「${hit.name}」${hops} 跳关联`,
          onSelect: () => applyLayoutChange(() => { focusTable.set(hit.name); focusHops.set(hops); }, true),
        })),
        ...(focusTable()
          ? [{ label: "退出聚焦，显示全部表", onSelect: () => applyLayoutChange(() => { focusTable.set(null); focusHops.set(null); }, true) }]
          : []),
      ],
      e.pagePosition,
    );
  }

  function drawCanvas(cx: CanvasRenderingContext2D, size: CanvasSize) {
    if (size.width !== untracked(viewport).width || size.height !== untracked(viewport).height) viewport.set(size);
    const l = layout(), z = zoom(), p = pan(), sel = selectedKey();
    const pal = readErPalette(colorScheme() === "dark");

    cx.fillStyle = pal.bgColor;
    cx.fillRect(0, 0, size.width, size.height);

    // Cached dashed-line Path2D dot grid: 6 FFI calls per frame instead of 6,000+ fillRect calls.
    if (z >= 0.45) {
      const step = Math.round(Math.max(16, 24 * z));
      const ox = ((p.x % step) + step) % step, oy = ((p.y % step) + step) % step;
      cx.save();
      cx.translate(ox - step, oy - step);
      cx.strokeStyle = pal.dotCol;
      cx.lineWidth = 1.5;
      cx.setLineDash([1.5, step - 1.5]);
      cx.stroke(dotGridPath(size.width, size.height, step));
      cx.restore();
    }

    const pad = 80 / z;
    const cull: WorldRect = { minX: -p.x / z - pad, minY: -p.y / z - pad, maxX: (size.width - p.x) / z + pad, maxY: (size.height - p.y) / z + pad };
    cx.save();
    cx.translate(p.x, p.y);
    cx.scale(z, z);
    drawErWorld(cx, l, pal, sel, cull);
    cx.restore();
  }

  async function saveErExport(kind: "png" | "md" | "svg") {
    const l = layout();
    if (!l.nodes.length) return;
    const baseName = `${props.schema}${focusTable() ? `_${focusTable()}` : ""}_ER.${kind}`;
    try {
      let saved: { name: string } | null = null;
      if (kind === "png") {
        status.set("正在渲染高清 PNG…");
        const scale = Math.max(l.width, l.height) * 2 <= 16000 && l.width * l.height * 4 <= 60_000_000 ? 2 : 1;
        const off = new OffscreenCanvas(l.width, l.height);
        const cx = off.getContext("2d");
        const pal = readErPalette(colorScheme() === "dark");
        cx.fillStyle = pal.bgColor;
        cx.fillRect(0, 0, l.width, l.height);
        drawErWorld(cx, l, pal, null, null);
        const blob = await off.convertToBlob({ type: "image/png", scale });
        saved = await files.saveBinaryBase64(baseName, "PNG 图片", "png", bytesToBase64(new Uint8Array(await blob.arrayBuffer())));
      } else if (kind === "md") {
        const shownKeys = new Set(l.nodes.map((n) => n.key));
        const shownTables = tables().filter((t) => shownKeys.has(t.name.toUpperCase()));
        saved = await files.saveText(baseName, "Markdown 文档", "md", erToMarkdown(props.schema, shownTables, extractErEdges(shownTables)));
      } else {
        saved = await files.saveText(baseName, "SVG 矢量图", "svg", erToSvg(l, colorScheme() === "dark"));
      }
      status.set(saved ? `已导出到「${saved.name}」` : "");
    } catch (error) {
      status.set(`导出 ${kind.toUpperCase()} 失败：${errorText(error)}`);
    }
  }

  function jumpToSearch() {
    const q = search().trim().toLowerCase();
    if (!q) return;
    const hit = layout().nodes.find((n) => n.name.toLowerCase() === q) ?? layout().nodes.find((n) => n.name.toLowerCase().includes(q));
    if (hit) centerOnNode(hit);
    else status.set(`当前画布未找到包含「${search().trim()}」的表`);
  }

  const compact = computed(() => viewport().width < 780);
  const showTitle = computed(() => viewport().width >= 960);

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 h-10 border-b border-border bg-muted/40">
        {showTitle() ? <Text class="text-ui-sm font-semibold text-foreground">{`${props.schema} · ER 关系图`}</Text> : null}
        <Badge
          tone={loadState().loading ? "signal" : "neutral"}
          label={loadState().loading ? `读取 ${loadState().done}/${loadState().total}` : `${layout().nodes.length} 表 · ${layout().edges.length} 关联`}
        />
        <View class={compact() ? "w-32" : "w-44"}>
          <SearchField label="定位表" placeholder="定位表名（回车）" clearLabel="清除定位" value={search()} onChange={(v) => search.set(v)} onSubmit={jumpToSearch} />
        </View>
        <View class="flex-1" />
        {compact() ? (
          <Button
            label="视图"
            icon="chevron-down"
            variant="ghost"
            size="sm"
            hint="切换排版方向、显示字段和孤立表"
            onPress={() =>
              void Menu.popup([
                ...DIRECTIONS.map((d) => ({ label: `${direction() === d.value ? "✓ " : ""}${d.menuLabel}`, onSelect: () => applyLayoutChange(() => direction.set(d.value), true) })),
                { type: "separator" },
                ...COLUMN_MODES.map((m) => ({ label: `${columnMode() === m.value ? "✓ " : ""}${m.menuLabel}`, onSelect: () => applyLayoutChange(() => columnMode.set(m.value)) })),
                ...(layout().isolatedTotal > 0 && layout().relatedTotal > 0
                  ? [{ type: "separator" as const }, { label: `${showIsolated() ? "✓ " : ""}显示无关联孤立表 (${layout().isolatedTotal})`, onSelect: () => applyLayoutChange(() => showIsolated.set(!showIsolated())) }]
                  : []),
              ])
            }
          />
        ) : (
          <View class="flex-row items-center gap-2">
            <Segmented<ErDirection> label="排版方向" value={direction()} options={DIRECTIONS} onChange={(d) => applyLayoutChange(() => direction.set(d), true)} />
            <Segmented<ErColumnMode> label="字段显示" value={columnMode()} options={COLUMN_MODES} onChange={(m) => applyLayoutChange(() => columnMode.set(m))} />
            {layout().isolatedTotal > 0 && layout().relatedTotal > 0 ? (
              <Button
                label={`孤立表 (${layout().isolatedTotal})`}
                variant="ghost"
                size="sm"
                selected={showIsolated()}
                hint={showIsolated() ? "点击隐藏无外键关联的孤立表" : "点击同时显示无外键关联的孤立表"}
                onPress={() => applyLayoutChange(() => showIsolated.set(!showIsolated()))}
              />
            ) : null}
          </View>
        )}
        <ToolbarSeparator />
        <Button
          label="导出"
          icon="download"
          variant="ghost"
          size="sm"
          onPress={() =>
            void Menu.popup([
              { label: "导出为 PNG 图片 (.png)…", onSelect: () => void saveErExport("png") },
              { label: "导出为 Markdown 文档 (.md)…", onSelect: () => void saveErExport("md") },
              { label: "导出为 SVG 矢量图 (.svg)…", onSelect: () => void saveErExport("svg") },
              { type: "separator" },
              { label: "复制 Mermaid ER 代码", onSelect: () => void copyText(erToMermaid(tables(), extractErEdges(tables())), " Mermaid ER 代码") },
            ])
          }
        />
      </View>

      {focusTable() ? (
        <View class="flex-row items-center gap-2 px-3 h-8 border-b border-border bg-signal/8">
          <Badge tone="signal" label={`聚焦：${focusTable()}`} />
          <Segmented<string>
            label="聚焦跳数"
            value={String(focusHops() ?? 2)}
            options={[{ value: "1", label: "1 跳关联" }, { value: "2", label: "2 跳关联" }]}
            onChange={(v) => applyLayoutChange(() => focusHops.set(v === "1" ? 1 : 2), true)}
          />
          <View class="flex-1" />
          <Button label="退出聚焦，显示全部表" variant="ghost" size="sm" onPress={() => applyLayoutChange(() => { focusTable.set(null); focusHops.set(null); }, true)} />
        </View>
      ) : null}

      {tables().length === 0 && !loadState().loading ? (
        <Empty icon="table" title="此模式下没有可展示的表" detail="展开或刷新模式后重试" />
      ) : (
        <Canvas
          class="flex-1"
          accessibilityLabel={`${props.schema} ER 关系图画布`}
          draw={drawCanvas}
          onPressDown={onPressDown}
          onMouseMove={onMouseMove}
          onMouseUp={() => { drag = null; }}
          onPress={onPress}
          onContextMenu={onContextMenu}
          onPinch={(e) => applyZoom(1 + e.delta, e.position)}
          onWheel={(e) => {
            if (e.modifiers.control || e.modifiers.platform) {
              applyZoom(e.delta.y < 0 ? 1.08 : 0.92, e.position);
            } else {
              const scale = e.deltaMode === "lines" ? 24 : 1;
              const p = untracked(pan);
              pan.set({ x: p.x - e.delta.x * scale, y: p.y - e.delta.y * scale });
            }
          }}
        />
      )}

      <View class="flex-row items-center gap-2 px-3 h-8 border-t border-border bg-muted/50">
        <Text class="flex-1 text-ui-xs text-muted-foreground line-clamp-1">
          {selectedKey()
            ? `已选中 ${selectedKey()} · 双击打开数据 · 右键聚焦关联 · 拖拽微调位置`
            : "点击高亮关联 · 双击打开表 · 拖拽平移 · ⌘+滚轮缩放 · 右键聚焦"}
        </Text>
        <IconButton label="缩小" icon="chevron-left" size="sm" onPress={() => applyZoom(0.85)} />
        <Text class="w-10 text-center text-ui-xs font-mono text-muted-foreground">{`${Math.round(zoom() * 100)}%`}</Text>
        <IconButton label="放大" icon="chevron-right" size="sm" onPress={() => applyZoom(1.18)} />
        <ToolbarSeparator />
        <Button label="适应" variant="ghost" size="sm" hint="缩放并居中显示全部表" onPress={() => fitToView()} />
        <Button label="重排" icon="refresh" variant="ghost" size="sm" hint="清除手动拖拽位置，重新自动排版" onPress={() => applyLayoutChange(() => {}, true)} />
      </View>
    </View>
  );
}
