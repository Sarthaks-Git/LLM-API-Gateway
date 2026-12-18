import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, getToken, setToken, clearToken } from './api.js';
import { LineChart } from './components/LineChart.jsx';
import { Breakdown } from './components/Breakdown.jsx';
import { fmtCompact, fmtInt, fmtMs, fmtPct, fmtUsd } from './format.js';

const HOUR = 3_600_000;
const RANGES = {
  '1h': { label: 'Last hour', ms: HOUR, bucket: 'minute' },
  '24h': { label: 'Last 24 hours', ms: 24 * HOUR, bucket: 'hour' },
  '7d': { label: 'Last 7 days', ms: 7 * 24 * HOUR, bucket: 'hour' },
  '30d': { label: 'Last 30 days', ms: 30 * 24 * HOUR, bucket: 'day' },
};

// Categorical slots 1 and 2 (validated as an adjacent pair, light and dark).
const S1 = 'var(--series-1)';
const S2 = 'var(--series-2)';

function Login({ onDone, error }) {
  const [value, setValue] = useState('');
  return (
    <main className="login">
      <form className="card" onSubmit={(e) => { e.preventDefault(); setToken(value.trim()); onDone(); }}>
        <h1>LLM Gateway</h1>
        <label htmlFor="token">Admin token</label>
        <input id="token" type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} required minLength={32} />
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit">Open dashboard</button>
        <p className="muted small">Kept in this tab only (sessionStorage).</p>
      </form>
    </main>
  );
}

function Tile({ label, value, sub }) {
  return (
    <div className="card tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

const STATE = {
  closed: { icon: '●', label: 'Healthy', cls: 'good' },
  half_open: { icon: '◐', label: 'Testing', cls: 'warning' },
  open: { icon: '✕', label: 'Circuit open', cls: 'critical' },
};

function Health({ rows }) {
  return (
    <section className="card">
      <h3>Providers</h3>
      <ul className="health">
        {rows.map((r) => {
          const s = STATE[r.state] ?? STATE.closed;
          return (
            <li key={r.provider}>
              <span className="provider">{r.provider}</span>
              <span className={`status ${s.cls}`}><span className="status-icon" aria-hidden="true">{s.icon}</span>{s.label}</span>
              {r.retryInMs != null && <span className="muted small">retry in {Math.ceil(r.retryInMs / 1000)} s</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function App() {
  const [authed, setAuthed] = useState(Boolean(getToken()));
  const [authError, setAuthError] = useState(null);
  const [range, setRange] = useState('24h');
  const [projectId, setProjectId] = useState('');
  const [projects, setProjects] = useState([]);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    const r = RANGES[range];
    const to = new Date();
    const params = { from: new Date(to - r.ms).toISOString(), to: to.toISOString(), bucket: r.bucket, projectId };
    setLoading(true);
    try {
      const [overview, series, health, projectList] = await Promise.all([
        api('/dashboard/overview', params),
        api('/dashboard/timeseries', params),
        api('/providers/health'),
        api('/projects', { limit: 100 }),
      ]);
      setData({ overview, series, health: health.data });
      setProjects(projectList.data);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        clearToken();
        setAuthError('That token was rejected.');
        setAuthed(false);
      } else {
        setError(e.message);
      }
    } finally {
      setLoading(false);
    }
  }, [range, projectId]);

  useEffect(() => {
    if (!authed) return undefined;
    load();
    const t = setInterval(load, 30_000); // auto-refresh
    return () => clearInterval(t);
  }, [authed, load]);

  if (!authed) return <Login error={authError} onDone={() => { setAuthError(null); setAuthed(true); }} />;

  const o = data?.overview;
  const points = data?.series.points ?? [];
  const bucket = data?.series.bucket;

  return (
    <div className="viz-root">
      <header className="top">
        <h1>LLM Gateway</h1>
        <div className="filters" role="group" aria-label="Filters">
          <select aria-label="Time range" value={range} onChange={(e) => setRange(e.target.value)}>
            {Object.entries(RANGES).map(([k, r]) => <option key={k} value={k}>{r.label}</option>)}
          </select>
          <select aria-label="Project" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button type="button" onClick={load} disabled={loading}>{loading ? 'Loading…' : 'Refresh'}</button>
          <button type="button" className="secondary" onClick={() => { clearToken(); setAuthed(false); }}>Sign out</button>
        </div>
      </header>

      {error && <p className="error" role="alert">Could not load data: {error}</p>}

      {o && (
        <main>
          <section className="tiles">
            <Tile label="Requests" value={fmtCompact(o.totals.requests)} sub={`${fmtInt(o.totals.totalTokens)} tokens`} />
            <Tile label="Error rate" value={fmtPct(o.totals.errorRate)} sub={`${fmtInt(o.totals.errors)} errors`} />
            <Tile label="Cost" value={fmtUsd(o.totals.costUsd)} />
            <Tile label="Latency p95" value={fmtMs(o.totals.latencyMs.p95)} sub={`p50 ${fmtMs(o.totals.latencyMs.p50)} · p99 ${fmtMs(o.totals.latencyMs.p99)}`} />
            <Tile label="Served by fallback" value={fmtInt(o.totals.fallbacks)} sub="failover requests" />
          </section>

          <section className="charts">
            <LineChart title="Requests and errors" points={points} bucket={bucket} format={fmtCompact}
              series={[
                { key: 'requests', label: 'Requests', color: S1, get: (p) => p.requests },
                { key: 'errors', label: 'Errors', color: S2, get: (p) => p.errors },
              ]} />
            <LineChart title="Latency (successful requests)" points={points} bucket={bucket} format={fmtMs}
              series={[
                { key: 'p50', label: 'p50', color: S1, get: (p) => p.latencyMs.p50 },
                { key: 'p95', label: 'p95', color: S2, get: (p) => p.latencyMs.p95 },
              ]} />
            <LineChart title="Cost (USD)" points={points} bucket={bucket} format={fmtUsd}
              series={[{ key: 'cost', label: 'Cost', color: S1, get: (p) => p.costUsd }]} />
          </section>

          <section className="grid2">
            <Health rows={data.health} />
            <Breakdown title="Errors by code" rows={o.errorsByCode} barKey="count"
              label={{ header: 'Code', get: (r) => r.code }}
              columns={[{ header: 'Count', get: (r) => r.count, format: fmtInt }]} />
            <Breakdown title="By provider" rows={o.byProvider} barKey="requests"
              label={{ header: 'Provider', get: (r) => r.provider ?? 'none (rejected before routing)' }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Errors', get: (r) => r.errorRate, format: fmtPct },
                { header: 'p95', get: (r) => r.latencyMs.p95, format: fmtMs },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
            <Breakdown title="By model" rows={o.byModel} barKey="costUsd"
              label={{ header: 'Model', get: (r) => r.model }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Tokens', get: (r) => r.totalTokens, format: fmtCompact },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
            <Breakdown title="Top projects by cost" rows={o.byProject} barKey="costUsd"
              label={{ header: 'Project', get: (r) => r.name ?? r.projectId }}
              columns={[
                { header: 'Requests', get: (r) => r.requests, format: fmtInt },
                { header: 'Errors', get: (r) => r.errorRate, format: fmtPct },
                { header: 'Cost', get: (r) => r.costUsd, format: fmtUsd },
              ]} />
          </section>
        </main>
      )}
    </div>
  );
}
