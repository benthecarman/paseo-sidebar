import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, join } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProjectIconPayload } from "../shared/metadata";

const MAX_AUTO_ICON_BYTES = 64 * 1024;
const MAX_CUSTOM_ICON_BYTES = 512 * 1024;
const RESIZE_THRESHOLD_BYTES = 6 * 1024;
const MAX_METADATA_ICON_BYTES = 24 * 1024;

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

function getPaseoHome(): string {
  const envHome =
    typeof process !== "undefined" && process.env ? process.env.PASEO_HOME?.trim() : undefined;
  return envHome || join(homedir(), ".paseo");
}

function customIconCachePath(paseoHome: string, projectId: string): string {
  const key = createHash("sha256").update(projectId).digest("hex");
  return join(paseoHome, "projects", "icons", `${key}.bin`);
}

function shortRev(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

function detectImageMime(buf: Buffer): string | null {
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

async function maybeShrinkRasterFile(filePath: string, originalBuf: Buffer): Promise<Buffer> {
  if (originalBuf.length <= RESIZE_THRESHOLD_BYTES) return originalBuf;

  if (!magickUnavailable) {
    try {
      const { stdout } = await execCommand(
        "magick",
        [filePath, "-resize", "48x48>", "-strip", "PNG:-"],
        { encoding: "base64", timeout: 5_000, maxBuffer: 512 * 1024 },
      );
      const resized = Buffer.from(stdout, "base64");
      if (resized.length > 0 && resized.length < originalBuf.length && detectImageMime(resized) === "image/png") {
        return resized;
      }
    } catch (error) {
      if (isCommandNotFound(error)) magickUnavailable = true;
      // magick not installed or unsupported input; try macOS sips fallback next.
    }
  }

  if (!sipsUnavailable) {
    let tempDir: string | null = null;
    try {
      tempDir = await mkdtemp(join(tmpdir(), "paseo-sidebar-icon-"));
      const outPath = join(tempDir, "icon.png");
      await execCommand("sips", ["-s", "format", "png", "-Z", "48", filePath, "--out", outPath], {
        timeout: 5_000,
      });
      const resized = await readFile(outPath);
      if (resized.length > 0 && resized.length < originalBuf.length && detectImageMime(resized) === "image/png") {
        return resized;
      }
    } catch (error) {
      if (isCommandNotFound(error)) sipsUnavailable = true;
      // sips unavailable (non-macOS) or unsupported input; fall back to original bytes.
    } finally {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  return originalBuf;
}

async function fileBufferToPayload(
  filePath: string,
  buf: Buffer,
  maxInputBytes: number,
): Promise<ProjectIconPayload | null> {
  if (buf.length === 0 || buf.length > maxInputBytes) return null;
  const mime = detectImageMime(buf);
  if (!mime) return null;

  if (mime === "image/svg+xml") {
    if (buf.length > MAX_METADATA_ICON_BYTES) return null;
    const svg = buf.toString("utf8").trim();
    if (!svg.includes("<svg")) return null;
    return { kind: "svg", rev: shortRev(buf), svg };
  }

  const finalBuf = await maybeShrinkRasterFile(filePath, buf);
  if (finalBuf.length > MAX_METADATA_ICON_BYTES) return null;
  const finalMime = detectImageMime(finalBuf) ?? mime;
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

async function findIconInDirectory(dir: string): Promise<ProjectIconPayload | null> {
  let entries: string[];
  try {
    entries = await readdir(dir);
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
    const fullPath = join(dir, match);
    try {
      const info = await stat(fullPath);
      if (!info.isFile() || info.size === 0 || info.size > MAX_AUTO_ICON_BYTES) continue;
      const buf = await readFile(fullPath);
      const payload = await fileBufferToPayload(fullPath, buf, MAX_AUTO_ICON_BYTES);
      if (payload) return payload;
    } catch {
      continue;
    }
  }
  return null;
}

async function discoverAutomaticProjectIcon(rootPath: string): Promise<ProjectIconPayload | null> {
  const candidateDirs: string[] = [rootPath];
  for (const rel of PRIORITY_DIRS) {
    candidateDirs.push(join(rootPath, rel));
  }

  // Probe top-level candidate directories in parallel while preserving priority order.
  const topResults = await Promise.all(candidateDirs.map((dir) => findIconInDirectory(dir)));
  for (const found of topResults) {
    if (found) return found;
  }

  for (const mono of MONOREPO_DIRS) {
    const monoRoot = join(rootPath, mono);
    let children: string[];
    try {
      children = await readdir(monoRoot);
    } catch {
      continue;
    }
    for (const child of children.slice(0, 12)) {
      const pkgDir = join(monoRoot, child);
      const pkgDirs = ["", ...PRIORITY_DIRS].map((rel) => (rel ? join(pkgDir, rel) : pkgDir));
      const pkgResults = await Promise.all(pkgDirs.map((dir) => findIconInDirectory(dir)));
      for (const found of pkgResults) {
        if (found) return found;
      }
    }
  }

  return null;
}

export class ProjectIconStore {
  private readonly cache = new Map<string, ProjectIconPayload | null>();
  private readonly inFlight = new Map<string, Promise<ProjectIconPayload | null>>();

  constructor(private readonly paseoHome: string = getPaseoHome()) {}

  async resolve(target: ProjectIconTarget): Promise<ProjectIconPayload | null> {
    const cacheKey = `${target.projectId}:${target.customIconRevision ?? "auto"}:${target.rootPath}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey) ?? null;
    }
    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      let resolved: ProjectIconPayload | null = null;
      const customPath = customIconCachePath(this.paseoHome, target.projectId);
      try {
        const bytes = await readFile(customPath);
        resolved = await fileBufferToPayload(customPath, bytes, MAX_CUSTOM_ICON_BYTES);
      } catch {
        resolved = null;
      }

      if (!resolved && target.rootPath) {
        resolved = await discoverAutomaticProjectIcon(target.rootPath);
      }

      this.cache.set(cacheKey, resolved);
      return resolved;
    })().finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, promise);
    return promise;
  }
}
