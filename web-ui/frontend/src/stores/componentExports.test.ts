import { expect, test } from "vitest";

const modules = import.meta.glob(["./*.tsx", "!./*.test.tsx"], { eager: true }) as Record<string, Record<string, unknown>>;

test("component files export only components", () => {
  const bad: string[] = [];
  for (const [file, mod] of Object.entries(modules))
    for (const [name, value] of Object.entries(mod))
      if (typeof value !== "function" || !/^[A-Z]/.test(name)) bad.push(`${file}: ${name}`);
  expect(bad).toEqual([]);
});
