import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  parseSchedulePrefix,
  parseWhenAndMessage,
  parseTargets,
  mentionTag,
} from "../remind-me/index.js";

const FIXED_NOW_ISO = "2026-12-12T10:00:00.000Z"; // Saturday 2026-12-12 10:00 UTC
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

function createHarness(opts = {}) {
  const store = new Map();
  const jobs = new Map();
  const replies = [];
  const bindings = [];
  let jobSeq = 0;

  const config = {
    default_snooze_mins: 15,
    max_reminders: 50,
    grace_window_mins: 60,
    ...(opts.config || {}),
  };

  function makeCtx(overrides = {}) {
    const roomKind = overrides.roomKind ?? opts.roomKind ?? "group";
    const sender =
      overrides.sender === null
        ? null
        : overrides.sender ?? {
            id: "628111@c.us",
            name: "Alice",
            role: "member",
            is_admin: false,
          };
    const message =
      overrides.message === null
        ? null
        : {
            id: "m1",
            text: "",
            replyToMessageId: null,
            mentions: [],
            attachments: [],
            timestamp: FIXED_NOW_ISO,
            ...(overrides.message || {}),
          };

    return {
      pluginId: "remind-me",
      roomId: "room-1",
      roomKind,
      prefix: "!",
      sender,
      message,
      config: {
        get: (k) => config[k],
        all: () => ({ ...config }),
      },
      log: () => {},
      reply(text, replyOpts) {
        replies.push({ text, opts: replyOpts || null });
        return "bot-" + replies.length;
      },
      replyAndBind(text, bindOpts) {
        const msgId = "bot-" + (replies.length + 1);
        replies.push({ text, opts: bindOpts || null, bound: true });
        bindings.push({ messageId: msgId, ...bindOpts });
        return { messageId: msgId, sessionId: bindOpts.sessionId };
      },
      store: {
        get: (k) => (store.has(k) ? structuredClone(store.get(k).value) : null),
        set: (k, v, ttlSeconds = null) => {
          store.set(k, { value: structuredClone(v), ttlSeconds });
        },
        delete: (k) => {
          store.delete(k);
        },
        listKeys: (prefix) => {
          const out = [];
          for (const k of store.keys()) {
            if (!prefix || k.startsWith(prefix)) out.push(k);
          }
          return out;
        },
      },
      schedule: {
        after(delaySeconds, name, payload, schedOpts) {
          const id = "job-" + ++jobSeq;
          const nextRunAt = new Date(FIXED_NOW_MS + delaySeconds * 1000).toISOString();
          jobs.set(id, {
            id,
            kind: "after",
            delaySeconds,
            name,
            payload,
            maxDelaySeconds: schedOpts?.maxDelaySeconds ?? null,
            nextRunAt,
            paused: false,
          });
          return id;
        },
        at(isoTimestamp, name, payload, schedOpts) {
          const id = "job-" + ++jobSeq;
          jobs.set(id, {
            id,
            kind: "at",
            isoTimestamp,
            name,
            payload,
            maxDelaySeconds: schedOpts?.maxDelaySeconds ?? null,
            nextRunAt: isoTimestamp,
            paused: false,
          });
          return id;
        },
        cron(expr, name, payload) {
          const id = "job-" + ++jobSeq;
          jobs.set(id, {
            id,
            kind: "cron",
            expr,
            name,
            payload,
            nextRunAt: "2026-12-13T08:00:00.000Z",
            paused: false,
          });
          return id;
        },
        cancel(jobId) {
          return jobs.delete(jobId);
        },
        list() {
          return Array.from(jobs.values()).map((j) => ({
            id: j.id,
            name: j.name,
            nextRunAt: j.nextRunAt,
            paused: j.paused,
            payload: j.payload,
          }));
        },
      },
    };
  }

  return { store, jobs, replies, bindings, makeCtx };
}

test("parseSchedulePrefix: relative durations", () => {
  const r1 = parseSchedulePrefix("in 30m take out laundry", FIXED_NOW_MS);
  assert.equal(r1.kind, "oneshot");
  assert.equal(r1.delaySeconds, 1800);
  assert.equal(r1.rest, "take out laundry");

  const r2 = parseSchedulePrefix("2h15m check oven", FIXED_NOW_MS);
  assert.equal(r2.delaySeconds, 2 * 3600 + 15 * 60);
  assert.equal(r2.rest, "check oven");

  const r3 = parseSchedulePrefix("in 1 hour and 30 mins stretch", FIXED_NOW_MS);
  assert.equal(r3.delaySeconds, 5400);
  assert.equal(r3.rest, "stretch");

  const r4 = parseSchedulePrefix("45s tea", FIXED_NOW_MS);
  assert.equal(r4.delaySeconds, 45);
  assert.equal(r4.rest, "tea");

  const rTooLong = parseSchedulePrefix("400d far future", FIXED_NOW_MS);
  assert.ok(rTooLong.error);

  const rBadIn = parseSchedulePrefix("in banana test", FIXED_NOW_MS);
  assert.ok(rBadIn.error);
});

