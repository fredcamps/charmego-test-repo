import { expect, test } from "vitest";
import { parseVector } from "./vector";

test("accepts comma, bracket and whitespace forms", () => {
  expect(parseVector("1, 2, 3", 3)).toEqual({ vector: [1, 2, 3] });
  expect(parseVector("[1,2,3]", 3)).toEqual({ vector: [1, 2, 3] });
  expect(parseVector("  [ 1   2\n3 ]  ", 3)).toEqual({ vector: [1, 2, 3] });
  expect(parseVector("-1.5e1, .5", 2)).toEqual({ vector: [-15, 0.5] });
});

test("empty vector", () => {
  expect(parseVector("", 3)).toEqual({ error: "empty vector" });
  expect(parseVector(" [ ] ", 3)).toEqual({ error: "empty vector" });
});

test("not a number names the value and its 1-based position", () => {
  expect(parseVector("1, x, 3", 3)).toEqual({ error: 'not a number: "x" at position 2' });
  expect(parseVector("1, 2, x, 4", 4)).toEqual({ error: 'not a number: "x" at position 3' });
  expect(parseVector("NaN", 1)).toEqual({ error: 'not a number: "NaN" at position 1' });
  expect(parseVector("Infinity", 1)).toEqual({ error: 'not a number: "Infinity" at position 1' });
  expect(parseVector("0x10", 1)).toEqual({ error: 'not a number: "0x10" at position 1' });
});

test("wrong count", () => {
  expect(parseVector("1, 2", 3)).toEqual({ error: "expected 3 values, got 2" });
});

test("values must be finite", () => {
  expect(parseVector("1, 1e999", 2)).toEqual({ error: "values must be finite" });
});

test("an empty slot between commas is rejected with its 1-based position", () => {
  expect(parseVector("1,,2,3", 3)).toEqual({ error: "empty value at position 2" });
  expect(parseVector("1, 2,, x", 4)).toEqual({ error: "empty value at position 3" });
  expect(parseVector("1,2,", 3)).toEqual({ error: "empty value at position 3" });
  expect(parseVector("[,1]", 2)).toEqual({ error: "empty value at position 1" });
  expect(parseVector("1 2 3", 3)).toEqual({ vector: [1, 2, 3] });
});
