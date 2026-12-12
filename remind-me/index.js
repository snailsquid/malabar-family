const MAX_DELAY_SECS = 365 * 86400;
const FIRE_SESSION_TTL_SECS = 86400;
const DELAYED_NOTICE_THRESHOLD_SECS = 120;

const UNIT_SECS = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3600,
  hr: 3600,
  hrs: 3600,
  hour: 3600,
  hours: 3600,
  d: 86400,
  day: 86400,
  days: 86400,
  w: 604800,
  wk: 604800,
  wks: 604800,
  week: 604800,
  weeks: 604800,
};

const DOW_MAP = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const DOW_LABELS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const ACK_WORDS = new Set([
  "done",
  "ok",
  "okay",
  "ack",
  "thanks",
  "thank you",
  "got it",
  "✅",
  "👍",
]);

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function clampConfigInt(ctx, key, fallback, min, max) {
  const raw = Number(ctx.config.get(key));
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function getNowMs(ctx) {
  if (ctx && ctx.message && ctx.message.timestamp) {
    const parsed = Date.parse(ctx.message.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function mentionTag(userId) {
  const s = String(userId || "");
  const idx = s.indexOf("@");
  return "@" + (idx > 0 ? s.slice(0, idx) : s);
}

export function formatUtcTimestamp(isoOrMs) {
  const d = new Date(isoOrMs);
  if (!Number.isFinite(d.getTime())) return String(isoOrMs);
  return (
    d.getUTCFullYear() +
    "-" +
    pad2(d.getUTCMonth() + 1) +
    "-" +
    pad2(d.getUTCDate()) +
    " " +
    pad2(d.getUTCHours()) +
    ":" +
    pad2(d.getUTCMinutes()) +
    " UTC"
  );
}

export function formatDurationShort(totalSecs) {
  const secs = Math.max(1, Math.round(totalSecs));
  const parts = [];
  let rem = secs;
  const days = Math.floor(rem / 86400);
  if (days > 0) {
    parts.push(days + "d");
    rem %= 86400;
  }
  const hours = Math.floor(rem / 3600);
  if (hours > 0) {
    parts.push(hours + "h");
    rem %= 3600;
  }
  const mins = Math.floor(rem / 60);
  if (mins > 0) {
    parts.push(mins + "m");
    rem %= 60;
  }
  if (rem > 0 && parts.length < 2) {
    parts.push(rem + "s");
  }
  return parts.slice(0, 2).join("");
}

function parseClockToken(input) {
  // Matches: 18:30, 9:05, 9am, 9:30pm, 9 pm (with optional leading "at ")
  const m = input.match(
    /^(?:at\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?(?=\s|$|[|,.;!?])/i
  );
  if (!m) return null;
  const hasColon = m[2] !== undefined;
  const meridiem = m[3] ? m[3].toLowerCase() : null;
  // Bare integer without ":" or am/pm is not a clock time.
  if (!hasColon && !meridiem) return null;

  let hour = Number(m[1]);
  const minute = hasColon ? Number(m[2]) : 0;
  if (minute < 0 || minute > 59) return null;

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  return {
    hour,
    minute,
    rest: input.slice(m[0].length).trimStart(),
  };
}

function parseRelativePrefix(input, nowMs) {
  let s = input;
  const hadIn = /^in\s+/i.test(s);
  if (hadIn) {
    s = s.replace(/^in\s+/i, "");
  }

  let totalSecs = 0;
  let matchedAny = false;
  let cursor = s;

  while (cursor.length > 0) {
    const before = cursor;
    // Allow optional "and" between duration segments after first segment.
    const nextCursor = matchedAny ? cursor.replace(/^and\s+/i, "") : cursor;

    // Compact chain like 2h15m30s or single token like 30m, 2 hours
    const mCompact = nextCursor.match(
      /^((?:\d+\s*[a-zA-Z]+)+)(?=\s|$|[|,.;!?])/
    );
    if (mCompact) {
      const chunk = mCompact[1];
      const pieces = [];
      let validChunk = true;
      const pieceRe = /(\d+)\s*([a-zA-Z]+)/g;
      let consumed = 0;
      let pm;
      while ((pm = pieceRe.exec(chunk)) !== null) {
        if (pm.index !== consumed) {
          validChunk = false;
          break;
        }
        consumed = pm.index + pm[0].length;
        const unit = UNIT_SECS[pm[2].toLowerCase()];
        if (!unit) {
          validChunk = false;
          break;
        }
        pieces.push({ n: Number(pm[1]), unit });
      }
      if (validChunk && consumed === chunk.length && pieces.length > 0) {
        for (const p of pieces) {
          totalSecs += p.n * p.unit;
        }
        matchedAny = true;
        cursor = nextCursor.slice(mCompact[0].length).trimStart();
        continue;
      }
    }

    cursor = before;
    break;
  }

  if (!matchedAny) {
    if (hadIn) {
      return {
        error:
          "Could not parse duration after `in`. Try e.g. `in 30m`, `in 2h15m`, or `in 3d`.",
      };
    }
    return null;
  }

  if (!Number.isFinite(totalSecs) || totalSecs < 1 || totalSecs > MAX_DELAY_SECS) {
    return {
      error: "Delay must be between 1s and 365d.",
    };
  }

  const runAtMs = nowMs + totalSecs * 1000;
  const runAtIso = new Date(runAtMs).toISOString();
  return {
    kind: "oneshot",
    mode: "after",
    delaySeconds: Math.floor(totalSecs),
    runAtIso,
    scheduleLabel: formatUtcTimestamp(runAtIso),
    rest: cursor,
  };
}

function parseRecurringPrefix(input) {
  let s = input;
  const isDailyAlias = /^daily(?=\s|$)/i.test(s);
  const isWeekdaysAlias = /^weekdays?(?=\s|$)/i.test(s);
  const isWeekendsAlias = /^weekends?(?=\s|$)/i.test(s);
  const isMonthlyAlias = /^monthly(?=\s|$)/i.test(s);
  const hasEvery = /^every(?=\s|$)/i.test(s);

  if (!hasEvery && !isDailyAlias && !isWeekdaysAlias && !isWeekendsAlias && !isMonthlyAlias) {
    return null;
  }

  const recurringHelp =
    "Supported recurring schedules (UTC): `every <1-23>h`, `every day HH:MM`, `every weekdays HH:MM`, `every weekends HH:MM`, `every mon,wed HH:MM`, `monthly <1-28> HH:MM`.";

  if (hasEvery) {
    s = s.replace(/^every\s*/i, "");
  }

  // 1. every hour / every <N>h / every <N> hours
  if (hasEvery) {
    const mHour = s.match(
      /^(?:(\d+)\s*)?(h|hr|hrs|hour|hours)(?=\s|$|[|,.;!?])/i
    );
    if (mHour) {
      const n = mHour[1] ? Number(mHour[1]) : 1;
      if (!Number.isInteger(n) || n < 1 || n > 23) {
        return { error: "Hourly interval must be between 1 and 23 hours. " + recurringHelp };
      }
      const cronExpr = n === 1 ? "0 * * * *" : "0 */" + n + " * * *";
      const label = n === 1 ? "every hour (UTC)" : "every " + n + "h (UTC)";
      return {
        kind: "recurring",
        cronExpr,
        scheduleLabel: label,
        rest: s.slice(mHour[0].length).trimStart(),
      };
    }
  }

  // 2. daily / every day
  const mDay = s.match(/^(?:day|daily)(?=\s|$)/i);
  if (mDay) {
    const after = s.slice(mDay[0].length).trimStart();
    const clk = parseClockToken(after);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    return {
      kind: "recurring",
      cronExpr: minute + " " + hour + " * * *",
      scheduleLabel: "every day " + pad2(hour) + ":" + pad2(minute) + " UTC",
      rest,
    };
  }

  // 3. weekdays / every weekday(s)
  const mWd = s.match(/^weekdays?(?=\s|$)/i);
  if (mWd) {
    const after = s.slice(mWd[0].length).trimStart();
    const clk = parseClockToken(after);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    return {
      kind: "recurring",
      cronExpr: minute + " " + hour + " * * 1-5",
      scheduleLabel: "every weekdays " + pad2(hour) + ":" + pad2(minute) + " UTC",
      rest,
    };
  }

  // 4. weekends / every weekend(s)
  const mWe = s.match(/^weekends?(?=\s|$)/i);
  if (mWe) {
    const after = s.slice(mWe[0].length).trimStart();
    const clk = parseClockToken(after);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    return {
      kind: "recurring",
      cronExpr: minute + " " + hour + " * * 0,6",
      scheduleLabel: "every weekends " + pad2(hour) + ":" + pad2(minute) + " UTC",
      rest,
    };
  }

  // 5. monthly <1-28> [at] <clock> | every month [on] <1-28> [at] <clock>
  const mMonth = s.match(/^(?:monthly|month)(?=\s|$)/i);
  if (mMonth) {
    let after = s.slice(mMonth[0].length).trimStart();
    after = after.replace(/^on\s+/i, "");
    const mDom = after.match(/^(\d{1,2})(?:st|nd|rd|th)?(?=\s|$|[|,.;!?])/i);
    if (!mDom) {
      return {
        error: "Monthly reminders need a day of month (1–28), e.g. `monthly 1 09:00`.",
      };
    }
    const dom = Number(mDom[1]);
    if (!Number.isInteger(dom) || dom < 1 || dom > 28) {
      return {
        error: "Monthly reminders support days 1–28 so they fire reliably every month.",
      };
    }
    const afterDom = after.slice(mDom[0].length).trimStart();
    const clk = parseClockToken(afterDom);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : afterDom;
    return {
      kind: "recurring",
      cronExpr: minute + " " + hour + " " + dom + " * *",
      scheduleLabel: "monthly day " + dom + " " + pad2(hour) + ":" + pad2(minute) + " UTC",
      rest,
    };
  }

  // 6. every <dow[,dow...]> [at] <clock> (e.g. every mon,wed 19:00 or every tue and thu 9am)
  if (hasEvery) {
    const dows = new Set();
    let cursor = s;
    let first = true;
    while (cursor.length > 0) {
      const next = first ? cursor : cursor.replace(/^(?:,\s*(?:and\s+)?|\s+and\s+)/i, "");
      if (!first && next === cursor) break;
      const mDow = next.match(/^([a-zA-Z]+)(?=\s|,|$)/);
      if (!mDow) break;
      const dowNum = DOW_MAP[mDow[1].toLowerCase()];
      if (dowNum === undefined) break;
      dows.add(dowNum);
      cursor = next.slice(mDow[0].length);
      first = false;
    }
    if (dows.size > 0) {
      const after = cursor.trimStart();
      const clk = parseClockToken(after);
      const hour = clk ? clk.hour : 9;
      const minute = clk ? clk.minute : 0;
      const rest = clk ? clk.rest : after;
      const sorted = Array.from(dows).sort((a, b) => a - b);
      const labelDays = sorted.map((n) => DOW_LABELS[n]).join(",");
      return {
        kind: "recurring",
        cronExpr: minute + " " + hour + " * * " + sorted.join(","),
        scheduleLabel:
          "every " + labelDays + " " + pad2(hour) + ":" + pad2(minute) + " UTC",
        rest,
      };
    }
    return { error: "Unsupported recurring schedule. " + recurringHelp };
  }

  return null;
}

function parseAbsolutePrefix(input, nowMs) {
  const now = new Date(nowMs);

  // 1. ISO date: YYYY-MM-DD [at] [clock]
  const mDate = input.match(/^(\d{4})-(\d{2})-(\d{2})(?=\s|$|[|])/);
  if (mDate) {
    const year = Number(mDate[1]);
    const month = Number(mDate[2]);
    const day = Number(mDate[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return { error: `Invalid calendar date \`${mDate[0]}\`.` };
    }
    const after = input.slice(mDate[0].length).trimStart();
    const clk = parseClockToken(after);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    const targetMs = Date.UTC(year, month - 1, day, hour, minute, 0);
    return finalizeAbsolute(targetMs, nowMs, rest);
  }

  // 2. tomorrow / tmr [at] [clock]
  const mTmr = input.match(/^(?:tomorrow|tmr)(?=\s|$|[|])/i);
  if (mTmr) {
    const after = input.slice(mTmr[0].length).trimStart();
    const clk = parseClockToken(after);
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    const targetMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      hour,
      minute,
      0
    );
    return finalizeAbsolute(targetMs, nowMs, rest);
  }

  // 3. today [at] <clock>
  const mToday = input.match(/^today(?=\s|$|[|])/i);
  if (mToday) {
    const after = input.slice(mToday[0].length).trimStart();
    const clk = parseClockToken(after);
    if (!clk) {
      return { error: "Specify a time after `today`, e.g. `today 18:30` or `today 9pm`." };
    }
    const targetMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      clk.hour,
      clk.minute,
      0
    );
    if (targetMs <= nowMs) {
      return { error: "That time has already passed today (UTC)." };
    }
    return finalizeAbsolute(targetMs, nowMs, clk.rest);
  }

  // 4. [next] <weekday> [at] [clock]
  const mDow = input.match(/^(next\s+)?([a-zA-Z]+)(?=\s|$|[|])/i);
  if (mDow) {
    const dowNum = DOW_MAP[mDow[2].toLowerCase()];
    if (dowNum !== undefined) {
      const explicitNext = Boolean(mDow[1]);
      const after = input.slice(mDow[0].length).trimStart();
      const clk = parseClockToken(after);
      const hour = clk ? clk.hour : 9;
      const minute = clk ? clk.minute : 0;
      const rest = clk ? clk.rest : after;

      const curDow = now.getUTCDay();
      let deltaDays = (dowNum - curDow + 7) % 7;
      if (deltaDays === 0) {
        const candidateToday = Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          hour,
          minute,
          0
        );
        if (explicitNext || candidateToday <= nowMs) {
          deltaDays = 7;
        }
      }
      const targetMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + deltaDays,
        hour,
        minute,
        0
      );
      return finalizeAbsolute(targetMs, nowMs, rest);
    }
  }

  // 5. [at] <clock> (e.g. at 18:30, 18:30, 9pm)
  const clk = parseClockToken(input);
  if (clk) {
    let targetMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      clk.hour,
      clk.minute,
      0
    );
    if (targetMs <= nowMs) {
      targetMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + 1,
        clk.hour,
        clk.minute,
        0
      );
    }
    return finalizeAbsolute(targetMs, nowMs, clk.rest);
  }

  return null;
}

