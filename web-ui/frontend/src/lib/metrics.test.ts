import { create } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import { MethodStatsSchema, RuntimeStatsSchema, StatsResponseSchema, type StatsResponse } from "../gen/charmego/v1/charmego_pb";
import { pushSample, sampleFromStats, type Sample } from "./metrics";

type M = { method: string; calls: number; errors: number; last: number; p99: number };
function stats(methods: M[], heap = 1000, goroutines = 7): StatsResponse {
  return create(StatsResponseSchema, {
    methods: methods.map((m) =>
      create(MethodStatsSchema, { method: m.method, calls: BigInt(m.calls), errors: BigInt(m.errors), callsLastMinute: BigInt(m.last), p99MsLastMinute: m.p99 }),
    ),
    runtime: create(RuntimeStatsSchema, { heapInUseBytes: BigInt(heap), goroutines }),
  });
}

test("callsPerSec sums callsLastMinute / 60 and runtime values are copied", () => {
  const s = sampleFromStats(stats([{ method: "a", calls: 100, errors: 0, last: 60, p99: 5 }, { method: "b", calls: 50, errors: 0, last: 120, p99: 9 }], 4096, 12), null, 42);
  expect(s).toMatchObject({ t: 42, callsPerSec: 3, errorRate: 0, p99Ms: 9, heapBytes: 4096, goroutines: 12 });
});

test("errorRate is the errors delta over the calls delta, 0 without prev", () => {
  const prev = stats([{ method: "a", calls: 100, errors: 10, last: 5, p99: 1 }]);
  const cur = stats([{ method: "a", calls: 140, errors: 20, last: 5, p99: 1 }]);
  expect(sampleFromStats(cur, prev, 1).errorRate).toBeCloseTo(10 / 40);
  expect(sampleFromStats(cur, null, 1).errorRate).toBe(0);
});

test("no calls between samples gives errorRate 0, not NaN", () => {
  const a = stats([{ method: "a", calls: 100, errors: 10, last: 0, p99: 0 }]);
  const s = sampleFromStats(a, a, 1);
  expect(s.errorRate).toBe(0);
  expect(s.callsPerSec).toBe(0);
  expect(s.p99Ms).toBe(0);
});

test("a counter reset (negative delta) gives errorRate 0", () => {
  const prev = stats([{ method: "a", calls: 100, errors: 10, last: 1, p99: 1 }]);
  const cur = stats([{ method: "a", calls: 5, errors: 0, last: 1, p99: 1 }]);
  expect(sampleFromStats(cur, prev, 1).errorRate).toBe(0);
});

test("p99 is the max over methods with calls in the last minute and may be Infinity", () => {
  const s = sampleFromStats(
    stats([{ method: "a", calls: 1, errors: 0, last: 1, p99: 12 }, { method: "idle", calls: 1, errors: 0, last: 0, p99: 999 }, { method: "c", calls: 1, errors: 0, last: 2, p99: Infinity }]),
    null,
    1,
  );
  expect(s.p99Ms).toBe(Infinity);
});

test("pushSample appends and caps at 300 dropping the oldest", () => {
  let series: Sample[] = [];
  for (let i = 0; i < 305; i++) series = pushSample(series, { t: i, callsPerSec: 0, errorRate: 0, p99Ms: 0, heapBytes: 0, goroutines: 0 });
  expect(series).toHaveLength(300);
  expect(series[0].t).toBe(5);
  expect(series[299].t).toBe(304);
  expect(pushSample([], { t: 1, callsPerSec: 0, errorRate: 0, p99Ms: 0, heapBytes: 0, goroutines: 0 }, 2)).toHaveLength(1);
});
