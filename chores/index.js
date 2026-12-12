const STATE_KEY = "state";
const SESSION_TTL_SECS = 48 * 3600;
const MAX_TRACKED_MESSAGES = 30;
const CHECKMARK_EMOJIS = new Set(["✅", "☑️", "☑", "✔️", "✔"]);
const CLEAR_ASSIGNEE_WORDS = new Set(["none", "unassigned", "anyone", "-"]);
const VALID_LIST_MODES = new Set(["active", "all", "overdue", "mine"]);

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_LOOKUP = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

function parseUtcOffset(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const mins = Math.abs(raw) <= 14 ? Math.round(raw * 60) : Math.round(raw);
    return mins >= -720 && mins <= 840 ? mins : 0;
  }
  const s = String(raw || "").trim().toUpperCase().replace(/^(?:UTC|GMT)/, "").trim();
  if (!s || s === "Z" || s === "0") return 0;
  const m = s.match(/^([+-])?(?:(\d{1,2})(?::(\d{2}))?|(\d{2})(\d{2}))$/);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2] !== undefined ? m[2] : m[4]);
  const mins = Number(m[3] !== undefined ? m[3] : m[5] !== undefined ? m[5] : 0);
  if (mins >= 60) return 0;
  const total = sign * (hours * 60 + mins);
  return total >= -720 && total <= 840 ? total : 0;
}

