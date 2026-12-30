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
  };
});
