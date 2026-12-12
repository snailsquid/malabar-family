const MAX_DELAY_SECS = 365 * 86400;
const FIRE_SESSION_TTL_SECS = 86400;
const DELAYED_NOTICE_THRESHOLD_SECS = 120;
const MAX_TEXT_LEN = 500;
const PRUNE_SAFETY_MS = 60_000;
const PRUNE_OVERDUE_BUFFER_SECS = 120;
const VALID_HOURLY_DIVISORS = new Set([1, 2, 3, 4, 6, 8, 12]);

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

export function clampConfigInt(ctx, key, fallback, min, max) {
  const rawVal = ctx.config.get(key);
  if (rawVal == null || rawVal === "" || typeof rawVal === "boolean") {
    return fallback;
  }
  const raw = Number(rawVal);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

export function jidUserPart(userId) {
  const s = String(userId || "");
  const at = s.indexOf("@");
  const base = at > 0 ? s.slice(0, at) : s;
  const colon = base.indexOf(":");
  return colon > 0 ? base.slice(0, colon) : base;
}

function jidDomainFamily(userId) {
  const s = String(userId || "").toLowerCase();
  const at = s.indexOf("@");
  if (at < 0) return "";
  const domain = s.slice(at + 1);
  if (domain === "c.us" || domain === "s.whatsapp.net") return "wa_pn";
  return domain;
}

function sameUserId(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const domA = jidDomainFamily(a);
  const domB = jidDomainFamily(b);
  if (domA && domA === domB) {
    return jidUserPart(a).toLowerCase() === jidUserPart(b).toLowerCase();
  }
  return false;
}

function listIncludesUser(ids, userId) {
  return Array.isArray(ids) && ids.some((id) => sameUserId(id, userId));
}

export function mentionTag(userId) {
  return "@" + jidUserPart(userId);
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
  const attempt = input.match(
    /^(at\s+)?(\d+)(?::(\d+))?(?:\s*(am|pm))?(?=\s|$|[|,.;!?])/i
  );
  if (!attempt) return null;

  const hadAt = Boolean(attempt[1]);
  const hourStr = attempt[2];
  const minStr = attempt[3];
  const meridiem = attempt[4] ? attempt[4].toLowerCase() : null;
  const hasColon = minStr !== undefined;

  if (!hasColon && !meridiem) {
    if (hadAt) {
      return {
        error: `Invalid time \`${attempt[0].trim()}\`. Use \`HH:MM\` (e.g. \`18:30\`) or \`am\`/\`pm\` (e.g. \`9am\`).`,
      };
    }
    return null;
  }

  if (hasColon && minStr.length !== 2) {
    return {
      error: `Invalid time \`${attempt[0].trim()}\`. Minutes must be 2 digits (e.g. \`09:05\`).`,
    };
  }

  let hour = Number(hourStr);
  const minute = hasColon ? Number(minStr) : 0;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    return {
      error: `Invalid time \`${attempt[0].trim()}\`. Minutes must be 00–59.`,
    };
  }

  if (meridiem) {
    if (!Number.isInteger(hour) || hour < 1 || hour > 12) {
      return {
        error: `Invalid 12-hour time \`${attempt[0].trim()}\`. Hours must be 1–12 with am/pm.`,
      };
    }
    if (meridiem === "am") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    return {
      error: `Invalid 24-hour time \`${attempt[0].trim()}\`. Hours must be 00–23.`,
    };
  }

  let rest = input.slice(attempt[0].length);
  rest = rest.replace(/^[,;]+/, "").trimStart();
  return { hour, minute, rest };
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
    const nextCursor = matchedAny
      ? cursor.replace(/^(?:,\s*(?:and\s+)?|\s*and\s+)/i, "")
      : cursor;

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

  cursor = cursor.replace(/^[,;:]+/, "").trimStart();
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
    "Supported recurring schedules (UTC): `every <1|2|3|4|6|8|12>h`, `every day HH:MM`, `every weekdays HH:MM`, `every weekends HH:MM`, `every mon,wed HH:MM`, `monthly <1-28> HH:MM`.";

  if (hasEvery) {
    s = s.replace(/^every\s*/i, "");
  }

  if (hasEvery) {
    const mHour = s.match(
      /^(?:(\d+)\s*)?(h|hr|hrs|hour|hours)(?=\s|$|[|,.;!?])/i
    );
    if (mHour) {
      const n = mHour[1] ? Number(mHour[1]) : 1;
      if (!VALID_HOURLY_DIVISORS.has(n)) {
        return {
          error:
            "Hourly intervals must divide 24 evenly (`1, 2, 3, 4, 6, 8, or 12` hours). " +
            recurringHelp,
        };
      }
      const cronExpr = n === 1 ? "0 * * * *" : "0 */" + n + " * * *";
      const label = n === 1 ? "every hour (UTC)" : "every " + n + "h (UTC)";
      const rest = s.slice(mHour[0].length).replace(/^[,;:]+/, "").trimStart();
      return {
        kind: "recurring",
        cronExpr,
        scheduleLabel: label,
        rest,
      };
    }
  }

  const mDay = s.match(/^(?:day|daily)(?=\s|$|[|,;])/i);
  if (mDay) {
    const after = s.slice(mDay[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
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

  const mWd = s.match(/^weekdays?(?=\s|$|[|,;])/i);
  if (mWd) {
    const after = s.slice(mWd[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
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

  const mWe = s.match(/^weekends?(?=\s|$|[|,;])/i);
  if (mWe) {
    const after = s.slice(mWe[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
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
    const afterDom = after.slice(mDom[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(afterDom);
    if (clk && clk.error) return clk;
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

  if (hasEvery) {
    const firstMatch = s.match(/^([a-zA-Z]+)(?=\s|,|$|[|;])/);
    const firstDow = firstMatch ? DOW_MAP[firstMatch[1].toLowerCase()] : undefined;
    if (firstDow !== undefined) {
      const dows = new Set([firstDow]);
      let cursor = s.slice(firstMatch[0].length);

      while (cursor.length > 0) {
        const explicitSep = cursor.match(/^(?:\s*,\s*(?:and\s+)?|\s+and\s+)/i);
        if (explicitSep) {
          const afterSep = cursor.slice(explicitSep[0].length);
          const mNext = afterSep.match(/^([a-zA-Z]+)(?=\s|,|$|[|;])/);
          const nextDow = mNext ? DOW_MAP[mNext[1].toLowerCase()] : undefined;
          if (nextDow === undefined) {
            return {
              error:
                "Invalid weekday list in recurring schedule (e.g. `every mon,wed 19:00`).",
            };
          }
          dows.add(nextDow);
          cursor = afterSep.slice(mNext[0].length);
          continue;
        }

        const spaceNext = cursor.match(/^\s+([a-zA-Z]+)(?=\s|,|$|[|;])/);
        if (spaceNext) {
          const nextDow = DOW_MAP[spaceNext[1].toLowerCase()];
          if (nextDow !== undefined) {
            dows.add(nextDow);
            cursor = cursor.slice(spaceNext[0].length);
            continue;
          }
        }
        break;
      }

      const after = cursor.replace(/^;+/, "").trimStart();
      const clk = parseClockToken(after);
      if (clk && clk.error) return clk;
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

  const mDate = input.match(/^(\d{4})-(\d{2})-(\d{2})(?=\s|$|[|,;])/);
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
    const after = input.slice(mDate[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
    const hour = clk ? clk.hour : 9;
    const minute = clk ? clk.minute : 0;
    const rest = clk ? clk.rest : after;
    const targetMs = Date.UTC(year, month - 1, day, hour, minute, 0);
    return finalizeAbsolute(targetMs, nowMs, rest);
  }

  const mTmr = input.match(/^(?:tomorrow|tmr)(?=\s|$|[|,;])/i);
  if (mTmr) {
    const after = input.slice(mTmr[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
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

  const mToday = input.match(/^today(?=\s|$|[|,;])/i);
  if (mToday) {
    const after = input.slice(mToday[0].length).replace(/^[,;]+/, "").trimStart();
    const clk = parseClockToken(after);
    if (clk && clk.error) return clk;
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
    if (targetMs - nowMs < 1000) {
      return { error: "That time has already passed today (UTC)." };
    }
    return finalizeAbsolute(targetMs, nowMs, clk.rest);
  }

  const mDow = input.match(/^(next\s+)?([a-zA-Z]+)(?=\s|$|[|,;])/i);
  if (mDow) {
    const dowNum = DOW_MAP[mDow[2].toLowerCase()];
    if (dowNum !== undefined) {
      const explicitNext = Boolean(mDow[1]);
      const after = input.slice(mDow[0].length).replace(/^[,;]+/, "").trimStart();
      const clk = parseClockToken(after);
      if (clk && clk.error) return clk;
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
        if (explicitNext || candidateToday - nowMs < 1000) {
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

  const clk = parseClockToken(input);
  if (clk) {
    if (clk.error) return clk;
    let targetMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      clk.hour,
      clk.minute,
      0
    );
    if (targetMs - nowMs < 1000) {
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

  const rec = parseRecurringPrefix(trimmed);
  if (rec) {
    if (rec.error) return rec;
    if (opts.oneShotOnly) {
      return { error: "Snooze requires a one-shot time or duration (not a recurring schedule)." };
    }
    return rec;
  }

  const rel = parseRelativePrefix(trimmed, nowMs);
  if (rel) return rel;

  const abs = parseAbsolutePrefix(trimmed, nowMs);
  if (abs) return abs;

  return null;
}

function stripLeadingTo(text) {
  const trimmed = String(text || "").trim();
  if (/^to$/i.test(trimmed)) return "";
  return trimmed.replace(/^to\s+/i, "").trim();
}

export function parseWhenAndMessage(input, nowMs, options) {
  const trimmed = String(input || "").trim();
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx >= 0) {
    const left = trimmed.slice(0, pipeIdx).trim();
    const right = trimmed.slice(pipeIdx + 1).trim();
    const parsedLeft = parseSchedulePrefix(left, nowMs, options);
    if (parsedLeft && parsedLeft.error) {
      return parsedLeft;
    }
    if (parsedLeft && parsedLeft.rest.trim().length === 0) {
      return { schedule: parsedLeft, message: right };
    }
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
    const rest = trimmed.replace(/^me(?:[,:;]+)?(?:\s+|$)/i, "").trim();
    return {
      targetMode: "self",
      targetIds: [senderId],
      rest,
    };
  }

  if (/^me(?:[,:;]+)?(?:\s+|$)/i.test(trimmed)) {
    return {
      targetMode: "self",
      targetIds: [senderId],
      rest: trimmed.replace(/^me(?:[,:;]+)?\s*/i, "").trim(),
    };
  }

  if (/^@?(?:everyone|all)(?:[,:;]+)?(?:\s+|$|[|])/i.test(trimmed)) {
    return {
      targetMode: "everyone",
      targetIds: [],
      rest: trimmed.replace(/^@?(?:everyone|all)(?:[,:;]+)?\s*/i, "").trim(),
    };
  }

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
      cursor = cursor.replace(/^[,;:]+/, "").trimStart();
      break;
    }

    if (inboundMentions.length === 0) {
      return {
        error:
          "To remind someone else, tag them with a native @mention (from the mention menu), or use `me` / `everyone`.",
      };
    }

    const matched = [];
    const seenMatched = new Set();
    for (const tok of tokens) {
      const tokLower = tok.toLowerCase();
      const tokUserPart = jidUserPart(tok).toLowerCase();
      let found = null;
      for (const jid of inboundMentions) {
        const jidLower = jid.toLowerCase();
        const userPart = jidUserPart(jid).toLowerCase();
        if (jidLower === tokLower || userPart === tokLower || userPart === tokUserPart) {
          found = jid;
          break;
        }
      }
      if (!found) {
        return {
          error: `Could not match \`@${tok}\` to a native @mention. Pick every recipient from the @mention menu.`,
        };
      }
      if (!seenMatched.has(found)) {
        seenMatched.add(found);
        matched.push(found);
      }
    }

    return {
      targetMode: "mentions",
      targetIds: matched,
      rest: cursor.trim(),
    };
  }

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
  if (sameUserId(rem.createdById, sender.id)) return true;
  if (rem.targetMode === "mentions" && listIncludesUser(rem.targetIds, sender.id)) {
    return true;
  }
  return false;
}

function canInteractWithFired(sender, fireRec, roomKind) {
  if (roomKind === "dm") return true;
  if (!sender) return false;
  if (sender.is_admin) return true;
  if (fireRec.targetMode === "everyone") return true;
  if (sameUserId(fireRec.createdById, sender.id)) return true;
  if (listIncludesUser(fireRec.targetIds, sender.id)) {
    return true;
  }
  return false;
}

function isEveryoneAdminOrCreator(sender, fireRec, roomKind) {
  if (roomKind === "dm") return true;
  if (!sender) return false;
  return Boolean(sender.is_admin || sameUserId(fireRec.createdById, sender.id));
}

function makeNonce() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

function reserveReminderRecord(ctx, buildRecord) {
  const existingKeys = ctx.store.listKeys("rem:") || [];
  let maxExisting = 0;
  for (const k of existingKeys) {
    const n = Number(k.slice(4));
    if (Number.isSafeInteger(n) && n > maxExisting) {
      maxExisting = n;
    }
  }

  const rawNext = ctx.store.get("next_id");
  const storedNext = Number.isInteger(rawNext) && rawNext >= 1 ? rawNext : 1;
  let candidate = Math.max(storedNext, maxExisting + 1);

  for (let attempt = 0; attempt < 5; attempt++) {
    const nonce = makeNonce();
    const id = candidate + attempt;
    const key = "rem:" + id;
    const rec = buildRecord(id, nonce);
    ctx.store.set("next_id", id + 1);
    ctx.store.set(key, rec);
    const verify = ctx.store.get(key);
    if (verify && verify.nonce === nonce) {
      return rec;
    }
  }
  throw new Error("Could not allocate a unique reminder ID due to concurrent updates.");
}

function isSafelyPrunableStale(rem, nowMs, graceMins) {
  const touchedMs = Date.parse(rem.updatedAtIso || rem.createdAtIso || "");
  if (!Number.isFinite(touchedMs) || nowMs - touchedMs < PRUNE_SAFETY_MS) {
    return false;
  }
  if (rem.kind === "oneshot") {
    const runAtMs = Date.parse(rem.runAtIso || "");
    if (!Number.isFinite(runAtMs)) return false;
    const expireMs = runAtMs + (graceMins * 60 + PRUNE_OVERDUE_BUFFER_SECS) * 1000;
    return nowMs > expireMs;
  }
  return true;
}

function loadActiveReminders(ctx) {
  const nowMs = Date.now();
  const graceMins = clampConfigInt(ctx, "grace_window_mins", 60, 1, 10080);
  const keys = ctx.store.listKeys("rem:") || [];
  const records = [];
  for (const key of keys) {
    const rem = ctx.store.get(key);
    if (rem) {
      records.push({ key, rem });
    }
  }

  const jobs = ctx.schedule.list() || [];
  const jobMap = new Map();
  for (const j of jobs) {
    if (j && j.id) {
      jobMap.set(j.id, j);
    }
  }

  const active = [];
  for (const { key, rem } of records) {
    if (!rem.jobId || !jobMap.has(rem.jobId)) {
      if (isSafelyPrunableStale(rem, nowMs, graceMins)) {
        const current = ctx.store.get(key);
        if (current && current.jobId === rem.jobId && current.gen === rem.gen) {
          ctx.store.delete(key);
        }
      }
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

function scheduleReminderJob(ctx, reminderId, gen, schedule) {
  const graceMins = clampConfigInt(ctx, "grace_window_mins", 60, 1, 10080);
  const maxDelaySeconds = graceMins * 60;
  const payload = { reminderId, gen };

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

function createAndScheduleReminder(ctx, fields, schedule) {
  const nowIso = new Date(Date.now()).toISOString();
  const rem = reserveReminderRecord(ctx, (id, nonce) => ({
    id,
    nonce,
    gen: 1,
    kind: schedule.kind,
    jobId: null,
    text: fields.text,
    scheduleLabel: schedule.scheduleLabel,
    cronExpr: schedule.kind === "recurring" ? schedule.cronExpr : null,
    runAtIso: schedule.kind === "oneshot" ? schedule.runAtIso : null,
    targetMode: fields.targetMode,
    targetIds: fields.targetIds,
    createdById: fields.createdById,
    createdByName: fields.createdByName,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
    fireSeq: 0,
    snoozeOfId: fields.snoozeOfId || null,
  }));

  let jobId = null;
  try {
    jobId = scheduleReminderJob(ctx, rem.id, rem.gen, schedule);
    rem.jobId = jobId;
    ctx.store.set("rem:" + rem.id, rem);
    return rem;
  } catch (err) {
    if (jobId) {
      try {
        ctx.schedule.cancel(jobId);
      } catch (_ignore) {}
    }
    try {
      ctx.store.delete("rem:" + rem.id);
    } catch (_ignore) {}
    throw err;
  }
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
    `• \`${prefix}remind edit <id> <new when> [| <new text>]\` or \`${prefix}remind edit <id> | <new text>\``,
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
      (r) => sameUserId(r.createdById, uid) || listIncludesUser(r.targetIds, uid)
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
    const pausedTag = r.paused ? " [paused]" : "";
    lines.push(`${icon} #${r.id} — ${when}${who}${pausedTag}: ${r.text}`);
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
  const usage = `Usage: \`${ctx.prefix}remind edit <id> <new when> [| <new text>]\` or \`${ctx.prefix}remind edit <id> | <new text>\``;
  const trimmed = String(restArgs || "").trim();
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    ctx.reply(usage);
    return;
  }
  const id = parseIdArg(trimmed.slice(0, spaceIdx));
  const body = trimmed.slice(spaceIdx + 1).trim();
  if (id === null || !body) {
    ctx.reply(usage);
    return;
  }

  const key = "rem:" + id;
  const rem = ctx.store.get(key);
  if (!rem || !rem.jobId) {
    ctx.reply(`Reminder #${id} not found.`);
    return;
  }
  const nowMs = Date.now();
  const graceMins = clampConfigInt(ctx, "grace_window_mins", 60, 1, 10080);
  if (isSafelyPrunableStale(rem, nowMs, graceMins)) {
    const jobs = ctx.schedule.list() || [];
    if (!jobs.some((j) => j && j.id === rem.jobId)) {
      ctx.store.delete(key);
      ctx.reply(`Reminder #${id} has already expired.`);
      return;
    }
  }
  if (!canModifyReminder(ctx.sender, rem, ctx.roomKind)) {
    ctx.reply(
      `🔒 Only the creator, targeted recipient, or a Room Admin can edit reminder #${id}.`
    );
    return;
  }
  let newSchedule = null;
  let newText = null;

  const pipeIdx = body.indexOf("|");
  if (pipeIdx === 0) {
    const right = body.slice(1).trim();
    if (!right) {
      ctx.reply("Provide new message text after `|`.");
      return;
    }
    newText = right;
  } else if (pipeIdx > 0) {
    const left = body.slice(0, pipeIdx).trim();
    const right = body.slice(pipeIdx + 1).trim();
    const parsedLeft = parseSchedulePrefix(left, nowMs);
    if (parsedLeft && parsedLeft.error) {
      ctx.reply(`⚠️ ${parsedLeft.error}`);
      return;
    }
    if (parsedLeft && parsedLeft.rest.trim().length === 0) {
      newSchedule = parsedLeft;
      if (right) newText = right;
    } else {
      const parsedFull = parseSchedulePrefix(body, nowMs);
      if (parsedFull && parsedFull.error) {
        ctx.reply(`⚠️ ${parsedFull.error}`);
        return;
      }
      if (parsedFull) {
        newSchedule = parsedFull;
        const tail = stripLeadingTo(parsedFull.rest);
        if (tail.length > 0) newText = tail;
      } else {
        newText = body;
      }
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

  if (newText && newText.length > MAX_TEXT_LEN) {
    ctx.reply(`⚠️ Reminder text is too long (max ${MAX_TEXT_LEN} characters).`);
    return;
  }

  const updated = {
    ...rem,
    updatedAtIso: new Date(nowMs).toISOString(),
  };
  if (newText) {
    updated.text = newText;
  }

  if (newSchedule) {
    const oldJobId = rem.jobId;
    updated.gen = (rem.gen || 1) + 1;
    updated.kind = newSchedule.kind;
    updated.cronExpr = newSchedule.kind === "recurring" ? newSchedule.cronExpr : null;
    updated.runAtIso = newSchedule.kind === "oneshot" ? newSchedule.runAtIso : null;
    updated.scheduleLabel = newSchedule.scheduleLabel;
    updated.jobId = null;

    if (oldJobId) {
      ctx.schedule.cancel(oldJobId);
    }
    ctx.store.set(key, updated);
    let newJobId = null;
    try {
      newJobId = scheduleReminderJob(ctx, updated.id, updated.gen, newSchedule);
      updated.jobId = newJobId;
      ctx.store.set(key, updated);
    } catch (err) {
      if (newJobId) {
        try {
          ctx.schedule.cancel(newJobId);
        } catch (_ignore) {}
      }
      try {
        ctx.store.delete(key);
      } catch (_ignore) {}
      throw err;
    }
  } else {
    ctx.store.set(key, updated);
  }

  const whenSummary =
    updated.kind === "recurring"
      ? updated.scheduleLabel
      : formatUtcTimestamp(updated.runAtIso);
  ctx.reply(`✏️ Updated reminder #${updated.id} (${whenSummary}): "${updated.text}"`);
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

  const nowMs = Date.now();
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
  const cleanText = (parsed.message || "").trim();
  if (!cleanText) {
    ctx.reply(
      `Please include a reminder message.\nExample: \`${ctx.prefix}remind in 30m take out laundry\`.`
    );
    return;
  }
  if (cleanText.length > MAX_TEXT_LEN) {
    ctx.reply(`⚠️ Reminder text is too long (max ${MAX_TEXT_LEN} characters).`);
    return;
  }

  const schedule = parsed.schedule;
  const rem = createAndScheduleReminder(
    ctx,
    {
      text: cleanText,
      targetMode: targetRes.targetMode,
      targetIds: targetRes.targetIds,
      createdById: ctx.sender ? ctx.sender.id : "unknown",
      createdByName: ctx.sender ? ctx.sender.name : "Someone",
    },
    schedule
  );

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
    `${icon} Reminder #${rem.id} set${targetNote} — ${whenText}: "${rem.text}"`,
    replyOpts
  );
}

function looksLikeReminderReplyAttempt(raw) {
  const normalized = raw.toLowerCase().replace(/[.!?,]+$/, "").trim();
  if (ACK_WORDS.has(normalized)) return true;
  if (/^snooze(?:\s|$)/i.test(normalized)) return true;
  if (
    /^(?:in\s+\d|\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|wk|wks|am|pm)\b|\d{1,2}:\d{2}|at\s+\d|tomorrow\b|tmr\b|today\b|every\b|daily\b|monthly\b)/i.test(
      normalized
    )
  ) {
    return true;
  }
  return false;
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
    if (
      typeof job.payload.gen === "number" &&
      typeof rem.gen === "number" &&
      rem.gen !== job.payload.gen
    ) {
      return;
    }
    if (rem.jobId && job.id && rem.jobId !== job.id) {
      return;
    }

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
    const raw = String((message && message.text) || "").trim();
    if (!raw) return;

    const sessionId = session && session.id ? session.id : "";
    const fireRec = ctx.store.get(sessionId);
    if (!fireRec) {
      if (looksLikeReminderReplyAttempt(raw)) {
        ctx.reply("This reminder has already been acknowledged or expired.");
      }
      return;
    }

    const normalizedAck = raw.toLowerCase().replace(/[.!?,]+$/, "").trim();
    const isAck = ACK_WORDS.has(normalizedAck);
    const strippedPunct = raw.replace(/[.!?,]+$/, "").trim();
    const isBareSnooze = /^snooze$/i.test(strippedPunct);
    const isExplicitSnooze = /^snooze\s+/i.test(strippedPunct);

    const nowMs = Date.now();
    let schedule = null;
    if (!isAck && !isBareSnooze) {
      const snoozeInput = isExplicitSnooze
        ? strippedPunct.replace(/^snooze\s+/i, "").trim()
        : strippedPunct;
      const parsed = parseSchedulePrefix(snoozeInput, nowMs, { oneShotOnly: true });
      if (parsed && parsed.error) {
        if (!canInteractWithFired(ctx.sender, fireRec, ctx.roomKind)) {
          ctx.reply(
            "🔒 Only the reminder recipient, creator, or a Room Admin can snooze or acknowledge it."
          );
          return;
        }
        ctx.reply(`⚠️ ${parsed.error}`);
        return;
      }
      if (parsed && parsed.rest.trim().length === 0) {
        schedule = parsed;
      } else if (isExplicitSnooze) {
        if (!canInteractWithFired(ctx.sender, fireRec, ctx.roomKind)) {
          ctx.reply(
            "🔒 Only the reminder recipient, creator, or a Room Admin can snooze or acknowledge it."
          );
          return;
        }
        ctx.reply(
          "Could not understand snooze time. Try e.g. `snooze 15m`, `snooze 2h`, or `snooze tomorrow 09:00`."
        );
        return;
      } else {
        return;
      }
    }

    if (!canInteractWithFired(ctx.sender, fireRec, ctx.roomKind)) {
      ctx.reply(
        "🔒 Only the reminder recipient, creator, or a Room Admin can snooze or acknowledge it."
      );
      return;
    }

    if (isAck) {
      if (
        fireRec.targetMode === "everyone" &&
        !isEveryoneAdminOrCreator(ctx.sender, fireRec, ctx.roomKind)
      ) {
        const who = ctx.sender ? ctx.sender.name : "you";
        ctx.reply(`✅ Noted for ${who} (reminder #${fireRec.reminderId} stays open for others).`);
        return;
      }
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

    if (isBareSnooze) {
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
    }

    const active = loadActiveReminders(ctx);
    const maxReminders = clampConfigInt(ctx, "max_reminders", 50, 1, 500);
    if (active.length >= maxReminders) {
      ctx.reply(
        `⚠️ Cannot snooze: room reached the limit of ${maxReminders} active reminders.`
      );
      return;
    }

    const personalSnooze =
      fireRec.targetMode === "everyone" &&
      !isEveryoneAdminOrCreator(ctx.sender, fireRec, ctx.roomKind);
    const senderId = ctx.sender ? ctx.sender.id : fireRec.createdById;
    const senderName = ctx.sender ? ctx.sender.name : fireRec.createdByName;

    const newRem = createAndScheduleReminder(
      ctx,
      {
        text: fireRec.text,
        targetMode: personalSnooze ? "self" : fireRec.targetMode,
        targetIds: personalSnooze ? [senderId] : fireRec.targetIds || [],
        createdById: senderId,
        createdByName: senderName,
        snoozeOfId: fireRec.reminderId,
      },
      schedule
    );

    const scopeNote = personalSnooze ? " for you" : "";
    ctx.reply(
      `💤 Snoozed #${fireRec.reminderId}${scopeNote} as #${newRem.id} — ${formatUtcTimestamp(
        schedule.runAtIso
      )} (in ${formatDurationShort(schedule.delaySeconds)}).`
    );
  },
};
