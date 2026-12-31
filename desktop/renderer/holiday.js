/*
 * 节假日主题纯逻辑（无 DOM 依赖）：渲染进程、主进程与 Node 单测共用。
 *
 * 规则：
 * - 日期一律按北京时间（UTC+08:00）的日历日计算，不依赖操作系统时区；
 * - 每个节假日以“当天”为中心，节前 3 天至节后 3 天（共 7 天）自动启用对应主题，
 *   跨零点后自动切换（跨年时元旦窗口会自动落到下一年 1 月 1 日）；
 * - 春节按农历正月初一的公历日期查表（2020–2050），其余节日为固定公历日期。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.BriefingHoliday = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const HOLIDAY_WINDOW_DAYS = 3;
  const MIDNIGHT_BUFFER_MS = 500;
  const MIN_REFRESH_DELAY_MS = 1000;

  // 春节（农历正月初一）公历日期表，覆盖 2020–2050 年，数据按北京时间历日。
  const SPRING_FESTIVAL_DATES = Object.freeze({
    2020: '2020-01-25',
    2021: '2021-02-12',
    2022: '2022-02-01',
    2023: '2023-01-22',
    2024: '2024-02-10',
    2025: '2025-01-29',
    2026: '2026-02-17',
    2027: '2027-02-06',
    2028: '2028-01-26',
    2029: '2029-02-13',
    2030: '2030-02-03',
    2031: '2031-01-23',
    2032: '2032-02-11',
    2033: '2033-01-31',
    2034: '2034-02-19',
    2035: '2035-02-08',
    2036: '2036-01-28',
    2037: '2037-02-15',
    2038: '2038-02-04',
    2039: '2039-01-24',
    2040: '2040-02-12',
    2041: '2041-02-01',
    2042: '2042-01-22',
    2043: '2043-02-10',
    2044: '2044-01-30',
    2045: '2045-02-17',
    2046: '2046-02-06',
    2047: '2047-01-26',
    2048: '2048-02-14',
    2049: '2049-02-02',
    2050: '2050-01-23',
  });

  const HOLIDAYS = Object.freeze([
    Object.freeze({
      id: 'new-year',
      name: '元旦',
      englishName: "New Year's Day",
      windowBefore: HOLIDAY_WINDOW_DAYS,
      windowAfter: HOLIDAY_WINDOW_DAYS,
      greetings: Object.freeze({ before: '元旦将至', on: '元旦快乐', after: '新年新气象' }),
      background: Object.freeze({ light: '#f7efdf', dark: '#0f1725' }),
      resolveDate(year) {
        return `${pad4(year)}-01-01`;
      },
    }),
    Object.freeze({
      id: 'spring-festival',
      name: '春节',
      englishName: 'Spring Festival',
      windowBefore: HOLIDAY_WINDOW_DAYS,
      windowAfter: HOLIDAY_WINDOW_DAYS,
      greetings: Object.freeze({ before: '新春将至', on: '新春快乐', after: '新春余韵' }),
      background: Object.freeze({ light: '#f8e9d7', dark: '#1d110e' }),
      resolveDate(year) {
        return SPRING_FESTIVAL_DATES[year] || null;
      },
    }),
    Object.freeze({
      id: 'christmas',
      name: '圣诞节',
      englishName: 'Christmas',
      windowBefore: HOLIDAY_WINDOW_DAYS,
      windowAfter: HOLIDAY_WINDOW_DAYS,
      greetings: Object.freeze({ before: '圣诞将至', on: '圣诞快乐', after: '圣诞余韵' }),
      background: Object.freeze({ light: '#edf4ee', dark: '#0f1b15' }),
      resolveDate(year) {
        return `${pad4(year)}-12-25`;
      },
    }),
  ]);

  const HOLIDAY_BY_ID = Object.freeze(
    HOLIDAYS.reduce((map, holiday) => {
      map[holiday.id] = holiday;
      return map;
    }, {}),
  );

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function pad4(value) {
    return String(value).padStart(4, '0');
  }

  function parseDateKey(value) {
    if (typeof value !== 'string') return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() !== month - 1 ||
      probe.getUTCDate() !== day
    ) {
      return null;
    }
    return { year, month, day, key: `${pad4(year)}-${pad2(month)}-${pad2(day)}` };
  }

  /** 将时间戳 / Date / 日期字面量转换为北京时间（UTC+08:00）的 YYYY-MM-DD。 */
  function toShanghaiDateKey(input) {
    if (typeof input === 'string') {
      const parsed = parseDateKey(input);
      return parsed ? parsed.key : null;
    }
    let ms;
    if (input === undefined || input === null) {
      ms = Date.now();
    } else if (input instanceof Date) {
      ms = input.getTime();
    } else if (typeof input === 'number') {
      ms = input;
    } else {
      return null;
    }
    if (!Number.isFinite(ms)) return null;
    const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
    if (Number.isNaN(shifted.getTime())) return null;
    return `${pad4(shifted.getUTCFullYear())}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }

  function dayNumber(dateKey) {
    const parsed = parseDateKey(dateKey);
    if (!parsed) return null;
    return Math.round(Date.UTC(parsed.year, parsed.month - 1, parsed.day) / DAY_MS);
  }

  function getHolidayDate(id, year) {
    const holiday = HOLIDAY_BY_ID[id];
    if (!holiday || !Number.isInteger(year)) return null;
    return holiday.resolveDate(year);
  }

  /**
   * 返回指定时刻（默认当前时间）生效的节假日主题；不在任何节假日窗口内时返回 null。
   * 返回对象包含 id / name / phase（before|on|after）/ dayOffset / holidayDate / badgeText 等。
   */
  function getHolidayForDate(input) {
    const dateKey = toShanghaiDateKey(input);
    if (!dateKey) return null;
    const current = parseDateKey(dateKey);
    if (!current) return null;
    const todayNumber = dayNumber(dateKey);
    let best = null;

    for (const holiday of HOLIDAYS) {
      for (let deltaYear = -1; deltaYear <= 1; deltaYear += 1) {
        const holidayDate = holiday.resolveDate(current.year + deltaYear);
        if (!holidayDate) continue;
        const holidayNumber = dayNumber(holidayDate);
        if (holidayNumber === null) continue;
        const dayOffset = todayNumber - holidayNumber;
        if (dayOffset < -holiday.windowBefore || dayOffset > holiday.windowAfter) continue;
        const phase = dayOffset < 0 ? 'before' : dayOffset > 0 ? 'after' : 'on';
        const candidate = {
          id: holiday.id,
          name: holiday.name,
          englishName: holiday.englishName,
          phase,
          dayOffset,
          daysTo: Math.abs(dayOffset),
          holidayDate,
          dateKey,
          greeting: holiday.greetings[phase],
          badgeText: `${holiday.name} · ${holiday.greetings[phase]}`,
          background: { light: holiday.background.light, dark: holiday.background.dark },
        };
        if (!best || Math.abs(candidate.dayOffset) < Math.abs(best.dayOffset)) {
          best = candidate;
        }
      }
    }
    return best;
  }

  function listHolidays() {
    return HOLIDAYS.map((holiday) => ({
      id: holiday.id,
      name: holiday.name,
      englishName: holiday.englishName,
      windowBefore: holiday.windowBefore,
      windowAfter: holiday.windowAfter,
      background: { light: holiday.background.light, dark: holiday.background.dark },
    }));
  }

  function holidayBackgroundColor(id, dark) {
    const holiday = HOLIDAY_BY_ID[id];
    if (!holiday) return null;
    return dark ? holiday.background.dark : holiday.background.light;
  }

  /** 距离下一个北京时间零点的毫秒数（附加 500ms 缓冲，确保零点后一定已进入新的一天）。 */
  function msUntilNextShanghaiMidnight(input) {
    let ms;
    if (input === undefined || input === null) {
      ms = Date.now();
    } else if (input instanceof Date) {
      ms = input.getTime();
    } else if (typeof input === 'number') {
      ms = input;
    } else {
      ms = NaN;
    }
    if (!Number.isFinite(ms)) return 60 * 1000;
    const shifted = ms + SHANGHAI_OFFSET_MS;
    const nextMidnight = (Math.floor(shifted / DAY_MS) + 1) * DAY_MS - SHANGHAI_OFFSET_MS;
    return Math.max(MIN_REFRESH_DELAY_MS, nextMidnight - ms + MIDNIGHT_BUFFER_MS);
  }

  return {
    SHANGHAI_OFFSET_MS,
    HOLIDAY_WINDOW_DAYS,
    SPRING_FESTIVAL_DATES,
    toShanghaiDateKey,
    getHolidayDate,
    getHolidayForDate,
    listHolidays,
    holidayBackgroundColor,
    msUntilNextShanghaiMidnight,
  };
});
