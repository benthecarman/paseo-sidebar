import type { PluginTheme } from "@getpaseo/plugin";

/**
 * Matches Paseo's internal `statusDotRunning` blue tokens (`packages/app/src/styles/theme.ts`),
 * which aren't exposed on `PluginTheme["colors"]`.
 */
export const RUNNING_STATUS_COLOR_DARK = "#5caaf6";
export const RUNNING_STATUS_COLOR_LIGHT = "#268ae0";

function parseRgbChannels(color: string): readonly [number, number, number] | null {
  const trimmed = color.trim();

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b];
      }
      return null;
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return [r, g, b];
      }
      return null;
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b];
    }
  }

  return null;
}

/**
 * Returns true when a theme's primary surface color is dark.
 * Falls back to true (dark) if the color string cannot be parsed.
 */
export function isDarkSurface(surfaceColor: string): boolean {
  const rgb = parseRgbChannels(surfaceColor);
  if (!rgb) return true;
  const [r, g, b] = rgb;
  const perceivedBrightness = 0.299 * r + 0.587 * g + 0.114 * b;
  return perceivedBrightness < 128;
}

/**
 * Returns Paseo's theme-appropriate running blue (`#5caaf6` dark / `#268ae0` light)
 * so "Working" stays consistently blue regardless of the active Paseo theme accent.
 */
export function runningStatusColor(colors: Pick<PluginTheme["colors"], "surface0">): string {
  return isDarkSurface(colors.surface0) ? RUNNING_STATUS_COLOR_DARK : RUNNING_STATUS_COLOR_LIGHT;
}
