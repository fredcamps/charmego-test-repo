// Go brand palette and the WCAG contrast check behind the CSS colour choices.
export const PALETTE = {
  accent: "#00ADD8",
  accentDark: "#007D9C",
  accentLight: "#5DC9E2",
  ok: "#00A29C",
  down: "#CE3262",
  warn: "#FDDD00",
  text: "#202224",
  white: "#FFFFFF",
} as const;

function channel(v: number): number {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`expected #rrggbb, got ${hex}`);
  const n = parseInt(m[1], 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

/** WCAG contrast ratio between two #rrggbb colours (1 to 21). */
export function contrastRatio(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** Every text-on-colour pair styles.css uses; each must reach 4.5:1. */
export const TEXT_PAIRS: { fg: keyof typeof PALETTE; bg: keyof typeof PALETTE; use: string }[] = [
  { fg: "white", bg: "accentDark", use: ".topbar header text" },
  { fg: "white", bg: "accentDark", use: "pressed graph mode and Pick target buttons" },
  { fg: "text", bg: "accent", use: "primary buttons" },
  { fg: "text", bg: "ok", use: ".badge.ok" },
  { fg: "white", bg: "down", use: ".badge.down and .banner" },
  { fg: "white", bg: "text", use: ".badge (unknown)" },
  { fg: "text", bg: "warn", use: ".notice" },
  { fg: "accentDark", bg: "white", use: "links, headings and current tab on panels" },
  { fg: "down", bg: "white", use: ".error text" },
];
