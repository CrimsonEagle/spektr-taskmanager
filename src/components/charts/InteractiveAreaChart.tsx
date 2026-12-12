import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useI18n } from "../../i18n";
import { formatTimeShort } from "../../lib/format";
import { HistoryPoint, TimeRange } from "../../types/telemetry";

interface InteractiveAreaChartProps {
  data: HistoryPoint[];
  valueSelector: (p: HistoryPoint) => number;
  color: string;
  unit: string;
  maxValue?: number;
  height?: number;
  fillHeight?: boolean;
  selectedRange: TimeRange | null;
  onSelectRange: (range: TimeRange | null) => void;
  onHoverPoint?: (point: HistoryPoint | null) => void;
  isFrozen?: boolean;
  onInteractionActiveChange?: (active: boolean) => void;
  secondaryYTickFormatter?: (tickVal: number) => string;
  formatPointValue?: (point: HistoryPoint, val: number) => string;
  formatRangeSub?: (start: HistoryPoint, end: HistoryPoint, spanSec: number) => string;
}

const MAX_RENDER_POINTS = 300;

interface DownsampledEntry {
  point: HistoryPoint;
  val: number;
}

/**
 * Downsamples large time series (> MAX_RENDER_POINTS) using min/max bucket decimation
 * while preserving spike points and pinned selection endpoints so peaks and active
 * selections never shift or vanish as live data ticks in.
 */
function downsampleHistory(
  data: HistoryPoint[],
  valueSelector: (p: HistoryPoint) => number,
  selectedRange: TimeRange | null
): DownsampledEntry[] {
  const len = data.length;
  if (len <= MAX_RENDER_POINTS) {
    const out: DownsampledEntry[] = new Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = { point: data[i], val: valueSelector(data[i]) };
    }
    return out;
  }

  // Reserve ~150 buckets with min + max (plus rare spike/pinned endpoints) -> ~300 pts
  const bucketCount = Math.floor((MAX_RENDER_POINTS - 2) / 2);
  const bucketSize = (len - 2) / bucketCount;
  const out: DownsampledEntry[] = [];

  out.push({ point: data[0], val: valueSelector(data[0]) });

  for (let b = 0; b < bucketCount; b++) {
    const start = Math.floor(1 + b * bucketSize);
    const end = Math.min(len - 1, Math.floor(1 + (b + 1) * bucketSize));
    if (start >= end) continue;

    let minIdx = start;
    let maxIdx = start;
    let minVal = valueSelector(data[start]);
    let maxVal = minVal;
    let spikeIdx = -1;
    let selStartIdx = -1;
    let selEndIdx = -1;

    for (let i = start; i < end; i++) {
      const pt = data[i];
      const v = valueSelector(pt);
      if (v < minVal) {
        minVal = v;
        minIdx = i;
      }
      if (v > maxVal) {
        maxVal = v;
        maxIdx = i;
      }
      if (pt.isSpike && spikeIdx === -1) {
        spikeIdx = i;
      }
      if (selectedRange) {
        if (pt.timestampMs === selectedRange.startMs) selStartIdx = i;
        if (pt.timestampMs === selectedRange.endMs) selEndIdx = i;
      }
    }

    const picked: number[] = [minIdx];
    if (maxIdx !== minIdx) picked.push(maxIdx);
    if (spikeIdx !== -1 && !picked.includes(spikeIdx)) picked.push(spikeIdx);
    if (selStartIdx !== -1 && !picked.includes(selStartIdx)) picked.push(selStartIdx);
    if (selEndIdx !== -1 && !picked.includes(selEndIdx)) picked.push(selEndIdx);
    picked.sort((a, c) => a - c);

    for (let k = 0; k < picked.length; k++) {
      const idx = picked[k];
      out.push({ point: data[idx], val: valueSelector(data[idx]) });
    }
  }

  out.push({ point: data[len - 1], val: valueSelector(data[len - 1]) });
  return out;
}

