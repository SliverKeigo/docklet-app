// Thin, generic GPU-accelerated chart renderer for tool extensions (`ExtView::Chart`).
// All column inference, aggregation, Top-N grouping, SVG and HTML report generation
// live inside the external extension binary; this component only draws bar/hbar/line/pie
// charts with hover inspection and 2x Retina PNG export.
import { Canvas, colorScheme, OffscreenCanvas, signal, Text, token, untracked, View, type CanvasRenderingContext2D, type CanvasSize } from "nsh";
import type { ChartPayload } from "../types/database";
import { files } from "../state/native";
import { status } from "../state/store";
import { Button } from "../ui/Button";

const SERIES_COLORS = ["#2563eb", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#06b6d4", "#ec4899", "#84cc16"];

function formatCompact(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(abs < 10 ? 2 : 1);
}

function truncateText(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
}

function drawChart(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  chart: ChartPayload,
  dark: boolean,
  hoverIdx: number | null,
) {
  const bg = token("background") || (dark ? "#1b1c1e" : "#ffffff");
  const fg = token("foreground") || (dark ? "#f1f5f9" : "#0f172a");
  const muted = token("muted-foreground") || (dark ? "#94a3b8" : "#64748b");
  const grid = dark ? "rgba(255,255,255,0.09)" : "rgba(15,23,42,0.08)";
  const axis = dark ? "rgba(255,255,255,0.22)" : "rgba(15,23,42,0.20)";
  const hoverBg = dark ? "rgba(255,255,255,0.05)" : "rgba(15,23,42,0.04)";

  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const cats = chart.categories;
  const series = chart.series;
  if (!cats.length || !series.length) return;

  // Header & legend
  let top = 22;
  ctx.fillStyle = fg;
  ctx.font = "600 14px system-ui, -apple-system, sans-serif";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillText(truncateText(chart.title || "查询结果图表", 60), 24, top);
  top += 22;
  if (chart.subtitle) {
    ctx.fillStyle = muted;
    ctx.font = "400 11px system-ui, -apple-system, sans-serif";
    ctx.fillText(truncateText(chart.subtitle, 90), 24, top);
    top += 18;
  }

  // Series legend for multi-series non-pie charts
  if (chart.chartType !== "pie" && series.length > 1) {
    let lx = 24;
    ctx.font = "500 11px system-ui, -apple-system, sans-serif";
    series.forEach((s, si) => {
      const col = s.color || SERIES_COLORS[si % SERIES_COLORS.length];
      ctx.fillStyle = col;
      ctx.fillRect(lx, top + 2, 10, 10);
      ctx.fillStyle = fg;
      ctx.fillText(truncateText(s.name, 18), lx + 14, top + 1);
      lx += Math.min(140, 26 + s.name.length * 7.5);
    });
    top += 22;
  }

  const allVals = series.flatMap((s) => s.values.filter((v): v is number => v != null && Number.isFinite(v)));
  const maxVal = Math.max(0, ...allVals);
  const minVal = Math.min(0, ...allVals);
  const span = Math.max(1e-9, maxVal - minVal);

  if (chart.chartType === "pie") {
    const vals = series[0].values.map((v) => Math.max(0, v ?? 0));
    const total = vals.reduce((a, b) => a + b, 0);
    if (total <= 0) return;
    const legendW = Math.min(230, Math.max(150, w * 0.3));
    const plotW = Math.max(140, w - legendW - 48);
    const plotH = Math.max(140, h - top - 28);
    const cx = 24 + plotW / 2;
    const cy = top + plotH / 2;
    const outerR = Math.max(40, Math.min(plotW, plotH) * 0.42);
    const innerR = outerR * 0.54;

    let angle = -Math.PI / 2;
    vals.forEach((v, i) => {
      const sweep = (v / total) * Math.PI * 2;
      const mid = angle + sweep / 2;
      const pull = hoverIdx === i ? 6 : 0;
      const dx = Math.cos(mid) * pull;
      const dy = Math.sin(mid) * pull;

      ctx.beginPath();
      ctx.arc(cx + dx, cy + dy, outerR, angle, angle + sweep);
      ctx.arc(cx + dx, cy + dy, innerR, angle + sweep, angle, true);
      ctx.closePath();
      ctx.fillStyle = SERIES_COLORS[i % SERIES_COLORS.length];
      ctx.fill();
      ctx.strokeStyle = bg;
      ctx.lineWidth = 2;
      ctx.stroke();
      angle += sweep;
    });

    // Center total
    ctx.fillStyle = muted;
    ctx.font = "500 11px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(hoverIdx != null && cats[hoverIdx] ? truncateText(cats[hoverIdx], 14) : "总计", cx, cy - 10);
    ctx.fillStyle = fg;
    ctx.font = "600 15px ui-monospace, monospace";
    const centerVal = hoverIdx != null && vals[hoverIdx] != null ? vals[hoverIdx] : total;
    ctx.fillText(formatCompact(centerVal), cx, cy + 9);

    // Right-hand legend
    const lx = w - legendW - 16;
    let ly = top + 12;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const maxItems = Math.min(cats.length, Math.max(4, Math.floor((h - top - 32) / 22)));
    for (let i = 0; i < maxItems; i++) {
      const pct = ((vals[i] / total) * 100).toFixed(1);
      if (hoverIdx === i) {
        ctx.fillStyle = hoverBg;
        ctx.fillRect(lx - 6, ly - 9, legendW + 6, 18);
      }
      ctx.fillStyle = SERIES_COLORS[i % SERIES_COLORS.length];
      ctx.fillRect(lx, ly - 4, 9, 9);
      ctx.fillStyle = fg;
      ctx.font = "400 11px system-ui, -apple-system, sans-serif";
      ctx.fillText(truncateText(cats[i], 14), lx + 14, ly);
      ctx.fillStyle = muted;
      ctx.font = "500 11px ui-monospace, monospace";
      ctx.textAlign = "right";
      ctx.fillText(`${pct}%`, w - 20, ly);
      ctx.textAlign = "left";
      ly += 22;
    }
    return;
  }

  if (chart.chartType === "hbar") {
    const padL = Math.min(150, Math.max(84, Math.max(...cats.map((c) => c.length)) * 7 + 16));
    const padR = 64;
    const padB = 30;
    const plotW = Math.max(80, w - padL - padR);
    const plotH = Math.max(80, h - top - padB - 10);
    const rowStep = plotH / cats.length;
    const groupH = Math.max(6, Math.min(34, rowStep * 0.72));
    const barH = Math.max(3, groupH / series.length);

    // Vertical grid lines
    const ticks = 4;
    ctx.font = "400 10px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let t = 0; t <= ticks; t++) {
      const val = minVal + (span * t) / ticks;
      const x = padL + (plotW * t) / ticks;
      ctx.strokeStyle = t === 0 ? axis : grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, top + plotH);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.fillText(formatCompact(val), x, top + plotH + 6);
    }

    const zeroX = padL + ((0 - minVal) / span) * plotW;
    cats.forEach((cat, i) => {
      const rowY = top + i * rowStep;
      if (hoverIdx === i) {
        ctx.fillStyle = hoverBg;
        ctx.fillRect(padL, rowY, plotW, rowStep);
      }
      ctx.fillStyle = fg;
      ctx.font = "400 11px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(truncateText(cat, 18), padL - 10, rowY + rowStep / 2);

      const y0 = rowY + (rowStep - groupH) / 2;
      series.forEach((s, si) => {
        const v = s.values[i];
        if (v == null || !Number.isFinite(v)) return;
        const xVal = padL + ((v - minVal) / span) * plotW;
        const bx = Math.min(zeroX, xVal);
        const bw = Math.max(2, Math.abs(xVal - zeroX));
        ctx.fillStyle = s.color || SERIES_COLORS[si % SERIES_COLORS.length];
        ctx.fillRect(bx, y0 + si * barH, bw, Math.max(2, barH - 1));
        if (series.length === 1 && rowStep >= 16) {
          ctx.fillStyle = muted;
          ctx.font = "500 10px ui-monospace, monospace";
          ctx.textAlign = "left";
          ctx.fillText(formatCompact(v), bx + bw + 6, y0 + barH / 2);
        }
      });
    });
    return;
  }

  // Vertical Bar or Line chart
  const padL = 62;
  const padR = 24;
  const padB = 48;
  const plotW = Math.max(80, w - padL - padR);
  const plotH = Math.max(80, h - top - padB - 8);
  const ticks = 4;

  // Horizontal grid lines & Y axis labels
  ctx.font = "400 10px ui-monospace, monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let t = 0; t <= ticks; t++) {
    const val = minVal + (span * t) / ticks;
    const y = top + plotH - (plotH * t) / ticks;
    ctx.strokeStyle = t === 0 ? axis : grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
    ctx.fillStyle = muted;
    ctx.fillText(formatCompact(val), padL - 8, y);
  }

  const slotW = plotW / cats.length;
  const zeroY = top + plotH - ((0 - minVal) / span) * plotH;

  if (hoverIdx != null && hoverIdx >= 0 && hoverIdx < cats.length) {
    ctx.fillStyle = hoverBg;
    ctx.fillRect(padL + hoverIdx * slotW, top, slotW, plotH);
  }

  if (chart.chartType === "bar") {
    const groupW = Math.max(6, Math.min(48, slotW * 0.72));
    const barW = Math.max(3, groupW / series.length);
    cats.forEach((_, i) => {
      const gx = padL + i * slotW + (slotW - groupW) / 2;
      series.forEach((s, si) => {
        const v = s.values[i];
        if (v == null || !Number.isFinite(v)) return;
        const yVal = top + plotH - ((v - minVal) / span) * plotH;
        const by = Math.min(zeroY, yVal);
        const bh = Math.max(2, Math.abs(zeroY - yVal));
        ctx.fillStyle = s.color || SERIES_COLORS[si % SERIES_COLORS.length];
        ctx.fillRect(gx + si * barW, by, Math.max(2, barW - 1), bh);
        if (series.length === 1 && cats.length <= 18) {
          ctx.fillStyle = muted;
          ctx.font = "500 10px ui-monospace, monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(formatCompact(v), gx + barW / 2, by - 3);
        }
      });
    });
  } else {
    // Line chart with subtle area fill and markers
    series.forEach((s, si) => {
      const color = s.color || SERIES_COLORS[si % SERIES_COLORS.length];
      const pts: { x: number; y: number; i: number }[] = [];
      s.values.forEach((v, i) => {
        if (v == null || !Number.isFinite(v)) return;
        const x = padL + i * slotW + slotW / 2;
        const y = top + plotH - ((v - minVal) / span) * plotH;
        pts.push({ x, y, i });
      });
      if (!pts.length) return;
      if (series.length === 1 && pts.length > 1) {
        ctx.beginPath();
        ctx.moveTo(pts[0].x, zeroY);
        pts.forEach((p) => ctx.lineTo(p.x, p.y));
        ctx.lineTo(pts[pts.length - 1].x, zeroY);
        ctx.closePath();
        ctx.fillStyle = dark ? "rgba(37,99,235,0.16)" : "rgba(37,99,235,0.10)";
        ctx.fill();
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      pts.forEach((p, idx) => (idx === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.stroke();

      pts.forEach((p) => {
        const active = hoverIdx === p.i;
        ctx.beginPath();
        ctx.arc(p.x, p.y, active ? 5 : 3, 0, Math.PI * 2);
        ctx.fillStyle = active ? fg : color;
        ctx.fill();
      });
    });
  }

  // X-axis labels (thin out automatically if many categories)
  const step = Math.max(1, Math.ceil((cats.length * 64) / plotW));
  ctx.fillStyle = muted;
  ctx.font = "400 10px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  cats.forEach((cat, i) => {
    if (i % step !== 0 && i !== cats.length - 1) return;
    const x = padL + i * slotW + slotW / 2;
    ctx.fillText(truncateText(cat, 11), x, top + plotH + 8);
  });
}