test("parseSchedulePrefix: absolute clock and calendar dates (UTC)", () => {
  const r1 = parseSchedulePrefix("18:30 dinner", FIXED_NOW_MS);
  assert.equal(r1.runAtIso, "2026-12-12T18:30:00.000Z");
  assert.equal(r1.rest, "dinner");

  // 09:00 already passed at 10:00 UTC -> wraps to tomorrow
  const rWrap = parseSchedulePrefix("at 9am standup", FIXED_NOW_MS);
  assert.equal(rWrap.runAtIso, "2026-12-13T09:00:00.000Z");
  assert.equal(rWrap.rest, "standup");

  const rTmr = parseSchedulePrefix("tomorrow 9:30pm pack", FIXED_NOW_MS);
  assert.equal(rTmr.runAtIso, "2026-12-13T21:30:00.000Z");
  assert.equal(rTmr.rest, "pack");

  // Saturday 10:00 UTC -> mon 08:00 is 2026-12-14
  const rMon = parseSchedulePrefix("mon 08:00 trash", FIXED_NOW_MS);
  assert.equal(rMon.runAtIso, "2026-12-14T08:00:00.000Z");

  // Explicit "next sat 15:00" on Saturday skips today to next Saturday
  const rNextSat = parseSchedulePrefix("next sat 15:00 haircut", FIXED_NOW_MS);
  assert.equal(rNextSat.runAtIso, "2026-12-19T15:00:00.000Z");

  const rIso = parseSchedulePrefix("2026-12-25 08:00 gifts", FIXED_NOW_MS);
  assert.equal(rIso.runAtIso, "2026-12-25T08:00:00.000Z");

  const rBadDate = parseSchedulePrefix("2026-02-30 08:00 nope", FIXED_NOW_MS);
  assert.ok(rBadDate.error);

  const rPastToday = parseSchedulePrefix("today 08:00 late", FIXED_NOW_MS);
  assert.ok(rPastToday.error);
});

test("parseSchedulePrefix: recurring cron patterns", () => {
  const rHour = parseSchedulePrefix("every hour drink water", FIXED_NOW_MS);
  assert.equal(rHour.kind, "recurring");
  assert.equal(rHour.cronExpr, "0 * * * *");
  assert.equal(rHour.rest, "drink water");

  const r2h = parseSchedulePrefix("every 2h stand up", FIXED_NOW_MS);
  assert.equal(r2h.cronExpr, "0 */2 * * *");

  const rDaily = parseSchedulePrefix("every day 08:00 take vitamins", FIXED_NOW_MS);
  assert.equal(rDaily.cronExpr, "0 8 * * *");

  const rWd = parseSchedulePrefix("every weekdays 07:30 school run", FIXED_NOW_MS);
  assert.equal(rWd.cronExpr, "30 7 * * 1-5");

  const rWe = parseSchedulePrefix("every weekends 10:00 pancakes", FIXED_NOW_MS);
  assert.equal(rWe.cronExpr, "0 10 * * 0,6");

  const rDows = parseSchedulePrefix("every mon, wed, and fri 19:00 soccer", FIXED_NOW_MS);
  assert.equal(rDows.cronExpr, "0 19 * * 1,3,5");
  assert.equal(rDows.rest, "soccer");

  const rMonth = parseSchedulePrefix("monthly 15th 09:00 pay bills", FIXED_NOW_MS);
  assert.equal(rMonth.cronExpr, "0 9 15 * *");
  assert.equal(rMonth.rest, "pay bills");

  const rBadDom = parseSchedulePrefix("monthly 30 09:00 rent", FIXED_NOW_MS);
  assert.ok(rBadDom.error);

  const rBadInterval = parseSchedulePrefix("every 2d water plants", FIXED_NOW_MS);
  assert.ok(rBadInterval.error);
});

test("parseWhenAndMessage: pipe separator and leading 'to'", () => {
  const p1 = parseWhenAndMessage("in 20m to call mom", FIXED_NOW_MS);
  assert.equal(p1.message, "call mom");

  const p2 = parseWhenAndMessage("tomorrow 09:00 | 10am dentist prep", FIXED_NOW_MS);
  assert.equal(p2.schedule.runAtIso, "2026-12-13T09:00:00.000Z");
  assert.equal(p2.message, "10am dentist prep");
});

