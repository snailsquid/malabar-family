import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.js";

function withFrozenTime(isoStr, fn) {
  const fixedMs = Date.parse(isoStr);
  const origNow = Date.now;
  Date.now = () => fixedMs;
  try {
    return fn(fixedMs);
  } finally {
    Date.now = origNow;
  }
}

function createHarness(overrides = {}) {
  const store = new Map();
  const replies = [];
  const jobs = new Map();
  let nextMsg = 1;
  let nextJob = 1;
  let failNextReply = false;
  const config = Object.assign(
    { utc_offset: "+07:00", admins_only_manage: false, history_limit: 50 },
    overrides.config || {}
  );

  function makeCtx(sender, message = null) {
    return {
      pluginId: "chores",
      roomId: "room-1",
      roomKind: overrides.roomKind || "group",
      prefix: overrides.prefix || ".",
      sender,
      message,
      config: {
        get: (k) => config[k],
        all: () => ({ ...config }),
      },
      log: () => {},
      reply(text, opts = null) {
        if (failNextReply) {
          failNextReply = false;
          throw new Error("simulated WAHA send failure");
        }
        const id = `m${nextMsg++}`;
        replies.push({ id, text, opts, bound: null });
        return id;
      },
      replyAndBind(text, opts) {
        if (failNextReply) {
          failNextReply = false;
          throw new Error("simulated WAHA send failure");
        }
        const id = `m${nextMsg++}`;
        replies.push({ id, text, opts, bound: opts });
        return { messageId: id, sessionId: opts.sessionId };
      },
      store: {
        get: (k) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null),
        set: (k, v) => store.set(k, JSON.parse(JSON.stringify(v))),
        delete: (k) => store.delete(k),
        listKeys: () => Array.from(store.keys()),
      },
      schedule: {
        cron(expr, name, payload) {
          const id = `job-${nextJob++}`;
          jobs.set(id, { id, expr, name, payload });
          return id;
        },
        cancel(id) {
          return jobs.delete(id);
        },
        list() {
          return Array.from(jobs.values());
        },
      },
    };
  }

  const alice = { id: "628111@s.whatsapp.net", name: "Alice", role: "room_admin", is_admin: true };
  const bob = { id: "628222@s.whatsapp.net", name: "Bob", role: "member", is_admin: false };
  const carol = { id: "628333@s.whatsapp.net", name: "Carol", role: "member", is_admin: false };

  return {
    config,
    store,
    replies,
    jobs,
    alice,
    bob,
    carol,
    setFailNextReply(v) {
      failNextReply = v;
    },
    lastReply: () => replies[replies.length - 1],
    cmd(name, args, sender = alice, msgExtra = {}) {
      const ctx = makeCtx(sender, {
        id: `in-${nextMsg++}`,
        text: `.${name} ${args}`.trim(),
        mentions: msgExtra.mentions || [],
        replyToMessageId: msgExtra.replyToMessageId || null,
      });
      plugin.commands[name](ctx, args, args ? args.split(/\s+/) : []);
      return replies[replies.length - 1];
    },
    replyTo(boundReply, text, sender = alice) {
      const ctx = makeCtx(sender, { id: `in-${nextMsg++}`, text, mentions: [] });
      plugin.onReply(ctx, { id: boundReply.bound.sessionId }, { text });
      return replies[replies.length - 1];
    },
    react(messageId, emoji, sender = alice) {
      const ctx = makeCtx(sender, null);
      plugin.onReaction(ctx, { messageId, emoji, senderId: sender.id, timestamp: new Date().toISOString() });
      return replies[replies.length - 1];
    },
    fireSchedule(name, jobId = null) {
      const ctx = makeCtx(null, null);
      const target = jobId
        ? { id: jobId, name, payload: {} }
        : Array.from(jobs.values()).find((j) => j.name === name) || { id: "stale-job", name, payload: {} };
      plugin.onSchedule(ctx, target);
    },
  };
}

