import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";

const HOST_WATCHDOG_FILE = ".hostd-watch.json";
const RELEASES_DIR_NAME = "releases";

/**
 * Normalizes a `current` / `previous` symlink or Windows junction target into canonical
 * `releases/<name>` form across macOS, Linux, and Windows whenever it points inside `<root>/releases`.
 * Foreign targets outside `<root>/releases` are returned verbatim so callers fail closed.
 */
export function normalizeReleaseLinkTarget(
  linkPath: string,
  rawTarget: string,
  windows: boolean = process.platform === "win32",
): string {
  const pathApi = windows ? win32 : posix;
  const cleaned = rawTarget.replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
  if (!cleaned) return rawTarget;
  const releaseName = pathApi.basename(cleaned);
  if (!releaseName || releaseName === "." || releaseName === "..") return rawTarget;
  const parentDir = pathApi.dirname(cleaned);
  const parentLeaf = pathApi.basename(parentDir);
  const isReleasesDir = windows ? parentLeaf.toLowerCase() === RELEASES_DIR_NAME : parentLeaf === RELEASES_DIR_NAME;
  if (!isReleasesDir) return rawTarget;

  const rootDir = pathApi.dirname(linkPath);
  const expectedReleases = pathApi.resolve(rootDir, RELEASES_DIR_NAME);
  const resolvedParent = pathApi.resolve(rootDir, parentDir);
  let sameRoot = windows
    ? resolvedParent.toLowerCase() === expectedReleases.toLowerCase()
    : resolvedParent === expectedReleases;

  if (!sameRoot) {
    try {
      const realParent = realpathSync(resolvedParent);
      const realExpected = realpathSync(expectedReleases);
      sameRoot = windows ? realParent.toLowerCase() === realExpected.toLowerCase() : realParent === realExpected;
    } catch {
      sameRoot = false;
    }
  }
  return sameRoot ? `${RELEASES_DIR_NAME}/${releaseName}` : rawTarget;
}

/**
 * Marks any stale `.hostd-watch.json` receipt as `superseded` after an unguarded/manual CLI
 * `update()` or `rollback()` commits new links under `.update.lock`.
 */
export function supersedeStaleHostdWatchdog(root: string, now = Date.now()): boolean {
  const file = join(root, HOST_WATCHDOG_FILE);
  if (!existsSync(file)) return false;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    if (raw.status === "superseded" || raw.status === "healthy") return false;
    const next: Record<string, unknown> = { ...raw, status: "superseded", settledAt: now };
    delete next.rollbackPid;
    const tmp = `${file}.${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
    return true;
  } catch {
    return false;
  }
}
