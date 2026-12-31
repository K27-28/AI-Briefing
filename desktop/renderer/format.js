/*
 * 纯展示逻辑（无 DOM 依赖）：供渲染进程与 Node 单测共用。
 * 所有时间按后端给定的 +08:00 字面量展示，不依赖操作系统时区。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.BriefingFormat = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function slotLabel(slot) {
    if (slot === 'morning') return '晨报';
    if (slot === 'evening') return '晚报';
    if (slot === null || slot === undefined) return '手动刷新';
    return '简报';
  }

  function parseIsoParts(iso) {
    if (typeof iso !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso);
    if (!match) return null;
    return {
      year: match[1],
      month: match[2],
      day: match[3],
      hour: match[4],
      minute: match[5],
      second: match[6] || '00',
    };
  }

  function formatDateTime(iso, options) {
    const seconds = Boolean(options && options.seconds);
    const parts = parseIsoParts(iso);
    if (!parts) return typeof iso === 'string' && iso ? iso : '—';
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}${
      seconds ? `:${parts.second}` : ''
    }`;
  }

  function formatTime(iso, options) {
    const seconds = Boolean(options && options.seconds);
    const parts = parseIsoParts(iso);
    if (!parts) return '—';
    return `${parts.hour}:${parts.minute}${seconds ? `:${parts.second}` : ''}`;
  }

  function formatShortDate(iso) {
    const parts = parseIsoParts(iso);
    if (!parts) return '';
    return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  }

  function formatDateCn(date) {
    if (typeof date !== 'string') return '—';
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!match) return date;
    return `${match[1]}年${Number(match[2])}月${Number(match[3])}日`;
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function pad4(value) {
    return String(value).padStart(4, '0');
  }

  function isValidCalendarDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day);
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  }

  /**
   * 解析 <input type="datetime-local"> 的值（按北京时间字面量，不依赖系统时区）。
   * 支持 YYYY-MM-DDTHH:mm 或带秒的 YYYY-MM-DDTHH:mm:ss。
   */
  function parseLocalDueInput(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    if (!isValidCalendarDate(year, month, day)) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;
    return { year, month, day, hour, minute, second };
  }

  function isValidLocalDueInput(value) {
    return parseLocalDueInput(value) !== null;
  }

  /** datetime-local 输入值（北京时间）→ API due_at（+08:00）；空值/非法返回 null。 */
  function localDueInputToApi(value) {
    const parts = parseLocalDueInput(value);
    if (!parts) return null;
    return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(
      parts.minute,
    )}:${pad2(parts.second)}.000+08:00`;
  }

  /** datetime-local 输入值（北京时间）→ epoch 毫秒；用于与当前时间比较，避免本地时区漂移。 */
  function localDueInputToEpochMs(value) {
    const parts = parseLocalDueInput(value);
    if (!parts) return null;
    const date = new Date(0);
    date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
    date.setUTCHours(parts.hour, parts.minute, parts.second, 0);
    const ms = date.getTime() - 8 * 60 * 60 * 1000;
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * 解析 API 的 ISO-8601 时间戳并换算为 Asia/Shanghai 墙钟字段。
   * 对 +08:00 字面量直接取字段（不经过系统时区）；其它显式时区用 UTC 毫秒 + 8h 换算。
   */
  function parseApiDueAtShanghaiParts(value) {
    if (typeof value !== 'string') return null;
    const raw = value.trim();
    if (!raw) return null;
    const literal =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?\+08:00$/.exec(raw);
    if (literal) {
      const year = Number(literal[1]);
      const month = Number(literal[2]);
      const day = Number(literal[3]);
      const hour = Number(literal[4]);
      const minute = Number(literal[5]);
      const second = Number(literal[6]);
      if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
        return null;
      }
      return { year, month, day, hour, minute, second };
    }
    const zoned =
      /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
    if (!zoned) return null;
    const year = Number(zoned[1]);
    const month = Number(zoned[2]);
    const day = Number(zoned[3]);
    const hour = Number(zoned[4]);
    const minute = Number(zoned[5]);
    const second = Number(zoned[6]);
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const zone = zoned[7];
    if (zone !== 'Z') {
      const offsetHour = Number(zone.slice(1, 3));
      const offsetMinute = Number(zone.slice(4, 6));
      if (offsetHour > 23 || offsetMinute > 59) return null;
    }
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return null;
    // Asia/Shanghai 固定 UTC+8（无夏令时）：用 UTC getter 读取换算后的墙钟字段。
    const shanghai = new Date(ms + 8 * 60 * 60 * 1000);
    return {
      year: shanghai.getUTCFullYear(),
      month: shanghai.getUTCMonth() + 1,
      day: shanghai.getUTCDate(),
      hour: shanghai.getUTCHours(),
      minute: shanghai.getUTCMinutes(),
      second: shanghai.getUTCSeconds(),
    };
  }

  /** API due_at → datetime-local 输入值（YYYY-MM-DDTHH:mm，北京时间）；空/非法返回 ''。 */
  function apiDueAtToLocalInput(value) {
    const parts = parseApiDueAtShanghaiParts(value);
    if (!parts) return '';
    return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(
      parts.minute,
    )}`;
  }

  /**
   * 待办展示的截止/提醒文案：
   * - 有 due_at：显示“截止 MM-DD HH:mm”，存在 reminder_at 时追加“ · 提醒 HH:mm”（跨日带 MM-DD）；
   * - 仅旧 due_date：显示“截止 YYYY-MM-DD”；
   * - 都没有：返回 ''。
   */
  function formatTodoDue(todo) {
    if (!todo || typeof todo !== 'object') return '';
    const dueParts = parseApiDueAtShanghaiParts(todo.due_at);
    if (dueParts) {
      let text = `截止 ${pad2(dueParts.month)}-${pad2(dueParts.day)} ${pad2(dueParts.hour)}:${pad2(
        dueParts.minute,
      )}`;
      const reminderParts = parseApiDueAtShanghaiParts(todo.reminder_at);
      if (reminderParts) {
        const sameDay =
          reminderParts.year === dueParts.year &&
          reminderParts.month === dueParts.month &&
          reminderParts.day === dueParts.day;
        text += sameDay
          ? ` · 提醒 ${pad2(reminderParts.hour)}:${pad2(reminderParts.minute)}`
          : ` · 提醒 ${pad2(reminderParts.month)}-${pad2(reminderParts.day)} ${pad2(
              reminderParts.hour,
            )}:${pad2(reminderParts.minute)}`;
      }
      return text;
    }
    if (typeof todo.due_date === 'string' && todo.due_date.trim()) {
      return `截止 ${todo.due_date.trim()}`;
    }
    return '';
  }

  // -------------------------------------------------------------------------
  // 待办时间推断与提醒策略展示（纯函数，北京时间固定 UTC+8，不联网）
  // -------------------------------------------------------------------------
  const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DEFAULT_INTERVAL_MINUTES = 240;
  const DEFAULT_DUE_LEAD_MINUTES = 15;

  function shanghaiWall(ms) {
    const d = new Date(ms + SHANGHAI_OFFSET_MS);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      millisecond: d.getUTCMilliseconds(),
      weekday: d.getUTCDay(),
    };
  }

  function shanghaiMs(year, month, day, hour = 0, minute = 0) {
    return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - SHANGHAI_OFFSET_MS;
  }

  function formatShanghaiApiTime(ms) {
    const p = shanghaiWall(ms);
    const millisecond = String(p.millisecond).padStart(3, '0');
    return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}.${millisecond}+08:00`;
  }

  function dayNumber(year, month, day) {
    return Math.round(Date.UTC(year, month - 1, day) / DAY_MS);
  }

  function inferredDayPrefix(ms, nowMs) {
    const target = shanghaiWall(ms);
    const now = shanghaiWall(nowMs);
    const diff = dayNumber(target.year, target.month, target.day) - dayNumber(now.year, now.month, now.day);
    if (diff === 0) return '今天';
    if (diff === 1) return '明天';
    if (diff === 2) return '后天';
    if (diff === 3) return '大后天';
    return `${target.month}月${target.day}日`;
  }

  function inferredTimeLabel(ms, nowMs) {
    const p = shanghaiWall(ms);
    return `${inferredDayPrefix(ms, nowMs)} ${pad2(p.hour)}:${pad2(p.minute)}`;
  }

  function parseChineseNumber(token) {
    if (typeof token !== 'string' || !token) return null;
    if (/^\d+$/.test(token)) return Number(token);
    const digits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (token === '十') return 10;
    if (token.includes('十')) {
      const [left, right] = token.split('十');
      const tens = left ? digits[left] : 1;
      const ones = right ? digits[right] : 0;
      if (tens === undefined || ones === undefined) return null;
      return tens * 10 + ones;
    }
    let value = 0;
    for (const ch of token) {
      if (digits[ch] === undefined) return null;
      value = value * 10 + digits[ch];
    }
    return value;
  }

  function normalizeNaturalTimeText(text) {
    return text
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/：/g, ':')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseInferredDate(norm, nowMs) {
    const now = shanghaiWall(nowMs);
    const todayDay = dayNumber(now.year, now.month, now.day);
    const make = (daysFromToday) => {
      const base = new Date(todayDay * DAY_MS);
      base.setUTCDate(base.getUTCDate() + daysFromToday);
      return { year: base.getUTCFullYear(), month: base.getUTCMonth() + 1, day: base.getUTCDate(), explicitDayOnly: true };
    };
    const rel = /大后天|后天|明天|明日|明晚|明早|今天|今日|今晚/.exec(norm);
    if (rel) {
      const deltas = { 大后天: 3, 后天: 2, 明天: 1, 明日: 1, 明晚: 1, 明早: 1, 今天: 0, 今日: 0, 今晚: 0 };
      return make(deltas[rel[0]]);
    }
    const abs = /(\d{4})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})\s*[日号]?/.exec(norm);
    if (abs) {
      const year = Number(abs[1]);
      const month = Number(abs[2]);
      const day = Number(abs[3]);
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
      return { year, month, day, explicitDayOnly: true };
    }
    const monthDay = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(norm);
    if (monthDay) {
      const month = Number(monthDay[1]);
      const day = Number(monthDay[2]);
      let year = now.year;
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
      let dayValue = dayNumber(year, month, day);
      if (dayValue < todayDay) {
        year += 1;
        dayValue = dayNumber(year, month, day);
      }
      return { year, month, day, explicitDayOnly: true };
    }
    const week = /(下下个?|下个?|本个?|这个?)?\s*(?:周|星期|礼拜)\s*(?:周|星期|礼拜)?\s*([一二三四五六日天])/.exec(norm);
    if (week) {
      // “每周五”描述的是重复规则，不是某一次可确认的截止日期。
      if (week.index > 0 && norm[week.index - 1] === '每') return null;
      const map = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 };
      const currentMon = (now.weekday + 6) % 7;
      const target = map[week[2]];
      const prefix = (week[1] || '').replace('个', '');
      let offset;
      if (prefix === '下下') offset = 14 - currentMon + target;
      else if (prefix === '下') offset = 7 - currentMon + target;
      else if (prefix === '本' || prefix === '这') {
        offset = target - currentMon;
        if (offset < 0) return null;
      } else {
        offset = (target - currentMon + 7) % 7;
      }
      return make(offset);
    }
    return null;
  }

  /** 把“上午/下午/晚上/今晚/明晚”等时段前缀换算为 24 小时制，并返回跨日偏移。 */
  function applyClockPeriod(hour, period) {
    let dayOffset = 0;
    if (period) {
      if (/凌晨|清晨|早上|早晨|上午/.test(period)) hour = hour === 12 ? 0 : hour;
      else if (/中午/.test(period)) hour = hour < 11 ? hour + 12 : hour;
      else if (/下午|傍晚/.test(period)) hour = hour < 12 ? hour + 12 : hour;
      else if (/晚上|夜里|今晚|明晚/.test(period)) {
        if (hour === 0) {
          dayOffset = 1;
        } else if (hour === 12) {
          hour = 0;
          dayOffset = 1;
        } else if (hour >= 1 && hour <= 5) {
          // “晚上一点 / 夜里两点”指次日凌晨，不是下午 13/14 点。
          dayOffset = 1;
        } else if (hour < 12) {
          hour += 12;
        }
      }
    }
    if (hour === 24) {
      hour = 0;
      dayOffset = 1;
    }
    return { hour, dayOffset };
  }

  function parseInferredClock(norm, hasDate) {
    // 冒号时间与“N 点”共用时段换算，避免“晚上8:30 / 明晚12:30 / 下午3:30”丢失时段或跨日语义。
    const colon = /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)?\s*(?<!\d)([01]?\d|2[0-3])\s*:\s*([0-5]\d)(?!\d)/.exec(norm);
    if (colon) {
      const period = colon[1] || '';
      const normalized = applyClockPeriod(Number(colon[2]), period);
      if (normalized.hour > 23) return null;
      return {
        hour: normalized.hour,
        minute: Number(colon[3]),
        dayOffset: normalized.dayOffset,
        explicit: Boolean(period) || hasDate,
      };
    }
    // “第 10 点 / 十点建议 / 9 点注意事项”等是序号或观点数量，不是时刻。
    const nonClockNouns = /^(?:建议|要点|注意事项|要求|总结|事项|心得|原则|理由|内容|说明|看法|意见|理解|认识|体会|特点|区别|优势|好处|问题|原因|方法|技巧|清单|小贴士|tips)/i;
    const pointPattern = /(凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚|明晚)?\s*([零〇一二两三四五六七八九十\d]{1,3})\s*(?:点|时)\s*(半|一刻|三刻|[零〇一二两三四五六七八九十\d]{1,3}\s*分?)?/g;
    let point;
    while ((point = pointPattern.exec(norm)) !== null) {
      const period = point[1] || '';
      let hour = parseChineseNumber(point[2]);
      if (hour === null || hour < 0 || hour > 24) continue;
      // 裸 N 点缺少日期/时段语境时保守返回模糊；即使有日期，低小时数仍可能是“早一点/快一点”。
      if (!period && !hasDate) continue;
      if (!period && hour <= 6) continue;
      const before = norm.slice(Math.max(0, point.index - 3), point.index).replace(/\s+/g, '');
      if (/第$/.test(before)) continue;
      const after = norm.slice(point.index + point[0].length).replace(/^[\s，,。.、:：;；!！?？]+/, '');
      if (nonClockNouns.test(after)) continue;
      const normalized = applyClockPeriod(hour, period);
      hour = normalized.hour;
      if (hour > 23) continue;
      const minuteToken = point[3] ? point[3].replace(/分/g, '').trim() : '';
      let minute = 0;
      if (minuteToken === '半') minute = 30;
      else if (minuteToken === '一刻') minute = 15;
      else if (minuteToken === '三刻') minute = 45;
      else if (minuteToken) {
        minute = parseChineseNumber(minuteToken);
        if (minute === null || minute < 0 || minute > 59) continue;
      }
      return { hour, minute, dayOffset: normalized.dayOffset, explicit: Boolean(period) || hasDate };
    }
    return null;
  }

  /** “提前 N 分钟”不能把提醒排到过去；距截止不足 15 分钟时缩小提前量。 */
  function leadMinutesForDue(dueMs, nowMs) {
    const remainingMs = dueMs - nowMs;
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return 0;
    return Math.max(0, Math.min(DEFAULT_DUE_LEAD_MINUTES, Math.floor(remainingMs / 60000)));
  }

  function makeInferredExact(candidateMs, nowMs, leadOverride) {
    if (!Number.isFinite(candidateMs) || candidateMs <= nowMs) return null;
    const dueAt = formatShanghaiApiTime(candidateMs);
    const remainingMinutes = Math.max(0, Math.floor((candidateMs - nowMs) / 60000));
    const lead = Number.isInteger(leadOverride)
      ? Math.max(0, Math.min(leadOverride, remainingMinutes))
      : leadMinutesForDue(candidateMs, nowMs);
    return {
      kind: 'exact',
      dueAt,
      dueDate: dueAt.slice(0, 10),
      label: inferredTimeLabel(candidateMs, nowMs),
      reminderAtLabel: inferredTimeLabel(candidateMs - lead * 60000, nowMs),
      reminderMode: 'due',
      reminderLeadMinutes: lead,
    };
  }

  function parseDurationAmount(token) {
    if (/^\d+(?:\.\d+)?$/.test(token)) return Number(token);
    return parseChineseNumber(token);
  }

  /** 解析“半小时后 / 一个半小时后 / 两个半小时后 / 1.5小时后 / 一小时三十分钟后”。 */
  function parseRelativeDurationMinutes(norm) {
    const toMinutes = (unit) => (unit === '分钟' || unit === '分' ? 1 : 60);
    const amountToken = String.raw`\d+(?:\.\d+)?|[零〇一二两三四五六七八九十]+`;
    const units = '分钟|分|小时|钟头';
    const general = new RegExp(
      `(${amountToken})\\s*个?\\s*(半)?\\s*(${units})\\s*(半)?(?:\\s*(${amountToken})\\s*(${units}))?\\s*之?\\s*后`,
    ).exec(norm);
    if (general) {
      const amount = parseDurationAmount(general[1]);
      if (!Number.isFinite(amount) || amount <= 0) return null;
      const unit = general[3];
      let minutes = amount * toMinutes(unit);
      if (general[2] || general[4]) minutes += 0.5 * toMinutes(unit);
      if (general[5]) {
        const extra = parseDurationAmount(general[5]);
        if (!Number.isFinite(extra) || extra < 0) return null;
        minutes += extra * toMinutes(general[6]);
      }
      return minutes > 0 ? minutes : null;
    }
    const half = /(?:^|[^零〇一二两三四五六七八九十\d.])半\s*个?\s*(分钟|分|小时|钟头)\s*之?\s*后/.exec(norm);
    if (!half) return null;
    return 0.5 * toMinutes(half[1]);
  }

  /**
   * 本地规则推断一句待办中的时间。只返回保守结果，不调用模型。
   * kind=exact：有明确日期+时刻或明确的相对时长；kind=date：只有日期；kind=none：无法确定。
   * 返回值已经包含前端提交所需的 dueAt/dueDate/reminder policy 字段。
   */
  function inferTodoTime(text, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const intervalPolicy = {
      reminderMode: 'interval',
      reminderIntervalMinutes: DEFAULT_INTERVAL_MINUTES,
    };
    if (typeof text !== 'string' || !text.trim()) return { kind: 'none', ...intervalPolicy };
    const norm = normalizeNaturalTimeText(text);
    // 过去时间表达不推断成未来截止；例如“上周五下午三点”不能被当成最近的周五。
    // 负向后顾避免把“马上周五 / 马上周末 / 提前天气 / 目前天气”误当成过去表达。
    const pastReference =
      /昨天|昨日|大前天|(?<![提目当])前天|(?<!马)上周|(?<!马)上个?周|(?<!马)上星期|(?<!马)上个?星期|(?<!马)上礼拜|(?<!马)上个?礼拜|去年|前年/;
    if (pastReference.test(norm)) {
      return { kind: 'none', ...intervalPolicy };
    }
    // “每天上午9点 / 每周五下午三点 / 每隔两小时”等是重复规则，不是一次性的确定截止时间，不据此生成 due_at。
    const repeatPattern =
      /(?:每|每逢)\s*(?:天|日|晚|早|晨|夜|周|星期|礼拜|月|年|季度|工作日|周末|小时|分钟|钟头|刻|隔|个\s*(?:天|日|晚|早|周|星期|礼拜|月|年|季度|工作日|周末|小时|分钟|钟头|刻|早上|早晨|上午|中午|下午|晚上|夜里)|(?:\d+|[零〇一二两三四五六七八九十半]+)\s*个?\s*(?:天|日|晚|早|周|星期|礼拜|月|年|季度|工作日|周末|小时|分钟|钟头|刻))/;
    if (repeatPattern.test(norm)) {
      return { kind: 'none', ...intervalPolicy };
    }

    // “提醒我/叫我/通知我”等意图描述的是目标时刻本身，应到点提醒而不是再提前。
    const reminderIntent = /(?:提醒我|叫我|喊我|通知我|提醒一下|记得提醒)/.test(norm);
    const leadOverride = reminderIntent ? 0 : undefined;

    // 相对时长（如“10分钟后提醒我 / 半小时后”）描述的是从现在起的目标时刻，
    // 强行套用提前量会把提醒排到当前甚至过去，因此同样到点提醒。
    const relativeMinutes = parseRelativeDurationMinutes(norm);
    if (relativeMinutes !== null) {
      const exact = makeInferredExact(now + Math.round(relativeMinutes * 60000), now, 0);
      if (exact) return exact;
    }

    const nowWall = shanghaiWall(now);
    const date = parseInferredDate(norm, now);
    const clock = parseInferredClock(norm, Boolean(date));
    if (date) {
      const dateMs = shanghaiMs(date.year, date.month, date.day);
      const todayStart = shanghaiMs(nowWall.year, nowWall.month, nowWall.day);
      if (dateMs < todayStart) return { kind: 'none', ...intervalPolicy };
    }

    if (date && clock) {
      // “晚上12点 / 夜里一点”由 clock.dayOffset 跨到次日；明确日期已过则降级为模糊日期。
      let candidate =
        shanghaiMs(date.year, date.month, date.day, clock.hour, clock.minute) +
        (clock.dayOffset || 0) * DAY_MS;
      const exact = makeInferredExact(candidate, now, leadOverride);
      if (exact) return exact;
    }

    if (!date && clock) {
      let candidate =
        shanghaiMs(nowWall.year, nowWall.month, nowWall.day, clock.hour, clock.minute) +
        (clock.dayOffset || 0) * DAY_MS;
      if (candidate <= now) candidate += DAY_MS;
      const exact = makeInferredExact(candidate, now, leadOverride);
      if (exact) return exact;
    }

    if (date) {
      const dueDate = `${pad4(date.year)}-${pad2(date.month)}-${pad2(date.day)}`;
      return {
        kind: 'date',
        dueAt: null,
        dueDate,
        label: inferredDayPrefix(shanghaiMs(date.year, date.month, date.day), now),
        reminderMode: 'interval',
        reminderIntervalMinutes: DEFAULT_INTERVAL_MINUTES,
      };
    }
    return { kind: 'none', ...intervalPolicy };
  }

  /**
   * 把待办的提醒字段整理成方案 A 用的展示片段。
   * labels: [{ tone: 'accent'|'inferred'|'interval', text }]
   */
  function describeTodoSchedule(todo, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!todo || typeof todo !== 'object') return { labels: [], nextText: '', summary: '' };
    const mode =
      todo.reminder_mode ||
      (todo.due_at && todo.reminder_at ? 'due' : 'none');
    const nowWall = shanghaiWall(now);
    const labels = [];
    let nextText = '';
    const reminderMs = Date.parse(todo.reminder_at);
    if (Number.isFinite(reminderMs)) nextText = `下次提醒 ${inferredTimeLabel(reminderMs, now)}`;
    if (mode === 'due' && todo.due_at) {
      const dueMs = Date.parse(todo.due_at);
      if (Number.isFinite(dueMs)) {
        labels.push({ tone: 'accent', text: `${inferredTimeLabel(dueMs, now)} 截止` });
        if (Number.isFinite(reminderMs)) {
          const lead = Number.isInteger(todo.reminder_lead_minutes) ? todo.reminder_lead_minutes : DEFAULT_DUE_LEAD_MINUTES;
          labels.push({
            tone: 'muted',
            text: lead === 0 ? '到点提醒' : `提前 ${lead} 分钟 · ${inferredTimeLabel(reminderMs, now)} 提醒`,
          });
        }
      }
      return { labels, nextText, summary: `${inferredTimeLabel(dueMs, now)} 截止` };
    }
    if (mode === 'interval') {
      const interval = Number.isInteger(todo.reminder_interval_minutes)
        ? todo.reminder_interval_minutes
        : DEFAULT_INTERVAL_MINUTES;
      const intervalText = interval % 60 === 0 ? `每 ${interval / 60} 小时` : `每 ${interval} 分钟`;
      labels.push({ tone: 'interval', text: intervalText });
      if (typeof todo.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(todo.due_date)) {
        const [y, m, d] = todo.due_date.split('-').map(Number);
        const dueParts = { ...shanghaiWall(shanghaiMs(y, m, d)) };
        labels.push({ tone: 'inferred', text: `${inferredDayPrefix(shanghaiMs(dueParts.year, dueParts.month, dueParts.day), now)}到期（模糊）` });
        return { labels, nextText, summary: `${intervalText} · 模糊到期` };
      }
      labels.push({ tone: 'muted', text: '无期限' });
      return { labels, nextText, summary: `${intervalText} · 无期限` };
    }
    if (todo.due_at) {
      labels.push({ tone: 'muted', text: `${inferredTimeLabel(Date.parse(todo.due_at), now)} 截止` });
    } else if (todo.due_date) {
      labels.push({ tone: 'inferred', text: `${todo.due_date} 到期` });
    }
    return { labels, nextText, summary: '' };
  }

  function formatNumber(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
  }

  function aqiLevel(aqi) {
    if (typeof aqi !== 'number' || !Number.isFinite(aqi)) return { text: '', tone: 'muted' };
    if (aqi <= 50) return { text: '优', tone: 'good' };
    if (aqi <= 100) return { text: '良', tone: 'fair' };
    if (aqi <= 150) return { text: '轻度污染', tone: 'warn' };
    if (aqi <= 200) return { text: '中度污染', tone: 'warn' };
    return { text: '重度污染', tone: 'bad' };
  }

  /**
   * 天气视图模型。
   * 规则：weather 为 null → “天气暂不可用”；
   *       aqi_status !== 'ok' 或 aqi 非数字（含 null）→ AQI “暂无”，绝不显示 0；
   *       aqi_status === 'ok' 且 aqi 为数字（包括合法的 0）→ 显示数值。
   */
  function weatherView(weather) {
    if (!weather || typeof weather !== 'object') {
      return {
        available: false,
        unavailableText: '天气暂不可用',
        hint: '天气数据源暂时无法获取，稍后刷新重试。',
      };
    }
    const city = typeof weather.city === 'string' && weather.city.trim() ? weather.city.trim() : '本地';
    const aqiOk =
      weather.aqi_status === 'ok' &&
      typeof weather.aqi === 'number' &&
      Number.isFinite(weather.aqi);
    const aqiInfo = aqiOk ? aqiLevel(weather.aqi) : { text: '', tone: 'muted' };
    return {
      available: true,
      city,
      tempText: `${formatNumber(weather.temp)}°`,
      highText: `最高 ${formatNumber(weather.high)}°`,
      lowText: `最低 ${formatNumber(weather.low)}°`,
      precipText: `降水 ${formatNumber(weather.precip)}%`,
      aqiText: aqiOk ? formatNumber(weather.aqi) : '暂无',
      aqiLabel: aqiOk ? aqiInfo.text : '',
      aqiTone: aqiOk ? aqiInfo.tone : 'muted',
      aqiAvailable: aqiOk,
      updatedText: formatTime(weather.updated_at),
    };
  }

  function sourceView(source) {
    const name = source && typeof source.name === 'string' && source.name.trim() ? source.name.trim() : '未知来源';
    const status = source && source.status;
    if (status === 'ok') {
      const items = source && typeof source.items === 'number' ? source.items : 0;
      return {
        tone: 'ok',
        symbol: '●',
        text: `正常 · ${items} 条`,
        title: `${name}：正常，${items} 条`,
      };
    }
    if (status === 'empty') {
      return {
        tone: 'empty',
        symbol: '○',
        text: '无内容',
        title: `${name}：来源正常，暂无符合条件的内容`,
      };
    }
    if (status === 'error') {
      const error =
        source && typeof source.error === 'string' && source.error.trim() ? source.error.trim() : '未知错误';
      return {
        tone: 'error',
        symbol: '!',
        text: `异常：${error}`,
        title: `${name}：异常，${error}`,
      };
    }
    return {
      tone: 'empty',
      symbol: '○',
      text: '状态未知',
      title: `${name}：状态未知`,
    };
  }

  /**
   * 由 /api/briefing/latest 数据推导展示模式：
   * ready / stale / refreshing / empty / first-failed / generating
   */
  function briefingMode(latest) {
    if (!latest || typeof latest !== 'object') return { mode: 'error' };
    const briefing = latest.briefing || null;
    const isStale = latest.is_stale === true;
    const lastAttempt = latest.last_attempt || null;
    const attemptStatus = lastAttempt ? lastAttempt.status : null;
    const active = attemptStatus === 'queued' || attemptStatus === 'running';

    if (briefing) {
      if (isStale) return { mode: 'stale', active: false };
      if (active) return { mode: 'refreshing', active: true, attemptStatus };
      return { mode: 'ready', active: false };
    }
    if (!lastAttempt) return { mode: 'empty', active: false };
    if (attemptStatus === 'failed') {
      return { mode: 'first-failed', active: false, error: lastAttempt.error || '' };
    }
    if (active) return { mode: 'generating', active: true, attemptStatus };
    // 契约禁止“无快照但最近尝试成功”，这里按暂无简报兜底。
    return { mode: 'empty', active: false };
  }

  function generationStatusText(attemptStatus) {
    return attemptStatus === 'queued' ? '排队中…' : '正在生成…';
  }

  function countUnfinished(todos) {
    if (!Array.isArray(todos)) return 0;
    return todos.filter((todo) => todo && !todo.done).length;
  }

  /**
   * 晚报待办提醒（本地模板拼接，不写入简报 payload、不调用模型）：
   * - 仅当 slot === 'evening' 且待办已成功加载时显示；
   * - 未完成数 N > 0 → “今日还有 N 项未完成”；N = 0 → “今日待办已全部完成”；
   * - 非晚报、待办尚未加载完成或加载失败 → 隐藏（避免误报 0 项）。
   */
  function eveningTodoReminder(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const hidden = { visible: false, text: '', tone: 'none', count: null };
    if (opts.slot !== 'evening') return hidden;
    if (!opts.todosLoaded || opts.todosError) return hidden;
    const unfinished = countUnfinished(opts.todos);
    if (unfinished > 0) {
      return {
        visible: true,
        text: `今日还有 ${unfinished} 项未完成`,
        tone: 'pending',
        count: unfinished,
      };
    }
    return { visible: true, text: '今日待办已全部完成', tone: 'done', count: 0 };
  }

  /**
   * 将语音识别的文本合并到已有输入框内容（纯函数，便于单测）。
   * - 规范化已有文本的尾随空白：有内容时恰好用一个分隔空格，不会丢掉分隔符或重复空格；
   * - 纯空白输入视为空，不占用容量；
   * - 按码点精确计算剩余容量，满 500 字时 full=true 且不改变原输入框内容；
   * @param {{current?: string, text?: string, maxLength?: number}} input
   */
  function mergeVoiceTranscript(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const max = Number.isInteger(opts.maxLength) && opts.maxLength > 0 ? opts.maxLength : 500;
    const current = typeof opts.current === 'string' ? opts.current : '';
    const text = typeof opts.text === 'string' ? opts.text.trim() : '';
    const trimmedCurrent = current.trimEnd();
    const hasCurrent = trimmedCurrent.length > 0;
    if (!text) {
      return { value: trimmedCurrent, appended: false, addedChars: 0, truncated: false, full: false };
    }
    const separator = hasCurrent ? ' ' : '';
    const budget = Math.max(0, max - Array.from(trimmedCurrent).length - (hasCurrent ? 1 : 0));
    if (budget <= 0) {
      return { value: current, appended: hasCurrent, addedChars: 0, truncated: false, full: true };
    }
    const transcriptChars = Array.from(text);
    const toAdd = transcriptChars.slice(0, Math.min(transcriptChars.length, budget));
    return {
      value: `${trimmedCurrent}${separator}${toAdd.join('')}`,
      appended: hasCurrent,
      addedChars: toAdd.length,
      truncated: toAdd.length < transcriptChars.length,
      full: false,
    };
  }

  /**
   * 语音键入结果提示文案（纯展示逻辑，便于单测）。
   * 低置信度（< 0.25）不会丢弃文本，但会明确提示用户核对；输入框满 500 字时绝不假装已追加。
   * @param {{appended?: boolean, addedChars?: number, truncated?: boolean, full?: boolean, confidence?: number}} input
   */
  function voiceResultNotice(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const low =
      typeof opts.confidence === 'number' &&
      Number.isFinite(opts.confidence) &&
      opts.confidence < 0.25;
    if (opts.full) return '输入框已达 500 字上限，语音内容未追加';
    if (opts.truncated) {
      const added = Number.isInteger(opts.addedChars) && opts.addedChars > 0 ? opts.addedChars : 0;
      return low
        ? `识别置信度较低，仅追加前 ${added} 字，请核对后添加`
        : `仅追加前 ${added} 字，请确认后添加`;
    }
    if (low) {
      return opts.appended
        ? '识别置信度较低，语音内容已追加，请核对后添加'
        : '识别置信度较低，语音内容已填入，请核对后添加';
    }
    return opts.appended ? '已追加语音内容，请确认后添加' : '已填入语音内容，请确认后添加';
  }

  // -------------------------------------------------------------------------
  // 设置页纯函数：Base URL / 模型名 / 超时 / API Key / 点击统计 / Key 状态
  // 规则与主进程 / Java OpenAiCompatibleClient 保持一致；不依赖 Node API。
  // -------------------------------------------------------------------------

  const DEFAULT_AI_BASE_URL = 'https://api.deepseek.com';
  const DEFAULT_AI_MODEL = 'deepseek-chat';
  const DEFAULT_AI_TIMEOUT_MS = 20000;
  const MAX_BASE_URL_LENGTH = 512;
  const MAX_MODEL_LENGTH = 128;
  const MAX_API_KEY_LENGTH = 512;
  // 控制字符、所有空白（含 Unicode 空白）与 BOM；用于拒绝 URL/Key 内部空白。
  const CONTROL_OR_SPACE_RE =
    /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
  const ENV_OVERRIDE_FIELDS = {
    enabled: 'BRIEFING_LLM_ENABLED',
    baseUrl: 'BRIEFING_LLM_BASE_URL',
    model: 'BRIEFING_LLM_MODEL',
    timeoutMs: 'BRIEFING_LLM_TIMEOUT_MS',
  };
  const BASE_URL_INVALID_MESSAGE = '请输入合法的 Base URL';
  const BASE_URL_HTTPS_MESSAGE = 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）';

  /** 去除首尾空白与末尾多余 `/`（不做合法性判断）。非字符串返回 ''。 */
  function normalizeBaseUrlInput(input) {
    if (typeof input !== 'string') return '';
    const trimmed = input.trim();
    let end = trimmed.length;
    while (end > 0 && trimmed.charAt(end - 1) === '/') end -= 1;
    return trimmed.slice(0, end);
  }

  function stripIpv6Brackets(host) {
    if (host.length > 2 && host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') {
      return host.slice(1, -1);
    }
    return host;
  }

  /** 严格 IPv4 字面量回环：4 段十进制、每段 0–255，首段 127（不做 DNS / 缩写归一化）。 */
  function isIpv4Loopback(host) {
    const parts = host.split('.');
    if (parts.length !== 4) return false;
    let first = -1;
    for (let i = 0; i < 4; i += 1) {
      const part = parts[i];
      if (!part || part.length > 3) return false;
      if (!/^[0-9]+$/.test(part)) return false;
      const value = Number(part);
      if (!Number.isInteger(value) || value < 0 || value > 255) return false;
      if (i === 0) first = value;
    }
    return first === 127;
  }

  function parseIpv6Groups(part) {
    if (!part) return [];
    const raw = part.split(':');
    const groups = [];
    for (const group of raw) {
      if (!group || group.length > 4 || !/^[0-9a-fA-F]+$/.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  }

  /**
   * 与 Java OpenAiCompatibleClient.isIpv6Loopback 一致：
   * 仅接受 ::1 的完整/压缩写法及 IPv4 映射回环（::ffff:127.x.x.x /
   * 0:0:0:0:0:ffff:127.x.x.x 字面量），拒绝 zone id；
   * ::ffff:7f00:1 这类十六进制映射不视为回环（与 Java 保持一致）。
   */
  function isIpv6Loopback(host) {
    if (!host || host.indexOf('%') >= 0) return false;
    if (!/^[0-9a-fA-F:.]+$/.test(host)) return false;
    if (host.indexOf('.') >= 0) {
      const colon = host.lastIndexOf(':');
      if (colon < 0) return false;
      const prefix = host.slice(0, colon);
      const embeddedV4 = host.slice(colon + 1);
      const loopbackPrefix = prefix === '::ffff' || prefix === '0:0:0:0:0:ffff' || prefix === '::';
      return loopbackPrefix && isIpv4Loopback(embeddedV4);
    }
    const halves = host.split('::');
    if (halves.length > 2) return false;
    const left = parseIpv6Groups(halves[0]);
    const right = halves.length === 2 ? parseIpv6Groups(halves[1]) : [];
    if (left === null || right === null) return false;
    const groups = [0, 0, 0, 0, 0, 0, 0, 0];
    if (halves.length === 1) {
      if (left.length !== 8) return false;
      for (let i = 0; i < 8; i += 1) groups[i] = left[i];
    } else {
      if (left.length + right.length > 7) return false;
      for (let i = 0; i < left.length; i += 1) groups[i] = left[i];
      const offset = 8 - right.length;
      for (let i = 0; i < right.length; i += 1) groups[offset + i] = right[i];
    }
    for (let i = 0; i < 7; i += 1) {
      if (groups[i] !== 0) return false;
    }
    return groups[7] === 1;
  }

  /** 与主进程/Java 一致的回环主机判断：localhost、127/8 IPv4 字面量、::1 及 IPv4 映射形式。 */
  function isLoopbackHost(rawHost) {
    if (typeof rawHost !== 'string') return false;
    let host = rawHost.trim().toLowerCase();
    if (!host) return false;
    host = stripIpv6Brackets(host);
    if (host === 'localhost') return true;
    if (host.indexOf(':') >= 0) return isIpv6Loopback(host);
    return isIpv4Loopback(host);
  }

  /**
   * 校验并规范化 Base URL（与主进程 lib/llm-config.js validateBaseUrl 及 Java resolveEndpoint 对齐）。
   * 成功：{ ok: true, value: <去首尾空白与末尾斜杠的根地址>, endpoint: '<value>/chat/completions' }
   * 失败：{ ok: false, message }，错误文案与主进程一致且不回显输入内容。
   */
  function validateBaseUrlInput(input) {
    const invalid = { ok: false, message: BASE_URL_INVALID_MESSAGE };
    if (typeof input !== 'string') return invalid;
    const trimmed = input.trim();
    if (!trimmed) return invalid;
    if (trimmed.length > MAX_BASE_URL_LENGTH) return invalid;
    if (CONTROL_OR_SPACE_RE.test(trimmed)) return invalid;
    if (trimmed.indexOf('\\') >= 0) return invalid;
    if (trimmed.indexOf('?') >= 0 || trimmed.indexOf('#') >= 0) return invalid;
    if (/%(?![0-9A-Fa-f]{2})/.test(trimmed)) return invalid;

    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed);
    if (!schemeMatch) return invalid;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return invalid;

    const normalized = normalizeBaseUrlInput(trimmed);
    const afterScheme = normalized.slice(schemeMatch[0].length);
    if (!afterScheme) return invalid;
    const slashIndex = afterScheme.indexOf('/');
    const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
    if (!authority) return invalid;
    if (authority.indexOf('@') >= 0) return invalid;

    let rawHost;
    let portPart = null;
    if (authority.charAt(0) === '[') {
      const close = authority.indexOf(']');
      if (close === -1) return invalid;
      rawHost = authority.slice(0, close + 1);
      const rest = authority.slice(close + 1);
      if (rest.length > 0) {
        if (rest.charAt(0) !== ':') return invalid;
        portPart = rest.slice(1);
      }
    } else {
      const colon = authority.indexOf(':');
      if (colon !== -1) {
        if (authority.indexOf(':', colon + 1) !== -1) return invalid;
        rawHost = authority.slice(0, colon);
        portPart = authority.slice(colon + 1);
      } else {
        rawHost = authority;
      }
    }
    if (!rawHost) return invalid;
    if (portPart !== null) {
      if (!/^[0-9]{1,5}$/.test(portPart)) return invalid;
      const portNumber = Number.parseInt(portPart, 10);
      if (portNumber < 1 || portNumber > 65535) return invalid;
    }

    if (rawHost.charAt(0) === '[') {
      if (rawHost.charAt(rawHost.length - 1) !== ']') return invalid;
      const inner = rawHost.slice(1, -1);
      if (!inner || !/^[0-9A-Fa-f:.]+$/.test(inner)) return invalid;
    } else if (!/^[A-Za-z0-9.-]+$/.test(rawHost)) {
      return invalid;
    }

    try {
      // 仅用 WHATWG URL 做语法校验，不发起任何网络/DNS 请求。
      const parsed = new URL(normalized);
      if (parsed.protocol !== `${scheme}:`) return invalid;
      if (!parsed.hostname) return invalid;
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return invalid;
    } catch {
      return invalid;
    }

    if (scheme === 'http' && !isLoopbackHost(rawHost)) {
      return { ok: false, message: BASE_URL_HTTPS_MESSAGE };
    }
    return { ok: true, value: normalized, endpoint: `${normalized}/chat/completions` };
  }

  /** 规范化 Base URL 的只读请求端点预览；非法输入返回空串。 */
  function buildEndpointPreview(baseUrl) {
    const result = validateBaseUrlInput(baseUrl);
    return result.ok ? result.endpoint : '';
  }

  /** 校验模型名：去首尾空白、必填、≤128 字符、拒绝空白/控制字符（与主进程一致，不做过度严格白名单）。 */
  function validateModelInput(input) {
    if (typeof input !== 'string') return { ok: false, message: '请输入模型名' };
    const value = input.trim();
    if (!value) return { ok: false, message: '请输入模型名' };
    if (value.length > MAX_MODEL_LENGTH) return { ok: false, message: '模型名不能超过 128 个字符' };
    if (CONTROL_OR_SPACE_RE.test(value)) {
      return { ok: false, message: '模型名包含不支持的字符' };
    }
    return { ok: true, value };
  }

  /** 校验请求超时（毫秒）：空值回退默认 20000；仅接受 1000–120000 的整数。 */
  function validateTimeoutInput(input) {
    const invalid = { ok: false, message: '请求超时需为 1000–120000 之间的整数（毫秒）' };
    if (input === null || input === undefined) {
      return { ok: true, value: DEFAULT_AI_TIMEOUT_MS, defaulted: true };
    }
    if (typeof input === 'number') {
      if (!Number.isInteger(input) || input < 1000 || input > 120000) return invalid;
      return { ok: true, value: input, defaulted: false };
    }
    if (typeof input !== 'string') return invalid;
    const raw = input.trim();
    if (!raw) return { ok: true, value: DEFAULT_AI_TIMEOUT_MS, defaulted: true };
    if (!/^[0-9]+$/.test(raw)) return invalid;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1000 || value > 120000) return invalid;
    return { ok: true, value, defaulted: false };
  }

  /** 校验 API Key 输入：非空白、≤512、拒绝内部空白/控制字符；不强制 sk- 前缀，错误信息永不包含输入值。 */
  function validateApiKeyInput(input) {
    if (typeof input !== 'string') return { ok: false, message: '请输入 API Key' };
    const value = input.trim();
    if (!value) return { ok: false, message: '请输入 API Key' };
    if (value.length > MAX_API_KEY_LENGTH || CONTROL_OR_SPACE_RE.test(value)) {
      return { ok: false, message: 'API Key 格式无效' };
    }
    return { ok: true, value };
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
      value /= 1024;
      unitIndex += 1;
    }
    const rounded = Math.round(value * 10) / 10;
    return `${rounded} ${units[unitIndex]}`;
  }

  function formatShanghaiDateTime(value) {
    if (typeof value === 'string') {
      const parts = parseApiDueAtShanghaiParts(value);
      if (parts) {
        return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(
          parts.minute,
        )}`;
      }
      const prefix = parseIsoParts(value);
      if (prefix) return `${prefix.year}-${prefix.month}-${prefix.day} ${prefix.hour}:${prefix.minute}`;
      return '';
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      const shanghai = new Date(value + 8 * 60 * 60 * 1000);
      if (Number.isNaN(shanghai.getTime())) return '';
      return `${shanghai.getUTCFullYear()}-${pad2(shanghai.getUTCMonth() + 1)}-${pad2(
        shanghai.getUTCDate(),
      )} ${pad2(shanghai.getUTCHours())}:${pad2(shanghai.getUTCMinutes())}`;
    }
    return '';
  }

  /**
   * 点击历史统计视图：0 条显示“暂无点击记录”；有条数时附带文件大小与最近点击时间。
   */
  function formatClickStats(stats) {
    const data = stats && typeof stats === 'object' ? stats : {};
    const rawCount = data.count;
    const count =
      typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    if (count === 0) {
      return {
        count: 0,
        empty: true,
        text: '暂无点击记录',
        detail: '',
        fullText: '暂无点击记录',
        bytesText: '',
        lastText: '',
      };
    }
    const bytesText = formatBytes(data.bytes);
    const lastFormatted = formatShanghaiDateTime(data.lastAt);
    const lastText = lastFormatted ? `最近 ${lastFormatted}` : '';
    const detailParts = [];
    if (bytesText && bytesText !== '—') detailParts.push(bytesText);
    if (lastText) detailParts.push(lastText);
    const detail = detailParts.join(' · ');
    return {
      count,
      empty: false,
      text: `已记录 ${count} 条点击记录`,
      detail,
      fullText: detail ? `已记录 ${count} 条点击记录 · ${detail}` : `已记录 ${count} 条点击记录`,
      bytesText,
      lastText,
    };
  }

  function normalizeEnvKeyName(source, envKeyName) {
    if (typeof envKeyName === 'string' && envKeyName.trim()) return envKeyName.trim();
    if (typeof source === 'string' && source.indexOf('env:') === 0) {
      const name = source.slice(4).trim();
      if (name) return name;
    }
    return '';
  }

  /**
   * 派生 API Key 区域状态文案（永不回显/包含任何 Key 值）。
   * @param {{source?: string, keyState?: string, hasSavedKey?: boolean, encryptionAvailable?: boolean, envKeyName?: string, pendingClear?: boolean}} input
   */
  function formatAiKeyStatus(input) {
    const opts = input && typeof input === 'object' ? input : {};
    const keyState = typeof opts.keyState === 'string' ? opts.keyState : 'none';
    const hasSavedKey = opts.hasSavedKey === true;
    const encryptionAvailable = opts.encryptionAvailable !== false;
    const pendingClear = opts.pendingClear === true;
    const envNameRaw = normalizeEnvKeyName(opts.source, opts.envKeyName);
    const envProvided =
      Boolean(envNameRaw) || keyState === 'env' || (typeof opts.source === 'string' && opts.source.indexOf('env:') === 0);
    const envName = envNameRaw || 'BRIEFING_LLM_API_KEY';
    const encryptionWarning = !encryptionAvailable;
    let text;
    let tone;
    let detail = '';
    let placeholder;

    if (pendingClear) {
      text = '已标记清除，保存后生效';
      tone = 'warn';
      if (envProvided) detail = `环境变量 ${envName} 仍会提供 Key，不受影响。`;
    } else if (envProvided) {
      text = `由环境变量 ${envName} 提供覆盖`;
      tone = 'env';
      if (keyState === 'undecryptable' || (hasSavedKey && !encryptionAvailable)) {
        detail = '已保存的 API Key 无法解密或不可用；环境变量 Key 优先生效，重新输入并保存可覆盖修复。';
      } else if (hasSavedKey) {
        detail = '环境变量优先于已保存的 Key；清除应用内保存的 Key 不会影响环境变量 Key。';
      } else {
        detail = '清除应用内保存的 Key 不会影响环境变量 Key。';
      }
    } else if (keyState === 'undecryptable') {
      text = '已保存的 API Key 无法解密，请重新输入';
      tone = 'error';
    } else if (!encryptionAvailable || keyState === 'unavailable') {
      text = '当前系统无法安全加密保存 API Key，请配置环境变量或稍后重试';
      tone = 'warn';
    } else if (keyState === 'saved' || hasSavedKey) {
      text = '已保存（加密存储），输入新值可替换';
      tone = 'saved';
    } else {
      text = '未配置';
      tone = 'muted';
    }

    if (pendingClear) {
      placeholder = '已标记清除，可输入新值替换';
    } else if (hasSavedKey && keyState === 'saved') {
      placeholder = '已保存（加密存储），输入新值可替换';
    } else if (envProvided) {
      placeholder = `由环境变量 ${envName} 提供；可输入新值保存到本机`;
    } else if (keyState === 'undecryptable') {
      placeholder = '请输入新的 API Key 覆盖';
    } else if (!encryptionAvailable || keyState === 'unavailable') {
      placeholder = '无法加密保存；仅可用于本次测试连接';
    } else {
      placeholder = '未配置';
    }

    const hasUsableKey = envProvided || (hasSavedKey && keyState === 'saved');
    const canClear = hasSavedKey && !pendingClear;
    return {
      text,
      detail,
      placeholder,
      tone,
      canClear,
      hasUsableKey,
      envProvided,
      envKeyName: envProvided ? envName : '',
      encryptionWarning,
      showEncryptionWarning: encryptionWarning,
    };
  }

  /** 环境变量覆盖提示文案（未覆盖返回空串）。 */
  function formatEnvOverrideNotice(overrides, field) {
    const envName = ENV_OVERRIDE_FIELDS[field];
    if (!envName) return '';
    const active = Boolean(overrides && typeof overrides === 'object' && overrides[field] === true);
    if (!active) return '';
    return `当前由环境变量 ${envName} 覆盖，设置页修改在移除该环境变量前不生效`;
  }

  /**
   * 离线提示文案：按环境变量覆盖 / 外部后端 / 已保存在线但待重启等状态区分，避免给出不可执行的操作指引。
   * @param {object|null|undefined} ai 设置视图中的 ai 对象（含 offlineSetting / externalBackend）
   */
  function formatOfflineNoticeText(ai) {
    const data = ai && typeof ai === 'object' ? ai : {};
    const setting =
      data.offlineSetting && typeof data.offlineSetting === 'object' ? data.offlineSetting : {};
    const envOverride = setting.envOverride === true;
    const external = data.externalBackend === true;
    const pendingOnline = setting.pendingRestart === true && setting.target === false;
    if (envOverride) {
      return external
        ? '当前由环境变量 BRIEFING_OFFLINE 强制离线：AI 摘要仅在线采集时调用；设置会保存在本机，但需自行使用对应环境变量重启外部服务后生效。'
        : '当前由环境变量 BRIEFING_OFFLINE 强制离线：AI 摘要仅在线采集时调用；设置会保存，移除或调整该环境变量并重启应用后生效。';
    }
    if (external) {
      return '当前离线模式：AI 摘要仅在线采集时调用；设置会保存在本机，但需自行使用对应环境变量重启外部服务后生效。';
    }
    if (pendingOnline) {
      return '当前实际仍为离线模式：已保存为在线模式但本地服务尚未切换生效；请重新保存设置并重试重启本地服务（若仍失败可重启应用）。';
    }
    return '当前离线模式：AI 摘要仅在线采集时调用；设置会保存，在上方开启在线模式并保存后自动重启本地服务生效。';
  }

  return {
    slotLabel,
    parseIsoParts,
    formatDateTime,
    formatTime,
    formatShortDate,
    formatDateCn,
    isValidLocalDueInput,
    localDueInputToApi,
    localDueInputToEpochMs,
    apiDueAtToLocalInput,
    formatTodoDue,
    inferTodoTime,
    describeTodoSchedule,
    leadMinutesForDue,
    DEFAULT_INTERVAL_MINUTES,
    DEFAULT_DUE_LEAD_MINUTES,
    mergeVoiceTranscript,
    formatNumber,
    aqiLevel,
    weatherView,
    sourceView,
    briefingMode,
    generationStatusText,
    countUnfinished,
    eveningTodoReminder,
    voiceResultNotice,
    DEFAULT_AI_BASE_URL,
    DEFAULT_AI_MODEL,
    DEFAULT_AI_TIMEOUT_MS,
    normalizeBaseUrlInput,
    isLoopbackHost,
    validateBaseUrlInput,
    buildEndpointPreview,
    validateModelInput,
    validateTimeoutInput,
    validateApiKeyInput,
    formatBytes,
    formatClickStats,
    formatAiKeyStatus,
    formatEnvOverrideNotice,
    formatOfflineNoticeText,
  };
});