test("parseTargets: self, everyone, native WhatsApp mentions, and DM", () => {
  const h = createHarness();
  const groupCtx = h.makeCtx({
    message: { mentions: ["628222@c.us", "999888@lid"] },
  });

  const tSelf = parseTargets("in 10m call @628222", groupCtx);
  assert.equal(tSelf.targetMode, "self");
  assert.deepEqual(tSelf.targetIds, ["628111@c.us"]);
  assert.equal(tSelf.rest, "in 10m call @628222");

  const tMulti = parseTargets("@628222, @999888 tomorrow 09:00 pack bags", groupCtx);
  assert.equal(tMulti.targetMode, "mentions");
  assert.deepEqual(tMulti.targetIds, ["628222@c.us", "999888@lid"]);
  assert.equal(tMulti.rest, "tomorrow 09:00 pack bags");

  const tEveryone = parseTargets("everyone every mon 08:00 trash", groupCtx);
  assert.equal(tEveryone.targetMode, "everyone");
  assert.deepEqual(tEveryone.targetIds, []);

  const noNativeCtx = h.makeCtx({ message: { mentions: [] } });
  const tBadMention = parseTargets("@bob in 10m hello", noNativeCtx);
  assert.ok(tBadMention.error);

  const dmCtx = h.makeCtx({ roomKind: "dm" });
  const tDm = parseTargets("me in 5m check oven", dmCtx);
  assert.equal(tDm.targetMode, "self");
  assert.equal(tDm.rest, "in 5m check oven");

  assert.equal(mentionTag("628222@c.us"), "@628222");
  assert.equal(mentionTag("999888@lid"), "@999888");
});