function finalizeAbsolute(targetMs, nowMs, rest) {
  const diffSecs = Math.floor((targetMs - nowMs) / 1000);
  if (diffSecs < 1) {
    return { error: "Scheduled time must be in the future (UTC)." };
  }
  if (diffSecs > MAX_DELAY_SECS) {
    return { error: "Reminders can be scheduled at most 365 days ahead." };
  }
  const runAtIso = new Date(targetMs).toISOString();
  return {
    kind: "oneshot",
    mode: "at",
    delaySeconds: diffSecs,
    runAtIso,
    scheduleLabel: formatUtcTimestamp(runAtIso),
    rest,
  };
}

export function parseSchedulePrefix(input, nowMs, options) {
  const opts = options || {};
  const trimmed = String(input || "").trim();
  if (!trimmed) return null;

  // Try recurring first (starts with every/daily/weekdays/weekends/monthly)
  const rec = parseRecurringPrefix(trimmed);
  if (rec) {
    if (rec.error) return rec;
    if (opts.oneShotOnly) {
      return { error: "Snooze requires a one-shot time or duration (not a recurring schedule)." };
    }
    return rec;
  }

  // Try relative duration
  const rel = parseRelativePrefix(trimmed, nowMs);
  if (rel) return rel;

  // Try absolute date / clock
  const abs = parseAbsolutePrefix(trimmed, nowMs);
  if (abs) return abs;

  return null;
}