test("add, list, rotation, skip, claim, assign, schedule, pause, resume, delete, nudge, members, history", () => {
  const h = createHarness();

  let r = h.cmd("chore", "add Take out trash | daily | @628111 @628222", h.alice, {
    mentions: [h.alice.id, h.bob.id],
  });
  assert.match(r.text, /Added #1 \*Take out trash\*/);
  assert.match(r.text, /Alice → 628222 \(rotating\)/);
  assert.equal(h.jobs.size, 1);
  assert.equal(Array.from(h.jobs.values())[0].expr, "0 1 * * *");

  r = h.cmd("chore", "add Water plants | every 3d", h.alice);
  assert.match(r.text, /Added #2 \*Water plants\*/);
  assert.match(r.text, /every 3d/);
  assert.match(r.text, /anyone/);

  r = h.cmd("chore", "add Clean room | Leo", h.alice);
  assert.match(r.text, /Added #3 \*Clean room\*/);
  assert.match(r.text, /one-off/);
  assert.match(r.text, /Leo/);

  const listMsg = h.cmd("chores", "", h.bob);
  assert.equal(listMsg.opts.mentions, undefined);
  assert.match(listMsg.text, /#1 \*Take out trash\*/);

  r = h.cmd("chore", "skip trash", h.alice);
  assert.match(r.text, /now Bob's turn/);

  r = h.cmd("chore", "skip 1 date", h.alice);
  assert.match(r.text, /Skipped occurrence of \*Take out trash\*/);

  r = h.cmd("chore", "done 1", h.alice);
  assert.match(r.text, /done by Alice — next: Alice/);

  r = h.cmd("chore", "undo 1", h.alice);
  assert.match(r.text, /Undid completion of #1/);
  r = h.cmd("chore", "info 1", h.alice);
  assert.match(r.text, /\*Bob\* \(up next\)/);

  r = h.cmd("chore", "done Clean room", h.alice);
  assert.match(r.text, /#3\) marked done/);
  r = h.cmd("chore", "info 3", h.alice);
  assert.match(r.text, /No active chore with ID #3/);
  r = h.cmd("chore", "undo 3", h.alice);
  assert.match(r.text, /Undid completion of #3/);

  r = h.cmd("chore", "claim plants", h.bob);
  assert.match(r.text, /Bob claimed \*Water plants\*/);

  r = h.cmd("chore", "assign 2 @628111", h.alice, { mentions: [h.alice.id] });
  assert.match(r.text, /Updated assignees.*Alice/);

  r = h.cmd("chore", "assign 2 @", h.alice);
  assert.match(r.text, /valid assignee/);
  assert.equal(h.store.get("state").chores.find((c) => c.id === 2).assignees.length, 1);

  r = h.cmd("chore", "assign 2 none", h.alice);
  assert.match(r.text, /anyone \(unassigned\)/);

  r = h.cmd("chore", "schedule 2 weekly", h.alice);
  assert.match(r.text, /Updated #2 \*Water plants\*/);

  r = h.cmd("chore", "nudge 1", h.alice);
  assert.deepEqual(r.opts.mentions, [h.bob.id]);
  assert.match(r.text, /@628222/);

  r = h.cmd("chore", "members", h.alice);
  assert.match(r.text, /Alice/);
  assert.match(r.text, /Bob/);
  assert.match(r.text, /Leo/);

  r = h.cmd("chore", "done 2", h.alice);
  assert.match(r.text, /done by Alice/);
  r = h.cmd("chore", "history", h.alice);
  assert.match(r.text, /Water plants/);

  r = h.cmd("chore", "delete 3", h.alice);
  assert.match(r.text, /Deleted #3/);

  r = h.cmd("chore", "add\nMop kitchen | daily", h.alice);
  assert.match(r.text, /Added #4 \*Mop kitchen\*/);
});

test("quoted-reply double-completion guard, scoping, skip/claim, and expired sessions", () => {
  const h = createHarness();
  const singleMsg = h.cmd("chore", "add Dishes | daily | @628111 @628222", h.alice, {
    mentions: [h.alice.id, h.bob.id],
  });
  h.cmd("chore", "add Trash | daily | @628222", h.alice, { mentions: [h.bob.id] });
  h.cmd("chore", "add Vacuum | daily | @628111", h.alice, { mentions: [h.alice.id] });

  let r = h.replyTo(singleMsg, "done", h.alice);
  assert.match(r.text, /✅ \*Dishes\* \(#1\) done by Alice/);
  const dueAfterFirst = h.store.get("state").chores.find((c) => c.id === 1).dueDate;

  r = h.replyTo(singleMsg, "1", h.bob);
  assert.match(r.text, /already completed/);
  assert.equal(h.store.get("state").chores.find((c) => c.id === 1).dueDate, dueAfterFirst);

  r = h.replyTo(singleMsg, "#1", h.bob);
  assert.match(r.text, /already completed/);

  const listMsg = h.cmd("chores", "", h.alice);
  r = h.replyTo(listMsg, "99", h.alice);
  assert.match(r.text, /#99 is not on this list/);

  r = h.replyTo(listMsg, "done 2", h.bob);
  assert.match(r.text, /✅ \*Trash\* \(#2\) done by Bob/);

  r = h.replyTo(listMsg, "done 2", h.alice);
  assert.match(r.text, /#2 was already completed/);

  r = h.replyTo(listMsg, "skip 1", h.alice);
  assert.match(r.text, /Skipped/);

  r = h.replyTo(listMsg, "claim 3", h.bob);
  assert.match(r.text, /Bob took over \*Vacuum\*/);

  r = h.replyTo(listMsg, "done 1", h.alice);
  assert.match(r.text, /#1\) done by Alice/);

  r = h.replyTo(listMsg, "done", h.alice);
  assert.match(r.text, /Reply with a chore `#`/);

  const st = h.store.get("state");
  st.tracked.forEach((t) => {
    t.expiresAtMs = Date.now() - 1000;
  });
  h.store.set("state", st);
  r = h.replyTo(listMsg, "3", h.alice);
  assert.match(r.text, /expired/);
});

test("onReaction disambiguation, PushName fallback, no cross-completion, and expiry", () => {
  const h = createHarness();
  h.cmd("chore", "add Dishes | daily | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "add Trash | daily | @628222", h.alice, { mentions: [h.bob.id] });
  h.cmd("chore", "add Vacuum | daily | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chores", "", h.bob);

  const listMsg = h.cmd("chores", "", h.alice);
  const bobNoPushName = { id: h.bob.id, name: h.bob.id, role: "member", is_admin: false };

  let r = h.react(listMsg.id, "☑", bobNoPushName);
  assert.match(r.text, /✅ \*Trash\* \(#2\) done by Bob/);
  assert.doesNotMatch(r.text, /@s\.whatsapp\.net/);

  r = h.react(listMsg.id, "✅", h.alice);
  assert.match(r.text, /Multiple chores are on that list/);

  const countBefore = h.replies.length;
  h.react(listMsg.id, "😂", h.alice);
  assert.equal(h.replies.length, countBefore);

  h.replyTo(listMsg, "done 1", h.alice);
  r = h.react(listMsg.id, "✅", h.bob);
  assert.match(r.text, /isn't assigned to you/);
  assert.equal(h.store.get("state").chores.find((c) => c.id === 3).lastDone, null);

  const st = h.store.get("state");
  st.tracked.forEach((t) => {
    t.expiresAtMs = Date.now() - 1000;
  });
  h.store.set("state", st);
  const beforeExpired = h.replies.length;
  h.react(listMsg.id, "✅", h.alice);
  assert.equal(h.replies.length, beforeExpired);

  const unknownUser = { id: "628999@s.whatsapp.net", name: "628999@s.whatsapp.net", role: "member", is_admin: false };
  const singleChore = h.cmd("chore", "add Mail | daily", h.alice);
  r = h.react(singleChore.id, "✅", unknownUser);
  assert.match(r.text, /done by 628999/);
  assert.doesNotMatch(r.text, /@s\.whatsapp\.net/);
});

test("scheduler reconciliation prevents leaks, handles utc_offset change without wrong-time fire", () => {
  const h = createHarness({ config: { utc_offset: "+07:00" } });

  h.setFailNextReply(true);
  assert.throws(() => h.cmd("chore", "add Trash | daily | @628222", h.alice, { mentions: [h.bob.id] }));
  assert.equal(h.jobs.size, 1);

  h.cmd("chore", "add Trash | daily | @628222", h.alice, { mentions: [h.bob.id] });
  assert.equal(h.jobs.size, 1);

  h.jobs.set("orphan-1", { id: "orphan-1", expr: "0 1 * * *", name: "morning_digest", payload: {} });
  h.cmd("chores", "", h.alice);
  assert.equal(h.jobs.size, 1);

  const oldJobId = Array.from(h.jobs.values())[0].id;
  h.config.utc_offset = "-05:00";
  const repliesBefore = h.replies.length;
  h.fireSchedule("morning_digest", oldJobId);
  assert.equal(h.replies.length, repliesBefore);
  assert.equal(h.jobs.size, 1);
  const newJob = Array.from(h.jobs.values())[0];
  assert.notEqual(newJob.id, oldJobId);
  assert.equal(newJob.expr, "0 13 * * *");

  h.fireSchedule("morning_digest", newJob.id);
  assert.equal(h.replies.length, repliesBefore + 1);
  assert.deepEqual(h.lastReply().opts.mentions, [h.bob.id]);

  h.config.utc_offset = "UTC +05:30";
  h.cmd("chore", "digest 00:15", h.alice);
  assert.equal(Array.from(h.jobs.values())[0].expr, "45 18 * * *");

  h.config.utc_offset = "+123";
  h.cmd("chore", "digest 08:00", h.alice);
  assert.equal(Array.from(h.jobs.values())[0].expr, "0 8 * * *");

  h.cmd("chore", "digest evening 19:30", h.alice);
  h.cmd("chore", "digest off", h.alice);
  const activeJobs = Array.from(h.jobs.values());
  assert.equal(activeJobs.length, 1);
  assert.equal(activeJobs[0].name, "evening_nudge");
});

test("digest stays silent when nothing is due", () => {
  const h = createHarness({ config: { utc_offset: "+07:00" } });
  h.cmd("chore", "add Future task | tomorrow | @628222", h.alice, { mentions: [h.bob.id] });
  const before = h.replies.length;
  h.fireSchedule("morning_digest");
  assert.equal(h.replies.length, before);
});

test("skip on one-off keeps tracked intact; paused chores blocked everywhere; list filters", () => {
  const h = createHarness();
  const oneOffMsg = h.cmd("chore", "add Fix door", h.alice);
  let r = h.cmd("chore", "skip 1", h.alice);
  assert.match(r.text, /non-rotating one-off/);
  r = h.react(oneOffMsg.id, "✅", h.alice);
  assert.match(r.text, /marked done/);

  h.cmd("chore", "add Paint fence | @628111 @628222", h.alice, { mentions: [h.alice.id, h.bob.id] });
  r = h.cmd("chore", "skip 2 date", h.alice);
  assert.match(r.text, /omit `date` to pass the turn/);

  const dailyMsg = h.cmd("chore", "add Laundry | daily | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "pause 3", h.alice);

  assert.match(h.cmd("chore", "done 3", h.alice).text, /paused/);
  assert.match(h.cmd("chore", "skip 3", h.alice).text, /paused/);
  assert.match(h.cmd("chore", "claim 3", h.bob).text, /paused/);
  assert.match(h.cmd("chore", "nudge 3", h.alice).text, /paused/);
  assert.match(h.replyTo(dailyMsg, "done", h.alice).text, /paused/);
  const beforeReact = h.replies.length;
  h.react(dailyMsg.id, "✅", h.alice);
  assert.equal(h.replies.length, beforeReact);

  h.cmd("chore", "delete 2", h.alice);
  const allPaused = h.cmd("chores", "all", h.alice);
  assert.equal(allPaused.bound, null);
  assert.match(allPaused.text, /\[?paused\]?/i);

  r = h.cmd("chores", "badfilter", h.alice);
  assert.match(r.text, /Unknown filter/);

  h.cmd("chore", "resume 3", h.alice);
  const st = h.store.get("state");
  st.chores.find((c) => c.id === 3).dueDate = "2020-01-01";
  h.store.set("state", st);
  r = h.cmd("chores", "overdue", h.alice);
  assert.match(r.text, /Overdue Chores/);
  assert.match(r.text, /Laundry/);
});

test("admins_only_manage gates add, claim takeover, and undo after delete/edit", () => {
  const h = createHarness({ config: { admins_only_manage: true } });

  assert.match(h.cmd("chore", "add Mop | daily", h.bob).text, /Only Room Admins/);
  h.cmd("chore", "add Mop | daily | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "add Unassigned | daily", h.alice);

  assert.match(h.cmd("chore", "claim 1", h.bob).text, /Only Room Admins/);
  assert.match(h.cmd("chore", "claim 2", h.bob).text, /Bob claimed/);

  h.cmd("chore", "done 1", h.bob);
  h.cmd("chore", "assign 1 @628111 @628222", h.alice, { mentions: [h.alice.id, h.bob.id] });
  assert.match(h.cmd("chore", "undo 1", h.bob).text, /Cannot undo/);

  h.cmd("chore", "done 1", h.bob);
  h.cmd("chore", "delete 1", h.alice);
  assert.match(h.cmd("chore", "undo 1", h.bob).text, /Cannot undo/);
  assert.equal(h.store.get("state").chores.find((c) => c.id === 1), undefined);

  h.cmd("chore", "add One-off | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "done 3", h.alice);
  assert.match(h.cmd("chore", "undo 3", h.bob).text, /Only Room Admins/);
  assert.match(h.cmd("chore", "undo 3", h.alice).text, /Undid completion/);
});

test("mention parsing, link deduplication, full JID, stale aliases, and 2-part schedule errors", () => {
  const h = createHarness();
  h.cmd("chores", "", h.bob);
  h.cmd("chores", "", h.carol);

  let r = h.cmd("chore", "add Mix | daily | @628111 @628222, @628333", h.alice, {
    mentions: [h.alice.id, h.bob.id, h.carol.id],
  });
  assert.match(r.text, /Alice → Bob → Carol/);

  r = h.cmd("chore", "add Walk @628111's dog | daily | @Stray", h.alice, {
    mentions: [h.alice.id],
  });
  const walk = h.store.get("state").chores.find((c) => c.id === 2);
  assert.deepEqual(walk.assignees, [{ userId: null, name: "Stray" }]);

  r = h.cmd("chore", "add Clean @628444's room | daily | @628444", h.alice, {
    mentions: ["628444@s.whatsapp.net"],
  });
  const cleanRoom = h.store.get("state").chores.find((c) => c.title === "Clean @628444's room");
  assert.deepEqual(cleanRoom.assignees, [{ userId: "628444@s.whatsapp.net", name: "628444" }]);

  r = h.cmd("chore", "add Typo | daily | @fake @628222", h.alice, {
    mentions: [h.bob.id],
  });
  const typo = h.store.get("state").chores.find((c) => c.title === "Typo");
  assert.deepEqual(typo.assignees, [
    { userId: null, name: "fake" },
    { userId: h.bob.id, name: "Bob" },
  ]);

  assert.match(h.cmd("chore", "add Rent | monthly 32", h.alice).text, /Couldn't understand schedule/);
  assert.match(h.cmd("chore", "add Water | every 500d", h.alice).text, /Couldn't understand schedule/);
  assert.match(h.cmd("chore", "add Fix | 2026-02-30", h.alice).text, /Couldn't understand schedule/);

  h.cmd("chore", "add Kitchen | daily | Bobby, @628222, @628111", h.alice, {
    mentions: [h.bob.id, h.alice.id],
  });
  r = h.cmd("chore", "link Bobby @628222@s.whatsapp.net", h.alice, { mentions: [h.bob.id] });
  assert.match(r.text, /Linked "Bobby" → Bob/);
  const kitchen = h.store.get("state").chores.find((c) => c.title === "Kitchen");
  assert.equal(kitchen.assignees.length, 2);
  assert.deepEqual(kitchen.assignees.map((a) => a.userId), [h.bob.id, h.alice.id]);

  h.cmd("chore", "link Bobby @628333", h.alice, { mentions: [h.carol.id] });
  const members = h.store.get("state").members;
  assert.equal(members[h.bob.id].aliases.includes("Bobby"), false);
  assert.equal(members[h.carol.id].aliases.includes("Bobby"), true);
});

test("deterministic monthly clamping, year rollover, early completion, and local history dates", () => {
  const h = createHarness({ config: { utc_offset: "+07:00" } });

  withFrozenTime("2025-01-31T10:00:00Z", () => {
    h.cmd("chore", "add Rent | monthly 31 | @628111", h.alice, { mentions: [h.alice.id] });
    h.cmd("chore", "add MonthEnd | monthly last", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.id === 1).dueDate, "2025-01-31");
    h.cmd("chore", "done 1", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.id === 1).dueDate, "2025-02-28");
    h.cmd("chore", "done 1", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.id === 1).dueDate, "2025-03-31");
  });

  withFrozenTime("2024-01-31T10:00:00Z", () => {
    h.cmd("chore", "add LeapRent | monthly 31", h.alice);
    h.cmd("chore", "done LeapRent", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.title === "LeapRent").dueDate, "2024-02-29");
  });

  withFrozenTime("2025-12-31T18:00:00Z", () => {
    h.cmd("chore", "add Midnight | daily", h.alice);
    h.cmd("chore", "done Midnight", h.alice);
    const hist = h.cmd("chore", "history Midnight", h.alice);
    assert.match(hist.text, /2026-01-01/);
    const info = h.cmd("chore", "info Midnight", h.alice);
    assert.match(info.text, /2026-01-01/);
    assert.equal(h.store.get("state").chores.find((c) => c.title === "Midnight").dueDate, "2026-01-02");
  });

  withFrozenTime("2025-12-31T10:00:00Z", () => {
    h.cmd("chore", "add YearEnd | daily", h.alice);
    const st = h.store.get("state");
    st.chores.find((c) => c.title === "YearEnd").dueDate = "2025-12-20";
    h.store.set("state", st);
    h.cmd("chore", "done YearEnd", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.title === "YearEnd").dueDate, "2026-01-01");
    h.cmd("chore", "done YearEnd", h.alice);
    assert.equal(h.store.get("state").chores.find((c) => c.title === "YearEnd").dueDate, "2026-01-02");
  });
});
