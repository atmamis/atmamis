import assert from "node:assert/strict";
import { test } from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import {
  BOT_ROOM_LIVE_ACTIVITIES,
  isBotRoomLiveActivity,
  mergeBotRoomLiveReplies,
  type BotRoomLiveActivity,
  type BotRoomLiveReply,
} from "../src/index.ts";

const ROOM = {
  roomId: "direct-vod",
  memberBotIds: ["vod-pm"],
  busy: true,
  sequence: 5,
  stoppedThroughSequence: 1,
  runRevision: 2,
};

const BASE_REPLY: BotRoomLiveReply = {
  roomId: ROOM.roomId,
  runId: "run-live-1",
  botId: "vod-pm",
  sourceSequence: 5,
  runRevision: ROOM.runRevision,
  revision: 1,
  phase: "thinking",
};

test("BOT_ROOM_LIVE_ACTIVITIES enforces a closed allow-list and strips arbitrary or private strings", () => {
  assert.ok(BOT_ROOM_LIVE_ACTIVITIES.length > 0);
  for (const label of BOT_ROOM_LIVE_ACTIVITIES) {
    assert.equal(isBotRoomLiveActivity(label), true);
    const merged = mergeBotRoomLiveReplies(ROOM, [{ ...BASE_REPLY, revision: 2, activity: label }]);
    assert.deepEqual(merged, [{ ...BASE_REPLY, revision: 2, activity: label }]);
  }

  // Raw reasoning, file paths, tool arguments, and arbitrary free text must never pass through.
  for (const forged of [
    "",
    "   ",
    "正在读取 /workspace/secret/.env",
    "thought: private chain of thought",
    "grep --token=xyz",
    123,
    null,
    { label: "正在思考" },
  ]) {
    assert.equal(isBotRoomLiveActivity(forged), false);
    const merged = mergeBotRoomLiveReplies(ROOM, [{ ...BASE_REPLY, revision: 2, activity: forged }]);
    assert.deepEqual(merged, [{ ...BASE_REPLY, revision: 2 }]);
    assert.equal("activity" in merged[0]!, false);
  }
});

test("seeded out-of-order activity and responding snapshots converge to the highest revision", () => {
  const iterations = 256;
  const rng = seeded(iterations);
  const pickActivity = (): BotRoomLiveActivity =>
    BOT_ROOM_LIVE_ACTIVITIES[rng(BOT_ROOM_LIVE_ACTIVITIES.length)]!;

  for (let i = 0; i < iterations; i += 1) {
    const r1 = 1 + rng(iterations);
    const r2 = 1 + rng(iterations);
    const r3 = 1 + rng(iterations);
    const a: BotRoomLiveReply = { ...BASE_REPLY, revision: r1, phase: "thinking", activity: pickActivity() };
    const b: BotRoomLiveReply = { ...BASE_REPLY, revision: r2, phase: "thinking", activity: pickActivity() };
    const c: BotRoomLiveReply = { ...BASE_REPLY, revision: r3, phase: "responding", text: `正文-${r3}` };
    const maxRev = Math.max(r1, r2, r3);
    const merged = mergeBotRoomLiveReplies(ROOM, [a, b], [c]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.revision, maxRev);
    if (merged[0]!.activity !== undefined) {
      assert.equal(isBotRoomLiveActivity(merged[0]!.activity), true);
    }
  }
});
