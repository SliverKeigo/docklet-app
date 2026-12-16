// Thin, generic GPU-accelerated interactive graph canvas for tool extensions
// (ER diagrams, dependency graphs, lineage graphs). All layout & routing math
// lives inside the external extension binary; this component only renders,
// pans/zooms, highlights connected paths, and exports 2x Retina PNG.
import { Canvas, colorScheme, computed, effect, OffscreenCanvas, Path2D, signal, Text, token, untracked, View, type CanvasRenderingContext2D, type CanvasSize } from "nsh";
import type { GraphEdge, GraphNode, GraphPayload, GraphPoint } from "../types/database";
import { files } from "../state/native";
import { status } from "../state/store";
import { Button } from "../ui/Button";
import { SearchField } from "../ui/form";
import { ToolbarSeparator } from "../ui/surface";

const CARD_HEADER_H = 34;
const CARD_ROW_H = 23;
const CARD_PAD_Y = 4;

interface Palette {
  bg: string;
  dot: string;
  card: string;
  header: string;
  headerSelected: string;
  border: string;
  borderSelected: string;
  fg: string;
  muted: string;
  edge: string;
  edgeActive: string;
  pk: string;
  fk: string;
  shadow: string;
}

function getPalette(dark: boolean): Palette {
  return {
    bg: token("background") || (dark ? "#1b1c1e" : "#f7f8fa"),
    dot: dark ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.09)",
    card: token("card") || (dark ? "#232529" : "#ffffff"),
    header: dark ? "#2a2d34" : "#f1f4f9",
    headerSelected: dark ? "#1f324d" : "#e3efff",
    border: token("border") || (dark ? "#383c45" : "#d5dce6"),
    borderSelected: token("signal") || "#0066dc",
    fg: token("foreground") || (dark ? "#e8eaed" : "#18191c"),
    muted: token("muted-foreground") || (dark ? "#989da6" : "#666b75"),
    edge: dark ? "#6882a6" : "#8094b0",
    edgeActive: token("signal") || (dark ? "#38bdf8" : "#0066dc"),
    pk: dark ? "#e0a53c" : "#b4690e",
    fk: dark ? "#38bdf8" : "#0066dc",
    shadow: dark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.08)",
  };
}

function roundedRect(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, topOnly = false) {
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

function drawRoundedPolyline(cx: CanvasRenderingContext2D, pts: GraphPoint[], radius = 8) {
  if (pts.length < 2) return;
  cx.beginPath();
  cx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], curr = pts[i], next = pts[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) cx.lineTo(curr.x, curr.y);
    else {
      cx.lineTo(curr.x - ((curr.x - prev.x) / d1) * r, curr.y - ((curr.y - prev.y) / d1) * r);
      cx.quadraticCurveTo(curr.x, curr.y, curr.x + ((next.x - curr.x) / d2) * r, curr.y + ((next.y - curr.y) / d2) * r);
    }
  }
  cx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
  cx.stroke();
}

function drawEndMarker(cx: CanvasRenderingContext2D, tip: GraphPoint, dir: GraphPoint, kind: "one" | "many") {
  const px = -dir.y, py = dir.x;
  cx.beginPath();
  if (kind === "one") {
    for (const d of [6, 11]) {
      const bx = tip.x + dir.x * d, by = tip.y + dir.y * d;
      cx.moveTo(bx + px * 5, by + py * 5);
      cx.lineTo(bx - px * 5, by - py * 5);
    }
  } else {
    const bx = tip.x + dir.x * 11, by = tip.y + dir.y * 11;
    cx.moveTo(bx, by); cx.lineTo(tip.x + px * 5.5, tip.y + py * 5.5);
    cx.moveTo(bx, by); cx.lineTo(tip.x - px * 5.5, tip.y - py * 5.5);
    cx.moveTo(bx, by); cx.lineTo(tip.x, tip.y);
    const rx = tip.x + dir.x * 13, ry = tip.y + dir.y * 13;
    cx.moveTo(rx + px * 4.5, ry + py * 4.5);
    cx.lineTo(rx - px * 4.5, ry - py * 4.5);
  }
  cx.stroke();
}

