import { expect, test } from "vitest";
import { contrastRatio, PALETTE, TEXT_PAIRS } from "./contrast";

test("contrastRatio matches known WCAG ratios", () => {
  expect(contrastRatio("#ffffff", "#00ADD8")).toBeCloseTo(2.64, 1);
  expect(Math.abs(contrastRatio("#ffffff", "#00ADD8") - 2.64)).toBeLessThanOrEqual(0.02);
  expect(Math.abs(contrastRatio("#ffffff", "#007D9C") - 4.76)).toBeLessThanOrEqual(0.02);
  expect(Math.abs(contrastRatio("#202224", "#00ADD8") - 6.06)).toBeLessThanOrEqual(0.02);
  expect(Math.abs(contrastRatio("#202224", "#FDDD00") - 11.8)).toBeLessThanOrEqual(0.1);
  expect(Math.abs(contrastRatio("#ffffff", "#CE3262") - 4.93)).toBeLessThanOrEqual(0.02);
});

test("every TEXT_PAIR is at least 4.5:1", () => {
  expect(TEXT_PAIRS.length).toBeGreaterThan(0);
  for (const p of TEXT_PAIRS) {
    expect(contrastRatio(PALETTE[p.fg], PALETTE[p.bg]), p.use).toBeGreaterThanOrEqual(4.5);
  }
});

test("TEXT_PAIRS never puts white on accent or ok", () => {
  for (const p of TEXT_PAIRS) {
    if (p.fg === "white") expect(["accent", "ok"]).not.toContain(p.bg);
  }
});