export function ChartCanvas(props: { chart: () => ChartPayload; exportBaseName: string }) {
  const hoverIdx = signal<number | null>(null);
  const size = signal<CanvasSize>({ width: 760, height: 420 });
  const exporting = signal(false);

  const hoverSummary = () => {
    const idx = hoverIdx();
    const c = props.chart();
    if (idx == null || idx < 0 || idx >= c.categories.length) return "";
    const parts = c.series
      .map((s) => {
        const v = s.values[idx];
        return v == null ? null : `${s.name}: ${formatCompact(v)}`;
      })
      .filter(Boolean);
    return `${c.categories[idx]} · ${parts.join(" / ")}`;
  };

  function indexAt(x: number, y: number): number | null {
    const c = props.chart();
    const { width: w, height: h } = size();
    if (!c.categories.length || w <= 0 || h <= 0) return null;
    if (c.chartType === "pie") {
      const total = c.series[0]?.values.reduce<number>((acc, v) => acc + Math.max(0, v ?? 0), 0) ?? 0;
      if (total <= 0) return null;
      const top = c.subtitle ? 62 : 44;
      const legendW = Math.min(230, Math.max(150, w * 0.3));
      const plotW = Math.max(140, w - legendW - 48);
      const plotH = Math.max(140, h - top - 28);
      const cx = 24 + plotW / 2;
      const cy = top + plotH / 2;
      const r = Math.hypot(x - cx, y - cy);
      const outerR = Math.max(40, Math.min(plotW, plotH) * 0.42);
      if (r > outerR + 8) return null;
      let ang = Math.atan2(y - cy, x - cx) + Math.PI / 2;
      if (ang < 0) ang += Math.PI * 2;
      let acc = 0;
      for (let i = 0; i < c.categories.length; i++) {
        const sweep = (Math.max(0, c.series[0].values[i] ?? 0) / total) * Math.PI * 2;
        if (ang >= acc && ang < acc + sweep) return i;
        acc += sweep;
      }
      return null;
    }
    if (c.chartType === "hbar") {
      const top = (c.subtitle ? 62 : 44) + (c.series.length > 1 ? 22 : 0);
      const plotH = Math.max(80, h - top - 40);
      const idx = Math.floor(((y - top) / plotH) * c.categories.length);
      return idx >= 0 && idx < c.categories.length ? idx : null;
    }
    const padL = 62;
    const plotW = Math.max(80, w - padL - 24);
    const idx = Math.floor(((x - padL) / plotW) * c.categories.length);
    return idx >= 0 && idx < c.categories.length ? idx : null;
  }

  async function exportPng() {
    if (exporting()) return;
    exporting.set(true);
    try {
      const w = 1200;
      const h = 680;
      const off = new OffscreenCanvas(w, h);
      const ctx = off.getContext("2d");
      drawChart(ctx, w, h, props.chart(), colorScheme() === "dark", null);
      const blob = await off.convertToBlob({ type: "image/png", scale: 2 });
      const pngBytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < pngBytes.length; i++) bin += String.fromCharCode(pngBytes[i]);
      const saved = await files.saveBinaryBase64(`${props.exportBaseName}.png`, "PNG 图片", "png", btoa(bin));
      if (saved) status.set(`已导出高清图表图片「${saved.name}」`);
    } catch (e) {
      status.set(`导出 PNG 失败：${String(e)}`);
    } finally {
      exporting.set(false);
    }
  }

  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center gap-2 px-3 h-8 border-b border-border bg-muted/35">
        <Text class="flex-1 text-ui-xs font-mono text-muted-foreground line-clamp-1">
          {hoverSummary() || `共 ${props.chart().categories.length} 项 · ${props.chart().series.length} 个数据系列（悬停查看明细）`}
        </Text>
        <Button
          label={exporting() ? "导出中…" : "导出 PNG (2x)…"}
          icon="download"
          variant="ghost"
          size="sm"
          disabled={exporting()}
          onPress={() => void exportPng()}
        />
      </View>
      <View class="flex-1">
        <Canvas
          class="flex-1"
          accessibilityLabel={props.chart().title || "查询结果图表"}
          onMouseMove={(e) => hoverIdx.set(indexAt(e.position.x, e.position.y))}
          onMouseLeave={() => hoverIdx.set(null)}
          draw={(ctx, sz) => {
            const cur = untracked(size);
            if (sz.width !== cur.width || sz.height !== cur.height) size.set(sz);
            drawChart(ctx, sz.width, sz.height, props.chart(), colorScheme() === "dark", hoverIdx());
          }}
        />
      </View>
    </View>
  );
}