function stripLeadingTo(text) {
  const trimmed = String(text || "").trim();
  const stripped = trimmed.replace(/^to\s+/i, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

export function parseWhenAndMessage(input, nowMs, options) {
  const trimmed = String(input || "").trim();
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx >= 0) {
    const left = trimmed.slice(0, pipeIdx).trim();
    const right = trimmed.slice(pipeIdx + 1).trim();
    const parsed = parseSchedulePrefix(left, nowMs, options);
    if (!parsed) {
      return { error: `Could not understand time \`${left}\`.` };
    }
    if (parsed.error) return parsed;
    if (parsed.rest.trim().length > 0) {
      return {
        error: `Unexpected extra text \`${parsed.rest.trim()}\` in time before \`|\`.`,
      };
    }
    return { schedule: parsed, message: right };
  }

  const parsed = parseSchedulePrefix(trimmed, nowMs, options);
  if (!parsed) return null;
  if (parsed.error) return parsed;
  const message = stripLeadingTo(parsed.rest);
  return { schedule: parsed, message };
}

export function parseTargets(args, ctx) {
  const trimmed = String(args || "").trim();
  const senderId = ctx.sender ? ctx.sender.id : "unknown";
  const isDm = ctx.roomKind === "dm";

  if (isDm) {
    const rest = trimmed.replace(/^me(?:\s+|$)/i, "").trim();
    return {
      targetMode: "self",
      targetIds: [senderId],
      rest,
    };
  }

  // Explicit "me"
  if (/^me(?:\s+|$)/i.test(trimmed)) {
    return {
      targetMode: "self",
      targetIds: [senderId],
      rest: trimmed.replace(/^me\s*/i, "").trim(),
    };
  }

  // Explicit "everyone" / "@everyone" / "all" / "@all"
  if (/^@?(?:everyone|all)(?:\s+|$)/i.test(trimmed)) {
    return {
      targetMode: "everyone",
      targetIds: [],
      rest: trimmed.replace(/^@?(?:everyone|all)\s*/i, "").trim(),
    };
  }

  // Leading @mention token(s)
  if (trimmed.startsWith("@")) {
    const inboundMentions =
      ctx.message && Array.isArray(ctx.message.mentions)
        ? ctx.message.mentions.filter((m) => typeof m === "string" && m.length > 0)
        : [];

    const tokens = [];
    let cursor = trimmed;
    while (cursor.length > 0) {
      const m = cursor.match(/^@([^\s,|]+)/);
      if (!m) break;
      tokens.push(m[1].replace(/[.,:;!?]+$/, ""));
      cursor = cursor.slice(m[0].length);
      const sepMention = cursor.match(/^(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s+)(?=@)/i);
      if (sepMention) {
        cursor = cursor.slice(sepMention[0].length);
        continue;
      }
      cursor = cursor.trimStart();
      break;
    }

    if (inboundMentions.length === 0) {
      return {
        error:
          "To remind someone else, tag them with a native @mention (from the mention menu), or use `me` / `everyone`.",
      };
    }

    const matched = [];
    const used = new Set();
    for (const tok of tokens) {
      const tokLower = tok.toLowerCase();
      let found = null;
      for (const jid of inboundMentions) {
        if (used.has(jid)) continue;
        const jidLower = jid.toLowerCase();
        const userPart = jidLower.split("@")[0];
        if (jidLower === tokLower || userPart === tokLower) {
          found = jid;
          break;
        }
      }
      if (!found) {
        // Fallback: WhatsApp display name might differ from JID/LID; pair next unused native mention
        for (const jid of inboundMentions) {
          if (!used.has(jid)) {
            found = jid;
            break;
          }
        }
      }
      if (found) {
        used.add(found);
        matched.push(found);
      }
    }

    if (matched.length === 0) {
      return {
        error:
          "Could not match @mention to a group participant. Pick them from the native @mention menu.",
      };
    }

    return {
      targetMode: "mentions",
      targetIds: matched,
      rest: cursor.trim(),
    };
  }

  // Default: remind self
  return {
    targetMode: "self",
    targetIds: [senderId],
    rest: trimmed,
  };
}

function canModifyReminder(sender, rem, roomKind) {
  if (roomKind === "dm") return true;
  if (!sender) return false;
  if (sender.is_admin) return true;
  if (rem.createdById === sender.id) return true;
  if (
    rem.targetMode === "mentions" &&
    Array.isArray(rem.targetIds) &&
    rem.targetIds.includes(sender.id)
  ) {
    return true;
  }
  return false;
}

function canInteractWithFired(sender, fireRec, roomKind) {
  if (roomKind === "dm") return true;
  if (!sender) return false;
  if (sender.is_admin) return true;
  if (fireRec.targetMode === "everyone") return true;
  if (fireRec.createdById === sender.id) return true;
  if (Array.isArray(fireRec.targetIds) && fireRec.targetIds.includes(sender.id)) {
    return true;
  }
  return false;
}

function allocReminderId(ctx) {
  const raw = ctx.store.get("next_id");
  const next = Number.isInteger(raw) && raw >= 1 ? raw : 1;
  ctx.store.set("next_id", next + 1);
  return next;
}

function loadActiveReminders(ctx) {
  const jobs = ctx.schedule.list() || [];
  const jobMap = new Map();
  for (const j of jobs) {
    if (j && j.id) {
      jobMap.set(j.id, j);
    }
  }

  const keys = ctx.store.listKeys("rem:") || [];
  const active = [];
  for (const key of keys) {
    const rem = ctx.store.get(key);
    if (!rem || !rem.jobId || !jobMap.has(rem.jobId)) {
      ctx.store.delete(key);
      continue;
    }
    const liveJob = jobMap.get(rem.jobId);
    active.push({
      ...rem,
      nextRunAt: liveJob.nextRunAt || rem.runAtIso,
      paused: Boolean(liveJob.paused),
    });
  }

  active.sort((a, b) => {
    const ta = Date.parse(a.nextRunAt || "") || Number.MAX_SAFE_INTEGER;
    const tb = Date.parse(b.nextRunAt || "") || Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return (a.id || 0) - (b.id || 0);
  });
  return active;
}

function scheduleReminderJob(ctx, reminderId, schedule) {
  const graceMins = clampConfigInt(ctx, "grace_window_mins", 60, 1, 10080);
  const maxDelaySeconds = graceMins * 60;
  const payload = { reminderId };

  if (schedule.kind === "recurring") {
    return ctx.schedule.cron(schedule.cronExpr, "remind", payload);
  }
  if (schedule.mode === "after") {
    return ctx.schedule.after(schedule.delaySeconds, "remind", payload, {
      maxDelaySeconds,
    });
  }
  return ctx.schedule.at(schedule.runAtIso, "remind", payload, {
    maxDelaySeconds,
  });
}

function formatTargetSummary(rem, roomKind) {
  if (roomKind === "dm") return "";
  if (rem.targetMode === "everyone") return " → @everyone";
  if (rem.targetMode === "mentions" && Array.isArray(rem.targetIds) && rem.targetIds.length > 0) {
    return " → " + rem.targetIds.map(mentionTag).join(", ");
  }
  if (rem.createdByName) {
    return " → " + rem.createdByName;
  }
  return "";
}

function formatFiredHeader(rem, roomKind, overdueSecs) {
  const prefix = rem.kind === "recurring" ? "🔁⏰" : "⏰";
  const delayTag =
    rem.kind === "oneshot" && overdueSecs > DELAYED_NOTICE_THRESHOLD_SECS
      ? ` (delayed ${formatDurationShort(overdueSecs)})`
      : "";

  if (roomKind === "dm") {
    return {
      line: `${prefix} Reminder #${rem.id}${delayTag}: ${rem.text}`,
      mentions: [],
    };
  }
  if (rem.targetMode === "everyone") {
    return {
      line: `${prefix} Reminder #${rem.id} for @everyone${delayTag}: ${rem.text}`,
      mentions: [],
    };
  }
  const targetIds = Array.isArray(rem.targetIds) ? rem.targetIds.filter(Boolean) : [];
  if (targetIds.length > 0) {
    const tags = targetIds.map(mentionTag).join(" ");
    return {
      line: `${prefix} Reminder #${rem.id} for ${tags}${delayTag}: ${rem.text}`,
      mentions: targetIds,
    };
  }
  return {
    line: `${prefix} Reminder #${rem.id}${delayTag}: ${rem.text}`,
    mentions: [],
  };
}

function renderHelp(prefix) {
  return [
    `⏰ *Remind Me* (times are UTC)`,
    `• \`${prefix}remind [me|@user|everyone] <when> [to] <message>\``,
    `• \`${prefix}reminders [mine]\` (or \`${prefix}remind list [mine]\`)`,
    `• \`${prefix}remind edit <id> <new when | new text | when | text>\``,
    `• \`${prefix}remind cancel <id>\` (aliases: \`del\`, \`rm\`)`,
    ``,
    `Examples:`,
    `• \`${prefix}remind in 30m take out laundry\``,
    `• \`${prefix}remind @user tomorrow 09:00 call dentist\``,
    `• \`${prefix}remind everyone every mon,wed 08:00 take out trash\``,
    `• \`${prefix}remind monthly 1 09:00 | pay rent\``,
  ].join("\n");
}

function handleList(ctx, filterArg) {
  const filter = String(filterArg || "").trim().toLowerCase();
  const mineOnly = filter === "mine" || filter === "me";
  if (filter && !mineOnly && filter !== "all") {
    ctx.reply(`Usage: \`${ctx.prefix}reminders [mine]\``);
    return;
  }

  let list = loadActiveReminders(ctx);
  if (mineOnly && ctx.sender) {
    const uid = ctx.sender.id;
    list = list.filter(
      (r) =>
        r.createdById === uid ||
        (Array.isArray(r.targetIds) && r.targetIds.includes(uid))
    );
  }

  if (list.length === 0) {
    ctx.reply(
      mineOnly
        ? `No upcoming reminders for you. Create one with \`${ctx.prefix}remind in 30m ...\`.`
        : `No upcoming reminders in this room. Create one with \`${ctx.prefix}remind in 30m ...\`.`
    );
    return;
  }

  const header = mineOnly
    ? `⏰ Your upcoming reminders (${list.length}):`
    : `⏰ Upcoming reminders (${list.length}):`;
  const lines = [header];
  for (const r of list) {
    const icon = r.kind === "recurring" ? "🔁" : "•";
    const when =
      r.kind === "recurring"
        ? `${r.scheduleLabel} (next: ${formatUtcTimestamp(r.nextRunAt)})`
        : formatUtcTimestamp(r.nextRunAt);
    const who = formatTargetSummary(r, ctx.roomKind);
    lines.push(`${icon} #${r.id} — ${when}${who}: ${r.text}`);
  }
  ctx.reply(lines.join("\n"));
}

function parseIdArg(raw) {
  const cleaned = String(raw || "").trim().replace(/^#/, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function handleCancel(ctx, idToken) {
  const id = parseIdArg(idToken);
  if (id === null) {
    ctx.reply(`Usage: \`${ctx.prefix}remind cancel <id>\` (e.g. \`${ctx.prefix}remind cancel 3\`)`);
    return;
  }

  loadActiveReminders(ctx);
  const key = "rem:" + id;
  const rem = ctx.store.get(key);
  if (!rem) {
    ctx.reply(`Reminder #${id} not found.`);
    return;
  }
  if (!canModifyReminder(ctx.sender, rem, ctx.roomKind)) {
    ctx.reply(
      `🔒 Only the creator, targeted recipient, or a Room Admin can cancel reminder #${id}.`
    );
    return;
  }

  if (rem.jobId) {
    ctx.schedule.cancel(rem.jobId);
  }
  ctx.store.delete(key);
  ctx.reply(`🗑️ Cancelled reminder #${id}: "${rem.text}"`);
}

function handleEdit(ctx, restArgs) {
  const trimmed = String(restArgs || "").trim();
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    ctx.reply(
      `Usage: \`${ctx.prefix}remind edit <id> <new when | new text | new when | new text>\``
    );
    return;
  }
  const id = parseIdArg(trimmed.slice(0, spaceIdx));
  const body = trimmed.slice(spaceIdx + 1).trim();
  if (id === null || !body) {
    ctx.reply(
      `Usage: \`${ctx.prefix}remind edit <id> <new when | new text | new when | new text>\``
    );
    return;
  }

  loadActiveReminders(ctx);
  const key = "rem:" + id;
  const rem = ctx.store.get(key);
  if (!rem) {
    ctx.reply(`Reminder #${id} not found.`);
    return;
  }
  if (!canModifyReminder(ctx.sender, rem, ctx.roomKind)) {
    ctx.reply(
      `🔒 Only the creator, targeted recipient, or a Room Admin can edit reminder #${id}.`
    );
    return;
  }

  const nowMs = getNowMs(ctx);
  let newSchedule = null;
  let newText = null;

  const pipeIdx = body.indexOf("|");
  if (pipeIdx >= 0) {
    const left = body.slice(0, pipeIdx).trim();
    const right = body.slice(pipeIdx + 1).trim();
    if (left) {
      const parsed = parseSchedulePrefix(left, nowMs);
      if (!parsed) {
        ctx.reply(`Could not understand schedule \`${left}\`.`);
        return;
      }
      if (parsed.error) {
        ctx.reply(`⚠️ ${parsed.error}`);
        return;
      }
      if (parsed.rest.trim().length > 0) {
        ctx.reply(`Unexpected extra text \`${parsed.rest.trim()}\` in schedule before \`|\`.`);
        return;
      }
      newSchedule = parsed;
    }
    if (right) {
      newText = right;
    }
    if (!newSchedule && !newText) {
      ctx.reply("Provide a new schedule, new message text, or both.");
      return;
    }
  } else {
    const parsed = parseSchedulePrefix(body, nowMs);
    if (parsed && parsed.error) {
      ctx.reply(`⚠️ ${parsed.error}`);
      return;
    }
    if (parsed) {
      newSchedule = parsed;
      const tail = stripLeadingTo(parsed.rest);
      if (tail.length > 0) {
        newText = tail;
      }
    } else {
      newText = body;
    }
  }

  if (newSchedule) {
    const oldJobId = rem.jobId;
    const newJobId = scheduleReminderJob(ctx, rem.id, newSchedule);
    if (oldJobId) {
      ctx.schedule.cancel(oldJobId);
    }
    rem.jobId = newJobId;
    rem.kind = newSchedule.kind;
    rem.cronExpr = newSchedule.kind === "recurring" ? newSchedule.cronExpr : null;
    rem.runAtIso = newSchedule.kind === "oneshot" ? newSchedule.runAtIso : null;
    rem.scheduleLabel = newSchedule.scheduleLabel;
  }
  if (newText) {
    rem.text = newText;
  }

  ctx.store.set(key, rem);
  const whenSummary =
    rem.kind === "recurring" ? rem.scheduleLabel : formatUtcTimestamp(rem.runAtIso);
  ctx.reply(`✏️ Updated reminder #${rem.id} (${whenSummary}): "${rem.text}"`);
}

function handleCreate(ctx, args) {
  const active = loadActiveReminders(ctx);
  const maxReminders = clampConfigInt(ctx, "max_reminders", 50, 1, 500);
  if (active.length >= maxReminders) {
    ctx.reply(
      `⚠️ This room has reached the limit of ${maxReminders} active reminders. Cancel one with \`${ctx.prefix}remind cancel <id>\` first.`
    );
    return;
  }

  const targetRes = parseTargets(args, ctx);
  if (targetRes.error) {
    ctx.reply(`⚠️ ${targetRes.error}`);
    return;
  }

  const nowMs = getNowMs(ctx);
  const parsed = parseWhenAndMessage(targetRes.rest, nowMs);
  if (!parsed) {
    ctx.reply(
      `Could not parse reminder time.\nExample: \`${ctx.prefix}remind in 30m take out laundry\` or \`${ctx.prefix}remind help\`.`
    );
    return;
  }
  if (parsed.error) {
    ctx.reply(`⚠️ ${parsed.error}`);
    return;
  }
  if (!parsed.message || parsed.message.trim().length === 0) {
    ctx.reply(
      `Please include a reminder message.\nExample: \`${ctx.prefix}remind in 30m take out laundry\`.`
    );
    return;
  }

  const id = allocReminderId(ctx);
  const schedule = parsed.schedule;
  const jobId = scheduleReminderJob(ctx, id, schedule);

  const rem = {
    id,
    kind: schedule.kind,
    jobId,
    text: parsed.message.trim(),
    scheduleLabel: schedule.scheduleLabel,
    cronExpr: schedule.kind === "recurring" ? schedule.cronExpr : null,
    runAtIso: schedule.kind === "oneshot" ? schedule.runAtIso : null,
    targetMode: targetRes.targetMode,
    targetIds: targetRes.targetIds,
    createdById: ctx.sender ? ctx.sender.id : "unknown",
    createdByName: ctx.sender ? ctx.sender.name : "Someone",
    createdAtIso: new Date(nowMs).toISOString(),
    fireSeq: 0,
    snoozeOfId: null,
  };

  ctx.store.set("rem:" + id, rem);

  const whenText =
    schedule.kind === "recurring"
      ? schedule.scheduleLabel
      : `${formatUtcTimestamp(schedule.runAtIso)} (in ${formatDurationShort(
          schedule.delaySeconds
        )})`;

  let targetNote = "";
  const replyOpts = {};
  if (ctx.roomKind === "group") {
    if (rem.targetMode === "everyone") {
      targetNote = " for @everyone";
    } else if (rem.targetMode === "mentions" && rem.targetIds.length > 0) {
      targetNote = " for " + rem.targetIds.map(mentionTag).join(" ");
      replyOpts.mentions = rem.targetIds;
    }
  }

  const icon = schedule.kind === "recurring" ? "🔁" : "⏰";
  ctx.reply(
    `${icon} Reminder #${id} set${targetNote} — ${whenText}: "${rem.text}"`,
    replyOpts
  );
}

export default {
  commands: {
    remind(ctx, args) {
      const trimmed = String(args || "").trim();
      if (!trimmed) {
        ctx.reply(renderHelp(ctx.prefix));
        return;
      }

      const spaceIdx = trimmed.search(/\s/);
      const first = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();

      if (first === "help") {
        ctx.reply(renderHelp(ctx.prefix));
        return;
      }
      if (first === "list") {
        handleList(ctx, rest);
        return;
      }
      if (first === "cancel" || first === "del" || first === "delete" || first === "rm") {
        handleCancel(ctx, rest);
        return;
      }
      if (first === "edit") {
        handleEdit(ctx, rest);
        return;
      }

      handleCreate(ctx, trimmed);
    },

    reminders(ctx, args) {
      handleList(ctx, args);
    },
  },

  onSchedule(ctx, job) {
    if (!job || job.name !== "remind" || !job.payload || !job.payload.reminderId) {
      return;
    }
    const id = job.payload.reminderId;
    const key = "rem:" + id;
    const rem = ctx.store.get(key);
    if (!rem) return;
    if (rem.jobId && job.id && rem.jobId !== job.id) return;

    const nowMs = Date.now();
    let overdueSecs = 0;
    if (rem.kind === "oneshot" && rem.runAtIso) {
      const scheduledMs = Date.parse(rem.runAtIso);
      if (Number.isFinite(scheduledMs)) {
        overdueSecs = Math.max(0, Math.floor((nowMs - scheduledMs) / 1000));
      }
    }

    const fireSeq = (rem.fireSeq || 0) + 1;
    const sessionId = `fire:${rem.id}:${fireSeq}`;
    const fireRec = {
      reminderId: rem.id,
      fireSeq,
      kind: rem.kind,
      text: rem.text,
      targetMode: rem.targetMode,
      targetIds: rem.targetIds || [],
      createdById: rem.createdById,
      createdByName: rem.createdByName,
      firedAtIso: new Date(nowMs).toISOString(),
    };

    ctx.store.set(sessionId, fireRec, FIRE_SESSION_TTL_SECS);

    if (rem.kind === "oneshot") {
      ctx.store.delete(key);
    } else {
      rem.fireSeq = fireSeq;
      ctx.store.set(key, rem);
    }

    const { line, mentions } = formatFiredHeader(rem, ctx.roomKind, overdueSecs);
    const body = `${line}\nReply with a time (e.g. \`15m\`, \`snooze\`) to snooze, or \`done\` to ack.`;

    ctx.replyAndBind(body, {
      sessionId,
      singleUse: false,
      ttlSeconds: FIRE_SESSION_TTL_SECS,
      mentions,
    });
  },

  onReply(ctx, session, message) {
    const sessionId = session && session.id ? session.id : "";
    const fireRec = ctx.store.get(sessionId);
    if (!fireRec) {
      ctx.reply("This reminder has already been acknowledged or expired.");
      return;
    }

    if (!canInteractWithFired(ctx.sender, fireRec, ctx.roomKind)) {
      ctx.reply("🔒 Only the reminder recipient, creator, or a Room Admin can snooze or acknowledge it.");
      return;
    }

    const raw = String((message && message.text) || "").trim();
    if (!raw) {
      ctx.reply("Reply with a duration/time (e.g. `15m`, `tomorrow 09:00`), `snooze`, or `done`.");
      return;
    }

    const normalizedAck = raw.toLowerCase().replace(/[.!]+$/, "").trim();
    if (ACK_WORDS.has(normalizedAck)) {
      ctx.store.delete(sessionId);
      if (fireRec.kind === "recurring") {
        ctx.reply(
          `✅ Reminder #${fireRec.reminderId} acknowledged (recurring schedule unchanged).`
        );
      } else {
        ctx.reply(`✅ Reminder #${fireRec.reminderId} done.`);
      }
      return;
    }

    const nowMs = getNowMs(ctx);
    let schedule = null;
    if (/^snooze$/i.test(raw)) {
      const defaultMins = clampConfigInt(ctx, "default_snooze_mins", 15, 1, 10080);
      const delaySeconds = defaultMins * 60;
      const runAtIso = new Date(nowMs + delaySeconds * 1000).toISOString();
      schedule = {
        kind: "oneshot",
        mode: "after",
        delaySeconds,
        runAtIso,
        scheduleLabel: formatUtcTimestamp(runAtIso),
      };
    } else {
      const snoozeInput = /^snooze\s+/i.test(raw) ? raw.replace(/^snooze\s+/i, "").trim() : raw;
      const parsed = parseSchedulePrefix(snoozeInput, nowMs, { oneShotOnly: true });
      if (!parsed) {
        ctx.reply(
          "Could not understand reply. Reply with a time/duration (e.g. `15m`, `2h`, `tomorrow 09:00`), `snooze`, or `done`."
        );
        return;
      }
      if (parsed.error) {
        ctx.reply(`⚠️ ${parsed.error}`);
        return;
      }
      if (parsed.rest.trim().length > 0) {
        ctx.reply(
          "Reply with only a snooze time/duration (e.g. `15m`, `snooze 1h`), or `done`."
        );
        return;
      }
      schedule = parsed;
    }

    const active = loadActiveReminders(ctx);
    const maxReminders = clampConfigInt(ctx, "max_reminders", 50, 1, 500);
    if (active.length >= maxReminders) {
      ctx.reply(
        `⚠️ Cannot snooze: room reached the limit of ${maxReminders} active reminders.`
      );
      return;
    }

    const newId = allocReminderId(ctx);
    const jobId = scheduleReminderJob(ctx, newId, schedule);
    const newRem = {
      id: newId,
      kind: "oneshot",
      jobId,
      text: fireRec.text,
      scheduleLabel: schedule.scheduleLabel,
      cronExpr: null,
      runAtIso: schedule.runAtIso,
      targetMode: fireRec.targetMode,
      targetIds: fireRec.targetIds || [],
      createdById: fireRec.createdById,
      createdByName: fireRec.createdByName,
      createdAtIso: new Date(nowMs).toISOString(),
      fireSeq: 0,
      snoozeOfId: fireRec.reminderId,
    };
    ctx.store.set("rem:" + newId, newRem);

    ctx.reply(
      `💤 Snoozed #${fireRec.reminderId} as #${newId} — ${formatUtcTimestamp(
        schedule.runAtIso
      )} (in ${formatDurationShort(schedule.delaySeconds)}).`
    );
  },
};
