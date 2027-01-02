import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentQuotaBar } from "@herdr-pocket/protocol";
import { AccountRegistryManager } from "../src/accountRegistry.ts";
import { trySelfHealHostdService } from "../src/hostdServiceHeal.ts";
import {
  DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS,
  isOnlyIndependentAgentBusy,
  ToolUpdateManager,
  type ToolUpdateDeps,
} from "../src/toolUpdate.ts";

const HOUR_MS = 60 * 60 * 1000;
const UNIX = process.platform !== "win32";

function makeAccountRegistryFixture(t: TestContext, barsByProbe: () => AgentQuotaBar[]) {
  const dir = mkdtempSync(join(tmpdir(), "b34-full-quota-bars-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vaultRoot = join(dir, "vault");
  const homeDir = join(dir, "home");
  const codexHome = join(dir, "codex");
  const claudeHome = join(dir, "claude");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  let clock = 1_770_000_000_000;
  const agyTokenFile = join(homeDir, ".config", "antigravity", "accounts.json");
  mkdirSync(dirname(agyTokenFile), { recursive: true });

  const mgr = new AccountRegistryManager({
    vaultRoot,
    homeDir,
    codexHome,
    claudeHome,
    now: () => clock,
    sleep: async () => {},
    probeStandby: async () => ({
      bars: barsByProbe(),
      expired: false,
    }),
  });
  return {
    mgr,
    codexHome,
    setClock: (next: number) => {
      clock = next;
    },
    getClock: () => clock,
  };
}

test("accountRegistry stores and serves ALL primary + secondary quota windows while computing primary status strictly from primary bars", async (t) => {
  const nowMs = 1_770_000_000_000;
  const mixedAgyBars: AgentQuotaBar[] = [
    { provider: "google", source: "agy", label: "5h · Gemini", usedPct: 24, resetAt: nowMs + 3 * HOUR_MS, windowMinutes: 300, focusTier: "primary" },
    { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 29, resetAt: nowMs + 48 * HOUR_MS, windowMinutes: 10080, focusTier: "primary" },
    // Exhausted secondary pool MUST stay visible in quotaBars without poisoning primaryRemainPct/status!
    { provider: "google", source: "agy", label: "5h · Claude/GPT", usedPct: 100, resetAt: nowMs + 1 * HOUR_MS, windowMinutes: 300, focusTier: "secondary" },
    { provider: "google", source: "agy", label: "7d · Claude/GPT", usedPct: 95, resetAt: nowMs + 24 * HOUR_MS, windowMinutes: 10080, focusTier: "secondary" },
  ];
  const codexDualBars: AgentQuotaBar[] = [
    { provider: "openai", source: "codex", label: "5h窗口", usedPct: 35, resetAt: nowMs + 4 * HOUR_MS, windowMinutes: 300, focusTier: "primary" },
    { provider: "openai", source: "codex", label: "周额度", usedPct: 60, resetAt: nowMs + 72 * HOUR_MS, windowMinutes: 10080, focusTier: "primary" },
  ];

  const { mgr, codexHome } = makeAccountRegistryFixture(t, () => mixedAgyBars);

  // Capture two Codex accounts (active + standby) and verify dual windows on active & multi-window on standby.
  const writeCodexAuth = (email: string, sub: string) => {
    const payload = Buffer.from(JSON.stringify({ email, sub })).toString("base64url");
    writeFileSync(
      join(codexHome, "auth.json"),
      JSON.stringify({ tokens: { access_token: `tok-${sub}`, id_token: `hdr.${payload}.sig`, account_id: sub } }),
    );
  };

  writeCodexAuth("alpha@pocket.example.com", "acct-alpha");
  await mgr.captureCurrent("codex");
  mgr.syncActiveQuotaBars("codex", codexDualBars);
  const codexViews = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
  assert.equal(codexViews.length, 1);
  assert.equal(codexViews[0]!.quotaBars?.length, 2);
  assert.deepEqual(codexViews[0]!.quotaBars?.map((b) => b.label), ["5h窗口", "周额度"]);
  assert.equal(codexViews[0]!.primaryRemainPct, 40);
  assert.equal(codexViews[0]!.status, "ok");

  // Capture second Codex account so the first becomes standby, then probe standby with mixed primary+secondary bars.
  writeCodexAuth("beta@pocket.example.com", "acct-beta");
  await mgr.captureCurrent("codex");
  const allCodex = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
  const standby = allCodex.find((a) => !a.isActive)!;
  assert.ok(standby);

  const probed = await mgr.probeStandbyAccountNow("codex", standby.id);
  assert.ok(probed);
  assert.equal(probed.quotaBars?.length, 4, "all primary and secondary bars must be retained on standby probe");
  assert.deepEqual(
    probed.quotaBars?.map((b) => `${b.focusTier}:${b.label}`),
    [
      "primary:5h · Gemini",
      "primary:7d · Gemini",
      "secondary:5h · Claude/GPT",
      "secondary:7d · Claude/GPT",
    ],
  );
  assert.equal(probed.primaryRemainPct, 71, "primaryRemainPct must ignore 100%-used secondary bar");
  assert.equal(probed.primaryResetAt, nowMs + 3 * HOUR_MS, "primaryResetAt must ignore secondary reset");
  assert.equal(probed.status, "ok", "exhausted secondary bar must never mark account cooldown/exhausted");

  // Active syncActiveQuotaBars with mixed primary + secondary bars retains all 4 windows too.
  mgr.syncActiveQuotaBars("codex", mixedAgyBars);
  const activeAfter = (await mgr.listAccounts({ provider: "codex", sweepStandby: false })).find((a) => a.isActive)!;
  assert.equal(activeAfter.quotaBars?.length, 4);
  assert.equal(activeAfter.primaryRemainPct, 71);
  assert.equal(activeAfter.status, "ok");
});

test("ToolUpdateManager escalates deferred hostd update to safe allowBusy restart after graceMs ONLY when blocked solely by independent hc working agents", async () => {
  assert.equal(isOnlyIndependentAgentBusy(["agent:working(1)"]), true);
  assert.equal(isOnlyIndependentAgentBusy(["agent:working(3)"]), true);
  assert.equal(isOnlyIndependentAgentBusy([]), false);
  assert.equal(isOnlyIndependentAgentBusy(undefined), false);
  assert.equal(isOnlyIndependentAgentBusy(["agent:working(1)", "upload:active"]), false);
  assert.equal(isOnlyIndependentAgentBusy(["control_rpc:browser.act"]), false);
  assert.equal(isOnlyIndependentAgentBusy(["pty:creating(1)"]), false);

  let clock = 10_000;
  let reasons: string[] = ["agent:working(1)"];
  let autoEnabled = true;
  const hostdCalls: Array<{ force?: boolean; mode?: string }> = [];

  const deps: ToolUpdateDeps & { hostdDeferredForceGraceMs: number } = {
    now: () => clock,
    hostdDeferredForceGraceMs: DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS,
    channel: () => "beta",
    getTools: () => ({ latest: { hostd: "0.3.46-beta.35" } }),
    getToolBin: () => undefined,
    setToolBin() {},
    setToolVersion() {},
    setLatestVersion() {},
    refreshUpstream: async () => {},
    automaticEnabled: () => autoEnabled,
    busy: () => reasons.length > 0,
    busyReasons: () => reasons,
    updateHostd: async (_progress, opts) => {
      hostdCalls.push({ force: opts?.force, mode: opts?.mode });
      return { id: "hostd", ok: true, status: "restarting", toVersion: "0.3.46-beta.35", message: "restarting" };
    },
  };
  const mgr = new ToolUpdateManager(deps);

  // 1. Initial automatic attempt defers cleanly (preserving immediate-deferral contract).
  const first = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "automatic" });
  assert.equal(first.completed[0]?.status, "deferred");
  assert.deepEqual(hostdCalls, []);

  // 2. Before grace window elapses, retryDeferred keeps waiting.
  clock += DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS - 1;
  await mgr.retryDeferred();
  assert.deepEqual(hostdCalls, []);

  // 3. Past grace window, if hostd-owned transient I/O (upload/control_rpc) is active, NEVER escalate.
  clock += 1;
  reasons = ["agent:working(1)", "upload:active"];
  await mgr.retryDeferred();
  assert.deepEqual(hostdCalls, [], "hostd-owned upload must block escalation");

  reasons = ["agent:working(1)", "control_rpc:browser.act"];
  await mgr.retryDeferred();
  assert.deepEqual(hostdCalls, [], "hostd-owned control_rpc must block escalation");

  // 4. Once ONLY independent hc agent:working remains, retryDeferred safely escalates with force: true!
  reasons = ["agent:working(2)"];
  await mgr.retryDeferred();
  assert.deepEqual(hostdCalls, [{ force: true, mode: "automatic" }]);

  // 5. Disabling automatic updates clears deferred automatic entry so escalation never runs when disabled.
  hostdCalls.length = 0;
  const second = await mgr.startOrJoinUpdate({ targets: ["hostd"], mode: "automatic" });
  assert.equal(second.completed[0]?.status, "deferred");
  autoEnabled = false;
  mgr.clearDeferredAutomatic();
  clock += DEFAULT_HOSTD_DEFERRED_FORCE_GRACE_MS * 2;
  await mgr.retryDeferred();
  assert.deepEqual(hostdCalls, []);
});