export const InteractiveAreaChart: React.FC<InteractiveAreaChartProps> =
  React.memo(
    ({
      data,
      valueSelector,
      color,
      unit,
      maxValue,
      height = 240,
      fillHeight = false,
      selectedRange,
      onSelectRange,
      onHoverPoint,
      isFrozen = false,
      onInteractionActiveChange,
      secondaryYTickFormatter,
      formatPointValue,
      formatRangeSub,
    }) => {
      const { t, language } = useI18n();
      const uid = useId().replace(/:/g, "");
      const containerRef = useRef<HTMLDivElement>(null);
      const svgRef = useRef<SVGSVGElement>(null);
      const cachedRectRef = useRef<{ left: number; width: number } | null>(null);
      const rafIdRef = useRef<number | null>(null);
      const pendingClientXRef = useRef<number | null>(null);

      const [hoverIdx, setHoverIdx] = useState<number | null>(null);
      const [isPointerInside, setIsPointerInside] = useState<boolean>(false);
      const [dragAnchorTs, setDragAnchorTs] = useState<number | null>(null);
      const [dragCurrentTs, setDragCurrentTs] = useState<number | null>(null);
      const dragCurrentTsRef = useRef<number | null>(null);
      dragCurrentTsRef.current = dragCurrentTs;
      const hoverClientXRef = useRef<number | null>(null);
      const entriesRef = useRef<DownsampledEntry[]>([]);
      const selectedRangeRef = useRef<TimeRange | null>(selectedRange);
      selectedRangeRef.current = selectedRange;
      const onSelectRangeRef = useRef(onSelectRange);
      onSelectRangeRef.current = onSelectRange;
      const onHoverPointRef = useRef(onHoverPoint);
      onHoverPointRef.current = onHoverPoint;
      const onInteractionActiveChangeRef = useRef(onInteractionActiveChange);
      onInteractionActiveChangeRef.current = onInteractionActiveChange;
      const [chartWidth, setChartWidth] = useState<number>(920);
      const [chartHeight, setChartHeight] = useState<number>(height);

      const width = chartWidth;
      const effectiveHeight = fillHeight ? chartHeight : height;
      const padLeft = 44;
      const padRight = secondaryYTickFormatter ? 56 : 14;
      const padTop = 16;
      const padBottom = 26;
      const plotW = Math.max(100, width - padLeft - padRight);
      const plotH = Math.max(60, effectiveHeight - padTop - padBottom);

      const updateCachedRect = useCallback(() => {
        const el = svgRef.current ?? containerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0) {
          cachedRectRef.current = { left: rect.left, width: rect.width };
          const nextW = Math.max(200, Math.round(rect.width));
          setChartWidth((prev) => (Math.abs(prev - nextW) >= 1 ? nextW : prev));
        }
        if (fillHeight && rect.height > 0) {
          const nextH = Math.max(100, Math.round(rect.height));
          setChartHeight((prev) => (Math.abs(prev - nextH) >= 1 ? nextH : prev));
        }
      }, [fillHeight]);

      // Cache SVG bounding rect via ResizeObserver instead of reading layout on every mousemove
      useEffect(() => {
        const el = containerRef.current ?? svgRef.current;
        if (!el) return;
        updateCachedRect();
        const ro = new ResizeObserver(() => updateCachedRect());
        ro.observe(el);
        return () => ro.disconnect();
      }, [updateCachedRect]);

      useEffect(() => {
        return () => {
          if (rafIdRef.current !== null) {
            window.cancelAnimationFrame(rafIdRef.current);
          }
        };
      }, []);

      const {
        entries,
        coords,
        computedMax,
        polylinePoints,
        areaPath,
        spikes,
      } = useMemo(() => {
        const sampled = downsampleHistory(data, valueSelector, selectedRange);
        let maxObserved = 0;
        for (let i = 0; i < sampled.length; i++) {
          const v = sampled[i].val;
          if (Number.isFinite(v) && v > maxObserved) maxObserved = v;
        }
        const cMax =
          maxValue != null && Number.isFinite(maxValue)
            ? maxValue
            : Math.max(10, Math.ceil((maxObserved * 1.2) / 10) * 10);

        if (sampled.length === 0) {
          return {
            entries: [] as DownsampledEntry[],
            coords: [] as { x: number; y: number; val: number }[],
            computedMax: cMax,
            polylinePoints: "",
            areaPath: "",
            spikes: [] as number[],
          };
        }

        const denom = cMax > 0 ? cMax : 1;
        const firstTs = sampled[0].point.timestampMs;
        const lastTs = sampled[sampled.length - 1].point.timestampMs;
        const spanMs = lastTs - firstTs;
        const stepX = sampled.length > 1 ? plotW / (sampled.length - 1) : plotW;
        const pts: { x: number; y: number; val: number }[] = new Array(
          sampled.length
        );
        const polyParts: string[] = new Array(sampled.length);
        const lineParts: string[] = new Array(sampled.length);
        const spikeIndices: number[] = [];

        for (let i = 0; i < sampled.length; i++) {
          const entry = sampled[i];
          const safeVal = Number.isFinite(entry.val) ? entry.val : 0;
          const x =
            sampled.length === 1
              ? padLeft + plotW
              : spanMs > 0
                ? padLeft + ((entry.point.timestampMs - firstTs) / spanMs) * plotW
                : padLeft + i * stepX;
          const norm =
            safeVal <= 0 ? 0 : safeVal >= denom ? 1 : safeVal / denom;
          const y = padTop + plotH - norm * plotH;
          pts[i] = { x, y, val: safeVal };
          const sx = x.toFixed(1);
          const sy = y.toFixed(1);
          polyParts[i] = `${sx},${sy}`;
          lineParts[i] = i === 0 ? `M ${sx} ${sy}` : `L ${sx} ${sy}`;
          if (entry.point.isSpike) spikeIndices.push(i);
        }

        const baseY = padTop + plotH;
        const last = pts[pts.length - 1];
        const first = pts[0];
        const area = `${lineParts.join(" ")} L ${last.x.toFixed(1)} ${baseY} L ${first.x.toFixed(1)} ${baseY} Z`;

        return {
          entries: sampled,
          coords: pts,
          computedMax: cMax,
          polylinePoints: polyParts.join(" "),
          areaPath: area,
          spikes: spikeIndices,
        };
      }, [data, valueSelector, selectedRange, maxValue, plotW, plotH]);

      const clientXToIndex = useCallback(
        (clientX: number): number | null => {
          if (coords.length === 0) return null;
          let rect = cachedRectRef.current;
          if (!rect && svgRef.current) {
            const r = svgRef.current.getBoundingClientRect();
            rect = { left: r.left, width: r.width };
            cachedRectRef.current = rect;
          }
          if (!rect || rect.width <= 0) return null;
          const relX = ((clientX - rect.left) / rect.width) * width;
          const targetX = Math.max(padLeft, Math.min(width - padRight, relX));

          // Binary search for the rendered point whose X is closest to targetX
          let lo = 0;
          let hi = coords.length - 1;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (coords[mid].x < targetX) {
              lo = mid + 1;
            } else {
              hi = mid;
            }
          }
          if (lo > 0) {
            const dPrev = Math.abs(targetX - coords[lo - 1].x);
            const dCurr = Math.abs(coords[lo].x - targetX);
            if (dPrev <= dCurr) return lo - 1;
          }
          return lo;
        },
        [coords, width, padRight]
      );

      entriesRef.current = entries;

      // Keep hoverPoint in parent synced when live data shifts beneath a stationary cursor
      useEffect(() => {
        if (hoverClientXRef.current === null || entries.length === 0) return;
        const idx = clientXToIndex(hoverClientXRef.current);
        if (idx === null) return;
        setHoverIdx((prev) => (prev === idx ? prev : idx));
        onHoverPointRef.current?.(entries[idx]?.point ?? null);
      }, [entries, clientXToIndex]);

      // Finish drag cleanly even if mouse is released outside SVG (timestamp-anchored so live ticks never drift it)
      useEffect(() => {
        if (dragAnchorTs === null) return;
        const handleWindowUp = () => {
          const a = dragAnchorTs;
          const b = dragCurrentTsRef.current ?? dragAnchorTs;
          const startMs = Math.min(a, b);
          const endMs = Math.max(a, b);
          const curSel = selectedRangeRef.current;

          if (
            startMs === endMs &&
            curSel &&
            curSel.startMs === startMs &&
            curSel.endMs === endMs
          ) {
            onSelectRangeRef.current(null);
          } else {
            onSelectRangeRef.current({ startMs, endMs });
          }

          setDragAnchorTs(null);
          setDragCurrentTs(null);
        };

        window.addEventListener("mouseup", handleWindowUp);
        return () => window.removeEventListener("mouseup", handleWindowUp);
      }, [dragAnchorTs]);

      const interactionActive = isPointerInside || dragAnchorTs !== null;

      useEffect(() => {
        onInteractionActiveChangeRef.current?.(interactionActive);
      }, [interactionActive]);

      useEffect(() => {
        return () => {
          onInteractionActiveChangeRef.current?.(false);
        };
      }, []);

      const handleMouseEnter = () => {
        updateCachedRect();
        setIsPointerInside(true);
      };

      const handleMouseDown = (e: React.MouseEvent<SVGSVGElement>) => {
        if (e.button !== 0) return;
        updateCachedRect();
        const idx = clientXToIndex(e.clientX);
        if (idx === null) return;
        const ts = entries[idx]?.point.timestampMs;
        if (ts == null) return;
        setDragAnchorTs(ts);
        setDragCurrentTs(ts);
      };

      const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
        hoverClientXRef.current = e.clientX;
        pendingClientXRef.current = e.clientX;
        if (rafIdRef.current !== null) return;

        rafIdRef.current = window.requestAnimationFrame(() => {
          rafIdRef.current = null;
          const cx = pendingClientXRef.current;
          if (cx === null) return;
          const idx = clientXToIndex(cx);
          if (idx === null) return;
          const pt = entriesRef.current[idx]?.point ?? null;
          setHoverIdx((prev) => (prev === idx ? prev : idx));
          onHoverPointRef.current?.(pt);
          if (dragAnchorTs !== null && pt) {
            setDragCurrentTs((prev) =>
              prev === pt.timestampMs ? prev : pt.timestampMs
            );
          }
        });
      };

      const handleMouseLeave = () => {
        if (rafIdRef.current !== null) {
          window.cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        setIsPointerInside(false);
        hoverClientXRef.current = null;
        pendingClientXRef.current = null;
        setHoverIdx(null);
        onHoverPointRef.current?.(null);
      };

      // Compute visible selection band coordinates (either active drag or pinned selectedRange)
      const selectionBand = useMemo(() => {
        if (entries.length === 0) return null;

        const activeRange =
          dragAnchorTs !== null && dragCurrentTs !== null
            ? {
                startMs: Math.min(dragAnchorTs, dragCurrentTs),
                endMs: Math.max(dragAnchorTs, dragCurrentTs),
                isDragging: true,
              }
            : selectedRange
              ? {
                  startMs: selectedRange.startMs,
                  endMs: selectedRange.endMs,
                  isDragging: false,
                }
              : null;

        if (!activeRange) return null;

        let s = -1;
        let e = -1;
        for (let i = 0; i < entries.length; i++) {
          const ts = entries[i].point.timestampMs;
          if (ts >= activeRange.startMs && ts <= activeRange.endMs) {
            if (s === -1) s = i;
            e = i;
          }
        }
        if (s === -1 || e === -1) return null;
        const c1 = coords[s];
        const c2 = coords[e];
        if (!c1 || !c2) return null;
        return {
          startIdx: s,
          endIdx: e,
          x1: c1.x,
          x2: c2.x,
          isDragging: activeRange.isDragging,
        };
      }, [entries, coords, dragAnchorTs, dragCurrentTs, selectedRange]);

      const hoverCoord = hoverIdx != null ? coords[hoverIdx] : null;
      const hoverPoint = hoverIdx != null ? entries[hoverIdx]?.point ?? null : null;

      const yTicks = [0, 0.25, 0.5, 0.75, 1];
      const xLabelIndices = useMemo(() => {
        if (entries.length < 2) return [0];
        const count = Math.min(5, entries.length);
        const arr: number[] = [];
        for (let i = 0; i < count; i++) {
          arr.push(Math.round((i / (count - 1)) * (entries.length - 1)));
        }
        return arr;
      }, [entries.length]);

      const pillInfo = useMemo(() => {
        if (selectionBand && selectionBand.isDragging) {
          const p1 = entries[selectionBand.startIdx]?.point;
          const p2 = entries[selectionBand.endIdx]?.point;
          if (p1 && p2) {
            const spanSec = Math.max(
              1,
              Math.round((p2.timestampMs - p1.timestampMs) / 1000) + 1
            );
            return {
              text: `${formatTimeShort(p1.timestampMs, language)} – ${formatTimeShort(p2.timestampMs, language)}`,
              sub: formatRangeSub
                ? formatRangeSub(p1, p2, spanSec)
                : t("chart.rangeSuffix", { sec: spanSec }),
              badge: t("chart.dragBadge"),
            };
          }
        }
        if (hoverPoint && hoverCoord) {
          return {
            text: formatPointValue
              ? formatPointValue(hoverPoint, hoverCoord.val)
              : `${hoverCoord.val.toFixed(1)} ${unit}`,
            sub: t("chart.atTime", {
              time: formatTimeShort(hoverPoint.timestampMs, language),
            }),
            badge: isFrozen ? t("chart.hoverPauseBadge") : (null as string | null),
          };
        }
        if (selectionBand) {
          const p1 = entries[selectionBand.startIdx]?.point;
          const p2 = entries[selectionBand.endIdx]?.point;
          if (p1 && p2) {
            const spanSec = Math.max(
              1,
              Math.round((p2.timestampMs - p1.timestampMs) / 1000) + 1
            );
            if (selectionBand.startIdx === selectionBand.endIdx) {
              const val = coords[selectionBand.startIdx]?.val ?? 0;
              return {
                text: formatPointValue
                  ? formatPointValue(p1, val)
                  : `${val.toFixed(1)} ${unit}`,
                sub: t("chart.atTime", {
                  time: formatTimeShort(p1.timestampMs, language),
                }),
                badge: t("chart.pinnedBadge"),
              };
            }
            return {
              text: `${formatTimeShort(p1.timestampMs, language)} – ${formatTimeShort(p2.timestampMs, language)}`,
              sub: formatRangeSub
                ? formatRangeSub(p1, p2, spanSec)
                : `${spanSec}s`,
              badge: t("chart.rangeBadge"),
            };
          }
        }
        return null;
      }, [
        selectionBand,
        hoverPoint,
        hoverCoord,
        isFrozen,
        entries,
        coords,
        unit,
        t,
        language,
        formatPointValue,
        formatRangeSub,
      ]);

      return (
        <div
          ref={containerRef}
          className={
            fillHeight
              ? "relative w-full h-full select-none"
              : "relative w-full select-none shrink-0"
          }
          style={fillHeight ? undefined : { height: `${effectiveHeight}px` }}
        >
          <svg
            ref={svgRef}
            viewBox={`0 0 ${width} ${effectiveHeight}`}
            className={
              fillHeight
                ? "w-full h-full cursor-crosshair block"
                : "w-full cursor-crosshair block"
            }
            style={fillHeight ? undefined : { height: `${effectiveHeight}px` }}
            onMouseEnter={handleMouseEnter}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeave}
          >
            <defs>
              <linearGradient id={`area-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.28" />
                <stop offset="85%" stopColor={color} stopOpacity="0.04" />
                <stop offset="100%" stopColor={color} stopOpacity="0.0" />
              </linearGradient>
              <linearGradient id={`band-${uid}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.26" />
                <stop offset="100%" stopColor={color} stopOpacity="0.08" />
              </linearGradient>
            </defs>

            {/* Horizontal grid lines */}
            {yTicks.map((t) => {
              const y = padTop + plotH - t * plotH;
              const rawTickVal = computedMax * t;
              const labelVal = Math.round(rawTickVal);
              return (
                <g key={t}>
                  <line
                    x1={padLeft}
                    y1={y}
                    x2={width - padRight}
                    y2={y}
                    stroke="var(--border-subtle)"
                    strokeDasharray={t === 0 ? undefined : "3 4"}
                    strokeWidth="1"
                  />
                  <text
                    x={padLeft - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fontSize="10"
                    fill="var(--text-muted)"
                    className="tabular-nums"
                  >
                    {labelVal}
                    {unit === "%" ? "%" : ""}
                  </text>
                  {secondaryYTickFormatter && (
                    <text
                      x={width - padRight + 8}
                      y={y + 3.5}
                      textAnchor="start"
                      fontSize="10"
                      fill="var(--text-muted)"
                      className="tabular-nums"
                    >
                      {secondaryYTickFormatter(rawTickVal)}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Selected Range Band (behind curve) */}
            {selectionBand && (
              <g>
                {selectionBand.x2 - selectionBand.x1 >= 2 ? (
                  <>
                    <rect
                      x={selectionBand.x1}
                      y={padTop}
                      width={selectionBand.x2 - selectionBand.x1}
                      height={plotH}
                      fill={`url(#band-${uid})`}
                      rx="4"
                    />
                    <line
                      x1={selectionBand.x1}
                      y1={padTop}
                      x2={selectionBand.x1}
                      y2={padTop + plotH}
                      stroke={color}
                      strokeWidth="1.6"
                      opacity="0.9"
                    />
                    <line
                      x1={selectionBand.x2}
                      y1={padTop}
                      x2={selectionBand.x2}
                      y2={padTop + plotH}
                      stroke={color}
                      strokeWidth="1.6"
                      opacity="0.9"
                    />
                  </>
                ) : (
                  <line
                    x1={selectionBand.x1}
                    y1={padTop}
                    x2={selectionBand.x1}
                    y2={padTop + plotH}
                    stroke={color}
                    strokeWidth="1.6"
                    strokeDasharray="3 3"
                    opacity="0.9"
                  />
                )}
              </g>
            )}

            {/* Area & Curve */}
            {areaPath && <path d={areaPath} fill={`url(#area-${uid})`} />}
            {polylinePoints && (
              <polyline
                points={polylinePoints}
                fill="none"
                stroke={color}
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Spike markers */}
            {spikes.map((idx) => {
              const c = coords[idx];
              if (!c) return null;
              const inSel =
                selectionBand != null &&
                idx >= selectionBand.startIdx &&
                idx <= selectionBand.endIdx;
              return (
                <g key={idx}>
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={inSel ? 6.5 : 4.8}
                    fill="rgba(239, 68, 68, 0.24)"
                  />
                  <circle
                    cx={c.x}
                    cy={c.y}
                    r={inSel ? 3.8 : 2.8}
                    fill="#ef4444"
                    stroke="var(--bg-surface-solid)"
                    strokeWidth="1.4"
                  />
                </g>
              );
            })}

            {/* Pinned single-point dot */}
            {selectionBand &&
              selectionBand.startIdx === selectionBand.endIdx &&
              coords[selectionBand.startIdx] && (
                <g>
                  <circle
                    cx={coords[selectionBand.startIdx].x}
                    cy={coords[selectionBand.startIdx].y}
                    r="7"
                    fill={color}
                    opacity="0.24"
                  />
                  <circle
                    cx={coords[selectionBand.startIdx].x}
                    cy={coords[selectionBand.startIdx].y}
                    r="4"
                    fill={color}
                    stroke="var(--bg-surface-solid)"
                    strokeWidth="2"
                  />
                </g>
              )}

            {/* Hover crosshair */}
            {hoverCoord && dragAnchorTs === null && (
              <g>
                <line
                  x1={hoverCoord.x}
                  y1={padTop}
                  x2={hoverCoord.x}
                  y2={padTop + plotH}
                  stroke="var(--text-secondary)"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                  opacity="0.55"
                />
                <circle
                  cx={hoverCoord.x}
                  cy={hoverCoord.y}
                  r="3.5"
                  fill={color}
                  stroke="var(--bg-surface-solid)"
                  strokeWidth="1.8"
                />
              </g>
            )}

            {/* X axis timestamps */}
            {entries.length > 0 &&
              xLabelIndices.map((idx) => {
                const c = coords[idx];
                const pt = entries[idx]?.point;
                if (!c || !pt) return null;
                return (
                  <text
                    key={idx}
                    x={c.x}
                    y={effectiveHeight - 6}
                    textAnchor={
                      idx === 0
                        ? "start"
                        : idx === entries.length - 1
                          ? "end"
                          : "middle"
                    }
                    fontSize="10"
                    fill="var(--text-muted)"
                    className="tabular-nums"
                  >
                    {formatTimeShort(pt.timestampMs, language)}
                  </text>
                );
              })}
          </svg>

          {/* Floating readout pill */}
          <AnimatePresence>
          {pillInfo && (
            <motion.div
              key="chart-readout-pill"
              initial={{ opacity: 0, y: -3, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -2, scale: 0.97 }}
              transition={{ duration: 0.12, ease: "easeOut" }}
              className="pointer-events-none absolute top-2 px-2.5 py-1 rounded-lg text-xs font-medium tabular-nums flex items-center gap-2 border whitespace-nowrap"
              style={{
                right: secondaryYTickFormatter ? `${padRight + 8}px` : "12px",
                backgroundColor: "var(--bg-drawer)",
                borderColor: "var(--border-strong)",
                boxShadow: "var(--shadow-card)",
              }}
            >
              <span
                className="w-2 h-2 rounded-full"
                style={{ backgroundColor: color }}
              />
              <span className="font-semibold">{pillInfo.text}</span>
              <span style={{ color: "var(--text-muted)" }}>{pillInfo.sub}</span>
              {pillInfo.badge && (
                <span
                  className="text-[10px] px-1.5 py-0.5 rounded font-semibold"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`,
                    color,
                  }}
                >
                  {pillInfo.badge}
                </span>
              )}
            </motion.div>
          )}
          </AnimatePresence>
        </div>
      );
    }
  );

InteractiveAreaChart.displayName = "InteractiveAreaChart";
