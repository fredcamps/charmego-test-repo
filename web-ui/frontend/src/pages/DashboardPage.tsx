import { useEffect, useRef, useState } from "react";
import { errorText, rpc } from "../api/rpc";
import {
  ChangeKind,
  DefinitionService,
  ServingStatus,
  type HealthResponse,
  type StatsResponse,
} from "../gen/charmego/v1/charmego_pb";
import { P99_CAP_MS, pushSample, sampleFromStats, type Sample } from "../lib/metrics";
import { useHealth, useLiveEvents, useLiveScope } from "../live/live";
import { useSession } from "../session/session";
import { Sparkline } from "./Sparkline";

const FEED_MAX = 100;
const TOP_METHODS = 10;

type FeedRow = { key: number; time: number; store: string; kind: string; id: string };

function duration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (h > 0 || m > 0) parts.push(`${m}m`);
  parts.push(`${s % 60}s`);
  return parts.join(" ");
}

function bytes(v: number): string {
  if (v >= 1 << 30) return `${(v / (1 << 30)).toFixed(1)} GiB`;
  if (v >= 1 << 20) return `${(v / (1 << 20)).toFixed(1)} MiB`;
  if (v >= 1 << 10) return `${(v / (1 << 10)).toFixed(1)} KiB`;
  return `${v} B`;
}

const ms = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1)} ms` : `> ${P99_CAP_MS} ms`);
/** "/charmego.v1.QueryService/Get" -> "QueryService/Get" */
const shortMethod = (full: string) => {
  const [svc = "", name = ""] = full.replace(/^\//, "").split("/");
  return name ? `${svc.slice(svc.lastIndexOf(".") + 1)}/${name}` : full;
};

function HealthPanel({ health }: { health: HealthResponse | null }) {
  if (!health) return <p>No health data yet</p>;
  const serving = health.status === ServingStatus.SERVING;
  return (
    <p>
      <span className={`badge ${serving ? "ok" : "down"}`}>{serving ? "Status: serving" : "Status: not serving"}</span>{" "}
      <span>{health.version}</span> <span>{duration(Number(health.uptimeSeconds))}</span>
    </p>
  );
}

function SuperuserPanels({ stats, series }: { stats: StatsResponse | null; series: Sample[] }) {
  if (!stats) return <p>Waiting for statistics...</p>;
  const top = stats.methods
    .filter((m) => m.callsLastMinute > 0n)
    .sort((a, b) => Number(b.callsLastMinute - a.callsLastMinute))
    .slice(0, TOP_METHODS);
  return (
    <>
      <section aria-label="Trends" className="sparklines">
        <Sparkline label="Calls/s" values={series.map((s) => s.callsPerSec)} format={(v) => v.toFixed(2)} />
        <Sparkline label="Error rate" values={series.map((s) => s.errorRate)} format={(v) => `${(v * 100).toFixed(1)}%`} />
        <Sparkline label="p99 latency" values={series.map((s) => s.p99Ms)} format={ms} />
        <Sparkline label="Heap" values={series.map((s) => s.heapBytes)} format={bytes} />
        <Sparkline label="Goroutines" values={series.map((s) => s.goroutines)} format={(v) => String(v)} />
      </section>
      <p>{`Connections: ${stats.openConnections} / ${stats.maxConnections}`}</p>
      <p>{`Watch streams: ${stats.watchStreams}`}</p>
      <h2>Databases</h2>
      <table aria-label="Databases">
        <thead>
          <tr>
            <th>Database</th>
            <th>Stores</th>
            <th>Records</th>
          </tr>
        </thead>
        <tbody>
          {stats.databases.map((d) => (
            <tr key={d.name}>
              <td>{d.name}</td>
              <td>{d.stores}</td>
              <td>{String(d.records)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>Top methods (last minute)</h2>
      <table aria-label="Top methods">
        <thead>
          <tr>
            <th>Method</th>
            <th>Calls</th>
            <th>Errors</th>
            <th>Mean</th>
            <th>p99</th>
          </tr>
        </thead>
        <tbody>
          {top.map((m) => (
            <tr key={m.method}>
              <td>{shortMethod(m.method)}</td>
              <td>{String(m.callsLastMinute)}</td>
              <td>{String(m.errors)}</td>
              <td>{ms(m.meanMsLastMinute)}</td>
              <td>{ms(m.p99MsLastMinute)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

export function DashboardPage() {
  const { session } = useSession();
  const superuser = session?.superuser ?? false;
  const [database, setDatabase] = useState("");
  const [databases, setDatabases] = useState<string[]>([]);
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [series, setSeries] = useState<Sample[]>([]);
  const [feed, setFeed] = useState<FeedRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const prev = useRef<StatsResponse | null>(null);
  const seq = useRef(0);
  const health = useHealth();

  useLiveScope({ database: database || undefined, stats: superuser });

  useEffect(() => {
    if (!superuser) return;
    let live = true;
    rpc(DefinitionService.method.listDatabases, {}).then(
      (r) => live && setDatabases(r.names),
      (err) => live && setError(errorText(err)),
    );
    return () => {
      live = false;
    };
  }, [superuser]);

  useEffect(() => {
    setFeed([]);
  }, [database]);

  useLiveEvents((batch) => {
    let newest: StatsResponse | null = null;
    const rows: FeedRow[] = [];
    for (const ev of batch) {
      if (ev.type === "stats" && superuser) {
        const sample = sampleFromStats(ev.stats, prev.current, Date.now());
        prev.current = ev.stats;
        setSeries((s) => pushSample(s, sample));
        newest = ev.stats;
      } else if (ev.type === "change") {
        rows.push({ key: seq.current++, time: Number(ev.change.timeUnixMs), store: ev.change.store, kind: ChangeKind[ev.change.kind] ?? "?", id: ev.change.id || ev.change.record?.id || "" });
      } else if (ev.type === "ready") {
        setError(null);
      } else if (ev.type === "error") {
        setError(`${ev.code}: ${ev.message}`);
      }
    }
    if (newest) setStats(newest);
    if (rows.length) setFeed((f) => [...rows.reverse(), ...f].slice(0, FEED_MAX));
  });

  return (
    <div className="dashboard">
      <h1>Dashboard</h1>
      <HealthPanel health={health} />
      {error && (
        <p className="error">
          {error}
        </p>
      )}
      {superuser && (
        <>
          <SuperuserPanels stats={stats} series={series} />
          <h2>Change feed</h2>
          <label>
            Change feed database
            <select value={database} onChange={(e) => setDatabase(e.target.value)}>
              <option value="">Select a database</option>
              {databases.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          {database && (
            <table aria-label="Change feed">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Store</th>
                  <th>Kind</th>
                  <th>ID</th>
                </tr>
              </thead>
              <tbody>
                {feed.map((r) => (
                  <tr key={r.key}>
                    <td>{r.time ? new Date(r.time).toLocaleTimeString() : ""}</td>
                    <td>{r.store}</td>
                    <td>{r.kind}</td>
                    <td>{r.id}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </div>
  );
}
