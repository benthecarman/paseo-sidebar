import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, join, sep } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProjectIconPayload } from "../shared/metadata";
import { MAX_SVG_ICON_BYTES, normalizeAndValidateSvg } from "../shared/safe-content";

const MAX_AUTO_ICON_BYTES = 64 * 1024;
const MAX_CUSTOM_ICON_BYTES = 512 * 1024;
const RESIZE_THRESHOLD_BYTES = 6 * 1024;
const MAX_METADATA_ICON_BYTES = MAX_SVG_ICON_BYTES;
const DEFAULT_AUTO_ICON_CACHE_TTL_MS = 60_000;

const ICON_PATTERNS = [
  "favicon.svg",
  "favicon.png",
  "favicon-*.svg",
  "favicon-*.png",
  "favico.svg",
  "favico.png",
  "icon.svg",
  "icon.png",
  "app-icon.svg",
  "app-icon.png",
  "apple-touch-icon.png",
  "apple-touch-icon-*.png",
  "icon-*.png",
  "android-chrome-*.png",
  "logo.svg",
  "logo.png",
] as const;

const PRIORITY_DIRS = ["public", "static", "priv/static", "assets", "images", "img"] as const;
const MONOREPO_DIRS = ["packages", "apps"] as const;

export interface ProjectIconTarget {
  readonly projectId: string;
  readonly rootPath: string;
  readonly customIconRevision: string | null;
}

export function getPaseoHome(): string {
  const envHome =
    typeof process !== "undefined" && process.env ? process.env.PASEO_HOME?.trim() : undefined;
  return envHome || join(homedir(), ".paseo");
}

export function customIconHash(projectId: string): string {
  return createHash("sha256").update(projectId).digest("hex");
}

export function customIconCachePath(paseoHome: string, projectId: string): string {
  return join(paseoHome, "projects", "icons", `${customIconHash(projectId)}.bin`);
}

function shortRev(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

type RasterImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
type DetectedImageMime = RasterImageMime | "image/svg+xml";

const RASTER_CODER_BY_MIME: Record<RasterImageMime, { readonly ext: string; readonly coder: string }> = {
  "image/png": { ext: "png", coder: "png" },
  "image/jpeg": { ext: "jpg", coder: "jpeg" },
  "image/gif": { ext: "gif", coder: "gif" },
  "image/webp": { ext: "webp", coder: "webp" },
};

function detectImageMime(buf: Buffer): DetectedImageMime | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  const head6 = buf.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  const headText = buf.subarray(0, 512).toString("utf8").trimStart();
  if (headText.startsWith("<svg") || (headText.startsWith("<?xml") && headText.includes("<svg"))) {
    return "image/svg+xml";
  }
  return null;
}

let magickUnavailable = false;
let sipsUnavailable = false;

function isCommandNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /\bENOENT\b/i.test(message);
}

async function maybeShrinkRasterFile(
  originalBuf: Buffer,
  mime: RasterImageMime,
): Promise<Buffer> {
  if (originalBuf.length <= RESIZE_THRESHOLD_BYTES) return originalBuf;
  if (magickUnavailable && sipsUnavailable) return originalBuf;

  const { ext, coder } = RASTER_CODER_BY_MIME[mime];
  let tempDir: string | null = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "paseo-sidebar-icon-"));
    const inPath = join(tempDir, `input.${ext}`);
    await writeFile(inPath, originalBuf);

    if (!magickUnavailable) {
      try {
        const { stdout } = await execCommand(
          "magick",
          [
            "-limit",
            "memory",
            "64MiB",
            "-limit",
            "map",
            "64MiB",
            "-limit",
            "time",
            "5",
            `${coder}:${inPath}[0]`,
            "-resize",
            "48x48>",
            "-strip",
            "PNG:-",
          ],
          { encoding: "base64", timeout: 5_000, maxBuffer: 512 * 1024 },
        );
        const resized = Buffer.from(stdout, "base64");
        if (
          resized.length > 0 &&
          resized.length < originalBuf.length &&
          detectImageMime(resized) === "image/png"
        ) {
          return resized;
        }
      } catch (error) {
        if (isCommandNotFound(error)) magickUnavailable = true;
        // magick not installed or unsupported input; try macOS sips fallback next.
      }
    }

    if (!sipsUnavailable) {
      try {
        const outPath = join(tempDir, "icon.png");
        await execCommand("sips", ["-s", "format", "png", "-Z", "48", inPath, "--out", outPath], {
          timeout: 5_000,
        });
        const resized = await readFile(outPath);
        if (
          resized.length > 0 &&
          resized.length < originalBuf.length &&
          detectImageMime(resized) === "image/png"
        ) {
          return resized;
        }
      } catch (error) {
        if (isCommandNotFound(error)) sipsUnavailable = true;
        // sips unavailable (non-macOS) or unsupported input; fall back to original bytes.
      }
    }
  } catch {
    return originalBuf;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return originalBuf;
}

