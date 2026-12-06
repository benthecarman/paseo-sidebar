export const MAX_SVG_ICON_BYTES = 24 * 1024;
export const MAX_RASTER_DATA_URI_LENGTH = 40_000;

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const FORBIDDEN_SVG_ELEMENT_RE =
  /<\s*(?:script|foreignobject|style|iframe|object|embed|image|handler|set|animate)(?:[\s/>]|$)/i;
const FORBIDDEN_SVG_DECLARATION_RE = /<!(?:doctype|entity)\b/i;
const EVENT_HANDLER_ATTR_RE = /[\s/]on[a-z0-9_-]*\s*=/i;
const DANGEROUS_SCHEME_RE = /(?:javascript|vbscript|data)\s*:/i;
const HREF_ATTR_RE = /[\s/](?:[a-z0-9_-]+:)?href\s*=\s*(?:(["'])([\s\S]*?)\1|([^\s>]+))/gi;
const CSS_URL_RE = /url\s*\(\s*(?:(["'])([\s\S]*?)\1|([^)]+))\s*\)/gi;
const UNSAFE_STYLE_ATTR_RE = /[\s/]style\s*=\s*(?:(["'])[^"']*(?:\\|expression\s*\(|@import)[^"']*\1|[^\s>]*(?:\\|expression\s*\(|@import)[^\s>]*)/i;
const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Strictly validate an external HTTPS URL (no userinfo, no control chars, valid hostname).
 */
export function isSafeHttpsUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.length > 0 &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/**
 * Strip optional leading XML declaration / comments and validate that an SVG string is
 * self-contained, bounded, and free of scripts, event handlers, or external references.
 * Returns normalized `<svg ...>...</svg>` markup, or `null` if unsafe or invalid.
 */
export function normalizeAndValidateSvg(
  raw: string,
  maxBytes: number = MAX_SVG_ICON_BYTES,
): string | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  if (FORBIDDEN_SVG_DECLARATION_RE.test(raw)) return null;

  // Strip optional UTF-8 BOM, leading <?xml ...?> processing instructions, and leading comments
  // so Paseo's inline SVG renderer (which expects a leading `<svg`) accepts clean repo icons.
  let cleaned = raw.replace(/^\uFEFF/, "").trim();
  while (true) {
    if (cleaned.startsWith("<?")) {
      const end = cleaned.indexOf("?>");
      if (end === -1) return null;
      cleaned = cleaned.slice(end + 2).trimStart();
      continue;
    }
    if (cleaned.startsWith("<!--")) {
      const end = cleaned.indexOf("-->");
      if (end === -1) return null;
      cleaned = cleaned.slice(end + 3).trimStart();
      continue;
    }
    break;
  }
  cleaned = cleaned.trim();

  if (!cleaned || utf8ByteLength(cleaned) > maxBytes) return null;
  if (!/^<svg(?:\s|>)/i.test(cleaned) || !/<\/svg>\s*$/i.test(cleaned)) return null;
  if (FORBIDDEN_SVG_DECLARATION_RE.test(cleaned)) return null;
  if (FORBIDDEN_SVG_ELEMENT_RE.test(cleaned)) return null;
  if (EVENT_HANDLER_ATTR_RE.test(cleaned)) return null;
  if (DANGEROUS_SCHEME_RE.test(cleaned)) return null;
  if (UNSAFE_STYLE_ATTR_RE.test(cleaned)) return null;

  HREF_ATTR_RE.lastIndex = 0;
  for (const match of cleaned.matchAll(HREF_ATTR_RE)) {
    const href = (match[2] ?? match[3] ?? "").trim();
    if (!href.startsWith("#")) return null;
  }

  CSS_URL_RE.lastIndex = 0;
  for (const match of cleaned.matchAll(CSS_URL_RE)) {
    const ref = (match[2] ?? match[3] ?? "").trim();
    if (!ref.startsWith("#")) return null;
  }

  return cleaned;
}

export function isSafeSvgMarkup(svg: string, maxBytes: number = MAX_SVG_ICON_BYTES): boolean {
  return normalizeAndValidateSvg(svg, maxBytes) !== null;
}

export function isSafeRasterDataUri(
  dataUri: string,
  maxLength: number = MAX_RASTER_DATA_URI_LENGTH,
): boolean {
  if (!dataUri || dataUri.length > maxLength) return false;
  return RASTER_DATA_URI_RE.test(dataUri);
}
