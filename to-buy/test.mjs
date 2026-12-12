import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.js";

function createHarness(initialConfig = {}) {
  const store = new Map();
  const config = {
    bought_retention_hours: 48,
    show_added_by: false,
    list_session_hours: 168,
    ...initialConfig,
  };
  const replies = [];
  const sessions = [];
  let sender = { id: "u1", name: "Alice", role: "member", is_admin: false };

  function makeCtx() {
    return {
      pluginId: "to-buy",
      roomId: "room-1",
      roomKind: "group",
      prefix: "!",
      sender: { ...sender },
      config: {
        get: (k) => (Object.prototype.hasOwnProperty.call(config, k) ? config[k] : undefined),
        all: () => ({ ...config }),
      },
      store: {
        get: (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
        set: (k, v) => store.set(k, structuredClone(v)),
        delete: (k) => store.delete(k),
        listKeys: (p) =>
          Array.from(store.keys()).filter((k) => !p || k.startsWith(p)),
      },
      reply: (text) => {
        replies.push({ text, bound: null });
        return `m${replies.length}`;
      },
      replyAndBind: (text, opts) => {
        replies.push({ text, bound: opts });
        sessions.push(opts);
        return { messageId: `m${replies.length}`, sessionId: opts.sessionId };
      },
      log: () => {},
    };
  }

  return {
    setSender(next) {
      sender = { ...sender, ...next };
    },
    setConfig(patch) {
      Object.assign(config, patch);
    },
    getState() {
      return store.get("state") ? structuredClone(store.get("state")) : null;
    },
    setState(s) {
      store.set("state", structuredClone(s));
    },
    lastReply() {
      return replies[replies.length - 1];
    },
    cmd(name, args = "") {
      const argv = args.trim() ? args.trim().split(/\s+/) : [];
      plugin.commands[name](makeCtx(), args, argv);
      return replies[replies.length - 1];
    },
    reply(sessionId, text) {
      plugin.onReply(makeCtx(), { id: sessionId }, { text });
      return replies[replies.length - 1];
    },
  };
}

test("add multi-items, batch & inline #tags, dedup, and grouped list rendering", () => {
  const h = createHarness();

  const r1 = h.cmd("buy", "milk, eggs\nbatteries #costco");
  assert.match(r1.text, /Added #1 milk, #2 eggs, #3 batteries \(#costco\)/);
  assert.match(r1.text, /\(3 to buy\)/);

  const r2 = h.cmd("buy", "#costco paper towels, soap #pharmacy, MILK");
  assert.match(r2.text, /Added #4 paper towels \(#costco\), #5 soap \(#pharmacy\)/);
  assert.match(r2.text, /Already on list: #1 milk/);

  const list = h.cmd("tobuy");
  assert.equal(list.bound.sessionId, "list");
  assert.equal(list.bound.singleUse, false);
  assert.equal(list.bound.ttlSeconds, 168 * 3600);
  // Untagged appear before alphabetical #costco and #pharmacy
  const idxMilk = list.text.indexOf("#1 milk");
  const idxCostco = list.text.indexOf("*#costco*");
  const idxPharm = list.text.indexOf("*#pharmacy*");
  assert.ok(idxMilk < idxCostco && idxCostco < idxPharm);

  // Bare !buy shows the list too
  const bareBuy = h.cmd("buy");
  assert.equal(bareBuy.bound.sessionId, "list");
  assert.match(bareBuy.text, /#1 milk/);

  // Filter by #tag and bare tag
  const filt1 = h.cmd("tobuy", "#costco");
  assert.equal(filt1.bound.sessionId, "list:costco");
  assert.match(filt1.text, /#3 batteries/);
  assert.match(filt1.text, /#4 paper towels/);
  assert.doesNotMatch(filt1.text, /#1 milk/);

  const filt2 = h.cmd("tobuy", "pharmacy");
  assert.equal(filt2.bound.sessionId, "list:pharmacy");
  assert.match(filt2.text, /#5 soap/);
});

test("bought check-off by IDs, unambiguous name, ambiguity check, #tag, and all", () => {
  const h = createHarness();
  h.cmd("buy", "whole milk, oat milk, eggs, #costco olive oil, #costco napkins");

  // Ambiguous substring refuses to guess
  const amb = h.cmd("bought", "milk");
  assert.match(amb.text, /Multiple matches for "milk"/);
  assert.equal(h.getState().active.length, 5);

  // Exact/unambiguous substring works
  const one = h.cmd("bought", "oat milk");
  assert.match(one.text, /Bought #2 oat milk \(4 left\)/);

  // Space-separated IDs work
  const ids = h.cmd("bought", "1 3");
  assert.match(ids.text, /Bought #1 whole milk, #3 eggs \(2 left\)/);

  // Tag bulk check-off
  const byTag = h.cmd("bought", "#costco");
  assert.match(byTag.text, /Bought #4 olive oil, #5 napkins \(0 left\)/);

  // Re-adding a recently bought item restores it and preserves tag unless overridden
  const restore1 = h.cmd("buy", "olive oil");
  assert.match(restore1.text, /Re-added #4 olive oil \(#costco\)/);
  assert.equal(h.getState().active.find((i) => i.id === 4).tag, "costco");

  const restore2 = h.cmd("buy", "napkins #target");
  assert.match(restore2.text, /Re-added #5 napkins \(#target\)/);
  assert.equal(h.getState().active.find((i) => i.id === 5).tag, "target");

  // !bought all clears active into bought
  const all = h.cmd("bought", "all");
  assert.match(all.text, /\(0 left\)/);
  assert.equal(h.getState().active.length, 0);
});

test("recently bought view, !tobuy all, unbuy, clear, and ID reset when empty", () => {
  const h = createHarness();
  h.setSender({ id: "u2", name: "Bob" });
  h.cmd("buy", "bread, butter");
  h.cmd("bought", "1");

  const boughtView = h.cmd("tobuy", "bought");
  assert.match(boughtView.text, /~bread~/);
  assert.match(boughtView.text, /Bob/);

  const allView = h.cmd("tobuy", "all");
  assert.match(allView.text, /#2 butter/);
  assert.match(allView.text, /~bread~/);

  const undone = h.cmd("tobuy", "unbuy 1");
  assert.match(undone.text, /Moved back to list: #1 bread/);
  assert.equal(h.getState().active.length, 2);
  assert.equal(h.getState().bought.length, 0);

  // Buy both and clear -> nextId resets to 1
  h.cmd("bought", "all");
  const cleared = h.cmd("tobuy", "clear");
  assert.match(cleared.text, /Cleared 2 recently bought items/);
  assert.equal(h.getState().nextId, 1);

  const fresh = h.cmd("buy", "apples");
  assert.match(fresh.text, /Added #1 apples/);
});

test("edit and tag subcommands preserve or clear tags properly", () => {
  const h = createHarness();
  h.cmd("buy", "#costco milk, eggs");

  // Edit text without #tag preserves existing #costco tag
  const e1 = h.cmd("tobuy", "edit 1 2L oat milk");
  assert.match(e1.text, /Updated #1 2L oat milk \(#costco\)/);

  // Edit text with #tag updates tag
  const e2 = h.cmd("tobuy", "edit 1 2L oat milk #aldi");
  assert.match(e2.text, /Updated #1 2L oat milk \(#aldi\)/);

  // Duplicate active text on edit is rejected
  const dup = h.cmd("tobuy", "edit 2 2L oat milk");
  assert.match(dup.text, /Already on list as #1/);

  // Tag & untag
  const t1 = h.cmd("tobuy", "tag 2 produce");
  assert.match(t1.text, /Tagged #2 eggs as \*#produce\*/);

  const t2 = h.cmd("tobuy", "tag 2");
  assert.match(t2.text, /Untagged #2 eggs/);
  assert.equal(h.getState().active.find((i) => i.id === 2).tag, null);
});

test("quoted-reply shortcuts on unfiltered and filtered lists", () => {
  const h = createHarness();
  h.cmd("buy", "milk, eggs, #costco batteries");

  // Check off via quoted reply
  const rBuy = h.reply("list", "1, 2");
  assert.match(rBuy.text, /Bought #1 milk, #2 eggs/);

  // Undo via quoted reply
  const rUndo = h.reply("list", "u 1");
  assert.match(rUndo.text, /Moved back to list: #1 milk/);

  // Add via quoted reply to filtered list inherits #costco unless overridden
  const rAdd = h.reply("list:costco", "+ paper towels, apples #produce");
  assert.match(rAdd.text, /Added #4 paper towels \(#costco\), #5 apples \(#produce\)/);

  // Remove via quoted reply
  const rRm = h.reply("list", "- 5");
  assert.match(rRm.text, /Removed #5 apples/);

  // Unrecognized quoted reply gives 1-line hint
  const rHint = h.reply("list", "mlik");
  assert.match(rHint.text, /Couldn't match "mlik"/);
  assert.match(rHint.text, /\+ item/);
});

test("wipe requires admin + confirmation and preserves staples", () => {
  const h = createHarness();
  h.cmd("buy", "milk, eggs");
  h.cmd("staples", "add milk, bread #bakery");

  // Non-admin rejected
  const denied = h.cmd("tobuy", "wipe");
  assert.match(denied.text, /Only Room Admins/);

  // Admin gets single-use confirmation prompt bound to them
  h.setSender({ id: "admin1", name: "Mom", role: "room_admin", is_admin: true });
  const prompt = h.cmd("tobuy", "wipe");
  assert.equal(prompt.bound.sessionId, "wipe");
  assert.equal(prompt.bound.onlyUserId, "admin1");
  assert.equal(prompt.bound.singleUse, true);
  assert.equal(prompt.bound.ttlSeconds, 60);

  // Non-confirm cancels
  const cancelled = h.reply("wipe", "no");
  assert.match(cancelled.text, /Wipe cancelled/);
  assert.equal(h.getState().active.length, 2);

  // Confirm wipes active + bought but keeps staples
  h.cmd("bought", "1");
  const wiped = h.reply("wipe", "confirm");
  assert.match(wiped.text, /Wiped 1 active and 1 bought/);
  assert.equal(h.getState().active.length, 0);
  assert.equal(h.getState().bought.length, 0);
  assert.equal(h.getState().staples.length, 2);

  // Direct !tobuy wipe confirm also works
  h.cmd("buy", "juice");
  const direct = h.cmd("tobuy", "wipe confirm");
  assert.match(direct.text, /Wiped 1 active and 0 bought/);
  assert.equal(h.getState().staples.length, 2);
});

test("staples add, view, load by #tag/ids/all, quote-reply pick, and rm", () => {
  const h = createHarness();
  const added = h.cmd("staples", "add milk, eggs, #costco paper towels");
  assert.match(added.text, /Saved staples: #1 milk, #2 eggs, #3 paper towels \(#costco\)/);

  const view = h.cmd("staples");
  assert.equal(view.bound.sessionId, "staples");
  assert.match(view.text, /#3 paper towels #costco/);

  // Load by tag
  const loadTag = h.cmd("staples", "load #costco");
  assert.match(loadTag.text, /Added #1 paper towels \(#costco\)/);

  // Quote-reply 'all' skips already-active paper towels
  const loadAll = h.reply("staples", "all");
  assert.match(loadAll.text, /Added #2 milk, #3 eggs/);
  assert.match(loadAll.text, /Already on list: #1 paper towels/);

  // Remove staple
  const rm = h.cmd("staples", "rm 2");
  assert.match(rm.text, /Removed staple: #2 eggs/);
  assert.equal(h.getState().staples.length, 2);
});

test("lazy bought-item pruning, show_added_by config, and soft caps", () => {
  const h = createHarness({ bought_retention_hours: 24, show_added_by: true });
  h.cmd("buy", "milk, bread");
  h.cmd("bought", "1");

  // Backdate boughtAt by 25 hours -> pruned lazily on next read
  const st = h.getState();
  st.bought[0].boughtAt = Date.now() - 25 * 3600 * 1000;
  h.setState(st);

  const list = h.cmd("tobuy");
  assert.match(list.text, /#2 bread _\(Alice\)_/);
  assert.doesNotMatch(list.text, /recently bought/);
  assert.equal(h.getState().bought.length, 0);

  // Item length cap and invalid tag checks
  const tooLong = h.cmd("buy", "x".repeat(161));
  assert.match(tooLong.text, /too long/i);

  const badTag = h.cmd("buy", "#bad!tag milk");
  assert.match(badTag.text, /Invalid tag/);
});
