const int = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export const fmtInt = (n) => (n == null ? '–' : int.format(n));
export const fmtCompact = (n) => (n == null ? '–' : compact.format(n));
export const fmtPct = (r) => (r == null ? '–' : `${(r * 100).toFixed(r < 0.1 ? 2 : 1)}%`);
export const fmtMs = (ms) => (ms == null ? '–' : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);
export function fmtUsd(v) {
  if (v == null) return '–';
  if (v === 0) return '$0';
  if (v < 0.01) return `$${v.toFixed(6)}`;
  return `$${v.toFixed(2)}`;
}
export function fmtTime(t, bucket) {
  const d = new Date(t);
  const opts = bucket === 'day' ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  return d.toLocaleString('en-US', opts);
}