function formatOffset(mins) {
  const sign = mins < 0 ? "-" : "+";
  const abs = Math.abs(mins);
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function getOffsetMinutes(ctx) {
  return parseUtcOffset(ctx.config.get("utc_offset"));
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function localTodayStr(offsetMin, nowMs) {
  const d = new Date((nowMs == null ? Date.now() : nowMs) + offsetMin * 60000);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function formatTimestampLocalDate(isoStr, offsetMin) {
  const ms = Date.parse(isoStr);
  if (Number.isFinite(ms)) return localTodayStr(offsetMin, ms);
  return String(isoStr || "").slice(0, 10);
}

function parseDateStr(str) {
  const m = String(str || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(y, mo - 1, day));
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return d;
}

function toDateStr(d) {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function addDays(dateStr, days) {
  const d = parseDateStr(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return toDateStr(d);
}

function diffDays(aStr, bStr) {
  const a = parseDateStr(aStr);
  const b = parseDateStr(bStr);
  return Math.round((a.getTime() - b.getTime()) / 86400000);
}

function dowOf(dateStr) {
  return parseDateStr(dateStr).getUTCDay();
}

function daysInMonth(year, monthZero) {
  return new Date(Date.UTC(year, monthZero + 1, 0)).getUTCDate();
}

function maxDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function parseTimeHHMM(raw) {
  const m = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return `${pad2(h)}:${pad2(mi)}`;
}

function localTimeToUtcCron(hhmm, offsetMin) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(":").map(Number);
  const utcMin = (((h * 60 + m - offsetMin) % 1440) + 1440) % 1440;
  return `${utcMin % 60} ${Math.floor(utcMin / 60)} * * *`;
}

function looksLikeScheduleAttempt(raw) {
  const s = String(raw || "").trim();
  return /^(?:every\b|monthly\b|weekly\b|daily\b|biweekly\b|weekdays?\b|weekends?\b|in\s+\d|due\b|\d{4}-\d{1,2}-\d{1,2}$)/i.test(s);
}

function parseSchedule(raw, todayStr) {
  const text = String(raw || "").trim();
  if (!text) return null;
  const lower = text.toLowerCase().replace(/\s+/g, " ");

  if (lower === "once" || lower === "one-off" || lower === "oneoff" || lower === "none") {
    return { schedule: { kind: "once" }, dueDate: null };
  }
  if (lower === "daily" || lower === "every day" || lower === "everyday") {
    return { schedule: { kind: "daily" }, dueDate: todayStr };
  }
  if (lower === "weekly" || lower === "every week") {
    const dow = dowOf(todayStr);
    return { schedule: { kind: "weekdays", days: [dow] }, dueDate: todayStr };
  }
  if (lower === "weekdays" || lower === "every weekday") {
    const sched = { kind: "weekdays", days: [1, 2, 3, 4, 5] };
    return { schedule: sched, dueDate: firstDueDate(sched, todayStr) };
  }
  if (lower === "weekends" || lower === "every weekend") {
    const sched = { kind: "weekdays", days: [0, 6] };
    return { schedule: sched, dueDate: firstDueDate(sched, todayStr) };
  }
  if (lower === "biweekly") {
    return { schedule: { kind: "interval", days: 14 }, dueDate: todayStr };
  }

  let m = lower.match(/^every\s+(\d+)\s*(d|day|days|w|wk|wks|week|weeks)$/);
  if (m) {
    const n = Number(m[1]);
    const mult = m[2].startsWith("w") ? 7 : 1;
    const days = n * mult;
    if (days >= 1 && days <= 365) {
      return { schedule: { kind: "interval", days }, dueDate: todayStr };
    }
    return null;
  }

  m = lower.match(/^(?:monthly|every\s+month)(?:\s+(?:on\s+)?(last|end|\d{1,2})(?:st|nd|rd|th)?)?$/);
  if (m) {
    let day;
    if (!m[1]) {
      day = parseDateStr(todayStr).getUTCDate();
    } else if (m[1] === "last" || m[1] === "end") {
      day = "last";
    } else {
      const n = Number(m[1]);
      if (n < 1 || n > 31) return null;
      day = n;
    }
    const sched = { kind: "monthly", day };
    return { schedule: sched, dueDate: firstDueDate(sched, todayStr) };
  }

  const dueBody = lower.replace(/^due\s+/, "");
  if (dueBody === "today") {
    return { schedule: { kind: "once" }, dueDate: todayStr };
  }
  if (dueBody === "tomorrow" || dueBody === "tmr") {
    return { schedule: { kind: "once" }, dueDate: addDays(todayStr, 1) };
  }
  m = dueBody.match(/^in\s+(\d+)\s*(d|day|days|w|wk|wks|week|weeks)$/);
  if (m) {
    const n = Number(m[1]);
    const mult = m[2].startsWith("w") ? 7 : 1;
    const days = n * mult;
    if (days >= 0 && days <= 365) {
      return { schedule: { kind: "once" }, dueDate: addDays(todayStr, days) };
    }
    return null;
  }
  if (parseDateStr(dueBody)) {
    return { schedule: { kind: "once" }, dueDate: dueBody };
  }

  const wdBody = lower.replace(/^every\s+/, "");
  const tokens = wdBody.split(/[\s,/]+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((t) => Object.prototype.hasOwnProperty.call(DAY_LOOKUP, t))) {
    const days = Array.from(new Set(tokens.map((t) => DAY_LOOKUP[t]))).sort((a, b) => a - b);
    const sched = { kind: "weekdays", days };
    return { schedule: sched, dueDate: firstDueDate(sched, todayStr) };
  }

  return null;
}

function monthlyTargetDate(year, monthZero, daySpec) {
  const maxDay = daysInMonth(year, monthZero);
  const target = daySpec === "last" ? maxDay : Math.min(daySpec, maxDay);
  return `${year}-${pad2(monthZero + 1)}-${pad2(target)}`;
}

function firstDueDate(schedule, todayStr) {
  if (!schedule || schedule.kind === "once") return null;
  if (schedule.kind === "daily" || schedule.kind === "interval") return todayStr;
  if (schedule.kind === "weekdays") {
    const todayDow = dowOf(todayStr);
    if (schedule.days.includes(todayDow)) return todayStr;
    for (let k = 1; k <= 7; k++) {
      const candidate = addDays(todayStr, k);
      if (schedule.days.includes(dowOf(candidate))) return candidate;
    }
    return todayStr;
  }
  if (schedule.kind === "monthly") {
    const d = parseDateStr(todayStr);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth();
    const thisMonth = monthlyTargetDate(y, mo, schedule.day);
    if (thisMonth >= todayStr) return thisMonth;
    const nextMo = mo === 11 ? 0 : mo + 1;
    const nextY = mo === 11 ? y + 1 : y;
    return monthlyTargetDate(nextY, nextMo, schedule.day);
  }
  return null;
}

function nextDueDateAfter(schedule, currentDue, todayStr, isSkip) {
  if (!schedule || schedule.kind === "once") return null;
  if (schedule.kind === "interval") {
    const anchor = isSkip ? maxDate(currentDue, todayStr) : todayStr;
    return addDays(anchor, schedule.days);
  }
  const base = maxDate(currentDue, todayStr);
  if (schedule.kind === "daily") {
    return addDays(base, 1);
  }
  if (schedule.kind === "weekdays") {
    for (let k = 1; k <= 7; k++) {
      const candidate = addDays(base, k);
      if (schedule.days.includes(dowOf(candidate))) return candidate;
    }
    return addDays(base, 7);
  }
  if (schedule.kind === "monthly") {
    const d = parseDateStr(base);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth();
    const sameMonth = monthlyTargetDate(y, mo, schedule.day);
    if (sameMonth > base) return sameMonth;
    const nextMo = mo === 11 ? 0 : mo + 1;
    const nextY = mo === 11 ? y + 1 : y;
    return monthlyTargetDate(nextY, nextMo, schedule.day);
  }
  return null;
}

function formatSchedule(schedule) {
  if (!schedule || schedule.kind === "once") return "one-off";
  if (schedule.kind === "daily") return "daily";
  if (schedule.kind === "interval") {
    return schedule.days % 7 === 0 && schedule.days >= 14
      ? `every ${schedule.days / 7}w`
      : `every ${schedule.days}d`;
  }
  if (schedule.kind === "weekdays") {
    const key = schedule.days.join(",");
    if (key === "1,2,3,4,5") return "weekdays";
    if (key === "0,6") return "weekends";
    return schedule.days.map((d) => DAY_NAMES[d]).join(",");
  }
  if (schedule.kind === "monthly") {
    return schedule.day === "last" ? "monthly (last day)" : `monthly (day ${schedule.day})`;
  }
  return "one-off";
}

function formatDueBadge(dueDate, todayStr) {
  if (!dueDate) return "anytime";
  const delta = diffDays(dueDate, todayStr);
  if (delta < 0) return `overdue ${-delta}d`;
  if (delta === 0) return "due today";
  if (delta === 1) return "tomorrow";
  if (delta <= 6) return `${DAY_NAMES[dowOf(dueDate)]} (${dueDate.slice(5)})`;
  return dueDate;
}

function defaultState() {
  return {
    nextId: 1,
    chores: [],
    members: {},
    digest: {
      morning: "08:00",
      evening: null,
      morningJobId: null,
      morningCron: null,
      eveningJobId: null,
      eveningCron: null,
    },
    history: [],
    tracked: [],
  };
}

function loadState(ctx) {
  const raw = ctx.store.get(STATE_KEY);
  if (!raw || typeof raw !== "object") return defaultState();
  const base = defaultState();
  return {
    nextId: typeof raw.nextId === "number" && raw.nextId >= 1 ? raw.nextId : 1,
    chores: Array.isArray(raw.chores) ? raw.chores : [],
    members: raw.members && typeof raw.members === "object" ? raw.members : {},
    digest: Object.assign(base.digest, raw.digest || {}),
    history: Array.isArray(raw.history) ? raw.history : [],
    tracked: Array.isArray(raw.tracked) ? raw.tracked : [],
  };
}

function saveState(ctx, state) {
  const nowMs = Date.now();
  state.tracked = state.tracked
    .filter((t) => t && t.expiresAtMs > nowMs)
    .slice(-MAX_TRACKED_MESSAGES);
  const limitRaw = Number(ctx.config.get("history_limit"));
  const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(500, Math.floor(limitRaw)) : 50;
  if (state.history.length > limit) {
    state.history = state.history.slice(0, limit);
  }
  ctx.store.set(STATE_KEY, state);
}

function localPart(userId) {
  const s = String(userId || "");
  const at = s.indexOf("@");
  return at > 0 ? s.slice(0, at) : s;
}

function senderDisplayName(state, sender) {
  if (!sender) return "Someone";
  if (sender.name && sender.name !== sender.id) return sender.name;
  if (sender.id && state.members[sender.id] && state.members[sender.id].name) {
    return state.members[sender.id].name;
  }
  return sender.id ? localPart(sender.id) : "Someone";
}

function learnSender(state, sender) {
  if (!sender || !sender.id) return;
  const hasRealName = Boolean(sender.name && sender.name !== sender.id);
  const existing = state.members[sender.id] || {
    name: hasRealName ? sender.name : localPart(sender.id),
    aliases: [],
  };
  if (hasRealName) {
    existing.name = sender.name;
  }
  state.members[sender.id] = existing;
  for (const chore of state.chores) {
    for (const a of chore.assignees || []) {
      if (a.userId === sender.id && existing.name) {
        a.name = existing.name;
      }
    }
  }
}

function findMemberByName(state, name) {
  const needle = String(name || "").trim().toLowerCase();
  if (!needle) return null;
  for (const [userId, info] of Object.entries(state.members)) {
    if (userId.toLowerCase() === needle || localPart(userId).toLowerCase() === needle) {
      return { userId, name: info.name || localPart(userId) };
    }
    if (info.name && info.name.toLowerCase() === needle) {
      return { userId, name: info.name };
    }
    if (Array.isArray(info.aliases) && info.aliases.some((al) => al.toLowerCase() === needle)) {
      return { userId, name: info.name || localPart(userId) };
    }
  }
  return null;
}

function splitAssigneeTokens(text) {
  if (!text.includes(",")) {
    return text.split(/\s+/).filter(Boolean);
  }
  const out = [];
  for (const seg of text.split(",")) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    if (trimmed.includes("@")) {
      for (const tok of trimmed.split(/\s+/)) {
        if (tok) out.push(tok);
      }
    } else {
      out.push(trimmed);
    }
  }
  return out;
}

function filterAssigneeMentions(msgMentions, excludedText) {
  if (!Array.isArray(msgMentions) || msgMentions.length === 0) return [];
  if (!excludedText) return msgMentions.slice();
  const excludedLower = String(excludedText).toLowerCase();
  const remaining = [];
  for (const jid of msgMentions) {
    const lp = localPart(jid).toLowerCase();
    const appearedOutside =
      excludedLower.includes(`@${lp}`) || excludedLower.includes(`@${String(jid).toLowerCase()}`);
    if (!appearedOutside) {
      remaining.push(jid);
    }
  }
  return remaining;
}

function parseAssignees(raw, msgMentions, state, excludedText) {
  const text = String(raw || "").trim();
  if (!text) return [];
  if (CLEAR_ASSIGNEE_WORDS.has(text.toLowerCase())) {
    return [];
  }

  const parts = splitAssigneeTokens(text);
  const exactMentions = Array.isArray(msgMentions) ? msgMentions.slice() : [];
  const fallbackMentions = filterAssigneeMentions(msgMentions, excludedText);
  const resolved = new Array(parts.length).fill(null);

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (!token.startsWith("@")) continue;
    const handle = token.slice(1).trim();
    if (!handle) continue;
    const idx = exactMentions.findIndex(
      (jid) => jid.toLowerCase() === handle.toLowerCase() || localPart(jid).toLowerCase() === handle.toLowerCase()
    );
    if (idx >= 0) {
      const matchedJid = exactMentions.splice(idx, 1)[0];
      const fbIdx = fallbackMentions.indexOf(matchedJid);
      if (fbIdx >= 0) fallbackMentions.splice(fbIdx, 1);
      const known = state.members[matchedJid];
      const displayName = known && known.name ? known.name : localPart(matchedJid);
      if (!known) {
        state.members[matchedJid] = { name: displayName, aliases: [] };
      }
      resolved[i] = { userId: matchedJid, name: displayName };
    }
  }

  for (let i = 0; i < parts.length; i++) {
    if (resolved[i]) continue;
    const token = parts[i];
    if (token.startsWith("@")) {
      const handle = token.slice(1).trim();
      if (!handle) continue;
      const known = findMemberByName(state, handle);
      if (known) {
        const idx = fallbackMentions.indexOf(known.userId);
        if (idx >= 0) fallbackMentions.splice(idx, 1);
        resolved[i] = { userId: known.userId, name: known.name };
      } else if (fallbackMentions.length > 0) {
        const matchedJid = fallbackMentions.shift();
        const mem = state.members[matchedJid];
        const displayName = mem && mem.name ? mem.name : handle;
        if (!mem) {
          state.members[matchedJid] = { name: displayName, aliases: [] };
        }
        resolved[i] = { userId: matchedJid, name: displayName };
      } else {
        resolved[i] = { userId: null, name: handle };
      }
    } else {
      const known = findMemberByName(state, token);
      resolved[i] = known ? { userId: known.userId, name: known.name } : { userId: null, name: token };
    }
  }

  const result = [];
  const seen = new Set();
  for (const entry of resolved) {
    if (!entry) continue;
    const dedupeKey = entry.userId ? `u:${entry.userId}` : `n:${entry.name.toLowerCase()}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      result.push(entry);
    }
  }
  return result;
}

function currentAssignee(chore) {
  if (!chore.assignees || chore.assignees.length === 0) return null;
  const idx = ((chore.turnIndex || 0) % chore.assignees.length + chore.assignees.length) % chore.assignees.length;
  return chore.assignees[idx];
}

function assigneeLabel(state, assignee, withPing, mentionBag) {
  if (!assignee) return "anyone";
  if (withPing && assignee.userId) {
    if (mentionBag && !mentionBag.includes(assignee.userId)) {
      mentionBag.push(assignee.userId);
    }
    return assignee.userId.includes("@")
      ? `@${localPart(assignee.userId)}`
      : `@${(state.members[assignee.userId] && state.members[assignee.userId].name) || assignee.name}`;
  }
  if (assignee.userId && state.members[assignee.userId] && state.members[assignee.userId].name) {
    return state.members[assignee.userId].name;
  }
  return assignee.name;
}

function matchesSender(assignee, sender, state) {
  if (!assignee || !sender) return false;
  if (assignee.userId && sender.id && assignee.userId === sender.id) return true;
  const senderName = senderDisplayName(state, sender);
  if (!assignee.userId && senderName && assignee.name.toLowerCase() === senderName.toLowerCase()) {
    return true;
  }
  const info = sender.id ? state.members[sender.id] : null;
  if (!assignee.userId && info && Array.isArray(info.aliases)) {
    return info.aliases.some((al) => al.toLowerCase() === assignee.name.toLowerCase());
  }
  return false;
}

function reconcileSlot(ctx, state, existingJobs, slot, jobName, jobIdKey, cronKey, offsetMin) {
  const desiredCron = localTimeToUtcCron(state.digest[slot], offsetMin);
  const slotJobs = existingJobs.filter((j) => j && j.name === jobName);
  const currentId = state.digest[jobIdKey];

  const isSynced =
    state.digest[cronKey] === desiredCron &&
    (desiredCron === null
      ? !currentId && slotJobs.length === 0
      : Boolean(currentId) && slotJobs.length === 1 && slotJobs[0].id === currentId);

  if (isSynced) return false;

  const cancelled = new Set();
  for (const j of slotJobs) {
    if (j.id && !cancelled.has(j.id)) {
      ctx.schedule.cancel(j.id);
      cancelled.add(j.id);
    }
  }
  if (currentId && !cancelled.has(currentId)) {
    ctx.schedule.cancel(currentId);
  }

  state.digest[jobIdKey] = desiredCron ? ctx.schedule.cron(desiredCron, jobName, {}) : null;
  state.digest[cronKey] = desiredCron;
  return true;
}

function reconcileSchedules(ctx, state) {
  const offsetMin = getOffsetMinutes(ctx);
  const existingJobs = (typeof ctx.schedule.list === "function" ? ctx.schedule.list() : []) || [];
  const changedMorning = reconcileSlot(
    ctx, state, existingJobs, "morning", "morning_digest", "morningJobId", "morningCron", offsetMin
  );
  const changedEvening = reconcileSlot(
    ctx, state, existingJobs, "evening", "evening_nudge", "eveningJobId", "eveningCron", offsetMin
  );
  if (changedMorning || changedEvening) {
    saveState(ctx, state);
  }
}

function requireManagePerm(ctx) {
  if (Boolean(ctx.config.get("admins_only_manage")) && !(ctx.sender && ctx.sender.is_admin)) {
    ctx.reply("🔒 Only Room Admins can manage chores in this room (`admins_only_manage` is enabled).");
    return false;
  }
  return true;
}

function invalidateUndoForChore(state, choreId) {
  for (const h of state.history) {
    if (h && h.choreId === choreId) {
      h.prevChoreSnapshot = null;
    }
  }
}

function findChore(state, query) {
  const raw = String(query || "").trim();
  if (!raw) return { error: "Please specify a chore `#id` or name." };

  const idMatch = raw.match(/^#?(\d+)$/);
  if (idMatch) {
    const id = Number(idMatch[1]);
    const found = state.chores.find((c) => c.id === id);
    return found ? { chore: found } : { error: `No active chore with ID #${id}.` };
  }

  const lower = raw.toLowerCase();
  const exact = state.chores.filter((c) => c.title.toLowerCase() === lower);
  if (exact.length === 1) return { chore: exact[0] };

  const partial = state.chores.filter((c) => c.title.toLowerCase().includes(lower));
  if (partial.length === 1) return { chore: partial[0] };
  if (partial.length > 1) {
    const opts = partial.map((c) => `#${c.id} ${c.title}`).join(", ");
    return { error: `Multiple chores match "${raw}": ${opts}. Use the #id.` };
  }
  return { error: `No active chore matching "${raw}".` };
}

function sendInteractive(ctx, state, text, choreIds, single, mentions) {
  const sessionId = `ch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const opts = {
    sessionId,
    singleUse: false,
    ttlSeconds: SESSION_TTL_SECS,
  };
  if (mentions && mentions.length > 0) {
    opts.mentions = mentions;
  }
  const res = ctx.replyAndBind(text, opts);
  state.tracked.push({
    messageId: res && res.messageId ? res.messageId : null,
    sessionId,
    originalChoreIds: choreIds.slice(),
    choreIds: choreIds.slice(),
    single: Boolean(single),
    expiresAtMs: Date.now() + SESSION_TTL_SECS * 1000,
  });
}

function sortChoresForDisplay(chores) {
  return chores.slice().sort((a, b) => {
    if (a.paused !== b.paused) return a.paused ? 1 : -1;
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) {
      return a.dueDate < b.dueDate ? -1 : 1;
    }
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return a.id - b.id;
  });
}

function formatChoreLine(state, chore, todayStr, withPing, mentionBag) {
  const who = assigneeLabel(state, currentAssignee(chore), withPing, mentionBag);
  const due = chore.paused ? "paused" : formatDueBadge(chore.dueDate, todayStr);
  const sched = formatSchedule(chore.schedule);
  const icon = chore.paused
    ? "⏸️"
    : chore.dueDate && chore.dueDate < todayStr
      ? "🔴"
      : chore.dueDate === todayStr
        ? "🟡"
        : "⬜";
  return `${icon} #${chore.id} *${chore.title}* — ${who} (${due} · ${sched})`;
}

function completeChore(state, chore, actor, todayStr) {
  if (chore.paused) {
    return `⏸️ #${chore.id} *${chore.title}* is paused (resume it first).`;
  }
  const snapshot = JSON.parse(JSON.stringify(chore));
  const cur = currentAssignee(chore);
  const byId = actor ? actor.id : null;
  const byName = senderDisplayName(state, actor);
  const nowIso = new Date(Date.now()).toISOString();

  state.history.unshift({
    choreId: chore.id,
    title: chore.title,
    at: nowIso,
    byId,
    byName,
    assigneeName: cur ? assigneeLabel(state, cur, false) : null,
    prevChoreSnapshot: snapshot,
  });

  for (const t of state.tracked) {
    if (Array.isArray(t.choreIds)) {
      t.choreIds = t.choreIds.filter((id) => id !== chore.id);
    }
  }

  if (!chore.schedule || chore.schedule.kind === "once") {
    state.chores = state.chores.filter((c) => c.id !== chore.id);
    return `✅ *${chore.title}* (#${chore.id}) marked done by ${byName}!`;
  }

  chore.lastDone = { at: nowIso, byId, byName };
  chore.dueDate = nextDueDateAfter(chore.schedule, chore.dueDate, todayStr, false);
  if (chore.assignees && chore.assignees.length > 1) {
    chore.turnIndex = ((chore.turnIndex || 0) + 1) % chore.assignees.length;
  }

  const nextWho = assigneeLabel(state, currentAssignee(chore), false);
  const nextBadge = formatDueBadge(chore.dueDate, todayStr);
  return `✅ *${chore.title}* (#${chore.id}) done by ${byName} — next: ${nextWho} (${nextBadge}).`;
}

function skipChore(state, chore, skipDateFlag, todayStr) {
  if (chore.paused) {
    return `⏸️ #${chore.id} *${chore.title}* is paused.`;
  }
  const rotating = chore.assignees && chore.assignees.length > 1;
  if (rotating && !skipDateFlag) {
    const prevWho = assigneeLabel(state, currentAssignee(chore), false);
    chore.turnIndex = ((chore.turnIndex || 0) + 1) % chore.assignees.length;
    const nextWho = assigneeLabel(state, currentAssignee(chore), false);
    return `⏭️ Skipped ${prevWho} on *${chore.title}* (#${chore.id}) — now ${nextWho}'s turn (${formatDueBadge(chore.dueDate, todayStr)}).`;
  }

  if (!chore.schedule || chore.schedule.kind === "once") {
    return rotating && skipDateFlag
      ? `ℹ️ #${chore.id} *${chore.title}* is a one-off chore (no recurring date to skip; omit \`date\` to pass the turn, or use \`delete\`).`
      : `ℹ️ #${chore.id} *${chore.title}* is a non-rotating one-off chore (use \`delete\` to remove it).`;
  }
  chore.dueDate = nextDueDateAfter(chore.schedule, chore.dueDate, todayStr, true);
  const who = assigneeLabel(state, currentAssignee(chore), false);
  return `⏭️ Skipped occurrence of *${chore.title}* (#${chore.id}) — next due: ${formatDueBadge(chore.dueDate, todayStr)} (${who}).`;
}

function claimChore(ctx, state, chore, sender) {
  if (chore.paused) {
    return `⏸️ #${chore.id} *${chore.title}* is paused (resume it first).`;
  }
  if (!sender || !sender.id) return "Could not identify sender.";
  const me = { userId: sender.id, name: senderDisplayName(state, sender) };
  if (!chore.assignees || chore.assignees.length === 0) {
    chore.assignees = [me];
    chore.turnIndex = 0;
    return `🙋 ${me.name} claimed *${chore.title}* (#${chore.id}).`;
  }
  const existingIdx = chore.assignees.findIndex((a) => matchesSender(a, sender, state));
  if (existingIdx >= 0) {
    chore.assignees[existingIdx] = me;
    chore.turnIndex = existingIdx;
    return `🙋 ${me.name} took over *${chore.title}* (#${chore.id}).`;
  }
  if (Boolean(ctx.config.get("admins_only_manage")) && !sender.is_admin) {
    return "🔒 Only Room Admins can take over someone else's assigned chore (`admins_only_manage` is enabled).";
  }
  if (chore.assignees.length === 1) {
    chore.assignees = [me];
    chore.turnIndex = 0;
  } else {
    chore.assignees.splice(chore.turnIndex || 0, 0, me);
  }
  return `🙋 ${me.name} took over *${chore.title}* (#${chore.id}).`;
}

function handleList(ctx, state, filterRaw, todayStr) {
  const mode = String(filterRaw || "").trim().toLowerCase() || "active";
  if (!VALID_LIST_MODES.has(mode)) {
    ctx.reply(`Unknown filter "${filterRaw}". Try: \`${ctx.prefix}chores [all|overdue|mine]\`.`);
    return;
  }

  let items = sortChoresForDisplay(state.chores);
  if (mode === "overdue") {
    items = items.filter((c) => !c.paused && c.dueDate && c.dueDate < todayStr);
  } else if (mode === "mine") {
    items = items.filter((c) => !c.paused && matchesSender(currentAssignee(c), ctx.sender, state));
  } else if (mode === "active") {
    items = items.filter((c) => !c.paused);
  }

  if (items.length === 0) {
    const msg =
      mode === "overdue"
        ? "🎉 No overdue chores!"
        : mode === "mine"
          ? "🎉 You have no chores assigned right now."
          : `No chores yet. Add one with \`${ctx.prefix}chore add Take out trash | tue,fri | @alice @bob\`.`;
    ctx.reply(msg);
    return;
  }

  const titles = {
    overdue: "🔴 Overdue Chores",
    mine: `📋 Chores for ${senderDisplayName(state, ctx.sender)}`,
    all: "📋 All Chores",
    active: "📋 Household Chores",
  };
  const lines = [titles[mode], ...items.map((c) => formatChoreLine(state, c, todayStr, false, null))];
  const openIds = items.filter((c) => !c.paused).map((c) => c.id);
  if (openIds.length === 0) {
    ctx.reply(lines.join("\n"));
    return;
  }
  const exampleHint =
    openIds.length === 1
      ? `Reply \`done\` or react ✅ to mark #${openIds[0]} done.`
      : `Reply with a # (e.g. \`${openIds[0]}\`, \`done ${openIds[0]} ${openIds[1]}\`, \`skip ${openIds[0]}\`) or react ✅ if 1 chore is yours.`;
  lines.push(exampleHint);

  sendInteractive(ctx, state, lines.join("\n"), openIds, openIds.length === 1, null);
}

function handleAdd(ctx, state, rest, todayStr) {
  if (!requireManagePerm(ctx)) return;
  const parts = rest.split("|").map((s) => s.trim());
  const title = parts[0];
  if (!title) {
    ctx.reply(
      `Usage: \`${ctx.prefix}chore add <title> [| <schedule>] [| <assignees>]\`\n` +
        `Examples:\n` +
        `• \`${ctx.prefix}chore add Fix kitchen sink\`\n` +
        `• \`${ctx.prefix}chore add Take out trash | tue,fri | @alice @bob\`\n` +
        `• \`${ctx.prefix}chore add Wash sheets | every 14d | @alice\``
    );
    return;
  }

  const mentions = ctx.message && Array.isArray(ctx.message.mentions) ? ctx.message.mentions : [];
  let schedule = { kind: "once" };
  let dueDate = null;
  let assignees = [];

  if (parts.length === 2 && parts[1]) {
    const parsed = parseSchedule(parts[1], todayStr);
    if (parsed) {
      schedule = parsed.schedule;
      dueDate = parsed.dueDate;
    } else if (looksLikeScheduleAttempt(parts[1])) {
      ctx.reply(
        `Couldn't understand schedule "${parts[1]}". Try: \`daily\`, \`weekly\`, \`tue,fri\`, \`weekdays\`, \`every 14d\`, \`monthly 1\`, \`tomorrow\`, or \`YYYY-MM-DD\`.`
      );
      return;
    } else {
      assignees = parseAssignees(parts[1], mentions, state, title);
    }
  } else if (parts.length >= 3) {
    if (parts[1]) {
      const parsed = parseSchedule(parts[1], todayStr);
      if (!parsed) {
        ctx.reply(
          `Couldn't understand schedule "${parts[1]}". Try: \`daily\`, \`weekly\`, \`tue,fri\`, \`weekdays\`, \`every 14d\`, \`monthly 1\`, \`tomorrow\`, or \`YYYY-MM-DD\`.`
        );
        return;
      }
      schedule = parsed.schedule;
      dueDate = parsed.dueDate;
    }
    if (parts[2]) {
      assignees = parseAssignees(parts[2], mentions, state, `${title} ${parts[1] || ""}`);
    }
  }

  const chore = {
    id: state.nextId++,
    title,
    schedule,
    assignees,
    turnIndex: 0,
    dueDate,
    paused: false,
    createdAt: new Date(Date.now()).toISOString(),
    lastDone: null,
  };
  state.chores.push(chore);

  const who =
    assignees.length > 1
      ? `${assignees.map((a) => assigneeLabel(state, a, false)).join(" → ")} (rotating)`
      : assigneeLabel(state, currentAssignee(chore), false);
  const msg =
    `➕ Added #${chore.id} *${chore.title}*\n` +
    `• Schedule: ${formatSchedule(schedule)} (${formatDueBadge(dueDate, todayStr)})\n` +
    `• Assigned: ${who}`;
  sendInteractive(ctx, state, msg, [chore.id], true, null);
}

function handleDoneCmd(ctx, state, rest, todayStr) {
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  ctx.reply(completeChore(state, found.chore, ctx.sender, todayStr));
}

function handleUndoCmd(ctx, state, rest) {
  if (state.history.length === 0) {
    ctx.reply("Nothing to undo yet.");
    return;
  }
  const q = String(rest || "").trim();
  let idx = 0;
  if (q) {
    const idMatch = q.match(/^#?(\d+)$/);
    if (idMatch) {
      const id = Number(idMatch[1]);
      idx = state.history.findIndex((h) => h.choreId === id);
    } else {
      const lower = q.toLowerCase();
      idx = state.history.findIndex((h) => h.title.toLowerCase().includes(lower));
    }
    if (idx < 0) {
      ctx.reply(`No recent completion matching "${q}" to undo.`);
      return;
    }
  }

  const entry = state.history[idx];
  if (!entry.prevChoreSnapshot) {
    ctx.reply(`Cannot undo #${entry.choreId} *${entry.title}* (chore was deleted or edited after completion).`);
    return;
  }

  const existingIdx = state.chores.findIndex((c) => c.id === entry.prevChoreSnapshot.id);
  if (existingIdx < 0) {
    const isSelf = Boolean(entry.byId && ctx.sender && ctx.sender.id === entry.byId);
    if (Boolean(ctx.config.get("admins_only_manage")) && !(ctx.sender && ctx.sender.is_admin) && !isSelf) {
      ctx.reply("🔒 Only Room Admins or the member who completed it can undo a one-off chore (`admins_only_manage` is enabled).");
      return;
    }
    state.history.splice(idx, 1);
    state.chores.push(entry.prevChoreSnapshot);
  } else {
    state.history.splice(idx, 1);
    const current = state.chores[existingIdx];
    current.dueDate = entry.prevChoreSnapshot.dueDate;
    current.lastDone = entry.prevChoreSnapshot.lastDone;
    if (current.assignees && current.assignees.length > 0) {
      current.turnIndex = entry.prevChoreSnapshot.turnIndex % current.assignees.length;
    }
  }
  ctx.reply(`↩️ Undid completion of #${entry.choreId} *${entry.title}*.`);
}

function handleSkipCmd(ctx, state, rest, todayStr) {
  const trimmed = String(rest || "").trim();
  if (!trimmed) {
    ctx.reply(`Usage: \`${ctx.prefix}chore skip <id|name> [date]\``);
    return;
  }
  const tokens = trimmed.split(/\s+/);
  let skipDateFlag = false;
  if (tokens.length > 1 && (tokens[tokens.length - 1].toLowerCase() === "date" || tokens[tokens.length - 1].toLowerCase() === "occurrence")) {
    skipDateFlag = true;
    tokens.pop();
  }
  const found = findChore(state, tokens.join(" "));
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  ctx.reply(skipChore(state, found.chore, skipDateFlag, todayStr));
}

function handleClaimCmd(ctx, state, rest) {
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  ctx.reply(claimChore(ctx, state, found.chore, ctx.sender));
}

function splitTargetAndRest(raw) {
  const s = String(raw || "").trim();
  if (s.includes("|")) {
    const idx = s.indexOf("|");
    return [s.slice(0, idx).trim(), s.slice(idx + 1).trim()];
  }
  const sp = s.search(/\s/);
  if (sp < 0) return [s, ""];
  return [s.slice(0, sp).trim(), s.slice(sp + 1).trim()];
}

function handleAssignCmd(ctx, state, rest) {
  if (!requireManagePerm(ctx)) return;
  const [target, whoRaw] = splitTargetAndRest(rest);
  if (!target || !whoRaw) {
    ctx.reply(`Usage: \`${ctx.prefix}chore assign <#id|name> <@user1 @user2 | none>\` (use \`|\` if name has spaces)`);
    return;
  }
  const found = findChore(state, target);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  const isClear = CLEAR_ASSIGNEE_WORDS.has(whoRaw.trim().toLowerCase());
  const mentions = ctx.message && Array.isArray(ctx.message.mentions) ? ctx.message.mentions : [];
  const assignees = isClear ? [] : parseAssignees(whoRaw, mentions, state, target);
  if (!isClear && assignees.length === 0) {
    ctx.reply(`Please provide at least one valid assignee, or use \`none\` to unassign.`);
    return;
  }
  found.chore.assignees = assignees;
  found.chore.turnIndex = 0;
  invalidateUndoForChore(state, found.chore.id);
  const label =
    assignees.length === 0
      ? "anyone (unassigned)"
      : assignees.length > 1
        ? `${assignees.map((a) => assigneeLabel(state, a, false)).join(" → ")} (rotating)`
        : assigneeLabel(state, assignees[0], false);
  ctx.reply(`👥 Updated assignees for #${found.chore.id} *${found.chore.title}*: ${label}.`);
}

function handleScheduleCmd(ctx, state, rest, todayStr) {
  if (!requireManagePerm(ctx)) return;
  const [target, schedRaw] = splitTargetAndRest(rest);
  if (!target || !schedRaw) {
    ctx.reply(`Usage: \`${ctx.prefix}chore schedule <#id|name> <schedule>\` (use \`|\` if name has spaces)`);
    return;
  }
  const found = findChore(state, target);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  const parsed = parseSchedule(schedRaw, todayStr);
  if (!parsed) {
    ctx.reply(`Couldn't understand schedule "${schedRaw}".`);
    return;
  }
  found.chore.schedule = parsed.schedule;
  found.chore.dueDate = parsed.dueDate;
  invalidateUndoForChore(state, found.chore.id);
  ctx.reply(
    `🗓️ Updated #${found.chore.id} *${found.chore.title}*: ${formatSchedule(parsed.schedule)} (${formatDueBadge(parsed.dueDate, todayStr)}).`
  );
}

function handlePauseResume(ctx, state, rest, pause) {
  if (!requireManagePerm(ctx)) return;
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  found.chore.paused = pause;
  invalidateUndoForChore(state, found.chore.id);
  ctx.reply(pause ? `⏸️ Paused #${found.chore.id} *${found.chore.title}*.` : `▶️ Resumed #${found.chore.id} *${found.chore.title}*.`);
}

function handleDeleteCmd(ctx, state, rest) {
  if (!requireManagePerm(ctx)) return;
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  state.chores = state.chores.filter((c) => c.id !== found.chore.id);
  invalidateUndoForChore(state, found.chore.id);
  ctx.reply(`🗑️ Deleted #${found.chore.id} *${found.chore.title}*.`);
}

function handleInfoCmd(ctx, state, rest, todayStr, offsetMin) {
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  const c = found.chore;
  const lines = [
    `📌 #${c.id} *${c.title}*${c.paused ? " [PAUSED]" : ""}`,
    `• Schedule: ${formatSchedule(c.schedule)}`,
    `• Due: ${formatDueBadge(c.dueDate, todayStr)}${c.dueDate ? ` (${c.dueDate})` : ""}`,
  ];
  if (!c.assignees || c.assignees.length === 0) {
    lines.push("• Assigned: anyone");
  } else if (c.assignees.length === 1) {
    lines.push(`• Assigned: ${assigneeLabel(state, c.assignees[0], false)}`);
  } else {
    const order = c.assignees
      .map((a, i) => {
        const lbl = assigneeLabel(state, a, false);
        return i === (c.turnIndex || 0) % c.assignees.length ? `*${lbl}* (up next)` : lbl;
      })
      .join(" → ");
    lines.push(`• Rotation: ${order}`);
  }
  if (c.lastDone) {
    lines.push(`• Last done: ${c.lastDone.byName} on ${formatTimestampLocalDate(c.lastDone.at, offsetMin)}`);
  }
  const recent = state.history.filter((h) => h.choreId === c.id).slice(0, 3);
  if (recent.length > 0) {
    lines.push("• Recent: " + recent.map((h) => `${h.byName} (${formatTimestampLocalDate(h.at, offsetMin)})`).join(", "));
  }
  if (!c.paused) {
    lines.push("Reply `done`, `skip`, or react ✅ to complete.");
    sendInteractive(ctx, state, lines.join("\n"), [c.id], true, null);
  } else {
    ctx.reply(lines.join("\n"));
  }
}

function handleHistoryCmd(ctx, state, rest, offsetMin) {
  const q = String(rest || "").trim();
  let entries = state.history;
  if (q) {
    const idMatch = q.match(/^#?(\d+)$/);
    if (idMatch) {
      const id = Number(idMatch[1]);
      entries = entries.filter((h) => h.choreId === id);
    } else {
      const lower = q.toLowerCase();
      entries = entries.filter((h) => h.title.toLowerCase().includes(lower));
    }
  }
  const slice = entries.slice(0, 10);
  if (slice.length === 0) {
    ctx.reply(q ? `No completion history matching "${q}".` : "No completed chores recorded yet.");
    return;
  }
  const lines = [
    q ? `📜 Completion History ("${q}")` : "📜 Recent Completions",
    ...slice.map((h) => `• ${formatTimestampLocalDate(h.at, offsetMin)} — *${h.title}* (#${h.choreId}) by ${h.byName}`),
  ];
  ctx.reply(lines.join("\n"));
}

function handleNudgeCmd(ctx, state, rest, todayStr) {
  const found = findChore(state, rest);
  if (found.error) {
    ctx.reply(found.error);
    return;
  }
  const c = found.chore;
  if (c.paused) {
    ctx.reply(`⏸️ #${c.id} *${c.title}* is paused.`);
    return;
  }
  const mentions = [];
  const who = assigneeLabel(state, currentAssignee(c), true, mentions);
  const text =
    `👋 Reminder for ${who}: *${c.title}* (#${c.id}) — ${formatDueBadge(c.dueDate, todayStr)}.\n` +
    `Reply \`done\` or react ✅ once finished!`;
  sendInteractive(ctx, state, text, [c.id], true, mentions);
}

function handleDigestCmd(ctx, state, rest) {
  const offsetStr = formatOffset(getOffsetMinutes(ctx));
  const tokens = String(rest || "").trim().split(/\s+/).filter(Boolean);

  if (tokens.length === 0) {
    const morning = state.digest.morning ? `${state.digest.morning} (${offsetStr})` : "off";
    const evening = state.digest.evening ? `${state.digest.evening} (${offsetStr})` : "off";
    ctx.reply(
      `⏰ Chore Reminders:\n` +
        `• Daily digest: ${morning}\n` +
        `• Evening overdue nudge: ${evening}\n` +
        `Change with \`${ctx.prefix}chore digest <HH:MM|off>\` or \`${ctx.prefix}chore digest evening <HH:MM|off>\`.`
    );
    return;
  }

  if (!requireManagePerm(ctx)) return;

  let slot = "morning";
  let valRaw = tokens[0];
  if (tokens[0].toLowerCase() === "evening") {
    slot = "evening";
    valRaw = tokens[1] || "";
  } else if (tokens[0].toLowerCase() === "morning") {
    valRaw = tokens[1] || "";
  }

  if (!valRaw) {
    ctx.reply(`Usage: \`${ctx.prefix}chore digest [morning|evening] <HH:MM|off>\``);
    return;
  }

  if (valRaw.toLowerCase() === "off" || valRaw.toLowerCase() === "none") {
    state.digest[slot] = null;
    reconcileSchedules(ctx, state);
    ctx.reply(`🔕 ${slot === "morning" ? "Daily digest" : "Evening overdue nudge"} turned off.`);
    return;
  }

  const hhmm = parseTimeHHMM(valRaw);
  if (!hhmm) {
    ctx.reply(`Invalid time "${valRaw}". Use 24h \`HH:MM\` (e.g. \`08:00\`, \`19:30\`) or \`off\`.`);
    return;
  }
  state.digest[slot] = hhmm;
  reconcileSchedules(ctx, state);
  ctx.reply(
    `⏰ ${slot === "morning" ? "Daily digest" : "Evening overdue nudge"} set to ${hhmm} (${offsetStr}).`
  );
}

function handleMembersCmd(ctx, state) {
  const knownLines = Object.entries(state.members).map(([uid, info]) => {
    const aliases = info.aliases && info.aliases.length > 0 ? ` (aliases: ${info.aliases.join(", ")})` : "";
    return `• ${info.name || localPart(uid)}${aliases}`;
  });
  const plainNames = new Set();
  for (const c of state.chores) {
    for (const a of c.assignees || []) {
      if (!a.userId && a.name) plainNames.add(a.name);
    }
  }
  const lines = ["👥 Known Chore Members"];
  if (knownLines.length > 0) {
    lines.push("WhatsApp-linked:", ...knownLines);
  }
  if (plainNames.size > 0) {
    lines.push("Plain names (not linked to a WhatsApp user):", ...Array.from(plainNames).map((n) => `• ${n}`));
  }
  if (knownLines.length === 0 && plainNames.size === 0) {
    lines.push("None learned yet — members are added automatically when they interact or are assigned.");
  } else if (plainNames.size > 0) {
    lines.push(`Link a plain name with \`${ctx.prefix}chore link <name> @user\`.`);
  }
  ctx.reply(lines.join("\n"));
}

function handleLinkCmd(ctx, state, rest) {
  if (!requireManagePerm(ctx)) return;
  const trimmed = String(rest || "").trim();
  const m = trimmed.match(/^(.+?)\s+(@\S+)$/);
  if (!m) {
    ctx.reply(`Usage: \`${ctx.prefix}chore link <plain name> @user\``);
    return;
  }
  const plainName = m[1].trim();
  const mentionToken = m[2].trim();
  const mentions = ctx.message && Array.isArray(ctx.message.mentions) ? ctx.message.mentions : [];
  const parsed = parseAssignees(mentionToken, mentions, state, plainName);
  if (parsed.length !== 1 || !parsed[0].userId) {
    ctx.reply(`Please @mention a WhatsApp user to link "${plainName}" to.`);
    return;
  }
  const target = parsed[0];
  const plainLower = plainName.toLowerCase();

  for (const [uid, existing] of Object.entries(state.members)) {
    if (uid !== target.userId && Array.isArray(existing.aliases)) {
      existing.aliases = existing.aliases.filter((a) => a.toLowerCase() !== plainLower);
    }
  }

  const info = state.members[target.userId] || { name: target.name, aliases: [] };
  if (!Array.isArray(info.aliases)) info.aliases = [];
  if (!info.aliases.some((a) => a.toLowerCase() === plainLower)) {
    info.aliases.push(plainName);
  }
  state.members[target.userId] = info;

  let updated = 0;
  for (const chore of state.chores) {
    if (!Array.isArray(chore.assignees) || chore.assignees.length === 0) continue;
    let touched = false;
    const prevCurrent = currentAssignee(chore);
    for (const a of chore.assignees) {
      if (!a.userId && a.name.toLowerCase() === plainLower) {
        a.userId = target.userId;
        a.name = info.name || target.name;
        touched = true;
      }
    }
    if (touched) {
      updated++;
      const deduped = [];
      const seen = new Set();
      for (const a of chore.assignees) {
        const key = a.userId ? `u:${a.userId}` : `n:${a.name.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(a);
        }
      }
      chore.assignees = deduped;
      const prevKey = prevCurrent
        ? prevCurrent.userId
          ? `u:${prevCurrent.userId}`
          : prevCurrent.name.toLowerCase() === plainLower
            ? `u:${target.userId}`
            : `n:${prevCurrent.name.toLowerCase()}`
        : null;
      const newIdx = prevKey
        ? deduped.findIndex((a) => (a.userId ? `u:${a.userId}` : `n:${a.name.toLowerCase()}`) === prevKey)
        : 0;
      chore.turnIndex = newIdx >= 0 ? newIdx : 0;
    }
  }
  ctx.reply(`🔗 Linked "${plainName}" → ${info.name || target.name} (updated ${updated} chore${updated === 1 ? "" : "s"}).`);
}

function handleHelpCmd(ctx) {
  const p = ctx.prefix;
  ctx.reply(
    [
      "🧹 *Family Chores Help*",
      `• \`${p}chores [all|overdue|mine]\` — list chores`,
      `• \`${p}chore add <title> [| <schedule>] [| <assignees>]\``,
      `  Schedules: \`daily\`, \`weekly\`, \`tue,fri\`, \`weekdays\`, \`every 14d\`, \`monthly 1\`, \`tomorrow\`, \`YYYY-MM-DD\``,
      `• \`${p}chore done <id|name>\` · \`undo [id|name]\` · \`skip <id|name> [date]\` · \`claim <id|name>\``,
      `• \`${p}chore assign <id|name> <@a @b|none>\` · \`schedule <id|name> <sched>\``,
      `• \`${p}chore pause|resume|delete|info|nudge <id|name>\` · \`history [id|name]\``,
      `• \`${p}chore digest [evening] <HH:MM|off>\` · \`members\` · \`link <name> @user\``,
      `Tip: Quote-reply to any list with a \`#\` (or \`done 1\`, \`skip 2\`) or react ✅ to complete!`,
    ].join("\n")
  );
}

function sendScheduledDigest(ctx, state, isEvening, todayStr) {
  const due = sortChoresForDisplay(state.chores).filter(
    (c) => !c.paused && c.dueDate && c.dueDate <= todayStr
  );
  if (due.length === 0) return;

  const mentions = [];
  const header = isEvening
    ? "🌙 Still undone today:"
    : `☀️ Chores for today (${todayStr}):`;
  const lines = [
    header,
    ...due.map((c) => formatChoreLine(state, c, todayStr, true, mentions)),
    due.length === 1
      ? `Reply \`done\` or react ✅ to complete #${due[0].id}.`
      : `Quote-reply with a # (e.g. \`${due[0].id}\`, \`done ${due[0].id} ${due[1].id}\`) or react ✅ if 1 chore is yours.`,
  ];

  sendInteractive(
    ctx,
    state,
    lines.join("\n"),
    due.map((c) => c.id),
    due.length === 1,
    mentions
  );
}

function trackedOriginals(entry) {
  return Array.isArray(entry.originalChoreIds) ? entry.originalChoreIds : entry.choreIds || [];
}

export default {
  commands: {
    chores(ctx, args) {
      const state = loadState(ctx);
      learnSender(state, ctx.sender);
      reconcileSchedules(ctx, state);
      const todayStr = localTodayStr(getOffsetMinutes(ctx));
      handleList(ctx, state, args, todayStr);
      saveState(ctx, state);
    },

    chore(ctx, args) {
      const state = loadState(ctx);
      learnSender(state, ctx.sender);
      reconcileSchedules(ctx, state);
      const offsetMin = getOffsetMinutes(ctx);
      const todayStr = localTodayStr(offsetMin);

      const trimmed = String(args || "").trim();
      if (!trimmed) {
        handleList(ctx, state, "active", todayStr);
        saveState(ctx, state);
        return;
      }

      const sp = trimmed.search(/\s/);
      const sub = (sp < 0 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
      const rest = sp < 0 ? "" : trimmed.slice(sp + 1).trim();

      switch (sub) {
        case "list":
        case "ls":
          handleList(ctx, state, rest, todayStr);
          break;
        case "mine":
          handleList(ctx, state, "mine", todayStr);
          break;
        case "overdue":
          handleList(ctx, state, "overdue", todayStr);
          break;
        case "add":
        case "new":
          handleAdd(ctx, state, rest, todayStr);
          break;
        case "done":
        case "check":
        case "complete":
          handleDoneCmd(ctx, state, rest, todayStr);
          break;
        case "undo":
          handleUndoCmd(ctx, state, rest);
          break;
        case "skip":
          handleSkipCmd(ctx, state, rest, todayStr);
          break;
        case "claim":
        case "take":
          handleClaimCmd(ctx, state, rest);
          break;
        case "assign":
          handleAssignCmd(ctx, state, rest);
          break;
        case "schedule":
        case "sched":
          handleScheduleCmd(ctx, state, rest, todayStr);
          break;
        case "pause":
          handlePauseResume(ctx, state, rest, true);
          break;
        case "resume":
        case "unpause":
          handlePauseResume(ctx, state, rest, false);
          break;
        case "delete":
        case "remove":
        case "rm":
          handleDeleteCmd(ctx, state, rest);
          break;
        case "info":
        case "show":
          handleInfoCmd(ctx, state, rest, todayStr, offsetMin);
          break;
        case "history":
        case "log":
          handleHistoryCmd(ctx, state, rest, offsetMin);
          break;
        case "nudge":
        case "ping":
          handleNudgeCmd(ctx, state, rest, todayStr);
          break;
        case "digest":
        case "reminders":
          handleDigestCmd(ctx, state, rest);
          break;
        case "members":
        case "roster":
          handleMembersCmd(ctx, state);
          break;
        case "link":
          handleLinkCmd(ctx, state, rest);
          break;
        case "help":
          handleHelpCmd(ctx);
          break;
        default:
          ctx.reply(`Unknown subcommand "${sub}". Run \`${ctx.prefix}chore help\` to see available commands.`);
          break;
      }

      saveState(ctx, state);
    },
  },

  onReply(ctx, session, message) {
    const state = loadState(ctx);
    learnSender(state, ctx.sender);
    const todayStr = localTodayStr(getOffsetMinutes(ctx));
    const nowMs = Date.now();

    const entry = state.tracked.find((t) => t.sessionId === session.id && t.expiresAtMs > nowMs);
    if (!entry) {
      ctx.reply(`That chore message has expired. Run \`${ctx.prefix}chores\` for a fresh list.`);
      return;
    }

    const raw = String((message && message.text) || "").trim();
    if (!raw) return;
    const lower = raw.toLowerCase();
    const originals = trackedOriginals(entry);

    if (entry.single && originals.length === 1) {
      const targetId = originals[0];
      const isDoneToken =
        lower === "done" ||
        lower === "yes" ||
        CHECKMARK_EMOJIS.has(raw) ||
        lower === `#${targetId}` ||
        lower === String(targetId) ||
        lower === `done ${targetId}` ||
        lower === `done #${targetId}`;
      const isSkipToken = lower === "skip" || lower === "skip date" || lower === "skip occurrence";
      const isClaimToken = lower === "claim";

      if (isDoneToken || isSkipToken || isClaimToken) {
        if (!entry.choreIds.includes(targetId)) {
          ctx.reply(`ℹ️ #${targetId} was already completed from this message.`);
          saveState(ctx, state);
          return;
        }
        const chore = state.chores.find((c) => c.id === targetId);
        if (!chore) {
          ctx.reply("That chore is no longer active.");
        } else if (isDoneToken) {
          ctx.reply(completeChore(state, chore, ctx.sender, todayStr));
        } else if (isSkipToken) {
          ctx.reply(skipChore(state, chore, lower !== "skip", todayStr));
        } else {
          ctx.reply(claimChore(ctx, state, chore, ctx.sender));
        }
        saveState(ctx, state);
        return;
      }
    }

    const skipMatch = lower.match(/^skip\s+#?(\d+)(?:\s+(date|occurrence))?$/);
    if (skipMatch) {
      const id = Number(skipMatch[1]);
      if (!originals.includes(id)) {
        ctx.reply(`⚠️ #${id} is not on this list.`);
      } else if (!entry.choreIds.includes(id)) {
        ctx.reply(`ℹ️ #${id} was already completed from this list.`);
      } else {
        const chore = state.chores.find((c) => c.id === id);
        ctx.reply(chore ? skipChore(state, chore, Boolean(skipMatch[2]), todayStr) : `No active chore #${id}.`);
      }
      saveState(ctx, state);
      return;
    }

    const claimMatch = lower.match(/^claim\s+#?(\d+)$/);
    if (claimMatch) {
      const id = Number(claimMatch[1]);
      if (!originals.includes(id)) {
        ctx.reply(`⚠️ #${id} is not on this list.`);
      } else if (!entry.choreIds.includes(id)) {
        ctx.reply(`ℹ️ #${id} was already completed from this list.`);
      } else {
        const chore = state.chores.find((c) => c.id === id);
        ctx.reply(chore ? claimChore(ctx, state, chore, ctx.sender) : `No active chore #${id}.`);
      }
      saveState(ctx, state);
      return;
    }

    const doneBody = lower.startsWith("done ") ? lower.slice(5).trim() : lower;
    const idTokens = doneBody.split(/[\s,]+/).filter(Boolean);
    if (idTokens.length > 0 && idTokens.every((t) => /^#?\d+$/.test(t))) {
      const ids = Array.from(new Set(idTokens.map((t) => Number(t.replace(/^#/, "")))));
      const replies = [];
      for (const id of ids) {
        if (!originals.includes(id)) {
          replies.push(`⚠️ #${id} is not on this list.`);
        } else if (!entry.choreIds.includes(id)) {
          replies.push(`ℹ️ #${id} was already completed from this list.`);
        } else {
          const chore = state.chores.find((c) => c.id === id);
          replies.push(chore ? completeChore(state, chore, ctx.sender, todayStr) : `⚠️ #${id} is not active.`);
        }
      }
      ctx.reply(replies.join("\n"));
      saveState(ctx, state);
      return;
    }

    ctx.reply("Reply with a chore `#` (e.g. `1`, `done 1 2`), `skip #`, or `claim #`.");
  },

  onReaction(ctx, event) {
    if (!event || !CHECKMARK_EMOJIS.has(event.emoji)) return;
    const state = loadState(ctx);
    const nowMs = Date.now();
    const entry = state.tracked.find(
      (t) => t.messageId && t.messageId === event.messageId && t.expiresAtMs > nowMs
    );
    if (!entry) return;

    learnSender(state, ctx.sender);
    const todayStr = localTodayStr(getOffsetMinutes(ctx));
    const openChores = entry.choreIds
      .map((id) => state.chores.find((c) => c.id === id && !c.paused))
      .filter(Boolean);

    if (openChores.length === 0) return;

    if (entry.single && openChores.length === 1) {
      ctx.reply(completeChore(state, openChores[0], ctx.sender, todayStr), { replyTo: event.messageId });
      saveState(ctx, state);
      return;
    }

    const mine = openChores.filter((c) => matchesSender(currentAssignee(c), ctx.sender, state));
    if (mine.length === 1) {
      ctx.reply(completeChore(state, mine[0], ctx.sender, todayStr), { replyTo: event.messageId });
      saveState(ctx, state);
      return;
    }

    if (openChores.length === 1 && (!openChores[0].assignees || openChores[0].assignees.length === 0)) {
      ctx.reply(completeChore(state, openChores[0], ctx.sender, todayStr), { replyTo: event.messageId });
      saveState(ctx, state);
      return;
    }

    const prompt =
      openChores.length === 1
        ? `That remaining chore isn't assigned to you — quote-reply with \`${openChores[0].id}\` to mark it done.`
        : `Multiple chores are on that list — quote-reply with the chore # (e.g. \`${openChores[0].id}\`) to mark one done.`;
    ctx.reply(prompt, { replyTo: event.messageId });
    saveState(ctx, state);
  },

  onSchedule(ctx, job) {
    if (!job) return;
    const state = loadState(ctx);
    reconcileSchedules(ctx, state);
    const todayStr = localTodayStr(getOffsetMinutes(ctx));

    if (job.name === "morning_digest") {
      if (state.digest.morning && job.id === state.digest.morningJobId) {
        sendScheduledDigest(ctx, state, false, todayStr);
      } else if (job.id && job.id !== state.digest.morningJobId) {
        ctx.schedule.cancel(job.id);
      }
    } else if (job.name === "evening_nudge") {
      if (state.digest.evening && job.id === state.digest.eveningJobId) {
        sendScheduledDigest(ctx, state, true, todayStr);
      } else if (job.id && job.id !== state.digest.eveningJobId) {
        ctx.schedule.cancel(job.id);
      }
    }
    saveState(ctx, state);
  },
};