async function fileBufferToPayload(
  buf: Buffer,
  maxInputBytes: number,
): Promise<ProjectIconPayload | null> {
  if (buf.length === 0 || buf.length > maxInputBytes) return null;
  const mime = detectImageMime(buf);
  if (!mime) return null;

  if (mime === "image/svg+xml") {
    if (buf.length > MAX_METADATA_ICON_BYTES) return null;
    const svg = normalizeAndValidateSvg(buf.toString("utf8"), MAX_METADATA_ICON_BYTES);
    if (!svg) return null;
    return { kind: "svg", rev: shortRev(buf), svg };
  }

  const finalBuf = await maybeShrinkRasterFile(buf, mime);
  if (finalBuf.length > MAX_METADATA_ICON_BYTES) return null;
  const detectedFinal = detectImageMime(finalBuf);
  const finalMime = detectedFinal && detectedFinal !== "image/svg+xml" ? detectedFinal : mime;
  return {
    kind: "image",
    rev: shortRev(buf),
    dataUri: `data:${finalMime};base64,${finalBuf.toString("base64")}`,
  };
}

function matchesIconPattern(fileName: string, pattern: string): boolean {
  const lower = fileName.toLowerCase();
  if (!pattern.includes("*")) return lower === pattern;
  const [prefix, suffix] = pattern.split("*");
  return (
    prefix !== undefined &&
    suffix !== undefined &&
    lower.startsWith(prefix) &&
    lower.endsWith(suffix) &&
    lower.length >= prefix.length + suffix.length
  );
}

function isWithinRoot(realRoot: string, candidatePath: string): boolean {
  return candidatePath === realRoot || candidatePath.startsWith(`${realRoot}${sep}`);
}

async function resolveContainedDirectory(realRoot: string, dir: string): Promise<string | null> {
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const resolved = await realpath(dir);
    return isWithinRoot(realRoot, resolved) ? resolved : null;
  } catch {
    return null;
  }
}

async function findIconInDirectory(
  realRoot: string,
  dir: string,
): Promise<ProjectIconPayload | null> {
  const safeDir = await resolveContainedDirectory(realRoot, dir);
  if (!safeDir) return null;

  let entries: string[];
  try {
    entries = await readdir(safeDir);
  } catch {
    return null;
  }

  for (const pattern of ICON_PATTERNS) {
    const match = entries.find((name) => matchesIconPattern(name, pattern));
    if (!match) continue;
    const ext = extname(match).toLowerCase();
    if (ext !== ".svg" && ext !== ".png" && ext !== ".jpg" && ext !== ".jpeg" && ext !== ".webp") {
      continue;
    }
    const fullPath = join(safeDir, match);
    try {
      const info = await lstat(fullPath);
      if (
        info.isSymbolicLink() ||
        !info.isFile() ||
        info.size === 0 ||
        info.size > MAX_AUTO_ICON_BYTES
      ) {
        continue;
      }
      const resolvedFile = await realpath(fullPath);
      if (!isWithinRoot(realRoot, resolvedFile)) continue;
      const buf = await readFile(resolvedFile);
      const payload = await fileBufferToPayload(buf, MAX_AUTO_ICON_BYTES);
      if (payload) return payload;
    } catch {
      continue;
    }
  }
  return null;
}

