// A small, dependency-free SVG line chart for time series.
//
// - One y-axis (never two): different measures get separate charts.
// - 2px lines, recessive grid, hover crosshair + tooltip with every series' value.
// - ≥2 series: legend above the plot; identity is never color alone (legend
//   swatch + name, and the tooltip lists names).
// - A "Show table" toggle gives the same numbers as an accessible table.
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fmtTime } from '../format.js';

const H = 200;
const M = { top: 12, right: 16, bottom: 26, left: 56 };

function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(600);
  useLayoutEffect(() => {
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.floor(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/**
 * @param {{ title: string, points: {t: string}[], bucket: string,
 *           series: {key: string, label: string, color: string, get: (p) => number|null}[],
 *           format: (v: number) => string }} props
 */
export function LineChart({ title, points, bucket, series, format }) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState(null);
  const [showTable, setShowTable] = useState(false);
  const titleId = useId();

  const iw = width - M.left - M.right;
  const ih = H - M.top - M.bottom;
  const n = points.length;

  const { yMax, x, y } = useMemo(() => {
    const max = Math.max(0, ...points.flatMap((p) => series.map((s) => s.get(p) ?? 0)));
    const yMax = niceMax(max);
    return {
      yMax,
      x: (i) => M.left + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw),
      y: (v) => M.top + ih - (v / yMax) * ih,
    };
  }, [points, series, n, iw, ih]);

  // Lines break at gaps (null = e.g. no successful requests → no latency).
  // A value with no neighbours would be an invisible zero-length path, so it gets a dot.
  const paths = series.map((s) => {
    let d = '';
    const dots = [];
    points.forEach((p, i) => {
      const v = s.get(p);
      if (v == null) return;
      const prev = i > 0 && s.get(points[i - 1]) != null;
      const next = i < n - 1 && s.get(points[i + 1]) != null;
      if (!prev && !next) dots.push([x(i), y(v)]);
      d += `${prev ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    });
    return { d, dots };
  });

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * yMax);
  const xTickEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 110))));

  function onMove(e) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left - M.left;
    const i = Math.round(n <= 1 ? 0 : (px / iw) * (n - 1));
    setHover(i >= 0 && i < n ? i : null);
  }

  const hp = hover != null ? points[hover] : null;

  return (
    <figure className="card chart" aria-labelledby={titleId}>
      <figcaption className="chart-head">
        <h3 id={titleId}>{title}</h3>
        {series.length > 1 && (
          <ul className="legend">
            {series.map((s) => (
              <li key={s.key}><span className="swatch" style={{ background: s.color }} />{s.label}</li>
            ))}
          </ul>
        )}
      </figcaption>

      <div ref={ref} className="plot">
        <svg width={width} height={H} role="img" aria-label={`${title} over time`}
          onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
          {yTicks.map((v) => (
            <g key={v}>
              <line className="grid" x1={M.left} x2={M.left + iw} y1={y(v)} y2={y(v)} />
              <text className="tick" x={M.left - 8} y={y(v)} dy="0.32em" textAnchor="end">{format(v)}</text>
            </g>
          ))}
          {points.map((p, i) => (i % xTickEvery === 0 ? (
            <text key={p.t} className="tick" x={x(i)} y={H - 6} textAnchor="middle">{fmtTime(p.t, bucket)}</text>
          ) : null))}
          {series.map((s, si) => (
            <g key={s.key}>
              <path d={paths[si].d} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {paths[si].dots.map(([cx, cy]) => <circle key={cx} cx={cx} cy={cy} r="3" fill={s.color} />)}
            </g>
          ))}
          {hp && (
            <g>
              <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + ih} />
              {series.map((s) => {
                const v = s.get(hp);
                return v == null ? null : (
                  <circle key={s.key} cx={x(hover)} cy={y(v)} r="4.5" fill={s.color} stroke="var(--surface-1)" strokeWidth="2" />
                );
              })}
            </g>
          )}
          {/* Transparent hit area covering the whole plot: hover anywhere, not just on the 2px line. */}
          <rect x={M.left} y={M.top} width={iw} height={ih} fill="transparent" />
        </svg>
        {hp && (
          <div className="tooltip" style={{ left: x(hover) > width / 2 ? x(hover) - 184 : x(hover) + 12, top: M.top }}>
            <div className="tooltip-title">{fmtTime(hp.t, bucket)}</div>
            {series.map((s) => (
              <div key={s.key} className="tooltip-row">
                <span className="swatch" style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{s.get(hp) == null ? '–' : format(s.get(hp))}</strong>
              </div>
            ))}
          </div>
        )}
      </div>

      <button type="button" className="link" onClick={() => setShowTable((v) => !v)} aria-expanded={showTable}>
        {showTable ? 'Hide table' : 'Show table'}
      </button>
      {showTable && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Time</th>{series.map((s) => <th key={s.key} className="num">{s.label}</th>)}</tr></thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.t}><td>{fmtTime(p.t, bucket)}</td>{series.map((s) => <td key={s.key} className="num">{s.get(p) == null ? '–' : format(s.get(p))}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