test("trySelfHealHostdService bootstraps unsupervised macOS LaunchAgent (with stale bootout retry & other-PID guard) and enables Linux systemd unit", { skip: !UNIX }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "b34-service-bootstrap-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const root = join(home, ".local/share/herdr-pocket");
  const releaseDir = join(root, "releases/0.3.46-beta.34");
  const cliFile = join(releaseDir, "apps/hostd/src/cli.ts");
  mkdirSync(dirname(cliFile), { recursive: true });
  writeFileSync(cliFile, "// hostd cli stub\n");
  symlinkSync("releases/0.3.46-beta.34", join(root, "current"));

  // 1. macOS: missing plist + !launchdOwnsPid -> writes plist, enables, and bootstraps.
  const darwinCalls1: string[] = [];
  const res1 = await trySelfHealHostdService(root, 5151, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async (cmd, args) => {
      darwinCalls1.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "print") throw new Error("not loaded");
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(res1.repaired, true);
  assert.equal(res1.reason, "repaired and bootstrapped LaunchAgent");
  assert.ok(darwinCalls1.some((c) => c.startsWith("launchctl enable gui/501/")));
  assert.ok(darwinCalls1.some((c) => c.startsWith("launchctl bootstrap gui/501 ")));

  // 2. macOS: plist already healthy on disk, !launchdOwnsPid, first bootstrap fails (stale label) -> bootout + retry bootstrap succeeds.
  const darwinCalls2: string[] = [];
  let bootstrapAttempts = 0;
  const res2 = await trySelfHealHostdService(root, 5151, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async (cmd, args) => {
      darwinCalls2.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "print") throw new Error("not loaded");
      if (args[0] === "bootstrap") {
        bootstrapAttempts += 1;
        if (bootstrapAttempts === 1) throw new Error("Bootstrap failed: 5: Input/output error");
      }
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(res2.repaired, true);
  assert.equal(res2.reason, "bootstrapped LaunchAgent service");
  assert.equal(bootstrapAttempts, 2);
  assert.ok(darwinCalls2.some((c) => c.startsWith("launchctl bootout gui/501/")));

  // 3. macOS: another live PID already owned by launchd -> NEVER runs bootout or bootstrap!
  const darwinCalls3: string[] = [];
  const res3 = await trySelfHealHostdService(root, 5151, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async (cmd, args) => {
      darwinCalls3.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "print") return { stdout: "state = running\npid = 9999\n", stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(res3.repaired, false);
  assert.equal(res3.reason, "plist already healthy");
  assert.equal(darwinCalls3.some((c) => c.includes("bootout") || c.includes("bootstrap")), false);

  // 4. Linux: writes healthy unit, calls daemon-reload AND enable when !systemdOwnsPid.
  const linuxCalls: string[] = [];
  const resLinux = await trySelfHealHostdService(root, 5151, {
    platform: "linux",
    home,
    appRoot: releaseDir,
    execPath: "/usr/bin/node",
    env: { PATH: "/usr/bin:/bin" },
    run: async (cmd, args) => {
      linuxCalls.push(`${cmd} ${args.join(" ")}`);
      if (args.includes("show")) throw new Error("inactive");
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(resLinux.repaired, true);
  assert.equal(resLinux.reason, "repaired and enabled systemd user unit");
  assert.ok(linuxCalls.some((c) => c.includes("daemon-reload")));
  assert.ok(linuxCalls.some((c) => c.includes("--user enable")));
  assert.match(readFileSync(resLinux.serviceFile!, "utf8"), /Restart=always/);
});