async function discoverAutomaticProjectIcon(rootPath: string): Promise<ProjectIconPayload | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(rootPath);
  } catch {
    return null;
  }

  const candidateDirs: string[] = [realRoot];
  for (const rel of PRIORITY_DIRS) {
    candidateDirs.push(join(realRoot, rel));
  }

  // Probe top-level candidate directories in parallel while preserving priority order.
  const topResults = await Promise.all(
    candidateDirs.map((dir) => findIconInDirectory(realRoot, dir)),
  );
  for (const found of topResults) {
    if (found) return found;
  }

  for (const mono of MONOREPO_DIRS) {
    const monoRoot = await resolveContainedDirectory(realRoot, join(realRoot, mono));
    if (!monoRoot) continue;
    let children: string[];
    try {
      children = await readdir(monoRoot);
    } catch {
      continue;
    }
    for (const child of children.slice(0, 12)) {
      const pkgDir = await resolveContainedDirectory(realRoot, join(monoRoot, child));
      if (!pkgDir) continue;
      const pkgDirs = ["", ...PRIORITY_DIRS].map((rel) => (rel ? join(pkgDir, rel) : pkgDir));
      const pkgResults = await Promise.all(
        pkgDirs.map((dir) => findIconInDirectory(realRoot, dir)),
      );
      for (const found of pkgResults) {
        if (found) return found;
      }
    }
  }

  return null;
}

interface CachedProjectIcon {
  readonly payload: ProjectIconPayload | null;
  readonly resolvedAtMs: number;
}

export class ProjectIconStore {
  private readonly cache = new Map<string, CachedProjectIcon>();
  private readonly inFlight = new Map<string, Promise<ProjectIconPayload | null>>();
  private readonly generations = new Map<string, number>();
  private globalGeneration = 0;

  constructor(
    private readonly paseoHome: string = getPaseoHome(),
    private readonly autoCacheTtlMs: number = DEFAULT_AUTO_ICON_CACHE_TTL_MS,
  ) {}

  private getGeneration(projectId: string): number {
    return this.globalGeneration + (this.generations.get(projectId) ?? 0);
  }

  private pruneProjectCache(projectId: string): void {
    const customPrefix = `custom:${projectId}:`;
    const autoPrefix = `auto:${projectId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(customPrefix) || key.startsWith(autoPrefix)) {
        this.cache.delete(key);
      }
    }
  }

  invalidate(projectId?: string): void {
    if (!projectId) {
      this.globalGeneration += 1;
      this.cache.clear();
      this.inFlight.clear();
      return;
    }
    this.generations.set(projectId, (this.generations.get(projectId) ?? 0) + 1);
    this.pruneProjectCache(projectId);
    const customPrefix = `custom:${projectId}:`;
    const autoPrefix = `auto:${projectId}:`;
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(customPrefix) || key.startsWith(autoPrefix)) {
        this.inFlight.delete(key);
      }
    }
  }

  async resolve(
    target: ProjectIconTarget,
    options?: { readonly force?: boolean },
  ): Promise<ProjectIconPayload | null> {
    const customPath = customIconCachePath(this.paseoHome, target.projectId);
    let customStatKey: string | null = null;
    try {
      const info = await lstat(customPath);
      if (
        !info.isSymbolicLink() &&
        info.isFile() &&
        info.size > 0 &&
        info.size <= MAX_CUSTOM_ICON_BYTES
      ) {
        customStatKey = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
      }
    } catch {
      customStatKey = null;
    }

    const cacheKey =
      customStatKey !== null
        ? `custom:${target.projectId}:${customStatKey}`
        : `auto:${target.projectId}:${target.rootPath}`;

    if (!options?.force) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        if (customStatKey !== null || Date.now() - cached.resolvedAtMs < this.autoCacheTtlMs) {
          return cached.payload;
        }
      }
      const existing = this.inFlight.get(cacheKey);
      if (existing) {
        return existing;
      }
    }

    const generation = this.getGeneration(target.projectId);
    const promise = (async () => {
      let resolved: ProjectIconPayload | null = null;
      if (customStatKey !== null) {
        try {
          const info = await lstat(customPath);
          if (
            !info.isSymbolicLink() &&
            info.isFile() &&
            info.size > 0 &&
            info.size <= MAX_CUSTOM_ICON_BYTES
          ) {
            const bytes = await readFile(customPath);
            resolved = await fileBufferToPayload(bytes, MAX_CUSTOM_ICON_BYTES);
          }
        } catch {
          resolved = null;
        }
      }

      if (!resolved && target.rootPath) {
        resolved = await discoverAutomaticProjectIcon(target.rootPath);
      }

      if (this.getGeneration(target.projectId) === generation) {
        this.pruneProjectCache(target.projectId);
        this.cache.set(cacheKey, { payload: resolved, resolvedAtMs: Date.now() });
      }
      return resolved;
    })().finally(() => {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
      }
    });

    this.inFlight.set(cacheKey, promise);
    return promise;
  }
}
