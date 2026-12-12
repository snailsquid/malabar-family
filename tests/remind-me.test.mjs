import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  parseSchedulePrefix,
  parseWhenAndMessage,
  parseTargets,
  mentionTag,
  clampConfigInt,
} from "../remind-me/index.js";

const FIXED_NOW_ISO = "2026-12-12T10:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

function withFixedNow(nowMs, fn) {
  const origNow = Date.now;
  Date.now = () => nowMs;
  try {
    return fn();
  } finally {
    Date.now = origNow;
  }
}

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
            timestamp: new Date(Date.now()).toISOString(),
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
          if (opts.onStoreSet) opts.onStoreSet(k, v, ttlSeconds);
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
          const nextRunAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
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

test("parseSchedulePrefix: relative durations and trailing punctuation", () => {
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

  const rCommaJoin = parseSchedulePrefix("in 1h, 30m stretch", FIXED_NOW_MS);
  assert.equal(rCommaJoin.delaySeconds, 5400);
  assert.equal(rCommaJoin.rest, "stretch");

  const rTrailingComma = parseSchedulePrefix("in 30m, call mom", FIXED_NOW_MS);
  assert.equal(rTrailingComma.delaySeconds, 1800);
  assert.equal(rTrailingComma.rest, "call mom");

  const r4 = parseSchedulePrefix("45s tea", FIXED_NOW_MS);
  assert.equal(r4.delaySeconds, 45);
  assert.equal(r4.rest, "tea");

  assert.ok(parseSchedulePrefix("400d far future", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("in banana test", FIXED_NOW_MS).error);
});

test("parseSchedulePrefix: absolute clock, calendar dates, leap years, and sub-second wrap", () => {
  const r1 = parseSchedulePrefix("18:30 dinner", FIXED_NOW_MS);
  assert.equal(r1.runAtIso, "2026-12-12T18:30:00.000Z");
  assert.equal(r1.rest, "dinner");

  const rWrap = parseSchedulePrefix("at 9am standup", FIXED_NOW_MS);
  assert.equal(rWrap.runAtIso, "2026-12-13T09:00:00.000Z");

  assert.equal(
    parseSchedulePrefix("12am midnight", FIXED_NOW_MS).runAtIso,
    "2026-12-13T00:00:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("12pm noon", FIXED_NOW_MS).runAtIso,
    "2026-12-12T12:00:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("00:00 next day", FIXED_NOW_MS).runAtIso,
    "2026-12-13T00:00:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("23:59 late", FIXED_NOW_MS).runAtIso,
    "2026-12-12T23:59:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("today 18:30 gym", FIXED_NOW_MS).runAtIso,
    "2026-12-12T18:30:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("tmr 08:00 jog", FIXED_NOW_MS).runAtIso,
    "2026-12-13T08:00:00.000Z"
  );

  const subSecNow = Date.parse("2026-12-12T10:00:59.500Z");
  const rSubSec = parseSchedulePrefix("10:01 check", subSecNow);
  assert.equal(rSubSec.runAtIso, "2026-12-13T10:01:00.000Z");

  assert.equal(
    parseSchedulePrefix("mon 08:00 trash", FIXED_NOW_MS).runAtIso,
    "2026-12-14T08:00:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("next sat 15:00 haircut", FIXED_NOW_MS).runAtIso,
    "2026-12-19T15:00:00.000Z"
  );
  assert.equal(
    parseSchedulePrefix("2026-12-25 08:00 gifts", FIXED_NOW_MS).runAtIso,
    "2026-12-25T08:00:00.000Z"
  );

  const leapBase = Date.parse("2028-02-01T10:00:00.000Z");
  assert.equal(
    parseSchedulePrefix("2028-02-29 09:00 leap", leapBase).runAtIso,
    "2028-02-29T09:00:00.000Z"
  );
  assert.ok(parseSchedulePrefix("2026-02-29 09:00 nonleap", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("2026-02-30 08:00 nope", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("2028-01-01 08:00 too far", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("today 08:00 late", FIXED_NOW_MS).error);

  assert.ok(parseSchedulePrefix("tomorrow 25:00 pills", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("tomorrow at 9 pills", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("tomorrow 9:65 pills", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("tomorrow 9:5 pills", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("2026-12-25 13pm gifts", FIXED_NOW_MS).error);
});

test("parseSchedulePrefix: recurring cron patterns and strict validation", () => {
  assert.equal(parseSchedulePrefix("every hour drink water", FIXED_NOW_MS).cronExpr, "0 * * * *");
  assert.equal(parseSchedulePrefix("every 2h stand up", FIXED_NOW_MS).cronExpr, "0 */2 * * *");
  assert.equal(parseSchedulePrefix("every 6h meds", FIXED_NOW_MS).cronExpr, "0 */6 * * *");
  assert.equal(parseSchedulePrefix("every 12h feed cat", FIXED_NOW_MS).cronExpr, "0 */12 * * *");
  assert.ok(parseSchedulePrefix("every 5h odd", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("every 23h odd", FIXED_NOW_MS).error);

  assert.equal(parseSchedulePrefix("every day 08:00 take vitamins", FIXED_NOW_MS).cronExpr, "0 8 * * *");
  assert.equal(parseSchedulePrefix("every weekdays 07:30 school run", FIXED_NOW_MS).cronExpr, "30 7 * * 1-5");
  assert.equal(parseSchedulePrefix("every weekends 10:00 pancakes", FIXED_NOW_MS).cronExpr, "0 10 * * 0,6");
  assert.equal(
    parseSchedulePrefix("every mon, wed, and fri 19:00 soccer", FIXED_NOW_MS).cronExpr,
    "0 19 * * 1,3,5"
  );
  assert.equal(
    parseSchedulePrefix("every mon wed 08:00 trash", FIXED_NOW_MS).cronExpr,
    "0 8 * * 1,3"
  );
  assert.equal(
    parseSchedulePrefix("monthly 15th 09:00 pay bills", FIXED_NOW_MS).cronExpr,
    "0 9 15 * *"
  );

  assert.ok(parseSchedulePrefix("every day 13pm pills", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("every mon, 18:00 trash", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("every mon,wds 18:00 trash", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("monthly 30 09:00 rent", FIXED_NOW_MS).error);
  assert.ok(parseSchedulePrefix("every 2d water plants", FIXED_NOW_MS).error);
});

test("parseWhenAndMessage: pipe separator, literal pipe in text, and bare 'to'", () => {
  assert.equal(parseWhenAndMessage("in 20m to call mom", FIXED_NOW_MS).message, "call mom");
  assert.equal(parseWhenAndMessage("in 10m to", FIXED_NOW_MS).message, "");

  const p2 = parseWhenAndMessage("tomorrow 09:00 | 10am dentist prep", FIXED_NOW_MS);
  assert.equal(p2.schedule.runAtIso, "2026-12-13T09:00:00.000Z");
  assert.equal(p2.message, "10am dentist prep");

  const pLiteralPipe = parseWhenAndMessage("in 30m milk | eggs", FIXED_NOW_MS);
  assert.equal(pLiteralPipe.schedule.delaySeconds, 1800);
  assert.equal(pLiteralPipe.message, "milk | eggs");
});

test("parseTargets: self, everyone, strict WhatsApp mentions, commas, and device JIDs", () => {
  const h = createHarness();
  const groupCtx = h.makeCtx({
    message: { mentions: ["628222:0@s.whatsapp.net", "999888:12@lid"] },
  });

  const tSelf = parseTargets("in 10m call @628222", groupCtx);
  assert.equal(tSelf.targetMode, "self");
  assert.deepEqual(tSelf.targetIds, ["628111@c.us"]);
  assert.equal(tSelf.rest, "in 10m call @628222");

  const tMulti = parseTargets("@628222, @999888, tomorrow 09:00 pack bags", groupCtx);
  assert.equal(tMulti.targetMode, "mentions");
  assert.deepEqual(tMulti.targetIds, ["628222:0@s.whatsapp.net", "999888:12@lid"]);
  assert.equal(tMulti.rest, "tomorrow 09:00 pack bags");

  const tTrailingComma = parseTargets("@628222, tomorrow 09:00 pack bags", groupCtx);
  assert.equal(tTrailingComma.targetMode, "mentions");
  assert.equal(tTrailingComma.rest, "tomorrow 09:00 pack bags");

  const tEveryoneComma = parseTargets("@everyone, tomorrow 09:00 pack bags", groupCtx);
  assert.equal(tEveryoneComma.targetMode, "everyone");
  assert.equal(tEveryoneComma.rest, "tomorrow 09:00 pack bags");

  const bodyMentionCtx = h.makeCtx({ message: { mentions: ["628333@c.us"] } });
  assert.ok(parseTargets("@bob in 10m ask @628333", bodyMentionCtx).error);

  const partialCtx = h.makeCtx({ message: { mentions: ["628222@c.us"] } });
  assert.ok(parseTargets("@628222 @fake in 10m hello", partialCtx).error);

  const noNativeCtx = h.makeCtx({ message: { mentions: [] } });
  assert.ok(parseTargets("@bob in 10m hello", noNativeCtx).error);

  const dmCtx = h.makeCtx({ roomKind: "dm" });
  const tDm = parseTargets("me in 5m check oven", dmCtx);
  assert.equal(tDm.targetMode, "self");
  assert.equal(tDm.rest, "in 5m check oven");

  assert.equal(mentionTag("628222:0@s.whatsapp.net"), "@628222");
  assert.equal(mentionTag("999888:12@lid"), "@999888");
});

test("clampConfigInt handles null, empty, boolean, invalid, and out-of-range values", () => {
  const mk = (val) => ({ config: { get: () => val } });
  assert.equal(clampConfigInt(mk(null), "k", 15, 1, 100), 15);
  assert.equal(clampConfigInt(mk(undefined), "k", 15, 1, 100), 15);
  assert.equal(clampConfigInt(mk(""), "k", 15, 1, 100), 15);
  assert.equal(clampConfigInt(mk(false), "k", 15, 1, 100), 15);
  assert.equal(clampConfigInt(mk("abc"), "k", 15, 1, 100), 15);
  assert.equal(clampConfigInt(mk(0), "k", 15, 1, 100), 1);
  assert.equal(clampConfigInt(mk(999), "k", 15, 1, 100), 100);
});

test("command lifecycle: create, list, paused tag, edit, cancel, permissions, invalid IDs, length cap", () => {
  withFixedNow(FIXED_NOW_MS, () => {
    const h = createHarness();
    const alice = { id: "628111@c.us", name: "Alice", role: "member", is_admin: false };
    const bob = { id: "628222:0@s.whatsapp.net", name: "Bob", role: "member", is_admin: false };
    const charlie = { id: "628333@c.us", name: "Charlie", role: "member", is_admin: false };
    const admin = { id: "628999@c.us", name: "Admin", role: "room_admin", is_admin: true };

    plugin.commands.remind(h.makeCtx({ sender: alice }), "in 10m to");
    assert.match(h.replies.at(-1).text, /include a reminder message/i);

    plugin.commands.remind(h.makeCtx({ sender: alice }), "in 10m " + "x".repeat(501));
    assert.match(h.replies.at(-1).text, /too long/i);

    plugin.commands.remind(
      h.makeCtx({ sender: alice, message: { mentions: ["628222@c.us"] } }),
      "@628222 in 30m pick up milk"
    );
    assert.match(h.replies.at(-1).text, /Reminder #1 set for @628222/);
    assert.deepEqual(h.replies.at(-1).opts.mentions, ["628222@c.us"]);

    plugin.commands.remind(
      h.makeCtx({ sender: alice }),
      "everyone every mon 08:00 take out trash"
    );
    assert.match(h.replies.at(-1).text, /Reminder #2 set for @everyone/);

    const job2 = h.store.get("rem:2").value.jobId;
    h.jobs.get(job2).paused = true;

    plugin.commands.reminders(h.makeCtx({ sender: charlie }), "");
    assert.match(h.replies.at(-1).text, /Upcoming reminders \(2\)/);
    assert.match(h.replies.at(-1).text, /#2.*\[paused\]/);

    plugin.commands.reminders(h.makeCtx({ sender: bob }), "mine");
    assert.match(h.replies.at(-1).text, /Your upcoming reminders \(1\)/);
    assert.match(h.replies.at(-1).text, /#1/);

    for (const badId of ["0", "-1", "abc", "1 extra"]) {
      plugin.commands.remind(h.makeCtx({ sender: alice }), "cancel " + badId);
      assert.match(h.replies.at(-1).text, /Usage:/);
    }
    plugin.commands.remind(h.makeCtx({ sender: alice }), "edit 0 10m");
    assert.match(h.replies.at(-1).text, /Usage:/);

    plugin.commands.remind(h.makeCtx({ sender: charlie }), "cancel 1");
    assert.match(h.replies.at(-1).text, /🔒/);
    plugin.commands.remind(h.makeCtx({ sender: charlie }), "cancel 2");
    assert.match(h.replies.at(-1).text, /🔒/);

    const oldJobId = h.store.get("rem:1").value.jobId;
    plugin.commands.remind(h.makeCtx({ sender: bob }), "edit 1 every day 08:00 | pick up oat milk");
    assert.match(h.replies.at(-1).text, /Updated reminder #1/);
    assert.equal(h.jobs.has(oldJobId), false);
    assert.equal(h.store.get("rem:1").value.kind, "recurring");
    assert.equal(h.store.get("rem:1").value.text, "pick up oat milk");

    plugin.commands.remind(h.makeCtx({ sender: bob }), "edit 1 2h to");
    assert.equal(h.store.get("rem:1").value.kind, "oneshot");
    assert.equal(h.store.get("rem:1").value.text, "pick up oat milk");

    plugin.commands.remind(h.makeCtx({ sender: bob }), "edit 1 | every day check mail");
    assert.equal(h.store.get("rem:1").value.kind, "oneshot");
    assert.equal(h.store.get("rem:1").value.text, "every day check mail");

    plugin.commands.remind(h.makeCtx({ sender: admin }), "cancel #2");
    assert.match(h.replies.at(-1).text, /Cancelled reminder #2/);
    assert.equal(h.store.has("rem:2"), false);
  });
});

test("race safety: mid-claim firing reminder is NOT pruned, while truly expired record IS pruned", () => {
  const h = createHarness({ config: { grace_window_mins: 60 } });
  const alice = { id: "628111@c.us", name: "Alice", role: "member", is_admin: false };

  withFixedNow(FIXED_NOW_MS, () => {
    plugin.commands.remind(h.makeCtx({ sender: alice }), "in 10s check tea");
  });

  const rem = h.store.get("rem:1").value;
  h.jobs.delete(rem.jobId);

  withFixedNow(FIXED_NOW_MS + 10_000, () => {
    plugin.commands.reminders(h.makeCtx({ sender: alice }), "");
    assert.equal(h.store.has("rem:1"), true);

    plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
      id: rem.jobId,
      name: "remind",
      payload: { reminderId: 1, gen: rem.gen },
    });
    assert.equal(h.bindings.length, 1);
    assert.match(h.replies.at(-1).text, /Reminder #1 for @628111: check tea/);
    assert.doesNotMatch(h.replies.at(-1).text, /delayed/);
  });

  withFixedNow(FIXED_NOW_MS, () => {
    plugin.commands.remind(h.makeCtx({ sender: alice }), "in 10s old dropped");
  });
  const rem2 = h.store.get("rem:2").value;
  h.jobs.delete(rem2.jobId);

  withFixedNow(FIXED_NOW_MS + 65 * 60 * 1000, () => {
    plugin.commands.reminders(h.makeCtx({ sender: alice }), "");
    assert.equal(h.store.has("rem:2"), false);
  });
});

test("failure cleanup: store.set throwing after scheduling cancels the scheduled job", () => {
  let failOnSecondRemWrite = false;
  let remWriteCount = 0;
  const h = createHarness({
    onStoreSet(k) {
      if (k === "rem:1") {
        remWriteCount += 1;
        if (failOnSecondRemWrite && remWriteCount === 2) {
          throw new Error("store quota exceeded");
        }
      }
    },
  });
  failOnSecondRemWrite = true;

  withFixedNow(FIXED_NOW_MS, () => {
    assert.throws(() => {
      plugin.commands.remind(h.makeCtx(), "in 10m test rollback");
    }, /store quota exceeded/);
  });
  assert.equal(h.jobs.size, 0);
  assert.equal(h.store.has("rem:1"), false);
});

test("onSchedule and onReply: delayed tag, snooze forms, everyone permissions, casual replies, DM, and cap", () => {
  const h = createHarness({ config: { default_snooze_mins: 15, max_reminders: 10 } });
  const alice = { id: "628111@c.us", name: "Alice", role: "member", is_admin: false };
  const bob = { id: "628222@c.us", name: "Bob", role: "member", is_admin: false };
  const charlie = { id: "628333@c.us", name: "Charlie", role: "member", is_admin: false };

  withFixedNow(FIXED_NOW_MS, () => {
    plugin.commands.remind(
      h.makeCtx({ sender: alice, message: { mentions: [bob.id] } }),
      "@628222 in 10m take medicine"
    );
  });
  const rem1 = h.store.get("rem:1").value;

  withFixedNow(FIXED_NOW_MS + 15 * 60 * 1000, () => {
    plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
      id: "wrong-job",
      name: "remind",
      payload: { reminderId: 1, gen: rem1.gen },
    });
    assert.equal(h.bindings.length, 0);

    h.jobs.delete(rem1.jobId);
    plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
      id: rem1.jobId,
      name: "remind",
      payload: { reminderId: 1, gen: rem1.gen },
    });
    assert.match(h.replies.at(-1).text, /Reminder #1 for @628222 \(delayed 5m\): take medicine/);

    const fireKey = h.bindings.at(-1).sessionId;

    const replyCountBefore = h.replies.length;
    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "" });
    plugin.onReply(h.makeCtx({ sender: charlie }), { id: fireKey }, { text: "oh nice thanks for letting us know" });
    assert.equal(h.replies.length, replyCountBefore);

    plugin.onReply(h.makeCtx({ sender: charlie }), { id: fireKey }, { text: "15m!" });
    assert.match(h.replies.at(-1).text, /🔒/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "snooze!" });
    assert.match(h.replies.at(-1).text, /Snoozed #1 as #2/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "snooze 1h" });
    assert.match(h.replies.at(-1).text, /Snoozed #1 as #3/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "snooze tomorrow 09:00" });
    assert.match(h.replies.at(-1).text, /Snoozed #1 as #4/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "snooze 15m extra" });
    assert.match(h.replies.at(-1).text, /Could not understand snooze time/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "done!" });
    assert.match(h.replies.at(-1).text, /Reminder #1 done/);

    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "15m" });
    assert.match(h.replies.at(-1).text, /already been acknowledged/);

    const countAfterExpired = h.replies.length;
    plugin.onReply(h.makeCtx({ sender: bob }), { id: fireKey }, { text: "all good now" });
    assert.equal(h.replies.length, countAfterExpired);
  });

  withFixedNow(FIXED_NOW_MS, () => {
    plugin.commands.remind(h.makeCtx({ sender: alice }), "everyone in 5m family meeting");
    const remEv = h.store.get("rem:5").value;
    h.jobs.delete(remEv.jobId);
    plugin.onSchedule(h.makeCtx({ sender: null, message: null }), {
      id: remEv.jobId,
      name: "remind",
      payload: { reminderId: 5, gen: remEv.gen },
    });
    const evFireKey = h.bindings.at(-1).sessionId;

    plugin.onReply(h.makeCtx({ sender: charlie }), { id: evFireKey }, { text: "done" });
    assert.match(h.replies.at(-1).text, /stays open for others/);
    assert.equal(h.store.has(evFireKey), true);

    plugin.onReply(h.makeCtx({ sender: charlie }), { id: evFireKey }, { text: "10m" });
    assert.match(h.replies.at(-1).text, /Snoozed #5 for you as #6/);
    const charlieSnooze = h.store.get("rem:6").value;
    assert.equal(charlieSnooze.targetMode, "self");
    assert.deepEqual(charlieSnooze.targetIds, [charlie.id]);
    assert.equal(charlieSnooze.createdById, charlie.id);

    plugin.commands.remind(h.makeCtx({ sender: charlie }), "cancel 6");
    assert.match(h.replies.at(-1).text, /Cancelled reminder #6/);

    plugin.onReply(h.makeCtx({ sender: alice }), { id: evFireKey }, { text: "done" });
    assert.match(h.replies.at(-1).text, /Reminder #5 done/);
    assert.equal(h.store.has(evFireKey), false);
  });

  withFixedNow(FIXED_NOW_MS, () => {
    const dmH = createHarness({ roomKind: "dm", config: { max_reminders: 1 } });
    plugin.commands.remind(dmH.makeCtx({ sender: alice }), "in 1m dm stretch");
    const dmRem = dmH.store.get("rem:1").value;
    dmH.jobs.delete(dmRem.jobId);
    plugin.onSchedule(dmH.makeCtx({ sender: null, message: null }), {
      id: dmRem.jobId,
      name: "remind",
      payload: { reminderId: 1, gen: dmRem.gen },
    });
    assert.match(dmH.replies.at(-1).text, /⏰ Reminder #1: dm stretch/);
    assert.deepEqual(dmH.bindings.at(-1).mentions, []);

    const dmFireKey = dmH.bindings.at(-1).sessionId;
    plugin.onReply(dmH.makeCtx({ sender: alice }), { id: dmFireKey }, { text: "15m" });
    assert.match(dmH.replies.at(-1).text, /Snoozed #1 as #2/);

    plugin.onReply(dmH.makeCtx({ sender: alice }), { id: dmFireKey }, { text: "30m" });
    assert.match(dmH.replies.at(-1).text, /Cannot snooze: room reached the limit of 1/);
  });
});

test("max_reminders cap enforced on create", () => {
  withFixedNow(FIXED_NOW_MS, () => {
    const h = createHarness({ config: { max_reminders: 2 } });
    plugin.commands.remind(h.makeCtx(), "in 10m one");
    plugin.commands.remind(h.makeCtx(), "in 20m two");
    plugin.commands.remind(h.makeCtx(), "in 30m three");
    assert.match(h.replies.at(-1).text, /reached the limit of 2/);
    assert.equal(h.jobs.size, 2);
  });
});
