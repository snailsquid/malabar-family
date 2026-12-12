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
  let storeWrites = 0;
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
        set: (k, v) => {
          storeWrites += 1;
          store.set(k, structuredClone(v));
        },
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
    getStoreWrites() {
      return storeWrites;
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
  assert.match(r1.text, /Added #1 milk, #2 eggs, #3 batteries \(#costco\) \(3 to buy\)/);

  const r2 = h.cmd("buy", "#costco paper towels, soap #pharmacy, MILK");
  assert.match(
    r2.text,
    /Added #4 paper towels \(#costco\), #5 soap \(#pharmacy\) \(5 to buy\)\nAlready on list: #1 milk/
  );

  const list = h.cmd("tobuy");
  assert.equal(list.bound.sessionId, "list");
  assert.equal(list.bound.singleUse, false);
  assert.equal(list.bound.ttlSeconds, 168 * 3600);
  const idxMilk = list.text.indexOf("#1 milk");
  const idxCostco = list.text.indexOf("*#costco*");
  const idxPharm = list.text.indexOf("*#pharmacy*");
  assert.ok(idxMilk < idxCostco && idxCostco < idxPharm);

  const bareBuy = h.cmd("buy");
  assert.equal(bareBuy.bound.sessionId, "list");
  assert.match(bareBuy.text, /#1 milk/);

  const filt1 = h.cmd("tobuy", "#costco");
  assert.equal(filt1.bound.sessionId, "list:costco");
  assert.match(filt1.text, /#3 batteries/);
  assert.match(filt1.text, /#4 paper towels/);
  assert.doesNotMatch(filt1.text, /#1 milk/);

  const filt2 = h.cmd("tobuy", "pharmacy");
  assert.equal(filt2.bound.sessionId, "list:pharmacy");
  assert.match(filt2.text, /#5 soap/);
});

test("in-batch duplicates, comma-after-tag, dangling tag, and pure-digit #item handling", () => {
  const h = createHarness();

  const dupBatch = h.cmd("buy", "milk, MILK, #2 pencils");
  assert.match(dupBatch.text, /Added #1 milk, #2 #2 pencils \(2 to buy\)/);
  assert.doesNotMatch(dupBatch.text, /Already on list/);
  assert.equal(h.getState().active[1].tag, null);

  const writesBefore = h.getStoreWrites();
  const dupExisting = h.cmd("buy", "milk, milk, MILK");
  assert.equal(dupExisting.text, "Already on list: #1 milk");
  assert.equal(h.getStoreWrites(), writesBefore);

  const commaLeadTag = h.cmd("buy", "#costco, olive oil, napkins");
  assert.match(
    commaLeadTag.text,
    /Added #3 olive oil \(#costco\), #4 napkins \(#costco\) \(4 to buy\)/
  );

  const dangling = h.cmd("buy", "bread, #costco");
  assert.match(dangling.text, /Tag "#costco" has no item text/);

  const trailingToBuy = h.cmd("tobuy", "#costco paper");
  assert.equal(trailingToBuy.bound, null);
  assert.match(trailingToBuy.text, /!buy #costco paper/);

  const typo = h.cmd("tobuy", "hlep");
  assert.equal(typo.bound, null);
  assert.match(typo.text, /Unknown subcommand "hlep"/);
});

test("bought check-off by IDs, #IDs, newlines, unambiguous name, #tag, and all", () => {
  const h = createHarness();
  h.cmd("buy", "whole milk, oat milk, eggs, #costco olive oil, #costco napkins");

  const amb = h.cmd("bought", "milk");
  assert.match(amb.text, /Multiple matches for "milk"/);
  assert.equal(h.getState().active.length, 5);

  const one = h.cmd("bought", "oat milk");
  assert.match(one.text, /Bought #2 oat milk \(4 left\)/);

  const hashId = h.cmd("bought", "#1");
  assert.match(hashId.text, /Bought #1 whole milk \(3 left\)/);

  const nlNames = h.cmd("bought", "eggs\nolive oil");
  assert.match(nlNames.text, /Bought #3 eggs, #4 olive oil \(1 left\)/);

  const byTag = h.cmd("bought", "#costco");
  assert.match(byTag.text, /Bought #5 napkins \(0 left\)/);

  const restore1 = h.cmd("buy", "olive oil");
  assert.match(restore1.text, /Re-added #4 olive oil \(#costco\) \(1 to buy\)/);
  assert.equal(h.getState().active.find((i) => i.id === 4).tag, "costco");

  const restore2 = h.cmd("buy", "napkins #target");
  assert.match(restore2.text, /Re-added #5 napkins \(#target\) \(2 to buy\)/);
  assert.equal(h.getState().active.find((i) => i.id === 5).tag, "target");

  const all = h.cmd("bought", "all");
  assert.match(all.text, /\(0 left\)/);
  assert.equal(h.getState().active.length, 0);
});

test("recently bought view, !tobuy all binding, unbuy, rm across active+bought, clear, and ID reset", () => {
  const h = createHarness();
  h.setSender({ id: "u2", name: "Bob" });
  h.cmd("buy", "bread, butter, cheese");
  h.cmd("bought", "1\n2");

  const boughtView = h.cmd("tobuy", "bought");
  assert.match(boughtView.text, /~bread~/);
  assert.match(boughtView.text, /Bob/);

  const allView = h.cmd("tobuy", "all");
  assert.equal(allView.bound.sessionId, "list");
  assert.match(allView.text, /#3 cheese/);
  assert.match(allView.text, /~bread~/);

  const rmMixed = h.cmd("tobuy", "rm #3\n#2");
  assert.match(rmMixed.text, /Removed #3 cheese, #2 butter \(0 to buy\)/);

  const allOnlyBought = h.cmd("tobuy", "all");
  assert.equal(allOnlyBought.bound.sessionId, "list");
  assert.match(allOnlyBought.text, /~bread~/);

  const undone = h.cmd("tobuy", "unbuy #1");
  assert.match(undone.text, /Moved back to list: #1 bread \(1 to buy\)/);
  assert.equal(h.getState().active.length, 1);
  assert.equal(h.getState().bought.length, 0);

  h.cmd("bought", "all");
  const cleared = h.cmd("tobuy", "clear");
  assert.match(cleared.text, /Cleared 1 recently bought item\./);
  assert.equal(h.getState().nextId, 1);

  const fresh = h.cmd("buy", "apples");
  assert.match(fresh.text, /Added #1 apples \(1 to buy\)/);
});

test("edit, tag, duplicate-active unbuy guard, and bought deduplication", () => {
  const h = createHarness();
  h.cmd("buy", "#costco milk, eggs");

  const e1 = h.cmd("tobuy", "edit #1 2L oat milk");
  assert.match(e1.text, /Updated #1 2L oat milk \(#costco\)/);

  const e2 = h.cmd("tobuy", "edit 1 2L oat milk #aldi");
  assert.match(e2.text, /Updated #1 2L oat milk \(#aldi\)/);

  const dup = h.cmd("tobuy", "edit 2 2L oat milk");
  assert.match(dup.text, /Already on list as #1/);

  const t1 = h.cmd("tobuy", "tag #2 produce");
  assert.match(t1.text, /Tagged #2 eggs as \*#produce\*/);

  const badNumTag = h.cmd("tobuy", "tag 2 123");
  assert.match(badNumTag.text, /Invalid tag/);

  const t2 = h.cmd("tobuy", "tag 2");
  assert.match(t2.text, /Untagged #2 eggs/);
  assert.equal(h.getState().active.find((i) => i.id === 2).tag, null);

  h.cmd("bought", "1");
  const editBought = h.cmd("tobuy", "edit 1 whole milk");
  assert.match(editBought.text, /in recently bought/);

  const tagBought = h.cmd("tobuy", "tag 1 dairy");
  assert.match(tagBought.text, /Tagged #1 2L oat milk as \*#dairy\*/);

  h.cmd("tobuy", "edit 2 2L oat milk");
  const unbuyDup = h.cmd("tobuy", "unbuy 1");
  assert.match(unbuyDup.text, /Already on list: #2 2L oat milk/);

  h.cmd("bought", "2");
  assert.equal(h.getState().bought.length, 1);
  assert.equal(h.getState().bought[0].id, 2);
});

test("quoted-reply shortcuts, short-query safety, and filtered list isolation", () => {
  const h = createHarness();
  h.cmd("buy", "whole milk, bok choy, #costco oat milk, #costco batteries");

  const shortOk = h.reply("list", "ok");
  assert.match(shortOk.text, /Couldn't match "ok"/);
  assert.equal(h.getState().active.length, 4);

  const shortK = h.reply("list", "k");
  assert.match(shortK.text, /Couldn't match "k"/);
  assert.equal(h.getState().active.length, 4);

  const scopedMilk = h.reply("list:costco", "milk");
  assert.match(scopedMilk.text, /Bought #3 oat milk \(3 left\)/);

  const crossTag = h.reply("list:costco", "whole milk");
  assert.match(crossTag.text, /Couldn't match "whole milk"/);
  assert.equal(h.getState().active.length, 3);

  const scopedAll = h.reply("list:costco", "all");
  assert.match(scopedAll.text, /Bought #4 batteries \(2 left\)/);

  const rUnbuy = h.reply("list", "unbuy #3");
  assert.match(rUnbuy.text, /Moved back to list: #3 oat milk \(3 to buy\)/);

  const rBuy = h.reply("list", "#1, 2");
  assert.match(rBuy.text, /Bought #1 whole milk, #2 bok choy \(1 left\)/);

  const rUndo = h.reply("list", "u 1");
  assert.match(rUndo.text, /Moved back to list: #1 whole milk \(2 to buy\)/);

  const rAdd = h.reply("list:costco", "+ paper towels, apples #produce");
  assert.match(
    rAdd.text,
    /Added #5 paper towels \(#costco\), #6 apples \(#produce\) \(4 to buy\)/
  );

  const rRm = h.reply("list", "- #6");
  assert.match(rRm.text, /Removed #6 apples \(3 to buy\)/);

  const rHint = h.reply("list", "mlik");
  assert.match(rHint.text, /Couldn't match "mlik"/);
  assert.match(rHint.text, /\+ item/);
});

test("wipe requires admin + confirmation, blocks demoted admin on reply, and preserves staples", () => {
  const h = createHarness();
  h.cmd("buy", "milk, eggs");
  h.cmd("staples", "add milk, bread #bakery");

  const denied = h.cmd("tobuy", "wipe");
  assert.match(denied.text, /Only Room Admins/);

  h.setSender({ id: "admin1", name: "Mom", role: "room_admin", is_admin: true });
  const prompt = h.cmd("tobuy", "wipe");
  assert.equal(prompt.bound.sessionId, "wipe");
  assert.equal(prompt.bound.onlyUserId, "admin1");
  assert.equal(prompt.bound.singleUse, true);
  assert.equal(prompt.bound.ttlSeconds, 60);

  h.setSender({ id: "admin1", name: "Mom", role: "member", is_admin: false });
  const demoted = h.reply("wipe", "confirm");
  assert.match(demoted.text, /Only Room Admins/);
  assert.equal(h.getState().active.length, 2);

  h.setSender({ id: "admin1", name: "Mom", role: "room_admin", is_admin: true });
  const cancelled = h.reply("wipe", "no");
  assert.match(cancelled.text, /Wipe cancelled/);
  assert.equal(h.getState().active.length, 2);

  h.cmd("bought", "1");
  const wiped = h.reply("wipe", "confirm");
  assert.match(wiped.text, /Wiped 1 active and 1 bought/);
  assert.equal(h.getState().active.length, 0);
  assert.equal(h.getState().bought.length, 0);
  assert.equal(h.getState().staples.length, 2);

  h.cmd("buy", "juice");
  const direct = h.cmd("tobuy", "wipe confirm");
  assert.match(direct.text, /Wiped 1 active and 0 bought/);
  assert.equal(h.getState().staples.length, 2);
});

test("staples add dedup, #id and newline load, quote-reply pick, and rm", () => {
  const h = createHarness();
  const added = h.cmd("staples", "add milk, MILK, eggs, #costco paper towels");
  assert.match(added.text, /Saved staples: #1 milk, #2 eggs, #3 paper towels \(#costco\)/);

  const writesBefore = h.getStoreWrites();
  const dupStaple = h.cmd("staples", "add milk, milk");
  assert.equal(dupStaple.text, "Already in staples: #1 milk");
  assert.equal(h.getStoreWrites(), writesBefore);

  const view = h.cmd("staples");
  assert.equal(view.bound.sessionId, "staples");
  assert.match(view.text, /#3 paper towels #costco/);

  const loadHashId = h.cmd("staples", "load #1");
  assert.match(loadHashId.text, /Added #1 milk \(1 to buy\)/);

  const loadNewline = h.cmd("staples", "load eggs\npaper towels");
  assert.match(loadNewline.text, /Added #2 eggs, #3 paper towels \(#costco\) \(3 to buy\)/);

  h.cmd("tobuy", "rm 1 2");
  const loadAll = h.reply("staples", "all");
  assert.match(
    loadAll.text,
    /Added #4 milk, #5 eggs \(3 to buy\)\nAlready on list: #3 paper towels/
  );

  const rm = h.cmd("staples", "rm #2");
  assert.match(rm.text, /Removed staple: #2 eggs/);
  assert.equal(h.getState().staples.length, 2);
});

test("config handling, lazy bought pruning, and soft caps", () => {
  const h = createHarness({
    bought_retention_hours: null,
    show_added_by: true,
    list_session_hours: 0,
  });
  h.cmd("buy", "milk, bread");
  h.cmd("bought", "1");

  const st = h.getState();
  st.bought[0].boughtAt = Date.now() - 49 * 3600 * 1000;
  h.setState(st);

  const list = h.cmd("tobuy");
  assert.match(list.text, /#2 bread _\(Alice\)_/);
  assert.doesNotMatch(list.text, /recently bought/);
  assert.equal(list.bound.ttlSeconds, 168 * 3600);

  h.setConfig({ bought_retention_hours: 0, list_session_hours: 99999 });
  h.cmd("bought", "2");
  const st0 = h.getState();
  st0.bought[0].boughtAt = Date.now() - 500 * 3600 * 1000;
  h.setState(st0);
  const kept = h.cmd("tobuy", "bought");
  assert.match(kept.text, /~bread~/);
  assert.equal(kept.bound.ttlSeconds, 8760 * 3600);

  h.setConfig({ list_session_hours: -5 });
  const clampedNeg = h.cmd("tobuy", "bought");
  assert.equal(clampedNeg.bound.ttlSeconds, 168 * 3600);

  const tooLong = h.cmd("buy", "x".repeat(161));
  assert.match(tooLong.text, /too long/i);

  const badTag = h.cmd("buy", "#bad!tag milk");
  assert.match(badTag.text, /Invalid tag/);

  const longTag = h.cmd("buy", "#" + "a".repeat(25) + " milk");
  assert.match(longTag.text, /Invalid tag/);
});

test("soft caps for MAX_ACTIVE, MAX_BOUGHT eviction, and MAX_STAPLES", () => {
  const h = createHarness({ bought_retention_hours: 0 });
  const now = Date.now();
  const active = [];
  for (let i = 1; i <= 200; i++) {
    active.push({ id: i, text: `item-${i}`, tag: null, addedBy: "Alice", addedAt: now });
  }
  const bought = [];
  for (let i = 201; i <= 400; i++) {
    bought.push({
      id: i,
      text: `old-${i}`,
      tag: null,
      addedBy: "Alice",
      addedAt: now - 10000,
      boughtBy: "Alice",
      boughtAt: now - (500 - i) * 1000,
    });
  }
  const staples = [];
  for (let i = 1; i <= 100; i++) {
    staples.push({ id: i, text: `staple-${i}`, tag: null, addedBy: "Alice", addedAt: now });
  }
  h.setState({ nextId: 401, active, bought, nextStapleId: 101, staples });

  const capBuy = h.cmd("buy", "overflow-item");
  assert.match(capBuy.text, /Active list cap reached \(200 items\)/);
  assert.equal(h.getState().active.length, 200);

  const capUnbuy = h.cmd("tobuy", "unbuy 201");
  assert.match(capUnbuy.text, /Active list cap reached \(200 items\)/);
  assert.equal(h.getState().active.length, 200);

  const capStaple = h.cmd("staples", "add overflow-staple");
  assert.match(capStaple.text, /Staples cap reached \(100 items\)/);
  assert.equal(h.getState().staples.length, 100);

  h.cmd("bought", "1");
  assert.equal(h.getState().bought.length, 200);
  assert.equal(h.getState().bought.some((i) => i.id === 201), false);
  assert.equal(h.getState().bought.some((i) => i.id === 1), true);
});
