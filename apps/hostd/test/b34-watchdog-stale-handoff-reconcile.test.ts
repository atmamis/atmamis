import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { linkTarget, setLink } from "@herdr-pocket/update";
import {
  blocksAutomaticUpgrade,
  readHostdHandoff,
  readWatchdog,
} from "../src/hostdWatchdog.ts";

const FROM_VERSION = "0.3.46-beta.31";
const TO_VERSION = "0.3.46-beta.32";
const NEXT_UPSTREAM = "0.3.46-beta.34";
const CURRENT_REL = `releases/${FROM_VERSION}`;
const NEXT_REL = `releases/${TO_VERSION}`;
const DEVICE_ID = "dev-home-mac";
const DEAD_PID = 2_147_483_647;

function makeRoot(t: TestContext, useAbsoluteSymlink = false): string {
  const root = mkdtempSync(join(tmpdir(), "pocket-wd-reconcile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const version of [FROM_VERSION, TO_VERSION]) {
    const dir = join(root, "releases", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version }));
  }
  if (useAbsoluteSymlink && process.platform !== "win32") {
    symlinkSync(join(root, "releases", TO_VERSION), join(root, "current"));
    symlinkSync(join(root, "releases", FROM_VERSION), join(root, "previous"));
  } else {
    setLink(root, "current", NEXT_REL);
    setLink(root, "previous", CURRENT_REL);
  }
  return root;
}

function writeRawTicket(root: string, overrides: Record<string, unknown>) {
  const ticket = {
    id: randomUUID(),
    deviceId: DEVICE_ID,
    oldPid: DEAD_PID - 1,
    watcherPid: DEAD_PID,
    from: FROM_VERSION,
    to: TO_VERSION,
    current: CURRENT_REL,
    next: NEXT_REL,
    status: "failed",
    ...overrides,
  };
  writeFileSync(join(root, ".hostd-watch.json"), JSON.stringify(ticket));
  return ticket;
}

test("reconciles stale failed and dead-armed watchdog receipts to healthy when live process already reached target release and version (including macOS absolute symlink)", (t) => {
  for (const useAbsoluteSymlink of [false, true]) {
    for (const staleStatus of ["failed", "armed"] as const) {
      const root = makeRoot(t, useAbsoluteSymlink);
      assert.equal(linkTarget(root, "current"), NEXT_REL);
      const ticket = writeRawTicket(root, { status: staleStatus, watcherPid: DEAD_PID });

      const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, TO_VERSION);
      assert.deepEqual(receipt, {
        id: ticket.id,
        fromVersion: FROM_VERSION,
        toVersion: TO_VERSION,
        status: "healthy",
      });
      // Disk record is atomically healed to `healthy` so subsequent reads never bounce back to `failed`.
      assert.equal(readWatchdog(root)?.status, "healthy");
      // Upgrading onward to a newer release (beta.34) is NOT blocked.
      assert.equal(blocksAutomaticUpgrade(root, NEXT_UPSTREAM), false);
    }
  }
});

test("never falsely reconciles rolled_back, active armed watcher, pending rollback, old running release, mismatched version, or reverted current link", (t) => {
  // 1. rolled_back MUST remain rolled_back (bad release must stay flagged & blocked).
  {
    const root = makeRoot(t);
    const ticket = writeRawTicket(root, { status: "rolled_back" });
    const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, TO_VERSION);
    assert.equal(receipt?.status, "rolled_back");
    assert.equal(readWatchdog(root)?.status, "rolled_back");
    assert.equal(blocksAutomaticUpgrade(root, TO_VERSION), true);
    assert.equal(receipt?.id, ticket.id);
  }

  // 2. Active live watcher (`armed` with live PID) MUST remain armed.
  {
    const root = makeRoot(t);
    writeRawTicket(root, { status: "armed", watcherPid: process.pid });
    const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, TO_VERSION);
    assert.equal(receipt?.status, "armed");
    assert.equal(readWatchdog(root)?.status, "armed");
  }

  // 3. Pending rollback (`rollbackPid` present) MUST remain failed/deferred and never become healthy.
  {
    const root = makeRoot(t);
    writeRawTicket(root, { status: "failed", rollbackPid: process.pid });
    const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, TO_VERSION);
    assert.equal(receipt?.status, "failed");
    assert.equal(readWatchdog(root)?.status, "failed");
  }

  // 4. Process still running the OLD release (`CURRENT_REL`) MUST still report failed.
  {
    const root = makeRoot(t);
    writeRawTicket(root, { status: "failed" });
    const receipt = readHostdHandoff(root, DEVICE_ID, CURRENT_REL, FROM_VERSION);
    assert.equal(receipt?.status, "failed");
    assert.equal(readWatchdog(root)?.status, "failed");
  }

  // 5. Running version disagrees with `t.to` (e.g. mismatch) MUST NOT reconcile.
  {
    const root = makeRoot(t);
    writeRawTicket(root, { status: "failed" });
    const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, FROM_VERSION);
    assert.equal(receipt?.status, "failed");
    assert.equal(readWatchdog(root)?.status, "failed");
  }

  // 6. `current` link already points back to `CURRENT_REL` MUST NOT reconcile.
  {
    const root = makeRoot(t);
    setLink(root, "current", CURRENT_REL);
    writeRawTicket(root, { status: "failed" });
    const receipt = readHostdHandoff(root, DEVICE_ID, NEXT_REL, TO_VERSION);
    assert.equal(receipt?.status, "failed");
    assert.equal(readWatchdog(root)?.status, "failed");
  }
});
