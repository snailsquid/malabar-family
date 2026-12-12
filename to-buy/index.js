const MAX_ACTIVE = 200;
const MAX_BOUGHT = 200;
const MAX_STAPLES = 100;
const MAX_ITEM_LEN = 160;
const MAX_TAG_LEN = 24;
const TAG_RE = /^(?![0-9]+$)[a-z0-9_-]{1,24}$/;
const RESERVED_TOBUY = new Set([
  "bought",
  "all",
  "edit",
  "tag",
  "rm",
  "remove",
  "del",
  "delete",
  "unbuy",
  "undo",
  "clear",
  "wipe",
  "help",
]);

function norm(s) {
  return String(s || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function cleanText(s) {
  return String(s || "")
    .trim()
    .replace(/\s+/g, " ");
}

function senderName(ctx) {
  return (ctx.sender && ctx.sender.name) || "Someone";
}

function parseFiniteNumber(val) {
  if (val === undefined || val === null || val === "" || typeof val === "boolean") {
    return NaN;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function getConfig(ctx) {
  const rawRetention = parseFiniteNumber(ctx.config.get("bought_retention_hours"));
  const boughtRetentionHours = rawRetention >= 0 ? rawRetention : 48;

  const showAddedBy = Boolean(ctx.config.get("show_added_by"));

  const rawSessionHours = parseFiniteNumber(ctx.config.get("list_session_hours"));
  const clampedHours =
    rawSessionHours > 0 ? Math.min(8760, Math.max(1, rawSessionHours)) : 168;

  return {
    boughtRetentionHours,
    showAddedBy,
    listSessionSecs: Math.round(clampedHours * 3600),
  };
}

function parseIdToken(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^#?(\d+)$/);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

function normalizeTag(raw) {
  const stripped = String(raw || "")
    .trim()
    .replace(/^#/, "")
    .toLowerCase();
  if (!stripped || stripped.length > MAX_TAG_LEN || !TAG_RE.test(stripped)) {
    return null;
  }
  return stripped;
}

function invalidTagMessage(rawTag) {
  return `Invalid tag "${rawTag}". Use 1–${MAX_TAG_LEN} letters, digits, "-" or "_" (cannot be numbers only).`;
}

function extractInlineTag(chunk) {
  let found = null;
  let invalid = null;
  const cleaned = chunk.replace(/(^|\s)#([^\s]+)/g, (match, lead, rawTag) => {
    if (/^\d+$/.test(rawTag)) {
      return match;
    }
    const valid = normalizeTag(rawTag);
    if (!valid) {
      invalid = "#" + rawTag;
      return match;
    }
    found = valid;
    return lead;
  });
  return {
    text: cleanText(cleaned),
    tag: found,
    invalidTag: invalid,
  };
}

function parseItemBatch(raw, defaultTag = null) {
  let input = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!input) {
    return { items: [], error: null };
  }

  let batchTag = null;
  const leadMatch = input.match(/^#([^\s,]+)(?:[\s,]+([\s\S]*))?$/);
  if (leadMatch && !/^\d+$/.test(leadMatch[1])) {
    const valid = normalizeTag(leadMatch[1]);
    if (!valid) {
      return {
        items: [],
        error: invalidTagMessage("#" + leadMatch[1]),
      };
    }
    batchTag = valid;
    input = (leadMatch[2] || "").trim();
    if (!input) {
      return {
        items: [],
        error: `Please provide at least one item after #${batchTag}.`,
      };
    }
  }

  const parts = input.split(/[\n,]+/);
  const items = [];
  const seenKeys = new Set();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const { text, tag, invalidTag } = extractInlineTag(trimmed);
    if (invalidTag) {
      return {
        items: [],
        error: invalidTagMessage(invalidTag),
      };
    }
    if (!text) {
      if (tag) {
        return {
          items: [],
          error: `Tag "#${tag}" has no item text. Put #${tag} before the items or next to an item.`,
        };
      }
      continue;
    }
    if (text.length > MAX_ITEM_LEN) {
      return {
        items: [],
        error: `Item is too long (max ${MAX_ITEM_LEN} chars): "${text.slice(0, 40)}..."`,
      };
    }
    const key = norm(text);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const effectiveTag = tag || batchTag || defaultTag || null;
    items.push({
      text,
      tag: effectiveTag,
      hasExplicitTag: Boolean(tag || batchTag || defaultTag),
    });
  }

  return { items, error: null };
}

function loadState(ctx, cfg) {
  const raw = ctx.store.get("state");
  const state =
    raw && typeof raw === "object"
      ? {
          nextId: Number.isInteger(raw.nextId) && raw.nextId >= 1 ? raw.nextId : 1,
          active: Array.isArray(raw.active) ? raw.active : [],
          bought: Array.isArray(raw.bought) ? raw.bought : [],
          nextStapleId:
            Number.isInteger(raw.nextStapleId) && raw.nextStapleId >= 1
              ? raw.nextStapleId
              : 1,
          staples: Array.isArray(raw.staples) ? raw.staples : [],
        }
      : { nextId: 1, active: [], bought: [], nextStapleId: 1, staples: [] };

  let dirty = false;
  if (cfg.boughtRetentionHours > 0 && state.bought.length > 0) {
    const cutoff = Date.now() - cfg.boughtRetentionHours * 3600 * 1000;
    const kept = state.bought.filter(
      (item) => typeof item.boughtAt !== "number" || item.boughtAt > cutoff
    );
    if (kept.length !== state.bought.length) {
      state.bought = kept;
      dirty = true;
    }
  }

  if (state.active.length === 0 && state.bought.length === 0 && state.nextId !== 1) {
    state.nextId = 1;
    dirty = true;
  }
  if (state.staples.length === 0 && state.nextStapleId !== 1) {
    state.nextStapleId = 1;
    dirty = true;
  }

  if (dirty) {
    saveState(ctx, state);
  }
  return state;
}

function saveState(ctx, state) {
  if (state.active.length === 0 && state.bought.length === 0) {
    state.nextId = 1;
  }
  if (state.staples.length === 0) {
    state.nextStapleId = 1;
  }
  ctx.store.set("state", state);
}

function formatRelTime(ts) {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "";
  const secs = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (secs < 60) return "just now";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function fmtItemRef(item) {
  const tagSuffix = item.tag ? ` (#${item.tag})` : "";
  return `#${item.id} ${item.text}${tagSuffix}`;
}

function resolveTargets(items, rawQuery) {
  const trimmed = String(rawQuery || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!trimmed) {
    return { matched: [], notFound: [], notFoundRaw: [], ambiguous: [] };
  }

  let queries;
  if (/^#?\d+(?:[\s,]+#?\d+)*$/.test(trimmed)) {
    queries = trimmed.split(/[\s,]+/).filter(Boolean);
  } else {
    queries = trimmed
      .split(/[\n,]+/)
      .map((s) => cleanText(s))
      .filter(Boolean);
  }

  const seen = new Set();
  const matched = [];
  const notFound = [];
  const notFoundRaw = [];
  const ambiguous = [];

  for (const q of queries) {
    const id = parseIdToken(q);
    if (id !== null) {
      const hit = items.find((i) => i.id === id);
      if (hit) {
        if (!seen.has(hit.id)) {
          seen.add(hit.id);
          matched.push(hit);
        }
      } else {
        notFound.push("#" + id);
        notFoundRaw.push("#" + id);
      }
      continue;
    }

    const qNorm = norm(q);
    const exact = items.filter((i) => norm(i.text) === qNorm);
    if (exact.length === 1) {
      if (!seen.has(exact[0].id)) {
        seen.add(exact[0].id);
        matched.push(exact[0]);
      }
      continue;
    }

    const sub =
      qNorm.length >= 3
        ? items.filter((i) => norm(i.text).includes(qNorm))
        : [];
    if (sub.length === 1) {
      if (!seen.has(sub[0].id)) {
        seen.add(sub[0].id);
        matched.push(sub[0]);
      }
    } else if (sub.length > 1) {
      ambiguous.push({ query: q, matches: sub });
    } else {
      notFound.push(`"${q}"`);
      notFoundRaw.push(q);
    }
  }

  return { matched, notFound, notFoundRaw, ambiguous };
}

function addItemsToState(state, parsedItems, who, now) {
  const added = [];
  const restored = [];
  const skipped = [];
  const skippedIds = new Set();
  let capReached = false;

  for (const entry of parsedItems) {
    const key = norm(entry.text);
    const existingActive = state.active.find((i) => norm(i.text) === key);
    if (existingActive) {
      if (!skippedIds.has(existingActive.id)) {
        skippedIds.add(existingActive.id);
        skipped.push(existingActive);
      }
      continue;
    }

    if (state.active.length >= MAX_ACTIVE) {
      capReached = true;
      break;
    }

    const boughtIdx = state.bought.findIndex((i) => norm(i.text) === key);
    if (boughtIdx >= 0) {
      const prev = state.bought.splice(boughtIdx, 1)[0];
      const item = {
        id: prev.id,
        text: entry.text,
        tag: entry.hasExplicitTag ? entry.tag : prev.tag || null,
        addedBy: who,
        addedAt: now,
      };
      state.active.push(item);
      restored.push(item);
      continue;
    }

    const item = {
      id: state.nextId++,
      text: entry.text,
      tag: entry.tag || null,
      addedBy: who,
      addedAt: now,
    };
    state.active.push(item);
    added.push(item);
  }

  return { added, restored, skipped, capReached };
}

function formatAddSummary(result, activeCount) {
  const lines = [];
  if (result.added.length > 0) {
    lines.push(`🛒 Added ${result.added.map(fmtItemRef).join(", ")}`);
  }
  if (result.restored.length > 0) {
    lines.push(`🔄 Re-added ${result.restored.map(fmtItemRef).join(", ")}`);
  }
  if (lines.length > 0) {
    lines[lines.length - 1] += ` (${activeCount} to buy)`;
  }
  if (result.skipped.length > 0) {
    lines.push(
      `Already on list: ${result.skipped.map((i) => `#${i.id} ${i.text}`).join(", ")}`
    );
  }
  if (result.capReached) {
    lines.push(`⚠️ Active list cap reached (${MAX_ACTIVE} items). Check off or remove items first.`);
  }
  return lines.join("\n");
}

function markItemsBought(state, itemsToBuy, who, now) {
  const idSet = new Set(itemsToBuy.map((i) => i.id));
  const moved = [];
  state.active = state.active.filter((item) => {
    if (idSet.has(item.id)) {
      const key = norm(item.text);
      state.bought = state.bought.filter((b) => norm(b.text) !== key);
      const boughtItem = {
        id: item.id,
        text: item.text,
        tag: item.tag || null,
        addedBy: item.addedBy,
        addedAt: item.addedAt,
        boughtBy: who,
        boughtAt: now,
      };
      state.bought.push(boughtItem);
      moved.push(boughtItem);
      return false;
    }
    return true;
  });

  if (state.bought.length > MAX_BOUGHT) {
    state.bought.sort((a, b) => (a.boughtAt || 0) - (b.boughtAt || 0));
    state.bought = state.bought.slice(state.bought.length - MAX_BOUGHT);
  }
  return moved;
}

function formatAmbiguous(ambiguous) {
  return ambiguous
    .map(
      (a) =>
        `Multiple matches for "${a.query}": ${a.matches
          .map((m) => `#${m.id} ${m.text}`)
          .join(", ")} — pick by ID.`
    )
    .join("\n");
}

function handleBuyCheckoff(ctx, state, rawQuery, opts = {}) {
  const trimmed = String(rawQuery || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!trimmed) {
    ctx.reply(`Usage: \`${ctx.prefix}bought <ids/names | #tag | all>\``);
    return;
  }

  const pool = opts.filterTag
    ? state.active.filter((i) => i.tag === opts.filterTag)
    : state.active;

  let toBuy = [];
  let notFound = [];
  let ambiguous = [];

  if (trimmed.toLowerCase() === "all") {
    toBuy = pool.slice();
    if (toBuy.length === 0) {
      ctx.reply(
        opts.filterTag
          ? `No active items tagged *#${opts.filterTag}* to check off.`
          : "Shopping list is already empty."
      );
      return;
    }
  } else if (/^#[^\s,]+$/.test(trimmed) && parseIdToken(trimmed) === null) {
    const tag = normalizeTag(trimmed);
    if (!tag) {
      ctx.reply(invalidTagMessage(trimmed));
      return;
    }
    toBuy = state.active.filter((i) => i.tag === tag);
    if (toBuy.length === 0) {
      ctx.reply(`No active items tagged *#${tag}*.`);
      return;
    }
  } else {
    const res = resolveTargets(pool, trimmed);
    toBuy = res.matched;
    notFound = res.notFound;
    ambiguous = res.ambiguous;
  }

  if (toBuy.length === 0) {
    const lines = [];
    if (ambiguous.length > 0) {
      lines.push(formatAmbiguous(ambiguous));
    } else if (opts.fromReply) {
      lines.push(
        `Couldn't match "${cleanText(trimmed)}". Reply with item numbers/names (e.g. 1 3), + item, - 2, or undo 1.`
      );
    } else {
      lines.push(`No matching active item(s): ${notFound.join(", ")}.`);
    }
    ctx.reply(lines.join("\n"));
    return;
  }

  const moved = markItemsBought(state, toBuy, senderName(ctx), Date.now());
  saveState(ctx, state);

  const lines = [
    `✅ Bought ${moved.map((i) => `#${i.id} ${i.text}`).join(", ")} (${state.active.length} left)`,
  ];
  if (notFound.length > 0) {
    lines.push(`Not found: ${notFound.join(", ")}`);
  }
  if (ambiguous.length > 0) {
    lines.push(formatAmbiguous(ambiguous));
  }
  ctx.reply(lines.join("\n"));
}

function handleRemove(ctx, state, rawQuery) {
  const trimmed = String(rawQuery || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!trimmed) {
    ctx.reply(`Usage: \`${ctx.prefix}tobuy rm <ids/names>\``);
    return;
  }

  const activeRes = resolveTargets(state.active, trimmed);
  const removed = [];
  const activeIds = new Set(activeRes.matched.map((i) => i.id));
  if (activeIds.size > 0) {
    state.active = state.active.filter((i) => {
      if (activeIds.has(i.id)) {
        removed.push(i);
        return false;
      }
      return true;
    });
  }

  let remainingNotFound = [];
  const ambiguous = activeRes.ambiguous.slice();
  if (activeRes.notFoundRaw.length > 0) {
    const boughtRes = resolveTargets(state.bought, activeRes.notFoundRaw.join("\n"));
    const boughtIds = new Set(boughtRes.matched.map((i) => i.id));
    if (boughtIds.size > 0) {
      state.bought = state.bought.filter((i) => {
        if (boughtIds.has(i.id)) {
          removed.push(i);
          return false;
        }
        return true;
      });
    }
    remainingNotFound = boughtRes.notFound;
    ambiguous.push(...boughtRes.ambiguous);
  }

  if (removed.length === 0) {
    const lines = [];
    if (ambiguous.length > 0) lines.push(formatAmbiguous(ambiguous));
    if (remainingNotFound.length > 0) {
      lines.push(`No matching item(s): ${remainingNotFound.join(", ")}.`);
    }
    ctx.reply(lines.join("\n") || "Nothing removed.");
    return;
  }

  saveState(ctx, state);
  const lines = [
    `🗑️ Removed ${removed.map((i) => `#${i.id} ${i.text}`).join(", ")} (${state.active.length} to buy)`,
  ];
  if (remainingNotFound.length > 0) {
    lines.push(`Not found: ${remainingNotFound.join(", ")}`);
  }
  if (ambiguous.length > 0) {
    lines.push(formatAmbiguous(ambiguous));
  }
  ctx.reply(lines.join("\n"));
}

function handleUnbuy(ctx, state, rawQuery) {
  const trimmed = String(rawQuery || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!trimmed) {
    ctx.reply(`Usage: \`${ctx.prefix}tobuy unbuy <ids/names>\``);
    return;
  }

  const res = resolveTargets(state.bought, trimmed);
  if (res.matched.length === 0) {
    const lines = [];
    if (res.ambiguous.length > 0) lines.push(formatAmbiguous(res.ambiguous));
    if (res.notFound.length > 0) {
      lines.push(`Not in recently bought: ${res.notFound.join(", ")}.`);
    }
    ctx.reply(lines.join("\n") || "Nothing to undo.");
    return;
  }

  const restored = [];
  const dupActive = [];
  let capReached = false;
  const moveIds = new Set();
  for (const item of res.matched) {
    const existing = state.active.find((a) => norm(a.text) === norm(item.text));
    if (existing) {
      dupActive.push(existing);
      continue;
    }
    if (state.active.length >= MAX_ACTIVE) {
      capReached = true;
      break;
    }
    moveIds.add(item.id);
    const activeItem = {
      id: item.id,
      text: item.text,
      tag: item.tag || null,
      addedBy: item.addedBy,
      addedAt: item.addedAt,
    };
    state.active.push(activeItem);
    restored.push(activeItem);
  }
  state.bought = state.bought.filter((i) => !moveIds.has(i.id));

  if (restored.length > 0) {
    saveState(ctx, state);
  }
  const lines = [];
  if (restored.length > 0) {
    lines.push(
      `↩️ Moved back to list: ${restored.map((i) => `#${i.id} ${i.text}`).join(", ")} (${state.active.length} to buy)`
    );
  }
  if (dupActive.length > 0) {
    lines.push(
      `Already on list: ${dupActive.map((i) => `#${i.id} ${i.text}`).join(", ")}`
    );
  }
  if (res.notFound.length > 0) lines.push(`Not found: ${res.notFound.join(", ")}`);
  if (res.ambiguous.length > 0) lines.push(formatAmbiguous(res.ambiguous));
  if (capReached) lines.push(`⚠️ Active list cap reached (${MAX_ACTIVE} items).`);
  ctx.reply(lines.join("\n") || "Nothing to undo.");
}

function postShoppingList(ctx, state, cfg, opts = {}) {
  const filterTag = opts.filterTag || null;
  const includeBought = Boolean(opts.includeBought);
  const active = filterTag
    ? state.active.filter((i) => i.tag === filterTag)
    : state.active;
  const bought = filterTag
    ? state.bought.filter((i) => i.tag === filterTag)
    : state.bought;

  const lines = [];
  if (active.length === 0) {
    lines.push(
      filterTag
        ? `🛒 No active items tagged *#${filterTag}*.`
        : "🛒 Shopping list is empty!"
    );
  } else {
    const title = filterTag
      ? `🛒 *To Buy — #${filterTag}* (${active.length})`
      : `🛒 *To Buy* (${active.length})`;
    lines.push(title);

    const untagged = active.filter((i) => !i.tag);
    const byTag = new Map();
    for (const item of active) {
      if (!item.tag) continue;
      if (!byTag.has(item.tag)) byTag.set(item.tag, []);
      byTag.get(item.tag).push(item);
    }

    const renderRow = (item) => {
      const who = cfg.showAddedBy && item.addedBy ? ` _(${item.addedBy})_` : "";
      return `• #${item.id} ${item.text}${who}`;
    };

    if (filterTag) {
      for (const item of active) lines.push(renderRow(item));
    } else {
      for (const item of untagged) lines.push(renderRow(item));
      const sortedTags = Array.from(byTag.keys()).sort();
      for (const tag of sortedTags) {
        if (untagged.length > 0 || sortedTags.indexOf(tag) > 0) {
          lines.push("");
        }
        lines.push(`*#${tag}*`);
        for (const item of byTag.get(tag)) lines.push(renderRow(item));
      }
    }
  }

  if (includeBought && bought.length > 0) {
    lines.push("");
    lines.push(`*Recently bought (${bought.length})*`);
    const sortedBought = bought.slice().sort((a, b) => (b.boughtAt || 0) - (a.boughtAt || 0));
    for (const item of sortedBought) {
      const tagNote = !filterTag && item.tag ? ` #${item.tag}` : "";
      const when = formatRelTime(item.boughtAt);
      const meta = [item.boughtBy, when].filter(Boolean).join(", ");
      lines.push(`• #${item.id} ~${item.text}~${tagNote}${meta ? ` _(${meta})_` : ""}`);
    }
  } else if (!includeBought && bought.length > 0) {
    lines.push("");
    lines.push(`_${bought.length} recently bought — \`${ctx.prefix}tobuy bought\` to view_`);
  }

  if (active.length > 0 || filterTag || (includeBought && bought.length > 0)) {
    lines.push(
      `_Reply: numbers/names to check off · + item · - id · undo id_`
    );
    ctx.replyAndBind(lines.join("\n"), {
      sessionId: filterTag ? `list:${filterTag}` : "list",
      singleUse: false,
      ttlSeconds: cfg.listSessionSecs,
    });
  } else {
    lines.push(`_Add items with \`${ctx.prefix}buy milk, eggs\`_`);
    ctx.reply(lines.join("\n"));
  }
}

function postBoughtList(ctx, state, cfg) {
  if (state.bought.length === 0) {
    ctx.reply("No recently bought items.");
    return;
  }
  const sorted = state.bought.slice().sort((a, b) => (b.boughtAt || 0) - (a.boughtAt || 0));
  const lines = [`✅ *Recently Bought* (${sorted.length})`];
  for (const item of sorted) {
    const tagNote = item.tag ? ` #${item.tag}` : "";
    const when = formatRelTime(item.boughtAt);
    const meta = [item.boughtBy, when].filter(Boolean).join(", ");
    lines.push(`• #${item.id} ~${item.text}~${tagNote}${meta ? ` _(${meta})_` : ""}`);
  }
  lines.push(
    `_Reply \`undo <id>\` to restore, or run \`${ctx.prefix}tobuy clear\` to clear_`
  );
  ctx.replyAndBind(lines.join("\n"), {
    sessionId: "list",
    singleUse: false,
    ttlSeconds: cfg.listSessionSecs,
  });
}

function postStaplesList(ctx, state, cfg) {
  if (state.staples.length === 0) {
    ctx.reply(
      `No saved staples yet. Add some with \`${ctx.prefix}staples add milk, eggs, bread\`.`
    );
    return;
  }
  const lines = [`⭐ *Staples* (${state.staples.length})`];
  for (const item of state.staples) {
    const tagNote = item.tag ? ` #${item.tag}` : "";
    lines.push(`• #${item.id} ${item.text}${tagNote}`);
  }
  lines.push(
    `_Reply with numbers (e.g. 1 3), a #tag, or \`all\` to add to your shopping list_`
  );
  ctx.replyAndBind(lines.join("\n"), {
    sessionId: "staples",
    singleUse: false,
    ttlSeconds: cfg.listSessionSecs,
  });
}

function handleStaplesLoad(ctx, state, rawFilter, fromReply = false) {
  if (state.staples.length === 0) {
    ctx.reply(
      `No saved staples yet. Add some with \`${ctx.prefix}staples add milk, eggs\`.`
    );
    return;
  }

  const trimmed = String(rawFilter || "")
    .replace(/\r\n?/g, "\n")
    .trim();
  let chosen = [];
  let notFound = [];
  let ambiguous = [];

  if (!trimmed || trimmed.toLowerCase() === "all") {
    chosen = state.staples.slice();
  } else if (/^#[^\s,]+$/.test(trimmed) && parseIdToken(trimmed) === null) {
    const tag = normalizeTag(trimmed);
    if (!tag) {
      ctx.reply(invalidTagMessage(trimmed));
      return;
    }
    chosen = state.staples.filter((s) => s.tag === tag);
    if (chosen.length === 0) {
      ctx.reply(`No staples tagged *#${tag}*.`);
      return;
    }
  } else {
    const res = resolveTargets(state.staples, trimmed);
    chosen = res.matched;
    notFound = res.notFound;
    ambiguous = res.ambiguous;
  }

  if (chosen.length === 0) {
    if (ambiguous.length > 0) {
      ctx.reply(formatAmbiguous(ambiguous));
    } else if (fromReply) {
      ctx.reply(
        `Couldn't match "${cleanText(trimmed)}". Reply with staple numbers (e.g. 1 3), a #tag, or "all".`
      );
    } else {
      ctx.reply(`No matching staple(s): ${notFound.join(", ")}.`);
    }
    return;
  }

  const batch = chosen.map((s) => ({
    text: s.text,
    tag: s.tag || null,
    hasExplicitTag: Boolean(s.tag),
  }));
  const addRes = addItemsToState(state, batch, senderName(ctx), Date.now());
  if (addRes.added.length > 0 || addRes.restored.length > 0) {
    saveState(ctx, state);
  }

  const lines = [formatAddSummary(addRes, state.active.length)];
  if (notFound.length > 0) lines.push(`Not found: ${notFound.join(", ")}`);
  if (ambiguous.length > 0) lines.push(formatAmbiguous(ambiguous));
  ctx.reply(lines.filter(Boolean).join("\n"));
}

function splitFirstToken(args) {
  const trimmed = String(args || "").trim();
  if (!trimmed) return ["", ""];
  const m = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  return m ? [m[1], (m[2] || "").trim()] : [trimmed, ""];
}

function hasKnownTag(state, tag) {
  return (
    state.active.some((i) => i.tag === tag) ||
    state.bought.some((i) => i.tag === tag)
  );
}

export default {
  commands: {
    buy(ctx, args) {
      const cfg = getConfig(ctx);
      const state = loadState(ctx, cfg);
      const trimmed = String(args || "").trim();
      if (!trimmed) {
        postShoppingList(ctx, state, cfg);
        return;
      }

      const { items, error } = parseItemBatch(trimmed);
      if (error) {
        ctx.reply(error);
        return;
      }
      if (items.length === 0) {
        ctx.reply(`Usage: \`${ctx.prefix}buy [#tag] <item>[, <item>...]\``);
        return;
      }

      const res = addItemsToState(state, items, senderName(ctx), Date.now());
      if (res.added.length > 0 || res.restored.length > 0) {
        saveState(ctx, state);
      }
      ctx.reply(formatAddSummary(res, state.active.length));
    },

    bought(ctx, args) {
      const cfg = getConfig(ctx);
      const state = loadState(ctx, cfg);
      handleBuyCheckoff(ctx, state, args);
    },

    tobuy(ctx, args) {
      const cfg = getConfig(ctx);
      const state = loadState(ctx, cfg);
      const trimmed = String(args || "").trim();
      if (!trimmed) {
        postShoppingList(ctx, state, cfg);
        return;
      }

      const [first, rest] = splitFirstToken(trimmed);
      if (first.startsWith("#")) {
        const tag = normalizeTag(first);
        if (!tag) {
          ctx.reply(invalidTagMessage(first));
          return;
        }
        if (rest) {
          ctx.reply(
            `To add items under #${tag}, run \`${ctx.prefix}buy #${tag} ${rest}\`.`
          );
          return;
        }
        postShoppingList(ctx, state, cfg, { filterTag: tag });
        return;
      }

      const sub = first.toLowerCase();
      switch (sub) {
        case "bought":
          postBoughtList(ctx, state, cfg);
          return;

        case "all":
          postShoppingList(ctx, state, cfg, { includeBought: true });
          return;

        case "rm":
        case "remove":
        case "del":
        case "delete":
          handleRemove(ctx, state, rest);
          return;

        case "unbuy":
        case "undo":
          handleUnbuy(ctx, state, rest);
          return;

        case "edit": {
          const [idTok, newRaw] = splitFirstToken(rest);
          const id = parseIdToken(idTok);
          if (id === null || !newRaw) {
            ctx.reply(`Usage: \`${ctx.prefix}tobuy edit <id> <new text> [#tag]\``);
            return;
          }
          const item = state.active.find((i) => i.id === id);
          if (!item) {
            const inBought = state.bought.find((i) => i.id === id);
            ctx.reply(
              inBought
                ? `#${id} is in recently bought. Run \`${ctx.prefix}tobuy unbuy ${id}\` first.`
                : `No active item #${id}.`
            );
            return;
          }
          const { text, tag, invalidTag } = extractInlineTag(newRaw);
          if (invalidTag) {
            ctx.reply(invalidTagMessage(invalidTag));
            return;
          }
          if (!text) {
            ctx.reply("Item text cannot be empty.");
            return;
          }
          if (text.length > MAX_ITEM_LEN) {
            ctx.reply(`Item is too long (max ${MAX_ITEM_LEN} chars).`);
            return;
          }
          const dup = state.active.find(
            (i) => i.id !== item.id && norm(i.text) === norm(text)
          );
          if (dup) {
            ctx.reply(`Already on list as #${dup.id} ${dup.text}.`);
            return;
          }
          item.text = text;
          if (tag) item.tag = tag;
          saveState(ctx, state);
          ctx.reply(`✏️ Updated ${fmtItemRef(item)}`);
          return;
        }

        case "tag": {
          const [idTok, rawTag] = splitFirstToken(rest);
          const id = parseIdToken(idTok);
          if (id === null) {
            ctx.reply(`Usage: \`${ctx.prefix}tobuy tag <id> [tag]\``);
            return;
          }
          const item =
            state.active.find((i) => i.id === id) ||
            state.bought.find((i) => i.id === id);
          if (!item) {
            ctx.reply(`No item #${id}.`);
            return;
          }
          if (!rawTag) {
            item.tag = null;
            saveState(ctx, state);
            ctx.reply(`🏷️ Untagged #${item.id} ${item.text}`);
            return;
          }
          const newTag = normalizeTag(rawTag);
          if (!newTag) {
            ctx.reply(invalidTagMessage(rawTag));
            return;
          }
          item.tag = newTag;
          saveState(ctx, state);
          ctx.reply(`🏷️ Tagged #${item.id} ${item.text} as *#${newTag}*`);
          return;
        }

        case "clear": {
          const count = state.bought.length;
          if (count === 0) {
            ctx.reply("No recently bought items to clear.");
            return;
          }
          state.bought = [];
          saveState(ctx, state);
          ctx.reply(`🧹 Cleared ${count} recently bought item${count === 1 ? "" : "s"}.`);
          return;
        }

        case "wipe": {
          if (!ctx.sender || !ctx.sender.is_admin) {
            ctx.reply("🔒 Only Room Admins can wipe the shopping list.");
            return;
          }
          const activeCount = state.active.length;
          const boughtCount = state.bought.length;
          if (activeCount === 0 && boughtCount === 0) {
            ctx.reply("Shopping list is already empty.");
            return;
          }
          if (rest.toLowerCase() === "confirm") {
            state.active = [];
            state.bought = [];
            saveState(ctx, state);
            ctx.reply(
              `🧹 Wiped ${activeCount} active and ${boughtCount} bought item(s). Saved staples were kept.`
            );
            return;
          }
          ctx.replyAndBind(
            `⚠️ This will wipe ${activeCount} active and ${boughtCount} recently bought item(s) (saved staples are kept).\nQuote-reply \`confirm\` within 60s, or run \`${ctx.prefix}tobuy wipe confirm\`.`,
            {
              sessionId: "wipe",
              onlyUserId: ctx.sender.id,
              singleUse: true,
              ttlSeconds: 60,
            }
          );
          return;
        }

        case "help": {
          const p = ctx.prefix;
          ctx.reply(
            [
              `🛒 *To Buy Help*`,
              `• \`${p}buy [#tag] item1, item2\` — add item(s)`,
              `• \`${p}tobuy [#tag | bought | all]\` — view list`,
              `• \`${p}bought <ids/names | #tag | all>\` — check off`,
              `• \`${p}tobuy edit <id> <text> [#tag]\` — edit item`,
              `• \`${p}tobuy tag <id> [tag]\` — set or clear tag`,
              `• \`${p}tobuy rm <ids/names>\` / \`${p}tobuy unbuy <ids/names>\``,
              `• \`${p}tobuy clear\` (bought) / \`${p}tobuy wipe\` (admin)`,
              `• \`${p}staples [add <items> | rm <ids> | load [ids|#tag]]\``,
            ].join("\n")
          );
          return;
        }

        default: {
          if (!rest) {
            const tag = normalizeTag(first);
            if (tag && !RESERVED_TOBUY.has(tag) && hasKnownTag(state, tag)) {
              postShoppingList(ctx, state, cfg, { filterTag: tag });
              return;
            }
          }
          ctx.reply(
            `Unknown subcommand "${first}". Run \`${ctx.prefix}tobuy help\` to see available options.`
          );
        }
      }
    },

    staples(ctx, args) {
      const cfg = getConfig(ctx);
      const state = loadState(ctx, cfg);
      const trimmed = String(args || "").trim();
      if (!trimmed) {
        postStaplesList(ctx, state, cfg);
        return;
      }

      const [first, rest] = splitFirstToken(trimmed);
      const sub = first.toLowerCase();

      if (sub === "add") {
        const { items, error } = parseItemBatch(rest);
        if (error) {
          ctx.reply(error);
          return;
        }
        if (items.length === 0) {
          ctx.reply(`Usage: \`${ctx.prefix}staples add [#tag] <item>[, <item>...]\``);
          return;
        }
        const added = [];
        const skipped = [];
        const skippedIds = new Set();
        let capReached = false;
        const who = senderName(ctx);
        const now = Date.now();
        for (const entry of items) {
          const existing = state.staples.find((s) => norm(s.text) === norm(entry.text));
          if (existing) {
            if (!skippedIds.has(existing.id)) {
              skippedIds.add(existing.id);
              skipped.push(existing);
            }
            continue;
          }
          if (state.staples.length >= MAX_STAPLES) {
            capReached = true;
            break;
          }
          const st = {
            id: state.nextStapleId++,
            text: entry.text,
            tag: entry.tag || null,
            addedBy: who,
            addedAt: now,
          };
          state.staples.push(st);
          added.push(st);
        }
        if (added.length > 0) {
          saveState(ctx, state);
        }
        const lines = [];
        if (added.length > 0) {
          lines.push(
            `⭐ Saved staple${added.length === 1 ? "" : "s"}: ${added.map(fmtItemRef).join(", ")}`
          );
        }
        if (skipped.length > 0) {
          lines.push(
            `Already in staples: ${skipped.map((s) => `#${s.id} ${s.text}`).join(", ")}`
          );
        }
        if (capReached) {
          lines.push(`⚠️ Staples cap reached (${MAX_STAPLES} items).`);
        }
        ctx.reply(lines.join("\n"));
        return;
      }

      if (sub === "rm" || sub === "remove" || sub === "del" || sub === "delete") {
        if (!rest) {
          ctx.reply(`Usage: \`${ctx.prefix}staples rm <ids/names>\``);
          return;
        }
        const res = resolveTargets(state.staples, rest);
        if (res.matched.length === 0) {
          const lines = [];
          if (res.ambiguous.length > 0) lines.push(formatAmbiguous(res.ambiguous));
          if (res.notFound.length > 0) {
            lines.push(`No matching staple(s): ${res.notFound.join(", ")}.`);
          }
          ctx.reply(lines.join("\n") || "Nothing removed.");
          return;
        }
        const rmIds = new Set(res.matched.map((s) => s.id));
        state.staples = state.staples.filter((s) => !rmIds.has(s.id));
        saveState(ctx, state);
        const lines = [
          `🗑️ Removed staple${res.matched.length === 1 ? "" : "s"}: ${res.matched
            .map((s) => `#${s.id} ${s.text}`)
            .join(", ")}`,
        ];
        if (res.notFound.length > 0) lines.push(`Not found: ${res.notFound.join(", ")}`);
        if (res.ambiguous.length > 0) lines.push(formatAmbiguous(res.ambiguous));
        ctx.reply(lines.join("\n"));
        return;
      }

      if (sub === "load") {
        handleStaplesLoad(ctx, state, rest, false);
        return;
      }

      ctx.reply(
        `Usage: \`${ctx.prefix}staples [add <items> | rm <ids/names> | load [ids|#tag]]\``
      );
    },
  },

  onReply(ctx, session, message) {
    const cfg = getConfig(ctx);
    const state = loadState(ctx, cfg);
    const raw = String((message && message.text) || "").trim();
    const sid = (session && session.id) || "";

    if (sid === "wipe") {
      if (!ctx.sender || !ctx.sender.is_admin) {
        ctx.reply("🔒 Only Room Admins can wipe the shopping list.");
        return;
      }
      if (raw.toLowerCase() === "confirm" || raw.toLowerCase() === "yes") {
        const activeCount = state.active.length;
        const boughtCount = state.bought.length;
        state.active = [];
        state.bought = [];
        saveState(ctx, state);
        ctx.reply(
          `🧹 Wiped ${activeCount} active and ${boughtCount} bought item(s). Saved staples were kept.`
        );
      } else {
        ctx.reply("Wipe cancelled.");
      }
      return;
    }

    if (sid === "staples") {
      if (!raw) {
        ctx.reply(`Reply with staple numbers (e.g. 1 3), a #tag, or "all".`);
        return;
      }
      handleStaplesLoad(ctx, state, raw, true);
      return;
    }

    if (sid === "list" || sid.startsWith("list:")) {
      const filterTag = sid.startsWith("list:") ? sid.slice(5) : null;
      if (!raw) {
        ctx.reply(
          `Reply with item numbers/names (e.g. 1 3), + item, - 2, or undo 1.`
        );
        return;
      }

      if (raw.startsWith("+")) {
        const { items, error } = parseItemBatch(raw.slice(1), filterTag);
        if (error) {
          ctx.reply(error);
          return;
        }
        if (items.length === 0) {
          ctx.reply("Nothing to add. Example: `+ milk, eggs`");
          return;
        }
        const res = addItemsToState(state, items, senderName(ctx), Date.now());
        if (res.added.length > 0 || res.restored.length > 0) {
          saveState(ctx, state);
        }
        ctx.reply(formatAddSummary(res, state.active.length));
        return;
      }

      if (raw.startsWith("-")) {
        const query = raw.slice(1).trim();
        if (!query) {
          ctx.reply("Specify item ID(s) or name(s) to remove. Example: `- 2`");
          return;
        }
        handleRemove(ctx, state, query);
        return;
      }

      const undoMatch = raw.match(/^(?:unbuy|undo|u)\s+([\s\S]+)$/i);
      if (undoMatch) {
        handleUnbuy(ctx, state, undoMatch[1]);
        return;
      }

      handleBuyCheckoff(ctx, state, raw, { filterTag, fromReply: true });
    }
  },
};
