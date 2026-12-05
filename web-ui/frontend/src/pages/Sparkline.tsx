const W = 160;
const H = 36;

/** A plain SVG polyline. Non-finite values are drawn at the largest finite value (or flat); the last value is printed with format(). */
export function Sparkline({ values, label, format }: { values: number[]; label: string; format: (v: number) => string }) {
  const finite = values.filter(Number.isFinite);
  const max = finite.length ? Math.max(...finite) : 0;
  const drawn = values.map((v) => (Number.isNaN(v) ? 0 : Number.isFinite(v) ? v : max));
  const top = Math.max(max, 0) || 1;
  const points = drawn
    .map((v, i) => {
      const x = drawn.length > 1 ? (i / (drawn.length - 1)) * W : 0;
      const y = H - 2 - (Math.max(v, 0) / top) * (H - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const last = values.length ? values[values.length - 1] : null;
  return (
    <div className="sparkline">
      <span className="sparkline-label">{label}</span>
      <svg role="img" aria-label={label} width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
        {drawn.length > 1 && <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.5" />}
      </svg>
      <span className="sparkline-value">{last === null ? "-" : format(last)}</span>
    </div>
  );
}
