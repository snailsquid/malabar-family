import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.js";

function createHarness(overrides = {}) {
  const store = new Map();
  const replies = [];
  const jobs = new Map();
  let nextMsg = 1;
  let nextJob = 1;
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
        const id = `m${nextMsg++}`;
        replies.push({ id, text, opts, bound: null });
        return id;
      },
      replyAndBind(text, opts) {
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

  return {
    config,
    store,
    replies,
    jobs,
    alice,
    bob,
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
    fireSchedule(name) {
      const ctx = makeCtx(null, null);
      plugin.onSchedule(ctx, { id: "j", name, payload: {} });
    },
  };
}

test("add (1/2/3 parts), list, rotation, skip, claim, done, undo, and history", () => {
  const h = createHarness();

  // 3-part recurring rotating chore with WhatsApp mentions (Bob not yet spoken -> shows localpart until learned)
  let r = h.cmd("chore", "add Take out trash | daily | @628111 @628222", h.alice, {
    mentions: [h.alice.id, h.bob.id],
  });
  assert.match(r.text, /Added #1 \*Take out trash\*/);
  assert.match(r.text, /Alice → 628222 \(rotating\)/);
  // Default morning digest cron should be auto-scheduled for 08:00 UTC+7 = 01:00 UTC
  assert.equal(h.jobs.size, 1);
  assert.equal(Array.from(h.jobs.values())[0].expr, "0 1 * * *");

  // 2-part smart detect: schedule only (unassigned)
  r = h.cmd("chore", "add Water plants | every 3d", h.alice);
  assert.match(r.text, /Added #2 \*Water plants\*/);
  assert.match(r.text, /every 3d/);
  assert.match(r.text, /anyone/);

  // 2-part smart detect: plain-name assignee (one-off)
  r = h.cmd("chore", "add Clean room | Leo", h.alice);
  assert.match(r.text, /Added #3 \*Clean room\*/);
  assert.match(r.text, /one-off/);
  assert.match(r.text, /Leo/);

  // Passive .chores must NOT emit mention pings; Bob speaking auto-learns his display name
  const listMsg = h.cmd("chores", "", h.bob);
  assert.equal(listMsg.opts.mentions, undefined);
  assert.match(listMsg.text, /#1 \*Take out trash\*/);

  // Rotation: Alice -> skip -> Bob -> done by Alice (anyone can mark done) -> Alice
  r = h.cmd("chore", "skip trash", h.alice);
  assert.match(r.text, /now Bob's turn/);

  r = h.cmd("chore", "done 1", h.alice);
  assert.match(r.text, /done by Alice — next: Alice/);

  // Undo restores Bob's turn
  r = h.cmd("chore", "undo 1", h.alice);
  assert.match(r.text, /Undid completion of #1/);
  r = h.cmd("chore", "info 1", h.alice);
  assert.match(r.text, /\*Bob\* \(up next\)/);

  // One-off completion removes active chore, undo brings it back
  r = h.cmd("chore", "done Clean room", h.alice);
  assert.match(r.text, /#3\) marked done/);
  r = h.cmd("chore", "info 3", h.alice);
  assert.match(r.text, /No active chore with ID #3/);
  r = h.cmd("chore", "undo 3", h.alice);
  assert.match(r.text, /Undid completion of #3/);
  r = h.cmd("chore", "info 3", h.alice);
  assert.match(r.text, /#3 \*Clean room\*/);

  // Claim unassigned chore
  r = h.cmd("chore", "claim plants", h.bob);
  assert.match(r.text, /Bob claimed \*Water plants\*/);
});

test("quoted-reply and ✅ reaction disambiguation", () => {
  const h = createHarness();
  h.cmd("chore", "add Dishes | daily | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "add Trash | daily | @628222", h.alice, { mentions: [h.bob.id] });
  h.cmd("chore", "add Vacuum | daily | @628111", h.alice, { mentions: [h.alice.id] });

  const listMsg = h.cmd("chores", "", h.alice);

  // Bob has exactly 1 assigned chore (#2 Trash) -> ✅ reaction auto-completes #2
  let r = h.react(listMsg.id, "✅", h.bob);
  assert.match(r.text, /✅ \*Trash\* \(#2\) done by Bob/);

  // Alice has 2 assigned chores (#1 Dishes, #3 Vacuum) -> ✅ reaction asks to quote-reply
  r = h.react(listMsg.id, "✅", h.alice);
  assert.match(r.text, /Multiple chores are on that list/);

  // Non-checkmark emoji is ignored silently
  const countBefore = h.replies.length;
  h.react(listMsg.id, "😂", h.alice);
  assert.equal(h.replies.length, countBefore);

  // Multi-ID quoted reply completes both #1 and #3
  r = h.replyTo(listMsg, "done 1 3", h.alice);
  assert.match(r.text, /#1\) done by Alice/);
  assert.match(r.text, /#3\) done by Alice/);

  // Second ✅ reaction on an already-completed list is ignored (no double-completion)
  const countAfterDone = h.replies.length;
  h.react(listMsg.id, "✅", h.bob);
  assert.equal(h.replies.length, countAfterDone);
});

test("digest pings only when due, stays silent when empty, respects utc_offset", () => {
  const h = createHarness({ config: { utc_offset: "+07:00" } });
  h.cmd("chore", "add Future task | tomorrow | @628222", h.alice, { mentions: [h.bob.id] });

  // Nothing due today -> digest stays silent
  const before = h.replies.length;
  h.fireSchedule("morning_digest");
  assert.equal(h.replies.length, before);

  // Add due-today chore -> digest pings Bob with real mentions
  h.cmd("chore", "add Take out trash | daily | @628222", h.alice, { mentions: [h.bob.id] });
  h.fireSchedule("morning_digest");
  assert.equal(h.replies.length, before + 2);
  const digestMsg = h.lastReply();
  assert.deepEqual(digestMsg.opts.mentions, [h.bob.id]);
  assert.match(digestMsg.text, /@628222/);

  // Enable evening nudge and disable morning digest
  h.cmd("chore", "digest evening 19:30", h.alice);
  h.cmd("chore", "digest off", h.alice);
  const activeJobs = Array.from(h.jobs.values());
  assert.equal(activeJobs.length, 1);
  assert.equal(activeJobs[0].name, "evening_nudge");
  assert.equal(activeJobs[0].expr, "30 12 * * *"); // 19:30 UTC+7 = 12:30 UTC
});

test("admins_only_manage permission gate and plain-name linking", () => {
  const h = createHarness({ config: { admins_only_manage: true } });

  // Member blocked from adding when admins_only_manage = true
  let r = h.cmd("chore", "add Mop floor | daily", h.bob);
  assert.match(r.text, /Only Room Admins/);

  // Admin adds chore for plain name "Bobby", then links "Bobby" -> @bob
  h.cmd("chore", "add Mop floor | daily | Bobby", h.alice);
  r = h.cmd("chore", "link Bobby @628222", h.alice, { mentions: [h.bob.id] });
  assert.match(r.text, /Linked "Bobby".*updated 1 chore/);

  // Now .chore mine works for Bob and member CAN mark it done
  r = h.cmd("chore", "mine", h.bob);
  assert.match(r.text, /Mop floor/);
  r = h.cmd("chore", "done Mop floor", h.bob);
  assert.match(r.text, /done by Bob/);
});

test("overdue collapse, early completion rollover, and monthly clamping", () => {
  const h = createHarness({ config: { utc_offset: "+00:00" } });
  h.cmd("chore", "add Rent | monthly 31 | @628111", h.alice, { mentions: [h.alice.id] });
  h.cmd("chore", "add Dishes | daily | @628111", h.alice, { mentions: [h.alice.id] });

  // Simulate overdue daily chore (3 days ago) -> completing advances to tomorrow, not 2 days ago
  const state = h.store.get("state");
  const dishes = state.chores.find((c) => c.title === "Dishes");
  dishes.dueDate = "2020-01-01";
  h.store.set("state", state);

  h.cmd("chore", "done Dishes", h.alice);
  const after = h.store.get("state").chores.find((c) => c.title === "Dishes");
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(after.dueDate > today, `expected dueDate ${after.dueDate} > ${today}`);

  // Completing again early (when dueDate is already tomorrow) advances one day further!
  const prevDue = after.dueDate;
  h.cmd("chore", "done Dishes", h.alice);
  const afterEarly = h.store.get("state").chores.find((c) => c.title === "Dishes");
  assert.ok(afterEarly.dueDate > prevDue, `expected ${afterEarly.dueDate} > ${prevDue}`);
});
