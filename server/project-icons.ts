import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { ProjectIconPayload } from "../shared/rpc";

const MAX_AUTO_ICON_BYTES = 64 * 1024;
const MAX_CUSTOM_ICON_BYTES = 512 * 1024;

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

function bufferToPayload(buf: Buffer, maxBytes: number): ProjectIconPayload | null {
  if (buf.length === 0 || buf.length > maxBytes) return null;
  const mime = detectImageMime(buf);
  if (!mime) return null;
  if (mime === "image/svg+xml") {
    const svg = buf.toString("utf8").trim();
    if (!svg.includes("<svg")) return null;
    return { kind: "svg", svg };
  }
  return {
    kind: "image",
    dataUri: `data:${mime};base64,${buf.toString("base64")}`,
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
      const payload = bufferToPayload(buf, MAX_AUTO_ICON_BYTES);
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

  for (const dir of candidateDirs) {
    const found = await findIconInDirectory(dir);
    if (found) return found;
  }

  // Check monorepo packages/ and apps/ subdirs (one level deep, matching Paseo).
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
      for (const rel of ["", ...PRIORITY_DIRS]) {
        const found = await findIconInDirectory(rel ? join(pkgDir, rel) : pkgDir);
        if (found) return found;
      }
    }
  }

  return null;
}

export class ProjectIconStore {
  private readonly cache = new Map<string, ProjectIconPayload | null>();

  constructor(private readonly paseoHome: string = getPaseoHome()) {}

  async resolve(target: ProjectIconTarget): Promise<ProjectIconPayload | null> {
    const cacheKey = `${target.projectId}:${target.customIconRevision ?? "auto"}:${target.rootPath}`;
    if (this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey) ?? null;
    }

    let resolved: ProjectIconPayload | null = null;
    if (target.customIconRevision) {
      try {
        const bytes = await readFile(customIconCachePath(this.paseoHome, target.projectId));
        resolved = bufferToPayload(bytes, MAX_CUSTOM_ICON_BYTES);
      } catch {
        resolved = null;
      }
    } else if (target.rootPath) {
      resolved = await discoverAutomaticProjectIcon(target.rootPath);
    }

    this.cache.set(cacheKey, resolved);
    return resolved;
  }

  async resolveMany(
    targets: ReadonlyArray<ProjectIconTarget>,
  ): Promise<Record<string, ProjectIconPayload>> {
    const out: Record<string, ProjectIconPayload> = {};
    const seen = new Set<string>();
    for (const target of targets) {
      if (seen.has(target.projectId)) continue;
      seen.add(target.projectId);
      const icon = await this.resolve(target);
      if (icon) out[target.projectId] = icon;
    }
    return out;
  }
}
