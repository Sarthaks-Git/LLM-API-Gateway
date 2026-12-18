// A breakdown table with an inline bar for the sorted measure (single hue:
// the bars show magnitude, not identity, so one color is right).
export function Breakdown({ title, rows, label, columns, barKey }) {
  const max = Math.max(0, ...rows.map((r) => r[barKey] ?? 0));
  return (
    <section className="card">
      <h3>{title}</h3>
      {rows.length === 0 ? (
        <p className="muted">No data in this range.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{label.header}</th>
                {columns.map((c) => <th key={c.header} className="num">{c.header}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={label.get(r) ?? i}>
                  <td>
                    <div className="bar-cell">
                      <span>{label.get(r) ?? '—'}</span>
                      <span className="bar" style={{ width: `${max ? ((r[barKey] ?? 0) / max) * 100 : 0}%` }} aria-hidden="true" />
                    </div>
                  </td>
                  {columns.map((c) => <td key={c.header} className="num">{c.format(c.get(r))}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
