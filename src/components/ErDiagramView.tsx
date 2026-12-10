// Interactive GPU-accelerated ER Diagram view powered by NSH <Canvas>.
// Renders auto-laid-out Sugiyama clusters with precision row-port orthogonal
// edges, crow's foot cardinality, click-to-focus path highlighting, smooth
// pan/pinch/wheel zoom, card dragging, and SVG/Mermaid export.
import { Canvas, cleanup, colorScheme, computed, effect, OffscreenCanvas, signal, Text, token, untracked, View, type CanvasRenderingContext2D, type CanvasSize } from "nsh";
import { Menu } from "nsh/desktop";
import {
  CARD_HEADER_H,
  CARD_PAD_Y,
  CARD_ROW_H,
  computeErLayout,
  erToMarkdown,
  erToMermaid,
  erToSvg,
  extractErEdges,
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

function roundedRectPath(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  cx.beginPath();
  cx.moveTo(x + rad, y);
  cx.lineTo(x + w - rad, y);
  cx.arcTo(x + w, y, x + w, y + rad, rad);
  cx.lineTo(x + w, y + h - rad);
  cx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  cx.lineTo(x + rad, y + h);
  cx.arcTo(x, y + h, x, y + h - rad, rad);
  cx.lineTo(x, y + rad);
  cx.arcTo(x, y, x + rad, y, rad);
  cx.closePath();
}

function topRoundedRectPath(cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h);
  cx.beginPath();
  cx.moveTo(x + rad, y);
  cx.lineTo(x + w - rad, y);
  cx.arcTo(x + w, y, x + w, y + rad, rad);
  cx.lineTo(x + w, y + h);
  cx.lineTo(x, y + h);
  cx.lineTo(x, y + rad);
  cx.arcTo(x, y, x + rad, y, rad);
  cx.closePath();
}

function traceOrthogonalPath(cx: CanvasRenderingContext2D, pts: ErPoint[], radius = 8) {
  if (pts.length < 2) return;
  cx.beginPath();
  cx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const d1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const d2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 1) {
      cx.lineTo(curr.x, curr.y);
    } else {
      cx.arcTo(curr.x, curr.y, next.x, next.y, r);
    }
  }
  const last = pts[pts.length - 1];
  cx.lineTo(last.x, last.y);
}

