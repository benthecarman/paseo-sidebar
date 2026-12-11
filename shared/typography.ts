import type { PluginFontSizes, PluginTheme } from "@getpaseo/plugin";

const DEFAULT_BASE_FONT_SIZE = 14;
const DEFAULT_SM_FONT_SIZE = 12;

export interface SidebarTypography {
  readonly titleSize: number;
  readonly titleLineHeight: number;
  readonly slimTitleSize: number;
  readonly slimTitleLineHeight: number;
  readonly metaSize: number;
  readonly metaLineHeight: number;
  readonly captionSize: number;
  readonly captionLineHeight: number;
  readonly bodySize: number;
  readonly bodyLineHeight: number;
  readonly inputSize: number;
  readonly rowIconSize: number;
  readonly slimIconSize: number;
}

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readPositiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Derives scaled sidebar and modal typography from Paseo's `theme.fontSize`
 * (`Settings > Appearance > Interface`), preserving the plugin's exact default
 * sizing when Paseo is at its default scale (`base = 14`, `sm = 12`) or on older apps.
 */
export function resolveSidebarTypography(fontSize?: PluginFontSizes): SidebarTypography {
  const base = readPositiveNumber(fontSize?.base, DEFAULT_BASE_FONT_SIZE);
  const sm = readPositiveNumber(fontSize?.sm, DEFAULT_SM_FONT_SIZE);
  const scale = base / DEFAULT_BASE_FONT_SIZE;

  const titleSize = Math.max(10, roundHalf(base - 0.5));
  const titleLineHeight = Math.round(titleSize * 1.48);
  const slimTitleSize = Math.max(10, roundHalf(base - 1));
  const slimTitleLineHeight = Math.round(slimTitleSize * 1.46);
  const metaSize = Math.max(9.5, roundHalf(sm - 0.5));
  const metaLineHeight = Math.round(metaSize * 1.4);
  const captionSize = Math.max(9, roundHalf(sm - 1));
  const captionLineHeight = Math.round(captionSize * 1.38);
  const bodySize = Math.max(10, roundHalf(sm));
  const bodyLineHeight = Math.round(bodySize * 1.35);
  const inputSize = Math.max(11, roundHalf(base - 1));

  return {
    titleSize,
    titleLineHeight,
    slimTitleSize,
    slimTitleLineHeight,
    metaSize,
    metaLineHeight,
    captionSize,
    captionLineHeight,
    bodySize,
    bodyLineHeight,
    inputSize,
    rowIconSize: clamp(Math.round(18 * scale), 16, 24),
    slimIconSize: clamp(Math.round(16 * scale), 14, 22),
  };
}

export function sameThemeFontSizes(
  a: PluginTheme["fontSize"],
  b: PluginTheme["fontSize"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sm === b.sm &&
    a.base === b.base &&
    a.lg === b.lg &&
    a.xl === b.xl &&
    a["2xl"] === b["2xl"] &&
    a["3xl"] === b["3xl"] &&
    a["4xl"] === b["4xl"] &&
    a.content === b.content &&
    a.code === b.code
  );
}
