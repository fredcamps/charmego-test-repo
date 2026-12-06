const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** Parses "1, 2, 3", "[1,2,3]" or whitespace-separated numbers into a vector of the given dimension. */
export function parseVector(text: string, dimension: number): { vector?: number[]; error?: string } {
  let t = text.trim();
  if (t.startsWith("[") && t.endsWith("]")) t = t.slice(1, -1).trim();
  if (t === "") return { error: "empty vector" };
  const tokens = t.includes(",") ? t.split(",").map((s) => s.trim()) : t.split(/\s+/);
  const hole = tokens.indexOf("");
  if (hole >= 0) return { error: `empty value at position ${hole + 1}` };
  const vector: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!NUMBER.test(tokens[i])) return { error: `not a number: "${tokens[i]}" at position ${i + 1}` };
    vector.push(Number(tokens[i]));
  }
  if (vector.length !== dimension) return { error: `expected ${dimension} values, got ${vector.length}` };
  if (!vector.every(Number.isFinite)) return { error: "values must be finite" };
  return { vector };
}