function renderGraph(
  cx: CanvasRenderingContext2D,
  graph: GraphPayload,
  palette: Palette,
  selectedKey: string | null,
  connectedKeys: Set<string> | null,
  viewBounds?: { minX: number; minY: number; maxX: number; maxY: number },
) {
  const inView = (x0: number, y0: number, x1: number, y1: number) =>
    !viewBounds || !(x1 < viewBounds.minX || x0 > viewBounds.maxX || y1 < viewBounds.minY || y0 > viewBounds.maxY);

  // Edges
  cx.lineCap = "round";
  cx.lineJoin = "round";
  const activeEdges: GraphEdge[] = [];
  cx.strokeStyle = palette.edge;
  cx.lineWidth = 1.4;
  for (const e of graph.edges) {
    const active = !!selectedKey && (e.parentKey === selectedKey || e.childKey === selectedKey);
    if (active) { activeEdges.push(e); continue; }
    cx.globalAlpha = selectedKey ? 0.22 : 0.85;
    drawRoundedPolyline(cx, e.points);
    if (e.parentDir && e.points[0]) drawEndMarker(cx, e.points[0], e.parentDir, "one");
    if (e.childDir && e.points.length) drawEndMarker(cx, e.points[e.points.length - 1], e.childDir, e.oneToOne ? "one" : "many");
  }
  if (activeEdges.length) {
    cx.globalAlpha = 1;
    cx.strokeStyle = palette.edgeActive;
    cx.lineWidth = 2.2;
    for (const e of activeEdges) {
      drawRoundedPolyline(cx, e.points);
      if (e.parentDir && e.points[0]) drawEndMarker(cx, e.points[0], e.parentDir, "one");
      if (e.childDir && e.points.length) drawEndMarker(cx, e.points[e.points.length - 1], e.childDir, e.oneToOne ? "one" : "many");
    }
  }

  // Nodes
  cx.globalAlpha = 1;
  for (const n of graph.nodes) {
    if (!inView(n.x - 16, n.y - 16, n.x + n.width + 16, n.y + n.height + 16)) continue;
    const isSel = n.key === selectedKey;
    const dimmed = !!selectedKey && !isSel && !connectedKeys?.has(n.key);
    cx.globalAlpha = dimmed ? 0.35 : 1;

    cx.fillStyle = palette.shadow;
    roundedRect(cx, n.x + 1, n.y + 3, n.width, n.height, 8);
    cx.fill();

    cx.fillStyle = palette.card;
    roundedRect(cx, n.x, n.y, n.width, n.height, 8);
    cx.fill();

    cx.fillStyle = isSel ? palette.headerSelected : palette.header;
    roundedRect(cx, n.x, n.y, n.width, CARD_HEADER_H, 8, true);
    cx.fill();

    cx.strokeStyle = isSel ? palette.borderSelected : palette.border;
    cx.lineWidth = isSel ? 2 : 1;
    roundedRect(cx, n.x, n.y, n.width, n.height, 8);
    cx.stroke();

    cx.beginPath();
    cx.moveTo(n.x, n.y + CARD_HEADER_H);
    cx.lineTo(n.x + n.width, n.y + CARD_HEADER_H);
    cx.strokeStyle = palette.border;
    cx.lineWidth = 1;
    cx.stroke();

    cx.fillStyle = palette.fg;
    cx.font = "600 12.5px system-ui, -apple-system, sans-serif";
    cx.textBaseline = "middle";
    cx.textAlign = "left";
    cx.fillText(n.name, n.x + 12, n.y + CARD_HEADER_H / 2, n.width - 24);

    for (let i = 0; i < n.rows.length; i++) {
      const r = n.rows[i];
      const ry = n.y + CARD_HEADER_H + CARD_PAD_Y + i * CARD_ROW_H + CARD_ROW_H / 2;
      if (r.primaryKey || r.foreignKey) {
        cx.fillStyle = r.primaryKey ? palette.pk : palette.fk;
        cx.font = "700 9.5px Menlo, monospace";
        cx.textAlign = "left";
        cx.fillText(r.primaryKey ? "PK" : "FK", n.x + 10, ry);
      }
      cx.fillStyle = palette.fg;
      cx.font = "11.5px system-ui, -apple-system, sans-serif";
      cx.textAlign = "left";
      cx.fillText(r.name, n.x + 32, ry, Math.max(40, n.width - 115));

      cx.fillStyle = palette.muted;
      cx.font = "10.5px Menlo, monospace";
      cx.textAlign = "right";
      cx.fillText(r.dataType.slice(0, 16), n.x + n.width - 10, ry, 80);
    }

    if ((n.hiddenCount ?? 0) > 0) {
      const fy = n.y + CARD_HEADER_H + CARD_PAD_Y + n.rows.length * CARD_ROW_H + 11;
      cx.fillStyle = palette.muted;
      cx.font = "10.5px system-ui, -apple-system, sans-serif";
      cx.textAlign = "left";
      cx.fillText(`+ ${n.hiddenCount} 个其他列`, n.x + 12, fy);
    }
  }
  cx.globalAlpha = 1;
}

