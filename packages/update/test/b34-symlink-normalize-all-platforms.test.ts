import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  linkTarget,
  normalizeReleaseLinkTarget,
  rollback,
  supersedeStaleHostdWatchdog,
  update,
} from "../src/index.ts";

const TAR_BIN =
  process.platform === "win32"
    ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
    : "tar";

function makeInstallFixture(t: TestContext, useAbsoluteSymlink: boolean) {
  const root = mkdtempSync(join(tmpdir(), "pocket-symlink-norm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const writeCopy = (dir: string, version: string) => {
    mkdirSync(join(dir, "apps/hostd/src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(dir, "apps/hostd/src/cli.ts"), `console.log(${JSON.stringify(version)})`);
  };
  writeCopy(join(root, "releases", "0.3.46-beta.32"), "0.3.46-beta.32");
  writeCopy(join(root, "releases", "0.3.46-beta.33"), "0.3.46-beta.33");
  writeCopy(join(root, "candidate"), "0.3.46-beta.34");
  const bundle = join(root, "bundle.tar.gz");
  execFileSync(TAR_BIN, ["-czf", bundle, "-C", root, "candidate"]);

  if (useAbsoluteSymlink && process.platform !== "win32") {
    symlinkSync(join(root, "releases", "0.3.46-beta.33"), join(root, "current"));
    symlinkSync(join(root, "releases", "0.3.46-beta.32"), join(root, "previous"));
  } else {
    symlinkSync(
      process.platform === "win32" ? join(root, "releases", "0.3.46-beta.33") : "releases/0.3.46-beta.33",
      join(root, "current"),
      process.platform === "win32" ? "junction" : "dir",
    );
    symlinkSync(
      process.platform === "win32" ? join(root, "releases", "0.3.46-beta.32") : "releases/0.3.46-beta.32",
      join(root, "previous"),
      process.platform === "win32" ? "junction" : "dir",
    );
  }
  return { root, bundle };
}

test("normalizeReleaseLinkTarget normalizes POSIX absolute, relative, and Windows junction paths while failing closed on foreign roots", (t) => {
  // POSIX relative and absolute inside the same install root.
  assert.equal(
    normalizeReleaseLinkTarget("/opt/atmamis/current", "releases/0.3.46-beta.33", false),
    "releases/0.3.46-beta.33",
  );
  assert.equal(
    normalizeReleaseLinkTarget("/opt/atmamis/current", "./releases/0.3.46-beta.33/", false),
    "releases/0.3.46-beta.33",
  );
  assert.equal(
    normalizeReleaseLinkTarget("/opt/atmamis/current", "/opt/atmamis/releases/0.3.46-beta.33", false),
    "releases/0.3.46-beta.33",
  );
  assert.equal(
    normalizeReleaseLinkTarget("/opt/atmamis/current", "/opt/atmamis/releases/0.3.46-beta.33/", false),
    "releases/0.3.46-beta.33",
  );

  // Windows extended junction prefix and case-insensitive drive/folder normalization.
  assert.equal(
    normalizeReleaseLinkTarget(
      "C:\\ProgramData\\Atmamis\\current",
      "\\\\?\\c:\\programdata\\atmamis\\RELEASES\\0.3.46-beta.33\\",
      true,
    ),
    "releases/0.3.46-beta.33",
  );

  // Foreign install roots or non-releases paths MUST fail closed (returned verbatim).
  const foreignPosix = "/other/install/releases/0.3.46-beta.33";
  assert.equal(normalizeReleaseLinkTarget("/opt/atmamis/current", foreignPosix, false), foreignPosix);
  const foreignWin = "\\\\?\\D:\\Other\\releases\\0.3.46-beta.33";
  assert.equal(normalizeReleaseLinkTarget("C:\\Atmamis\\current", foreignWin, true), foreignWin);
  assert.equal(normalizeReleaseLinkTarget("/opt/atmamis/current", "/opt/atmamis/other/0.3.46-beta.33", false), "/opt/atmamis/other/0.3.46-beta.33");

  // Symlinked parent alias (e.g. macOS /var vs /private/var) resolves via realpathSync fallback.
  if (process.platform !== "win32") {
    const base = mkdtempSync(join(tmpdir(), "pocket-alias-root-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const realRoot = join(base, "real-install");
    const aliasRoot = join(base, "alias-install");
    mkdirSync(join(realRoot, "releases", "0.3.46-beta.33"), { recursive: true });
    symlinkSync(realRoot, aliasRoot);
    const absRealTarget = join(realpathSync(realRoot), "releases", "0.3.46-beta.33");
    assert.equal(
      normalizeReleaseLinkTarget(join(aliasRoot, "current"), absRealTarget, false),
      "releases/0.3.46-beta.33",
    );
  }
});

test("linkTarget and guarded/manual update succeed when current starts as a macOS/Linux absolute symlink", async (t) => {
  const { root, bundle } = makeInstallFixture(t, true);
  assert.equal(linkTarget(root, "current"), "releases/0.3.46-beta.33");
  assert.equal(linkTarget(root, "previous"), "releases/0.3.46-beta.32");

  // Guarded update (`beforeActivate`) receives canonical `releases/<ver>` and keeps its armed ticket intact.
  let seenPlan: { current: string; next: string; from: string; to: string } | undefined;
  const armedId = randomUUID();
  const guardedRes = await update({
    service: "host",
    from: bundle,
    restart: false,
    layout: { root },
    log() {},
    beforeActivate: async (plan) => {
      seenPlan = plan;
      writeFileSync(
        join(root, ".hostd-watch.json"),
        JSON.stringify({
          id: armedId,
          deviceId: "dev-1",
          oldPid: process.pid,
          watcherPid: process.pid,
          ...plan,
          status: "armed",
        }),
      );
    },
  });
  assert.equal(guardedRes.changed, true);
  assert.deepEqual(seenPlan, {
    current: "releases/0.3.46-beta.33",
    next: "releases/0.3.46-beta.34",
    from: "0.3.46-beta.33",
    to: "0.3.46-beta.34",
  });
  assert.equal(linkTarget(root, "current"), "releases/0.3.46-beta.34");
  assert.equal(linkTarget(root, "previous"), "releases/0.3.46-beta.33");
  const afterGuarded = JSON.parse(readFileSync(join(root, ".hostd-watch.json"), "utf8")) as { status: string; id: string };
  assert.equal(afterGuarded.id, armedId);
  assert.equal(afterGuarded.status, "armed", "guarded beforeActivate must never supersede its own armed ticket");
});

test("manual CLI update and rollback supersede stale failed/armed watchdog receipts cleanly", async (t) => {
  const { root, bundle } = makeInstallFixture(t, true);
  const ticketFile = join(root, ".hostd-watch.json");
  const staleTicket = {
    id: randomUUID(),
    deviceId: "dev-1",
    oldPid: 999999,
    watcherPid: 999998,
    rollbackPid: 999997,
    from: "0.3.46-beta.32",
    to: "0.3.46-beta.33",
    current: "releases/0.3.46-beta.32",
    next: "releases/0.3.46-beta.33",
    status: "failed",
  };
  writeFileSync(ticketFile, JSON.stringify(staleTicket));

  // Manual CLI update (`!beforeActivate`) supersedes stale `.hostd-watch.json`.
  const manualRes = await update({
    service: "host",
    from: bundle,
    restart: false,
    layout: { root },
    log() {},
  });
  assert.equal(manualRes.changed, true);
  assert.equal(linkTarget(root, "current"), "releases/0.3.46-beta.34");
  const afterManual = JSON.parse(readFileSync(ticketFile, "utf8")) as Record<string, unknown>;
  assert.equal(afterManual.status, "superseded");
  assert.equal("rollbackPid" in afterManual, false);

  // Manual CLI rollback (`!expected`) also supersedes a stale ticket.
  writeFileSync(ticketFile, JSON.stringify({ ...staleTicket, status: "deferred" }));
  rollback({ service: "host", restart: false, layout: { root }, log() {} });
  const afterRollback = JSON.parse(readFileSync(ticketFile, "utf8")) as Record<string, unknown>;
  assert.equal(afterRollback.status, "superseded");

  // Already-healthy or already-superseded receipts are left untouched.
  assert.equal(supersedeStaleHostdWatchdog(root), false);
  writeFileSync(ticketFile, JSON.stringify({ ...staleTicket, status: "healthy" }));
  assert.equal(supersedeStaleHostdWatchdog(root), false);
});
