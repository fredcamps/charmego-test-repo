import type { StatsResponse } from "../gen/charmego/v1/charmego_pb";

export type Sample = { t: number; callsPerSec: number; errorRate: number; p99Ms: number; heapBytes: number; goroutines: number };

/** Upper bound of the histogram's top bucket; a p99 above it arrives as Infinity. */
export const P99_CAP_MS = 5000;

const sum = (stats: StatsResponse, f: (m: StatsResponse["methods"][number]) => bigint): number =>
  stats.methods.reduce((acc, m) => acc + Number(f(m)), 0);

/** One chart point from a stats event; `prev` is the previous stats event (for the error-rate delta). */
export function sampleFromStats(stats: StatsResponse, prev: StatsResponse | null, t: number): Sample {
  const callsPerSec = sum(stats, (m) => m.callsLastMinute) / 60;
  let errorRate = 0;
  if (prev) {
    const calls = sum(stats, (m) => m.calls) - sum(prev, (m) => m.calls);
    const errors = sum(stats, (m) => m.errors) - sum(prev, (m) => m.errors);
    if (calls > 0 && errors >= 0) errorRate = errors / calls;
  }
  let p99Ms = 0;
  for (const m of stats.methods) {
    if (m.callsLastMinute > 0n && !Number.isNaN(m.p99MsLastMinute)) p99Ms = Math.max(p99Ms, m.p99MsLastMinute);
  }
  return {
    t,
    callsPerSec,
    errorRate,
    p99Ms,
    heapBytes: Number(stats.runtime?.heapInUseBytes ?? 0n),
    goroutines: stats.runtime?.goroutines ?? 0,
  };
}

/** Appends s, dropping the oldest samples beyond max. */
export function pushSample(series: Sample[], s: Sample, max = 300): Sample[] {
  const next = [...series, s];
  return next.length > max ? next.slice(next.length - max) : next;
}