/** Draws standard Crow's Foot cardinality markers at an edge endpoint. */
function drawEndpointMarker(cx: CanvasRenderingContext2D, pt: ErPoint, dir: ErPoint, many: boolean) {
  const px = -dir.y;
  const py = dir.x;
  if (many) {
    // Three-prong crow's foot pointing into the child card.
    const base = { x: pt.x + dir.x * 11, y: pt.y + dir.y * 11 };
    cx.beginPath();
    cx.moveTo(base.x, base.y);
    cx.lineTo(pt.x + px * 5.5, pt.y + py * 5.5);
    cx.moveTo(base.x, base.y);
    cx.lineTo(pt.x - px * 5.5, pt.y - py * 5.5);
    cx.moveTo(base.x + px * 4.5, base.y + py * 4.5);
    cx.lineTo(base.x - px * 4.5, base.y - py * 4.5);
    cx.stroke();
  } else {
    // One-side double bar perpendicular to edge.
    const a = { x: pt.x + dir.x * 6, y: pt.y + dir.y * 6 };
    const b = { x: pt.x + dir.x * 10, y: pt.y + dir.y * 10 };
    cx.beginPath();
    cx.moveTo(a.x + px * 5, a.y + py * 5);
    cx.lineTo(a.x - px * 5, a.y - py * 5);
    cx.moveTo(b.x + px * 5, b.y + py * 5);
    cx.lineTo(b.x - px * 5, b.y - py * 5);
    cx.stroke();
  }
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

function bytesToBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? alphabet[b2 & 63] : "=";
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

function drawErWorld(cx: CanvasRenderingContext2D, l: ErLayoutResult, pal: ErPalette, sel: string | null) {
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

  const drawEdge = (e: ErEdgeLayout, highlighted: boolean, dimmed: boolean) => {
    cx.save();
    cx.globalAlpha = dimmed ? 0.16 : highlighted ? 1 : 0.78;
    cx.strokeStyle = highlighted ? pal.signalCol : pal.edgeBase;
    cx.lineWidth = highlighted ? 2.2 : 1.4;
    cx.lineCap = "round";
    cx.lineJoin = "round";
    traceOrthogonalPath(cx, e.points, 9);
    cx.stroke();

    const startPt = e.points[0];
    const endPt = e.points[e.points.length - 1];
    drawEndpointMarker(cx, startPt, e.parentDir, false);
    drawEndpointMarker(cx, endPt, e.childDir, !e.oneToOne);

    if (highlighted) {
      cx.font = "500 10px Menlo, monospace";
      const textW = e.label.length * 6.2 + 12;
      const rx = e.labelPos.x - textW / 2;
      const ry = e.labelPos.y - 9;
      cx.fillStyle = pal.cardBg;
      roundedRectPath(cx, rx, ry, textW, 18, 4);
      cx.fill();
      cx.strokeStyle = pal.signalCol;
      cx.lineWidth = 1;
      cx.stroke();
      cx.fillStyle = pal.signalCol;
      cx.textAlign = "center";
      cx.textBaseline = "middle";
      cx.fillText(e.label, e.labelPos.x, e.labelPos.y);
    }
    cx.restore();
  };

  for (const e of l.edges) if (!activeEdges.has(e.id)) drawEdge(e, false, !!sel);
  for (const e of l.edges) if (activeEdges.has(e.id)) drawEdge(e, true, false);

  for (const n of l.nodes) {
    const isSelected = sel === n.key;
    const isNeighbor = sel ? activeNodes.has(n.key) : false;
    const dimmed = !!sel && !isNeighbor;

    cx.save();
    cx.globalAlpha = dimmed ? 0.28 : 1;

    cx.shadowColor = pal.dark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.09)";
    cx.shadowBlur = isSelected ? 16 : 8;
    cx.fillStyle = pal.cardBg;
    roundedRectPath(cx, n.x, n.y, n.width, n.height, 8);
    cx.fill();
    cx.shadowBlur = 0;

    cx.fillStyle = isSelected ? pal.headerSelBg : pal.headerBg;
    topRoundedRectPath(cx, n.x, n.y, n.width, CARD_HEADER_H, 8);
    cx.fill();

    cx.strokeStyle = isSelected ? pal.signalCol : pal.borderCol;
    cx.lineWidth = 1;
    cx.beginPath();
    cx.moveTo(n.x, n.y + CARD_HEADER_H);
    cx.lineTo(n.x + n.width, n.y + CARD_HEADER_H);
    cx.stroke();

    roundedRectPath(cx, n.x, n.y, n.width, n.height, 8);
    cx.strokeStyle = isSelected ? pal.signalCol : isNeighbor ? pal.signalCol : pal.borderCol;
    cx.lineWidth = isSelected ? 2 : isNeighbor ? 1.4 : 1;
    cx.stroke();

    cx.font = "600 12.5px system-ui";
    cx.fillStyle = isSelected ? pal.signalCol : pal.fgCol;
    cx.textAlign = "left";
    cx.textBaseline = "middle";
    cx.fillText(truncateText(n.name, Math.floor((n.width - 42) / 7.5)), n.x + 11, n.y + CARD_HEADER_H / 2);

    const totalCols = n.rows.length + n.hiddenCount;
    cx.font = "500 10px Menlo, monospace";
    cx.fillStyle = pal.mutedFg;
    cx.textAlign = "right";
    cx.fillText(`${totalCols}`, n.x + n.width - 10, n.y + CARD_HEADER_H / 2);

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
        const tag = row.primaryKey && row.foreignKey ? "PF" : row.primaryKey ? "PK" : "FK";
        cx.font = "700 9.5px Menlo, monospace";
        cx.fillStyle = row.primaryKey ? pal.warningCol : pal.signalCol;
        cx.textAlign = "left";
        cx.fillText(tag, n.x + 10, ry);
      }
      cx.font = row.primaryKey ? "600 11.5px system-ui" : "400 11.5px system-ui";
      cx.fillStyle = pal.fgCol;
      cx.textAlign = "left";
      const nameMax = Math.max(8, Math.floor((n.width - 110) / 7));
      cx.fillText(truncateText(row.name, nameMax), n.x + 31, ry);

      cx.font = "400 10.5px Menlo, monospace";
      cx.fillStyle = pal.mutedFg;
      cx.textAlign = "right";
      cx.fillText(truncateText(row.dataType, 16), n.x + n.width - 10, ry);
    });

    if (n.hiddenCount > 0) {
      const fy = n.y + CARD_HEADER_H + CARD_PAD_Y + n.rows.length * CARD_ROW_H + 11;
      cx.font = "400 10.5px system-ui";
      cx.fillStyle = pal.mutedFg;
      cx.textAlign = "left";
      cx.fillText(`+ ${n.hiddenCount} 个其他列`, n.x + 11, fy);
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

  // Viewport transform: screenX = worldX * zoom + panX
  const zoom = signal(1);
  const pan = signal<ErPoint>({ x: 24, y: 24 });
  const viewport = signal<CanvasSize>({ width: 900, height: 600 });
  const hasFitted = signal(false);

  // Batch-load all table columns & foreign key details for this schema.
  const loadState = signal<{ done: number; total: number; loading: boolean }>({ done: 0, total: 0, loading: true });
  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  effect(() => {
    const connId = props.connectionId;
    const schema = props.schema;
    void (async () => {
      await loadSchemaObjects(connId, schema);
      if (disposed) return;
      const loaded = schemaObjects()[`${connId}/${schema}`];
      const names = loaded?.state === "ready" ? loaded.value.tables : [];
      loadState.set({ done: 0, total: names.length, loading: names.length > 0 });
      const BATCH = 6;
      let done = 0;
      for (let i = 0; i < names.length; i += BATCH) {
        if (disposed) return;
        const slice = names.slice(i, i + BATCH);
        await Promise.all(
          slice.flatMap((name) => [ensureColumns(connId, schema, name), ensureDetails(connId, schema, name)]),
        );
        done += slice.length;
        if (!disposed) loadState.set({ done, total: names.length, loading: done < names.length });
      }
      if (!disposed) loadState.set({ done: names.length, total: names.length, loading: false });
    })();
  });

  const tables = computed<ErTableInput[]>(() => {
    const connId = props.connectionId;
    const schema = props.schema;
    const loaded = schemaObjects()[`${connId}/${schema}`];
    const names = loaded?.state === "ready" ? loaded.value.tables : [];
    const out: ErTableInput[] = [];
    for (const name of names) {
      const cols = cachedColumns(connId, schema, name);
      if (cols?.state !== "ready") continue;
      const det = cachedDetails(connId, schema, name);
      out.push({
        schema,
        name,
        columns: cols.value,
        details: det?.state === "ready" ? det.value : null,
      });
    }
    return out;
  });

  const layout = computed<ErLayoutResult>(() =>
    computeErLayout(tables(), {
      direction: direction(),
      columnMode: columnMode(),
      showIsolated: showIsolated(),
      focusTable: focusTable(),
      focusHops: focusHops(),
      offsets: offsets(),
    }),
  );

  // Fit the diagram nicely into the viewport once initial loading finishes.
  function fitToView(targetLayout = untracked(layout)) {
    const vp = untracked(viewport);
    if (!targetLayout.nodes.length || vp.width < 100 || vp.height < 100) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of targetLayout.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height);
    }
    const contentW = Math.max(100, maxX - minX + 96);
    const contentH = Math.max(100, maxY - minY + 96);
    const nextZoom = Math.min(1.05, Math.max(0.32, Math.min(vp.width / contentW, vp.height / contentH)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    zoom.set(Number(nextZoom.toFixed(2)));
    pan.set({
      x: Math.round(vp.width / 2 - cx * nextZoom),
      y: Math.round(vp.height / 2 - cy * nextZoom),
    });
  }

  effect(() => {
    const ls = loadState();
    const l = layout();
    if (!ls.loading && l.nodes.length > 0 && !untracked(hasFitted)) {
      hasFitted.set(true);
      fitToView(l);
    }
  });

  function centerOnNode(node: ErNodeLayout) {
    const vp = untracked(viewport);
    const z = Math.max(0.85, untracked(zoom));
    zoom.set(z);
    pan.set({
      x: Math.round(vp.width / 2 - (node.x + node.width / 2) * z),
      y: Math.round(vp.height / 2 - (node.y + node.height / 2) * z),
    });
    selectedKey.set(node.key);
  }

  function applyZoom(factor: number, anchor?: ErPoint) {
    const prev = untracked(zoom);
    const next = Math.min(2.2, Math.max(0.25, Number((prev * factor).toFixed(3))));
    if (next === prev) return;
    const vp = untracked(viewport);
    const ax = anchor?.x ?? vp.width / 2;
    const ay = anchor?.y ?? vp.height / 2;
    const p = untracked(pan);
    const worldX = (ax - p.x) / prev;
    const worldY = (ay - p.y) / prev;
    zoom.set(next);
    pan.set({ x: ax - worldX * next, y: ay - worldY * next });
  }

  function screenToWorld(pt: ErPoint): ErPoint {
    const p = untracked(pan);
    const z = untracked(zoom);
    return { x: (pt.x - p.x) / z, y: (pt.y - p.y) / z };
  }

  function hitNode(worldPt: ErPoint): ErNodeLayout | null {
    const list = untracked(layout).nodes;
    for (let i = list.length - 1; i >= 0; i--) {
      const n = list[i];
      if (worldPt.x >= n.x && worldPt.x <= n.x + n.width && worldPt.y >= n.y && worldPt.y <= n.y + n.height) {
        return n;
      }
    }
    return null;
  }

  // Pointer drag state (either dragging a table card or panning the empty canvas).
  let drag:
    | { mode: "pan"; startScreen: ErPoint; startPan: ErPoint; moved: boolean }
    | { mode: "node"; key: string; startScreen: ErPoint; startOffset: ErPoint; moved: boolean }
    | null = null;

  function onPressDown(e: { position: ErPoint }) {
    const hit = hitNode(screenToWorld(e.position));
    if (hit) {
      const existing = untracked(offsets)[hit.key] ?? { x: 0, y: 0 };
      drag = { mode: "node", key: hit.key, startScreen: e.position, startOffset: existing, moved: false };
    } else {
      drag = { mode: "pan", startScreen: e.position, startPan: untracked(pan), moved: false };
    }
  }

  function onMouseMove(e: { position: ErPoint; pressedButton: string | null }) {
    if (!drag || e.pressedButton !== "left") return;
    const dx = e.position.x - drag.startScreen.x;
    const dy = e.position.y - drag.startScreen.y;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (!drag.moved) return;
    if (drag.mode === "pan") {
      pan.set({ x: drag.startPan.x + dx, y: drag.startPan.y + dy });
    } else {
      const z = untracked(zoom);
      offsets.set({
        ...untracked(offsets),
        [drag.key]: { x: drag.startOffset.x + dx / z, y: drag.startOffset.y + dy / z },
      });
    }
  }

  function onMouseUp() {
    drag = null;
  }

  function onPress(e: { position: ErPoint; clickCount: number }) {
    if (drag?.moved) {
      drag = null;
      return;
    }
    drag = null;
    const hit = hitNode(screenToWorld(e.position));
    if (!hit) {
      selectedKey.set(null);
      return;
    }
    if (e.clickCount >= 2) {
      openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "data");
      return;
    }
    selectedKey.set(selectedKey() === hit.key ? null : hit.key);
  }

  function onContextMenu(e: { position: ErPoint; pagePosition: ErPoint }) {
    const hit = hitNode(screenToWorld(e.position));
    if (hit) {
      selectedKey.set(hit.key);
      void Menu.popup(
        [
          { label: `打开表「${hit.name}」数据`, onSelect: () => openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "data") },
          { label: `查看「${hit.name}」结构`, onSelect: () => openTableOf(props.connectionId, { schema: hit.schema, name: hit.name, view: false }, "columns") },
          { type: "separator" },
          {
            label: `聚焦「${hit.name}」1 跳关联`,
            onSelect: () => {
              focusTable.set(hit.name);
              focusHops.set(1);
              offsets.set({});
              setTimeout(() => fitToView(), 0);
            },
          },
          {
            label: `聚焦「${hit.name}」2 跳关联`,
            onSelect: () => {
              focusTable.set(hit.name);
              focusHops.set(2);
              offsets.set({});
              setTimeout(() => fitToView(), 0);
            },
          },
          ...(focusTable()
            ? [{
                label: "退出聚焦，显示全部表",
                onSelect: () => {
                  focusTable.set(null);
                  focusHops.set(null);
                  offsets.set({});
                  setTimeout(() => fitToView(), 0);
                },
              }]
            : []),
        ],
        e.pagePosition,
      );
    } else {
      void Menu.popup(
        [
          { label: "适应窗口", onSelect: () => fitToView() },
          {
            label: "重新自动排版",
            onSelect: () => {
              offsets.set({});
              setTimeout(() => fitToView(), 0);
            },
          },
        ],
        e.pagePosition,
      );
    }
  }

  function drawCanvas(cx: CanvasRenderingContext2D, size: CanvasSize) {
    if (size.width !== untracked(viewport).width || size.height !== untracked(viewport).height) {
      viewport.set(size);
    }
    const l = layout();
    const z = zoom();
    const p = pan();
    const sel = selectedKey();
    const pal = readErPalette(colorScheme() === "dark");

    cx.fillStyle = pal.bgColor;
    cx.fillRect(0, 0, size.width, size.height);

    const step = Math.max(14, 24 * z);
    const ox = ((p.x % step) + step) % step;
    const oy = ((p.y % step) + step) % step;
    cx.fillStyle = pal.dotCol;
    for (let x = ox; x < size.width; x += step) {
      for (let y = oy; y < size.height; y += step) {
        cx.fillRect(x, y, 1.5, 1.5);
      }
    }

    cx.save();
    cx.translate(p.x, p.y);
    cx.scale(z, z);
    drawErWorld(cx, l, pal, sel);
    cx.restore();
  }

  async function exportPng() {
    const l = layout();
    if (!l.nodes.length) return;
    try {
      status.set("正在渲染高清 PNG…");
      const maxDim = Math.max(l.width, l.height);
      const scale = maxDim * 2 <= 16000 && l.width * l.height * 4 <= 60_000_000 ? 2 : 1;
      const off = new OffscreenCanvas(l.width, l.height);
      const cx = off.getContext("2d");
      const pal = readErPalette(colorScheme() === "dark");
      cx.fillStyle = pal.bgColor;
      cx.fillRect(0, 0, l.width, l.height);
      drawErWorld(cx, l, pal, null);
      const blob = await off.convertToBlob({ type: "image/png", scale });
      const buf = new Uint8Array(await blob.arrayBuffer());
      const baseName = focusTable() ? `${props.schema}_${focusTable()}_ER.png` : `${props.schema}_ER.png`;
      const saved = await files.saveBinaryBase64(baseName, "PNG 图片", "png", bytesToBase64(buf));
      if (saved) status.set(`已导出 ER 图到「${saved.name}」`);
      else status.set("");
    } catch (error) {
      status.set(`导出 PNG 失败：${errorText(error)}`);
    }
  }

  async function exportMarkdown() {
    try {
      const l = layout();
      const shownKeys = new Set(l.nodes.map((n) => n.key));
      const shownTables = tables().filter((t) => shownKeys.has(t.name.toUpperCase()));
      const shownEdges = extractErEdges(shownTables);
      const md = erToMarkdown(props.schema, shownTables, shownEdges);
      const baseName = focusTable() ? `${props.schema}_${focusTable()}_ER.md` : `${props.schema}_ER.md`;
      const saved = await files.saveText(baseName, "Markdown 文档", "md", md);
      if (saved) status.set(`已导出 Markdown 文档到「${saved.name}」`);
    } catch (error) {
      status.set(`导出 Markdown 失败：${errorText(error)}`);
    }
  }

  async function exportSvg() {
    try {
      const svg = erToSvg(layout(), colorScheme() === "dark");
      const baseName = focusTable() ? `${props.schema}_${focusTable()}_ER.svg` : `${props.schema}_ER.svg`;
      const saved = await files.saveText(baseName, "SVG 矢量图", "svg", svg);
      if (saved) status.set(`已导出 SVG 到「${saved.name}」`);
    } catch (error) {
      status.set(`导出 SVG 失败：${errorText(error)}`);
    }
  }

  function jumpToSearch() {
    const q = search().trim().toLowerCase();
    if (!q) return;
    const hit =
      layout().nodes.find((n) => n.name.toLowerCase() === q) ??
      layout().nodes.find((n) => n.name.toLowerCase().includes(q));
    if (hit) {
      centerOnNode(hit);
    } else {
      status.set(`当前画布未找到包含「${search().trim()}」的表`);
    }
  }

  const compact = computed(() => viewport().width < 780);
  const showTitle = computed(() => viewport().width >= 960);

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 h-10 border-b border-border bg-muted/40">
        {showTitle() ? (
          <Text class="text-ui-sm font-semibold text-foreground">{`${props.schema} · ER 关系图`}</Text>
        ) : null}
        {loadState().loading ? (
          <Badge tone="signal" label={`读取 ${loadState().done}/${loadState().total}`} />
        ) : (
          <Badge tone="neutral" label={`${layout().nodes.length} 表 · ${layout().edges.length} 关联`} />
        )}
        <View class={compact() ? "w-32" : "w-44"}>
          <SearchField
            label="定位表"
            placeholder="定位表名（回车）"
            clearLabel="清除定位"
            value={search()}
            onChange={(v) => search.set(v)}
            onSubmit={jumpToSearch}
          />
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
                {
                  label: `${direction() === "LR" ? "✓ " : ""}横向排版（左→右）`,
                  onSelect: () => {
                    direction.set("LR");
                    offsets.set({});
                    setTimeout(() => fitToView(), 0);
                  },
                },
                {
                  label: `${direction() === "TB" ? "✓ " : ""}纵向排版（上→下）`,
                  onSelect: () => {
                    direction.set("TB");
                    offsets.set({});
                    setTimeout(() => fitToView(), 0);
                  },
                },
                { type: "separator" },
                {
                  label: `${columnMode() === "keys" ? "✓ " : ""}字段：仅显示主外键`,
                  onSelect: () => {
                    columnMode.set("keys");
                    setTimeout(() => fitToView(), 0);
                  },
                },
                {
                  label: `${columnMode() === "compact" ? "✓ " : ""}字段：核心列`,
                  onSelect: () => {
                    columnMode.set("compact");
                    setTimeout(() => fitToView(), 0);
                  },
                },
                {
                  label: `${columnMode() === "all" ? "✓ " : ""}字段：全部列`,
                  onSelect: () => {
                    columnMode.set("all");
                    setTimeout(() => fitToView(), 0);
                  },
                },
                ...(layout().isolatedTotal > 0 && layout().relatedTotal > 0
                  ? [
                      { type: "separator" as const },
                      {
                        label: `${showIsolated() ? "✓ " : ""}显示无关联孤立表 (${layout().isolatedTotal})`,
                        onSelect: () => {
                          showIsolated.set(!showIsolated());
                          setTimeout(() => fitToView(), 0);
                        },
                      },
                    ]
                  : []),
              ])
            }
          />
        ) : (
          <View class="flex-row items-center gap-2">
            <Segmented<ErDirection>
              label="排版方向"
              value={direction()}
              options={[
                { value: "LR", label: "左→右" },
                { value: "TB", label: "上→下" },
              ]}
              onChange={(d) => {
                direction.set(d);
                offsets.set({});
                setTimeout(() => fitToView(), 0);
              }}
            />
            <Segmented<ErColumnMode>
              label="字段显示"
              value={columnMode()}
              options={[
                { value: "keys", label: "主外键" },
                { value: "compact", label: "核心列" },
                { value: "all", label: "全部列" },
              ]}
              onChange={(m) => {
                columnMode.set(m);
                setTimeout(() => fitToView(), 0);
              }}
            />
            {layout().isolatedTotal > 0 && layout().relatedTotal > 0 ? (
              <Button
                label={`孤立表 (${layout().isolatedTotal})`}
                variant="ghost"
                size="sm"
                selected={showIsolated()}
                hint={showIsolated() ? "点击隐藏无外键关联的孤立表" : "点击同时显示无外键关联的孤立表"}
                onPress={() => {
                  showIsolated.set(!showIsolated());
                  setTimeout(() => fitToView(), 0);
                }}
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
              { label: "导出为 PNG 图片 (.png)…", onSelect: () => void exportPng() },
              { label: "导出为 Markdown 文档 (.md)…", onSelect: () => void exportMarkdown() },
              { label: "导出为 SVG 矢量图 (.svg)…", onSelect: () => void exportSvg() },
              { type: "separator" },
              {
                label: "复制 Mermaid ER 代码",
                onSelect: () => void copyText(erToMermaid(tables(), extractErEdges(tables())), " Mermaid ER 代码"),
              },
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
            options={[
              { value: "1", label: "1 跳关联" },
              { value: "2", label: "2 跳关联" },
            ]}
            onChange={(v) => {
              focusHops.set(v === "1" ? 1 : 2);
              offsets.set({});
              setTimeout(() => fitToView(), 0);
            }}
          />
          <View class="flex-1" />
          <Button
            label="退出聚焦，显示全部表"
            variant="ghost"
            size="sm"
            onPress={() => {
              focusTable.set(null);
              focusHops.set(null);
              offsets.set({});
              setTimeout(() => fitToView(), 0);
            }}
          />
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
          onMouseUp={onMouseUp}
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
        <Button
          label="重排"
          icon="refresh"
          variant="ghost"
          size="sm"
          hint="清除手动拖拽位置，重新自动排版"
          onPress={() => {
            offsets.set({});
            setTimeout(() => fitToView(), 0);
          }}
        />
      </View>
    </View>
  );
}