export function GraphCanvas(props: {
  graph: () => GraphPayload;
  exportBaseName: string;
  onNodeDoublePress?: (node: GraphNode) => void;
}) {
  const scale = signal(1);
  const pan = signal<GraphPoint>({ x: 24, y: 24 });
  const selectedKey = signal<string | null>(null);
  const search = signal("");
  const viewport = signal<CanvasSize>({ width: 960, height: 600 });
  const exportingPng = signal(false);

  const connectedKeys = computed<Set<string> | null>(() => {
    const sel = selectedKey();
    if (!sel) return null;
    const set = new Set<string>([sel]);
    for (const e of props.graph().edges) {
      if (e.parentKey === sel) set.add(e.childKey);
      if (e.childKey === sel) set.add(e.parentKey);
    }
    return set;
  });

  function fitToView() {
    const g = props.graph();
    const vp = viewport();
    if (!g.nodes.length || vp.width < 40 || vp.height < 40) return;
    const s = Math.min(1.05, Math.max(0.25, Math.min((vp.width - 48) / Math.max(1, g.width), (vp.height - 48) / Math.max(1, g.height))));
    scale.set(Number(s.toFixed(2)));
    pan.set({ x: Math.round((vp.width - g.width * s) / 2), y: Math.round((vp.height - g.height * s) / 2) });
  }

  let lastGraphRef: GraphPayload | null = null;
  effect(() => {
    const g = props.graph();
    if (g !== lastGraphRef) {
      lastGraphRef = g;
      fitToView();
    }
  });

  function zoomBy(factor: number, anchor?: GraphPoint) {
    const prev = scale();
    const next = Math.min(2.2, Math.max(0.2, Number((prev * factor).toFixed(3))));
    if (next === prev) return;
    const vp = viewport();
    const ax = anchor?.x ?? vp.width / 2;
    const ay = anchor?.y ?? vp.height / 2;
    const p = pan();
    const ratio = next / prev;
    scale.set(next);
    pan.set({ x: ax - (ax - p.x) * ratio, y: ay - (ay - p.y) * ratio });
  }

  function locateSearch() {
    const q = search().trim().toLowerCase();
    if (!q) return;
    const hit = props.graph().nodes.find((n) => n.name.toLowerCase().includes(q));
    if (!hit) {
      status.set(`图中没有名称包含「${search().trim()}」的表`);
      return;
    }
    selectedKey.set(hit.key);
    const vp = viewport();
    const s = Math.max(scale(), 0.85);
    scale.set(s);
    pan.set({ x: Math.round(vp.width / 2 - (hit.x + hit.width / 2) * s), y: Math.round(vp.height / 2 - (hit.y + hit.height / 2) * s) });
  }

  function hitNode(sx: number, sy: number): GraphNode | null {
    const s = scale(), p = pan();
    const wx = (sx - p.x) / s, wy = (sy - p.y) / s;
    const nodes = props.graph().nodes;
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (wx >= n.x && wx <= n.x + n.width && wy >= n.y && wy <= n.y + n.height) return n;
    }
    return null;
  }

  async function exportPng() {
    const g = props.graph();
    if (!g.nodes.length || exportingPng()) return;
    exportingPng.set(true);
    try {
      const dpr = Math.max(g.width, g.height) * 2 <= 16000 && g.width * g.height * 4 <= 60_000_000 ? 2 : 1;
      const off = new OffscreenCanvas(Math.max(1, Math.round(g.width)), Math.max(1, Math.round(g.height)));
      const cx = off.getContext("2d");
      const palette = getPalette(colorScheme() === "dark");
      cx.fillStyle = palette.bg;
      cx.fillRect(0, 0, g.width, g.height);
      renderGraph(cx, g, palette, null, null);
      const blob = await off.convertToBlob({ type: "image/png", scale: dpr });
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      const CHUNK = 8192;
      for (let i = 0; i < pngBytes.length; i += CHUNK) {
        bin += String.fromCharCode(...pngBytes.subarray(i, Math.min(i + CHUNK, pngBytes.length)));
      }
      const saved = await files.saveBinaryBase64(`${props.exportBaseName}.png`, "PNG 图片", "png", btoa(bin));
      if (saved) status.set(`已导出 PNG 到「${saved.name}」`);
    } catch (err) {
      status.set(`导出 PNG 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      exportingPng.set(false);
    }
  }

  let dragStart: { sx: number; sy: number; pan: GraphPoint; moved: boolean } | null = null;

  function drawCanvas(cx: CanvasRenderingContext2D, size: CanvasSize) {
    const prevVp = untracked(viewport);
    if (size.width !== prevVp.width || size.height !== prevVp.height) {
      const first = prevVp.width === 960 && prevVp.height === 600;
      viewport.set(size);
      if (first) fitToView();
    }
    const g = props.graph();
    const palette = getPalette(colorScheme() === "dark");
    const s = scale(), p = pan();
    cx.fillStyle = palette.bg;
    cx.fillRect(0, 0, size.width, size.height);

    // Fast viewport dot grid
    if (s >= 0.45) {
      const step = Math.max(16, Math.round(24 * s));
      const ox = ((p.x % step) + step) % step;
      const oy = ((p.y % step) + step) % step;
      cx.save();
      cx.strokeStyle = palette.dot;
      cx.lineWidth = 1.5;
      cx.setLineDash([1.5, step - 1.5]);
      const gridPath = new Path2D();
      for (let y = oy; y < size.height; y += step) {
        gridPath.moveTo(ox, y);
        gridPath.lineTo(size.width, y);
      }
      cx.stroke(gridPath);
      cx.restore();
    }

    const pad = 80 / s;
    cx.save();
    cx.translate(p.x, p.y);
    cx.scale(s, s);
    renderGraph(cx, g, palette, selectedKey(), connectedKeys(), {
      minX: -p.x / s - pad,
      minY: -p.y / s - pad,
      maxX: (size.width - p.x) / s + pad,
      maxY: (size.height - p.y) / s + pad,
    });
    cx.restore();
  }

  return (
    <View class="flex-1">
      <View class="flex-row items-center gap-1.5 px-2.5 h-8 border-b border-border/70 bg-background">
        <SearchField
          class="w-52"
          label="定位图中表名"
          placeholder="定位表名（回车）"
          size="sm"
          clearLabel="清除"
          value={search()}
          onChange={(v) => search.set(v)}
          onSubmit={locateSearch}
        />
        <View class="flex-1" />
        <Button label="−" accessibilityLabel="缩小" hint="缩小视图" variant="ghost" size="sm" onPress={() => zoomBy(0.85)} />
        <Text class="w-11 shrink-0 text-center text-ui-xs font-mono text-muted-foreground">{`${Math.round(scale() * 100)}%`}</Text>
        <Button label="+" accessibilityLabel="放大" hint="放大视图" variant="ghost" size="sm" onPress={() => zoomBy(1.18)} />
        <Button label="适应画布" variant="ghost" size="sm" onPress={fitToView} />
        <ToolbarSeparator />
        <Button label={exportingPng() ? "导出中…" : "导出高清 PNG"} icon="download" variant="ghost" size="sm" disabled={exportingPng()} onPress={() => void exportPng()} />
      </View>

      <Canvas
        class="flex-1"
        accessibilityLabel="关系图画布"
        draw={drawCanvas}
        onPressDown={(e) => {
          dragStart = { sx: e.position.x, sy: e.position.y, pan: { ...untracked(pan) }, moved: false };
        }}
        onMouseMove={(e) => {
          if (!dragStart || e.pressedButton !== "left") return;
          const dx = e.position.x - dragStart.sx, dy = e.position.y - dragStart.sy;
          if (Math.hypot(dx, dy) > 3) dragStart.moved = true;
          if (!dragStart.moved) return;
          pan.set({ x: dragStart.pan.x + dx, y: dragStart.pan.y + dy });
        }}
        onMouseUp={() => {
          dragStart = null;
        }}
        onPress={(e) => {
          const wasDrag = dragStart?.moved ?? false;
          dragStart = null;
          if (wasDrag) return;
          const hit = hitNode(e.position.x, e.position.y);
          if (!hit) {
            selectedKey.set(null);
            return;
          }
          if (e.clickCount >= 2) {
            props.onNodeDoublePress?.(hit);
            return;
          }
          selectedKey.set(selectedKey() === hit.key ? null : hit.key);
        }}
        onPinch={(e) => zoomBy(1 + e.delta, e.position)}
        onWheel={(e) => {
          if (e.modifiers.control || e.modifiers.platform) {
            zoomBy(e.delta.y < 0 ? 1.08 : 0.92, e.position);
          } else {
            const mult = e.deltaMode === "lines" ? 24 : 1;
            const p = untracked(pan);
            pan.set({ x: p.x - e.delta.x * mult, y: p.y - e.delta.y * mult });
          }
        }}
      />
    </View>
  );
}