test("command lifecycle: create, list, edit, cancel, permissions, and stale pruning", () => {
  const h = createHarness();
  const alice = { id: "628111@c.us", name: "Alice", role: "member", is_admin: false };
  const bob = { id: "628222@c.us", name: "Bob", role: "member", is_admin: false };
  const charlie = { id: "628333@c.us", name: "Charlie", role: "member", is_admin: false };
  const admin = { id: "628999@c.us", name: "Admin", role: "room_admin", is_admin: true };

  // Alice creates a reminder for Bob
  plugin.commands.remind(
    h.makeCtx({ sender: alice, message: { mentions: [bob.id] } }),
    "@628222 in 30m pick up milk"
  );
  assert.match(h.replies.at(-1).text, /Reminder #1 set for @628222/);
  assert.deepEqual(h.replies.at(-1).opts.mentions, [bob.id]);

  // Alice creates a group-wide recurring reminder
  plugin.commands.remind(
    h.makeCtx({ sender: alice }),
    "everyone every mon 08:00 take out trash"
  );
  assert.match(h.replies.at(-1).text, /Reminder #2 set for @everyone/);

  // !reminders lists both in soonest-first order
  plugin.commands.reminders(h.makeCtx({ sender: charlie }), "");
  assert.match(h.replies.at(-1).text, /Upcoming reminders \(2\)/);
  assert.match(h.replies.at(-1).text, /#1/);
  assert.match(h.replies.at(-1).text, /#2/);

  // !reminders mine for Bob shows only #1
  plugin.commands.reminders(h.makeCtx({ sender: bob }), "mine");
  assert.match(h.replies.at(-1).text, /Your upcoming reminders \(1\)/);
  assert.match(h.replies.at(-1).text, /#1/);
  assert.doesNotMatch(h.replies.at(-1).text, /#2/);

  // Charlie cannot cancel Bob's reminder or everyone's reminder
  plugin.commands.remind(h.makeCtx({ sender: charlie }), "cancel 1");
  assert.match(h.replies.at(-1).text, /🔒/);
  plugin.commands.remind(h.makeCtx({ sender: charlie }), "cancel 2");
  assert.match(h.replies.at(-1).text, /🔒/);

  // Bob (targeted recipient) CAN edit #1's text and schedule
  const oldJobId = h.store.get("rem:1").value.jobId;
  plugin.commands.remind(h.makeCtx({ sender: bob }), "edit 1 1h | pick up oat milk");
  assert.match(h.replies.at(-1).text, /Updated reminder #1/);
  assert.equal(h.jobs.has(oldJobId), false);
  const edited = h.store.get("rem:1").value;
  assert.equal(edited.text, "pick up oat milk");
  assert.deepEqual(edited.targetIds, [bob.id]);

  // Edit text only
  plugin.commands.remind(h.makeCtx({ sender: bob }), "edit 1 pick up almond milk");
  assert.equal(h.store.get("rem:1").value.text, "pick up almond milk");

  // Admin CAN cancel #2
  plugin.commands.remind(h.makeCtx({ sender: admin }), "cancel #2");
  assert.match(h.replies.at(-1).text, /Cancelled reminder #2/);
  assert.equal(h.store.has("rem:2"), false);

  // Stale job reconciliation: simulate engine dropping job for #1 while offline
  h.jobs.clear();
  plugin.commands.reminders(h.makeCtx({ sender: alice }), "");
  assert.match(h.replies.at(-1).text, /No upcoming reminders/);
  assert.equal(h.store.has("rem:1"), false);
});

test("onSchedule and onReply: fire, delayed label, snooze, recurring stability, and ack", () => {
  const h = createHarness({ config: { default_snooze_mins: 15 } });
  const alice = { id: "628111@c.us", name: "Alice", role: "member", is_admin: false };
  const bob = { id: "628222@c.us", name: "Bob", role: "member", is_admin: false };
  const charlie = { id: "628333@c.us", name: "Charlie", role: "member", is_admin: false };

  // 1. Create one-shot reminder for Bob
  plugin.commands.remind(
    h.makeCtx({ sender: alice, message: { mentions: [bob.id] } }),
    "@628222 in 10m take medicine"
  );
  const rem1 = h.store.get("rem:1").value;

  // Stale job id does nothing
  plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
    id: "wrong-job",
    name: "remind",
    payload: { reminderId: 1 },
  });
  assert.equal(h.bindings.length, 0);

  // Simulate firing 5 minutes overdue
  const stored1 = h.store.get("rem:1").value;
  stored1.runAtIso = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  h.store.set("rem:1", { value: stored1, ttlSeconds: null });

  // Engine deletes one-shot job before calling onSchedule
  h.jobs.delete(rem1.jobId);
  plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
    id: rem1.jobId,
    name: "remind",
    payload: { reminderId: 1 },
  });

  assert.equal(h.bindings.length, 1);
  assert.equal(h.bindings[0].singleUse, false);
  assert.equal(h.bindings[0].ttlSeconds, 86400);
  assert.deepEqual(h.bindings[0].mentions, [bob.id]);
  assert.match(h.replies.at(-1).text, /Reminder #1 for @628222 \(delayed 5m\): take medicine/);
  assert.equal(h.store.has("rem:1"), false);
  const fireKey = h.bindings[0].sessionId;
  assert.equal(h.store.get(fireKey).ttlSeconds, 86400);

  // Unauthorized Charlie cannot snooze
  plugin.onReply(h.makeCtx({ sender: charlie }), { id: fireKey }, { text: "15m" });
  assert.match(h.replies.at(-1).text, /🔒/);

  // Bob replies bare "snooze" -> uses default_snooze_mins (15m) and creates #2
  plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "snooze" });
  assert.match(h.replies.at(-1).text, /Snoozed #1 as #2/);
  const rem2 = h.store.get("rem:2").value;
  assert.equal(rem2.kind, "oneshot");
  assert.equal(rem2.text, "take medicine");
  assert.deepEqual(rem2.targetIds, [bob.id]);

  // Bob replies "done" -> deletes fireKey
  plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "done" });
  assert.match(h.replies.at(-1).text, /Reminder #1 done/);
  assert.equal(h.store.has(fireKey), false);

  // 2. Recurring reminder: snooze spawns one-shot and leaves recurring intact
  plugin.commands.remind(h.makeCtx({ sender: alice }), "every day 08:00 vitamins");
  const rec = h.store.get("rem:3").value;
  plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
    id: rec.jobId,
    name: "remind",
    payload: { reminderId: 3 },
  });
  const recFireKey = h.bindings.at(-1).sessionId;
  assert.equal(h.store.has("rem:3"), true);

  // Reject recurring snooze
  plugin.onReply(h.makeCtx({ sender: alice }), { id: recFireKey }, { text: "every day 09:00" });
  assert.match(h.replies.at(-1).text, /one-shot/i);

  // Valid snooze on recurring spawns one-shot #4 while #3 stays active
  plugin.onReply(h.makeCtx({ sender: alice }), { id: recFireKey }, { text: "20m" });
  assert.match(h.replies.at(-1).text, /Snoozed #3 as #4/);
  assert.equal(h.store.get("rem:3").value.kind, "recurring");
  assert.equal(h.store.get("rem:4").value.kind, "oneshot");

  // Ack recurring firing leaves #3 active
  plugin.onReply(h.makeCtx({ sender: alice }), { id: recFireKey }, { text: "ok!" });
  assert.match(h.replies.at(-1).text, /recurring schedule unchanged/);
  assert.equal(h.store.has("rem:3"), true);
});

test("max_reminders cap enforced", () => {
  const h = createHarness({ config: { max_reminders: 2 } });
  plugin.commands.remind(h.makeCtx(), "in 10m one");
  plugin.commands.remind(h.makeCtx(), "in 20m two");
  plugin.commands.remind(h.makeCtx(), "in 30m three");
  assert.match(h.replies.at(-1).text, /reached the limit of 2/);
  assert.equal(h.jobs.size, 2);
});
