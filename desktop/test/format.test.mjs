import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const F = require('../renderer/format.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, '..', '..', 'contract', 'fixtures');

function loadFixtureData(name) {
  const raw = readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
  const envelope = JSON.parse(raw);
  assert.equal(envelope.schema_version, 1, `${name} 应为 v1 包络`);
  assert.equal(envelope.error, null, `${name} 应为成功包络`);
  return envelope.data;
}

test('slotLabel: morning/evening/manual 中文标签', () => {
  assert.equal(F.slotLabel('morning'), '晨报');
  assert.equal(F.slotLabel('evening'), '晚报');
  assert.equal(F.slotLabel(null), '手动刷新');
  assert.equal(F.slotLabel('manual'), '简报');
});

test('时间格式化按 +08:00 字面量展示，不随系统时区变化', () => {
  const iso = '2026-12-29T08:00:31+08:00';
  assert.equal(F.formatDateTime(iso), '2026-12-29 08:00');
  assert.equal(F.formatDateTime(iso, { seconds: true }), '2026-12-29 08:00:31');
  assert.equal(F.formatTime(iso), '08:00');
  assert.equal(F.formatTime(iso, { seconds: true }), '08:00:31');
  assert.equal(F.formatShortDate(iso), '12-29 08:00');
  assert.equal(F.formatDateCn('2026-12-29'), '2026年12月29日');
  // 带小数秒的时间戳
  assert.equal(F.formatDateTime('2026-12-29T19:05:02.123456+08:00', { seconds: true }), '2026-12-29 19:05:02');
  // 非法输入不抛异常
  assert.equal(F.formatDateTime(null), '—');
  assert.equal(F.formatTime('not-a-date'), '—');
  assert.equal(F.formatDateTime(''), '—');
});

test('限时待办时间纯函数：datetime-local 与 +08:00 API 字面量互转，不依赖系统时区', () => {
  // 创建：本地（北京时间）输入 → 带 +08:00 的 API 时间
  assert.equal(F.localDueInputToApi('2030-01-01T09:00'), '2030-01-01T09:00:00.000+08:00');
  assert.equal(F.localDueInputToApi('2026-12-30T18:00'), '2026-12-30T18:00:00.000+08:00');
  assert.equal(F.localDueInputToApi('2026-12-30T18:00:30'), '2026-12-30T18:00:30.000+08:00');
  assert.equal(F.localDueInputToApi('2028-02-29T00:00'), '2028-02-29T00:00:00.000+08:00');
  assert.equal(F.isValidLocalDueInput('2030-01-01T09:00'), true);
  assert.equal(F.isValidLocalDueInput('2028-02-29T23:59'), true);

  // 编辑预填：API 时间 → datetime-local
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T18:00:00.000+08:00'), '2026-12-30T18:00');
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T18:00:00+08:00'), '2026-12-30T18:00');
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T18:00:59.123456+08:00'), '2026-12-30T18:00');
  // 显式 UTC 偏移也换算为 Asia/Shanghai 墙钟（10:00Z = 18:00+08:00）
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T10:00:00.000Z'), '2026-12-30T18:00');
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T10:00:00+00:00'), '2026-12-30T18:00');
  assert.equal(F.apiDueAtToLocalInput(null), '');
  assert.equal(F.apiDueAtToLocalInput(''), '');
  assert.equal(F.apiDueAtToLocalInput('not-a-date'), '');
  assert.equal(F.apiDueAtToLocalInput('2026-02-30T18:00:00+08:00'), '');
  assert.equal(F.apiDueAtToLocalInput('2026-12-30T18:00:00.1234567890+08:00'), '');

  // 1970+ 之外仍按显式 +08:00 计算 epoch（2030-01-01 09:00 +08 = 01:00 UTC）
  assert.equal(F.localDueInputToEpochMs('2030-01-01T09:00'), Date.UTC(2030, 0, 1, 1, 0, 0));
  assert.equal(F.localDueInputToEpochMs('bad'), null);

  // 非法输入：空值/null 与非法值均不产生 API 时间
  for (const bad of [
    '',
    '   ',
    null,
    undefined,
    123,
    '2030-1-1T09:00',
    '2030-01-01 09:00',
    '2030-01-01T09:00:00Z',
    '2030-01-01T9:00',
    '2026-02-30T09:00',
    '2026-13-01T09:00',
    '2026-12-30T24:00',
    '2026-12-30T18:60',
    '2026-12-30T18:00:60',
    'not-a-date',
  ]) {
    assert.equal(F.isValidLocalDueInput(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(F.localDueInputToApi(bad), null, `非法输入应返回 null：${JSON.stringify(bad)}`);
  }
});

test('formatTodoDue: 优先 due_at，显示提醒时间，回退旧 due_date', () => {
  assert.equal(
    F.formatTodoDue({
      due_date: null,
      due_at: '2026-12-30T18:00:00.000+08:00',
      reminder_at: '2026-12-30T17:45:00.000+08:00',
    }),
    '截止 12-30 18:00 · 提醒 17:45',
  );
  assert.equal(
    F.formatTodoDue({
      due_at: '2026-12-30T18:00:00.000+08:00',
      reminder_at: null,
    }),
    '截止 12-30 18:00',
  );
  // 提醒跨日时带日期，避免歧义
  assert.equal(
    F.formatTodoDue({
      due_at: '2026-12-31T00:10:00.000+08:00',
      reminder_at: '2026-12-30T23:55:00.000+08:00',
    }),
    '截止 12-31 00:10 · 提醒 12-30 23:55',
  );
  // 旧字段回退
  assert.equal(F.formatTodoDue({ due_at: null, due_date: '2026-12-29' }), '截止 2026-12-29');
  assert.equal(F.formatTodoDue({ due_date: '2026-12-29' }), '截止 2026-12-29');
  // due_at 优先于旧 due_date；due_at 非法时回退 due_date
  assert.equal(
    F.formatTodoDue({ due_at: '2026-12-30T18:00:00.000+08:00', due_date: '2026-12-29' }),
    '截止 12-30 18:00',
  );
  assert.equal(F.formatTodoDue({ due_at: 'bad', due_date: '2026-12-29' }), '截止 2026-12-29');
  assert.equal(F.formatTodoDue({}), '');
  assert.equal(F.formatTodoDue(null), '');
  // 仅显示 Asia/Shanghai 字面量，不受运行环境时区影响
  assert.equal(
    F.formatTodoDue({ due_at: '2026-12-30T10:00:00.000Z' }),
    '截止 12-30 18:00',
  );
});

test('inferTodoTime: 本地中文规则推断明确时间、模糊日期与无期限，不冒充精确', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00');
  const exact = F.inferTodoTime('明天下午三点前提交周报', now);
  assert.equal(exact.kind, 'exact');
  assert.equal(exact.dueAt, '2027-01-01T15:00:00.000+08:00');
  assert.equal(exact.label, '明天 15:00');
  assert.equal(exact.reminderAtLabel, '明天 14:45');
  assert.equal(exact.reminderMode, 'due');
  assert.equal(exact.reminderLeadMinutes, 15);

  const dateOnly = F.inferTodoTime('明天交周报', now);
  assert.equal(dateOnly.kind, 'date');
  assert.equal(dateOnly.dueAt, null);
  assert.equal(dateOnly.dueDate, '2027-01-01');
  assert.equal(dateOnly.reminderMode, 'interval');
  assert.equal(dateOnly.reminderIntervalMinutes, 240);

  const none = F.inferTodoTime('有空整理电脑桌面', now);
  assert.equal(none.kind, 'none');
  assert.equal(none.reminderMode, 'interval');
  assert.equal(none.reminderIntervalMinutes, 240);

  assert.equal(F.inferTodoTime('两小时后提交', now).dueAt, '2026-12-31T15:36:00.000+08:00');
  assert.equal(F.inferTodoTime('上午九点开会', now).label, '明天 09:00');
  assert.equal(F.inferTodoTime('下午提交材料', now).kind, 'none');
  assert.equal(F.inferTodoTime('一点前提交', now).kind, 'none', '低小时数缺少上午/下午歧义时不应猜');
});

test('inferTodoTime: “第 10 点/十点建议/9 点注意事项”等普通文字不会被当作时刻', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00');
  for (const text of [
    '第10点注意事项整理',
    '共10点要求',
    '十点建议',
    '8点建议',
    '9点注意事项',
    '12点总结',
    '明天10点建议整理',
    '明天快一点提交',
    '每周五下午三点开会',
  ]) {
    const inferred = F.inferTodoTime(text, now);
    assert.notEqual(inferred.kind, 'exact', `${text} 被误判为 ${JSON.stringify(inferred)}`);
    assert.equal(inferred.dueAt ?? null, null);
  }
  // 有日期或明确时段语境仍可识别。
  assert.equal(F.inferTodoTime('明天10点提交', now).dueAt, '2027-01-01T10:00:00.000+08:00');
  assert.equal(F.inferTodoTime('明天下午三点开会', now).dueAt, '2027-01-01T15:00:00.000+08:00');
  assert.equal(F.inferTodoTime('15:30开会', now).dueAt, '2026-12-31T15:30:00.000+08:00');
});

test('inferTodoTime: 中文分数小时/小数小时/半分钟的相对持续时间计算正确且不早于现在', () => {
  const now = Date.parse('2026-12-31T13:36:20.500+08:00');
  const cases = [
    ['半小时后', '2026-12-31T14:06:20.500+08:00'],
    ['半小时之后', '2026-12-31T14:06:20.500+08:00'],
    ['半个小时后', '2026-12-31T14:06:20.500+08:00'],
    ['一个半小时后', '2026-12-31T15:06:20.500+08:00'],
    ['一个半小时之后', '2026-12-31T15:06:20.500+08:00'],
    ['两个半小时后', '2026-12-31T16:06:20.500+08:00'],
    ['1.5小时后', '2026-12-31T15:06:20.500+08:00'],
    ['0.5小时后', '2026-12-31T14:06:20.500+08:00'],
    ['一个小时后', '2026-12-31T14:36:20.500+08:00'],
    ['一小时三十分钟后', '2026-12-31T15:06:20.500+08:00'],
    ['1小时30分后', '2026-12-31T15:06:20.500+08:00'],
    ['1小时30分之后', '2026-12-31T15:06:20.500+08:00'],
    ['30分钟后', '2026-12-31T14:06:20.500+08:00'],
  ];
  for (const [text, expected] of cases) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'exact', text);
    assert.equal(inferred.dueAt, expected, text);
    assert.ok(Date.parse(inferred.dueAt) > now, `${text} 不应生成过去的 due_at`);
  }
  const halfMinute = F.inferTodoTime('半分钟后', now);
  assert.equal(halfMinute.dueAt, '2026-12-31T13:36:50.500+08:00');
  assert.equal(halfMinute.reminderLeadMinutes, 0);
  assert.equal(halfMinute.reminderAtLabel, halfMinute.label);
  assert.ok(Date.parse(halfMinute.dueAt) > now);
  // 跨分钟边界不能因为格式化丢秒而变成过去时间。
  const nearBoundary = Date.parse('2026-12-31T13:36:59.999+08:00');
  const boundaryDue = F.inferTodoTime('半分钟后', nearBoundary);
  assert.equal(boundaryDue.dueAt, '2026-12-31T13:37:29.999+08:00');
  assert.ok(Date.parse(boundaryDue.dueAt) > nearBoundary);
});

test('inferTodoTime: 相对时长与明确“提醒我”意图到点提醒，不再提前消耗时长', () => {
  const now = Date.parse('2026-12-31T13:36:20.500+08:00');
  const cases = [
    ['10分钟后提醒我', '2026-12-31T13:46:20.500+08:00'],
    ['半小时后提醒我', '2026-12-31T14:06:20.500+08:00'],
    ['1小时后提醒我', '2026-12-31T14:36:20.500+08:00'],
    ['两小时后提交', '2026-12-31T15:36:20.500+08:00'],
  ];
  for (const [text, expected] of cases) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'exact', text);
    assert.equal(inferred.dueAt, expected, text);
    assert.equal(inferred.reminderLeadMinutes, 0, `${text} 应到点提醒而不是把提醒排到过去`);
    assert.equal(inferred.reminderAtLabel, inferred.label, text);
    assert.ok(Date.parse(inferred.dueAt) > now, `${text} 的提醒不得早于或等于当前时间`);
  }
  const explicit = F.inferTodoTime('明天下午三点提醒我交周报', now);
  assert.equal(explicit.kind, 'exact');
  assert.equal(explicit.dueAt, '2027-01-01T15:00:00.000+08:00');
  assert.equal(explicit.reminderLeadMinutes, 0);
  assert.equal(explicit.reminderAtLabel, '明天 15:00');
  // 未表达“提醒我”的明确截止时间仍默认提前 15 分钟。
  assert.equal(F.inferTodoTime('明天下午三点前提交周报', now).reminderLeadMinutes, 15);
});

test('inferTodoTime: 下周星期五/下个星期五排到下一周，本周和每周规则不混淆', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00'); // 周四
  for (const text of ['下周星期五', '下个星期五', '下周五', '下个星期五']) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'date', text);
    assert.equal(inferred.dueDate, '2027-01-08', text);
  }
  assert.equal(F.inferTodoTime('下下个星期五', now).dueDate, '2027-01-15');
  assert.equal(F.inferTodoTime('本周五', now).dueDate, '2027-01-01');
  assert.equal(F.inferTodoTime('周五', now).dueDate, '2027-01-01');
  assert.equal(F.inferTodoTime('每周星期五下午三点开会', now).kind, 'none');
});

test('inferTodoTime: 每天/每日/每晚/每月/每个工作日/每隔…等重复规则不生成单次截止', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00');
  for (const text of [
    '每天上午9点吃药',
    '每日上午9点吃药',
    '每天晚上10点吃药',
    '每晚10点吃药',
    '每早8点跑步',
    '每月15号交房租',
    '每年12月31日复盘',
    '每个工作日上午9点开站会',
    '每个晚上9点复盘',
    '每隔一天浇花',
    '每隔两小时起来活动',
    '每30分钟喝水',
    '每半小时休息一下',
    '每两周整理一次文件',
  ]) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'none', `${text} 被误判为一次性截止：${JSON.stringify(inferred)}`);
    assert.equal(inferred.dueAt, undefined, text);
    assert.equal(inferred.dueDate, undefined, text);
    assert.equal(inferred.reminderMode, 'interval', text);
    assert.equal(inferred.reminderIntervalMinutes, 240, text);
  }
});

test('leadMinutesForDue: 短时截止缩小提前量，提醒不会早于当前时间', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00');
  assert.equal(F.leadMinutesForDue(now + 45 * 60000, now), 15);
  assert.equal(F.leadMinutesForDue(now + 5 * 60000, now), 5);
  assert.equal(F.leadMinutesForDue(now + 30 * 1000, now), 0);
  const shortDue = F.inferTodoTime('下午一点四十分前提交', now);
  assert.equal(shortDue.kind, 'exact');
  assert.equal(shortDue.reminderLeadMinutes, 4);
  assert.equal(shortDue.reminderAtLabel, '今天 13:36');
  assert.ok(Date.parse(shortDue.dueAt) - shortDue.reminderLeadMinutes * 60000 >= now);
});

test('inferTodoTime: 昨天/上周/去年等过去表达不推断成未来截止', () => {
  const now = Date.parse('2026-12-31T13:36:20.500+08:00');
  for (const text of [
    '昨天下午3点开会',
    '前天下午3点开会',
    '大前天交的表',
    '上周五下午三点开会',
    '上周五开会',
    '上星期五开会',
    '上个星期五开会',
    '上星期一下午开会',
    '上个礼拜交的周报',
    '去年12月31日交',
    '前年整理的照片',
  ]) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'none', `${text} 不应被识别为未来：${JSON.stringify(inferred)}`);
    assert.equal(inferred.dueAt, undefined);
    assert.equal(inferred.dueDate, undefined);
  }
  // 常见含“上/前/去”的普通词不能被误判为过去时间。
  assert.equal(F.inferTodoTime('马上星期五了，明天交报告', now).dueDate, '2027-01-01');
  assert.equal(F.inferTodoTime('提前天气预报提醒', now).kind, 'none');
  assert.equal(F.inferTodoTime('目前天气转冷记得添衣', now).kind, 'none');
});

test('inferTodoTime: 晚上/夜里 1–5 点落到次日凌晨，12 点和白天时段保持正确', () => {
  const now = Date.parse('2026-12-31T13:36:20.500+08:00');
  const cases = [
    ['晚上1点开会', '2027-01-01T01:00:00.000+08:00'],
    ['夜里1点开会', '2027-01-01T01:00:00.000+08:00'],
    ['夜里2点出发', '2027-01-01T02:00:00.000+08:00'],
    ['今晚夜里2点出发', '2027-01-01T02:00:00.000+08:00'],
    ['明天夜里1点开会', '2027-01-02T01:00:00.000+08:00'],
    ['明晚1点值班', '2027-01-02T01:00:00.000+08:00'],
    ['今晚十二点前提交', '2027-01-01T00:00:00.000+08:00'],
    ['晚上12点前提交', '2027-01-01T00:00:00.000+08:00'],
    ['晚上零点前提交', '2027-01-01T00:00:00.000+08:00'],
    ['晚上6点开会', '2026-12-31T18:00:00.000+08:00'],
    ['晚上11点开会', '2026-12-31T23:00:00.000+08:00'],
    ['明天晚上6点开会', '2027-01-01T18:00:00.000+08:00'],
    ['凌晨1点出发', '2027-01-01T01:00:00.000+08:00'],
  ];
  for (const [text, expected] of cases) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'exact', text);
    assert.equal(inferred.dueAt, expected, text);
    assert.ok(Date.parse(inferred.dueAt) > now, `${text} 应为未来时间`);
  }
});

test('inferTodoTime: 冒号时间同样遵循上午/下午/晚上/今晚/明晚时段与跨日语义', () => {
  const now = Date.parse('2026-12-31T13:36:20.500+08:00');
  const cases = [
    ['明天晚上8:30开会', '2027-01-01T20:30:00.000+08:00'],
    ['明晚12:30前提交', '2027-01-02T00:30:00.000+08:00'],
    ['明晚8:30开会', '2027-01-01T20:30:00.000+08:00'],
    ['下午3:30交报告', '2026-12-31T15:30:00.000+08:00'],
    ['今天晚上8:30开会', '2026-12-31T20:30:00.000+08:00'],
    ['今晚8:30开会', '2026-12-31T20:30:00.000+08:00'],
    ['上午9:30开会', '2027-01-01T09:30:00.000+08:00'],
    ['晚上12:30前提交', '2027-01-01T00:30:00.000+08:00'],
    ['凌晨1:30出发', '2027-01-01T01:30:00.000+08:00'],
    ['明天凌晨1:30出发', '2027-01-01T01:30:00.000+08:00'],
    ['明天中午1:30开会', '2027-01-01T13:30:00.000+08:00'],
    ['明天下午3:30开会', '2027-01-01T15:30:00.000+08:00'],
    ['15:30开会', '2026-12-31T15:30:00.000+08:00'],
    ['15:30:45开会', '2026-12-31T15:30:00.000+08:00'],
  ];
  for (const [text, expected] of cases) {
    const inferred = F.inferTodoTime(text, now);
    assert.equal(inferred.kind, 'exact', text);
    assert.equal(inferred.dueAt, expected, text);
    assert.ok(Date.parse(inferred.dueAt) > now, `${text} 应为未来时间`);
  }
  // 冒号左侧紧邻数字时不当作时刻（避免从编号/长数字中截取）。
  assert.equal(F.inferTodoTime('编号123:45的附件', now).kind, 'none');
});

test('describeTodoSchedule: 分别说明截止、提醒与无期限间隔，避免假截止', () => {
  const now = Date.parse('2026-12-31T13:36:00+08:00');
  const due = F.describeTodoSchedule(
    {
      reminder_mode: 'due',
      due_at: '2026-12-31T17:00:00.000+08:00',
      reminder_at: '2026-12-31T16:30:00.000+08:00',
      reminder_lead_minutes: 30,
    },
    now,
  );
  assert.equal(due.labels.some((x) => x.text.includes('17:00 截止')), true);
  assert.equal(due.labels.some((x) => x.text.includes('提前 30 分钟') && x.text.includes('16:30')), true);
  assert.equal(due.nextText, '下次提醒 今天 16:30');

  const interval = F.describeTodoSchedule(
    {
      reminder_mode: 'interval',
      reminder_interval_minutes: 240,
      reminder_at: '2026-12-31T15:00:00.000+08:00',
      due_date: null,
      due_at: null,
    },
    now,
  );
  assert.deepEqual(interval.labels, [
    { tone: 'interval', text: '每 4 小时' },
    { tone: 'muted', text: '无期限' },
  ]);
  assert.equal(interval.nextText, '下次提醒 今天 15:00');
  assert.equal(interval.labels.some((x) => x.text.includes('截止')), false);
});

test('weatherView: 正常天气包含高低温、降水与 AQI', () => {
  const view = F.weatherView(loadFixtureData('briefing-latest.ready.json').briefing.weather);
  assert.equal(view.available, true);
  assert.equal(view.city, '成都');
  assert.equal(view.tempText, '7°');
  assert.equal(view.highText, '最高 11°');
  assert.equal(view.lowText, '最低 4°');
  assert.equal(view.precipText, '降水 20%');
  assert.equal(view.aqiText, '62');
  assert.equal(view.aqiLabel, '良');
  assert.equal(view.aqiAvailable, true);
  assert.equal(view.updatedText, '08:00');
});

test('weatherView: weather=null 显示天气暂不可用', () => {
  const view = F.weatherView(loadFixtureData('briefing-latest.evening.json').briefing.weather);
  assert.equal(view.available, false);
  assert.equal(view.unavailableText, '天气暂不可用');
});

test('weatherView: AQI 不可用时显示“暂无”，绝不显示 0', () => {
  const staleWeather = loadFixtureData('briefing-latest.stale.json').briefing.weather;
  assert.equal(staleWeather.aqi, null);
  assert.equal(staleWeather.aqi_status, 'unavailable');
  const view = F.weatherView(staleWeather);
  assert.equal(view.available, true);
  assert.equal(view.aqiText, '暂无');
  assert.equal(view.aqiAvailable, false);
  assert.equal(view.aqiLabel, '');
  assert.notEqual(view.aqiText, '0');

  // 即使后端异常地把 aqi 写成 0，只要状态是 unavailable 也不能显示为 0
  const inconsistent = F.weatherView({ ...staleWeather, aqi: 0 });
  assert.equal(inconsistent.aqiText, '暂无');
  assert.equal(inconsistent.aqiAvailable, false);

  // 状态为 ok 且值为数字 0 是合法读数，应如实显示 0
  const zeroOk = F.weatherView({ ...staleWeather, aqi: 0, aqi_status: 'ok', aqi_updated_at: '2026-12-29T08:00:00+08:00' });
  assert.equal(zeroOk.aqiText, '0');
  assert.equal(zeroOk.aqiAvailable, true);
});

test('weatherView: 小数温度做适度取整且不产生 NaN', () => {
  const base = loadFixtureData('briefing-latest.ready.json').briefing.weather;
  const view = F.weatherView({ ...base, temp: 12.34, high: 14.06, low: -1.5, precip: 0 });
  assert.equal(view.tempText, '12.3°');
  assert.equal(view.highText, '最高 14.1°');
  assert.equal(view.lowText, '最低 -1.5°');
  assert.equal(view.precipText, '降水 0%');
  assert.equal(F.weatherView({ ...base, temp: 'warm' }).tempText, '—°');
});

test('sourceView: ok / empty / error 三态可区分', () => {
  const sources = loadFixtureData('briefing-latest.ready.json').briefing.sources;
  const ok = F.sourceView(sources[0]);
  assert.equal(ok.tone, 'ok');
  assert.equal(ok.text, '正常 · 5 条');
  assert.equal(F.sourceView(sources[2]).tone, 'empty');
  assert.equal(F.sourceView(sources[2]).text, '无内容');
  const error = F.sourceView(sources[3]);
  assert.equal(error.tone, 'error');
  assert.equal(error.text, '异常：timeout');
  assert.match(error.title, /TechCrunch AI/);
  // 三种状态的符号与颜色 tone 均不同
  assert.equal(new Set([ok.symbol, F.sourceView(sources[2]).symbol, error.symbol]).size, 3);
  assert.equal(new Set([ok.tone, F.sourceView(sources[2]).tone, error.tone]).size, 3);
});

test('briefingMode: 覆盖契约中全部 latest fixture 的展示状态', () => {
  const cases = {
    'briefing-latest.ready.json': 'ready',
    'briefing-latest.manual.json': 'ready',
    'briefing-latest.evening.json': 'ready',
    'briefing-latest.running.json': 'refreshing',
    'briefing-latest.stale.json': 'stale',
    'briefing-latest.empty.json': 'empty',
    'briefing-latest.failed-no-snapshot.json': 'first-failed',
    'briefing-latest.running-no-snapshot.json': 'generating',
  };
  for (const [file, expected] of Object.entries(cases)) {
    const data = loadFixtureData(file);
    const mode = F.briefingMode(data);
    assert.equal(mode.mode, expected, `${file} → ${expected}`);
  }

  // 所有 latest fixture 均被覆盖，新增 fixture 时提醒补测试
  const latestFixtures = readdirSync(FIXTURES_DIR).filter(
    (name) => name.startsWith('briefing-latest.') && name.endsWith('.json'),
  );
  assert.deepEqual([...latestFixtures].sort(), Object.keys(cases).sort());

  const stale = F.briefingMode(loadFixtureData('briefing-latest.stale.json'));
  assert.equal(stale.mode, 'stale');
  assert.equal(stale.active, false);

  const running = F.briefingMode(loadFixtureData('briefing-latest.running.json'));
  assert.equal(running.active, true);
  assert.equal(running.attemptStatus, 'running');

  const failed = F.briefingMode(loadFixtureData('briefing-latest.failed-no-snapshot.json'));
  assert.match(failed.error, /LLM/);

  // 无快照 + queued 也属于生成中
  assert.equal(
    F.briefingMode({ briefing: null, is_stale: false, last_attempt: { status: 'queued', finished_at: null, error: null } }).mode,
    'generating',
  );
  // 手动 fixture 的 slot 为 null
  assert.equal(F.slotLabel(loadFixtureData('briefing-latest.manual.json').briefing.slot), '手动刷新');
});

test('generationStatusText 与 countUnfinished', () => {
  assert.equal(F.generationStatusText('queued'), '排队中…');
  assert.equal(F.generationStatusText('running'), '正在生成…');
  assert.equal(F.countUnfinished([{ done: false }, { done: true }, { done: false }]), 2);
  assert.equal(F.countUnfinished([]), 0);
  assert.equal(F.countUnfinished(null), 0);
});

test('eveningTodoReminder: 晚报按未完成数量拼接本地提醒，非晚报/未加载/失败均隐藏', () => {
  const todos = loadFixtureData('todos.list.json'); // 契约 fixture：1 项未完成 + 1 项已完成
  assert.equal(F.countUnfinished(todos), 1);

  const evening = F.eveningTodoReminder({ slot: 'evening', todos, todosLoaded: true, todosError: null });
  assert.deepEqual(evening, { visible: true, text: '今日还有 1 项未完成', tone: 'pending', count: 1 });

  const twoPending = [{ done: false }, { done: false }, { done: true }];
  assert.equal(
    F.eveningTodoReminder({ slot: 'evening', todos: twoPending, todosLoaded: true, todosError: null }).text,
    '今日还有 2 项未完成',
  );

  for (const list of [[], [{ done: true }, { done: true }]]) {
    const done = F.eveningTodoReminder({ slot: 'evening', todos: list, todosLoaded: true, todosError: null });
    assert.deepEqual(done, { visible: true, text: '今日待办已全部完成', tone: 'done', count: 0 });
  }

  // 非晚报一律隐藏（即使有待办）
  for (const slot of ['morning', null, undefined, 'other']) {
    const result = F.eveningTodoReminder({ slot, todos, todosLoaded: true, todosError: null });
    assert.equal(result.visible, false);
    assert.equal(result.text, '');
  }

  // 待办尚未加载完成或加载失败：隐藏，不能误报“0 项未完成/已全部完成”
  for (const input of [
    { slot: 'evening', todos: [], todosLoaded: false, todosError: null },
    { slot: 'evening', todos, todosLoaded: false, todosError: null },
    { slot: 'evening', todos: [], todosLoaded: true, todosError: { code: 'BACKEND_UNAVAILABLE', message: 'x' } },
    { slot: 'evening', todos: [{ done: true }], todosLoaded: true, todosError: { code: 'X', message: 'y' } },
    { slot: 'evening', todos: [], todosLoaded: true, todosError: { code: 'X', message: 'y' } },
  ]) {
    const result = F.eveningTodoReminder(input);
    assert.equal(result.visible, false, JSON.stringify(input));
    assert.equal(result.text, '');
  }

  // 非法输入安全兜底
  assert.equal(F.eveningTodoReminder().visible, false);
  assert.equal(F.eveningTodoReminder({ slot: 'evening', todosLoaded: true }).text, '今日待办已全部完成');

  // 与晚报 fixture 的 slot 联动
  const eveningFixture = loadFixtureData('briefing-latest.evening.json');
  assert.equal(
    F.eveningTodoReminder({
      slot: eveningFixture.briefing.slot,
      todos,
      todosLoaded: true,
      todosError: null,
    }).text,
    '今日还有 1 项未完成',
  );
});

test('voiceResultNotice: 正常/追加/截断/满 500 字/低置信度提示准确', () => {
  assert.equal(F.voiceResultNotice({ appended: false, addedChars: 6, truncated: false, full: false, confidence: 0.9 }), '已填入语音内容，请确认后添加');
  assert.equal(F.voiceResultNotice({ appended: true, addedChars: 4, truncated: false, full: false, confidence: 0.9 }), '已追加语音内容，请确认后添加');
  assert.equal(F.voiceResultNotice({ appended: false, addedChars: 5, truncated: true, full: false, confidence: 0.9 }), '仅追加前 5 字，请确认后添加');
  assert.equal(F.voiceResultNotice({ appended: true, addedChars: 5, truncated: true, full: false, confidence: 0.2 }), '识别置信度较低，仅追加前 5 字，请核对后添加');
  assert.equal(F.voiceResultNotice({ appended: false, addedChars: 0, truncated: false, full: true, confidence: 0.02 }), '输入框已达 500 字上限，语音内容未追加');
  assert.equal(F.voiceResultNotice({ appended: false, addedChars: 8, truncated: false, full: false, confidence: 0.01 }), '识别置信度较低，语音内容已填入，请核对后添加');
  assert.equal(F.voiceResultNotice({ appended: true, addedChars: 4, truncated: false, full: false, confidence: 0.017 }), '识别置信度较低，语音内容已追加，请核对后添加');
  // 0.25 及以上视为正常；缺失/非法 confidence 不误报低置信度
  assert.equal(F.voiceResultNotice({ appended: false, addedChars: 2, truncated: false, full: false, confidence: 0.25 }), '已填入语音内容，请确认后添加');
  assert.equal(F.voiceResultNotice({ appended: false }), '已填入语音内容，请确认后添加');
  assert.equal(F.voiceResultNotice(), '已填入语音内容，请确认后添加');
});

test('mergeVoiceTranscript: 尾随空白/纯空白/容量/emoji/部分截断边界', () => {
  // 尾随空白只保留一个分隔空格，不会黏连
  assert.deepEqual(F.mergeVoiceTranscript({ current: 'buy milk ', text: 'tomorrow', maxLength: 500 }), {
    value: 'buy milk tomorrow',
    appended: true,
    addedChars: 8,
    truncated: false,
    full: false,
  });
  assert.equal(
    F.mergeVoiceTranscript({ current: '写周报   ', text: '明天交', maxLength: 500 }).value,
    '写周报 明天交',
  );
  // 纯空白输入视为空，不占容量也不产生前导空格
  assert.deepEqual(F.mergeVoiceTranscript({ current: '   ', text: '写周报', maxLength: 500 }), {
    value: '写周报',
    appended: false,
    addedChars: 3,
    truncated: false,
    full: false,
  });
  // 498 字 + 2 个尾随空格：规范化后长度 498，还能追加 " " + 1 字（共 500）
  const base498 = 'a'.repeat(498);
  const merged498 = F.mergeVoiceTranscript({ current: `${base498}  `, text: 'bcdef', maxLength: 500 });
  assert.equal(merged498.value.length, 500);
  assert.equal(merged498.value, `${base498} b`);
  assert.equal(merged498.appended, true);
  assert.equal(merged498.addedChars, 1);
  assert.equal(merged498.truncated, true);
  assert.equal(merged498.full, false);
  // 满 500 字：不改内容，返回 full
  const full500 = '测'.repeat(500);
  assert.deepEqual(F.mergeVoiceTranscript({ current: full500, text: '追加', maxLength: 500 }), {
    value: full500,
    appended: true,
    addedChars: 0,
    truncated: false,
    full: true,
  });
  // 499 字 + 需要分隔符：没有空间放“分隔空格+至少 1 字”，按满处理
  const base499 = 'b'.repeat(499);
  const merged499 = F.mergeVoiceTranscript({ current: base499, text: 'x', maxLength: 500 });
  assert.equal(merged499.full, true);
  assert.equal(merged499.value, base499);
  // 空输入精确截断到 500，emoji 不拆代理对
  const emojiText = 'a'.repeat(499) + '😀' + 'b';
  const mergedEmoji = F.mergeVoiceTranscript({ current: '', text: emojiText, maxLength: 500 });
  assert.equal(mergedEmoji.addedChars, 500);
  assert.equal(mergedEmoji.truncated, true);
  assert.equal(Array.from(mergedEmoji.value).length, 500);
  assert.equal(mergedEmoji.value.endsWith('😀'), true);
  // 空文本不改变已有内容，仅规范化尾随空白
  assert.deepEqual(F.mergeVoiceTranscript({ current: '已有   ', text: '   ', maxLength: 500 }), {
    value: '已有',
    appended: false,
    addedChars: 0,
    truncated: false,
    full: false,
  });
});

// ---------------------------------------------------------------------------
// 设置页纯函数
// ---------------------------------------------------------------------------

test('normalizeBaseUrlInput: 去首尾空白与末尾多余斜杠，非字符串返回空串', () => {
  assert.equal(F.normalizeBaseUrlInput('  https://api.deepseek.com///  '), 'https://api.deepseek.com');
  assert.equal(F.normalizeBaseUrlInput('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
  assert.equal(F.normalizeBaseUrlInput('http://localhost:11434/v1'), 'http://localhost:11434/v1');
  assert.equal(F.normalizeBaseUrlInput(''), '');
  assert.equal(F.normalizeBaseUrlInput(null), '');
  assert.equal(F.normalizeBaseUrlInput(undefined), '');
  assert.equal(F.normalizeBaseUrlInput(123), '');
});

test('validateBaseUrlInput: HTTPS 与回环 HTTP 表驱动通过，规范化并生成请求端点', () => {
  const allowed = [
    ['https://api.deepseek.com', 'https://api.deepseek.com'],
    ['  https://api.deepseek.com///  ', 'https://api.deepseek.com'],
    ['https://api.openai.com/v1/', 'https://api.openai.com/v1'],
    ['HTTPS://API.DEEPSEEK.COM/v1/', 'HTTPS://API.DEEPSEEK.COM/v1'],
    ['https://api.deepseek.com:443/v1', 'https://api.deepseek.com:443/v1'],
    ['https://[::1]:8443/v1', 'https://[::1]:8443/v1'],
    ['http://localhost:11434/v1', 'http://localhost:11434/v1'],
    ['HTTP://LOCALHOST:11434/v1/', 'HTTP://LOCALHOST:11434/v1'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://127.1.2.3:9000', 'http://127.1.2.3:9000'],
    ['http://127.255.255.254', 'http://127.255.255.254'],
    ['http://[::1]:8000', 'http://[::1]:8000'],
    ['http://[0:0:0:0:0:0:0:1]:8000', 'http://[0:0:0:0:0:0:0:1]:8000'],
    ['http://[::ffff:127.0.0.1]:8000', 'http://[::ffff:127.0.0.1]:8000'],
    ['http://[0:0:0:0:0:ffff:127.0.0.1]:8000', 'http://[0:0:0:0:0:ffff:127.0.0.1]:8000'],
  ];
  for (const [input, expected] of allowed) {
    const res = F.validateBaseUrlInput(input);
    assert.equal(res.ok, true, `${input} 应通过：${JSON.stringify(res)}`);
    assert.equal(res.value, expected);
    assert.equal(res.endpoint, `${expected}/chat/completions`);
    assert.equal(F.buildEndpointPreview(input), `${expected}/chat/completions`);
  }
});

test('validateBaseUrlInput: 非回环 HTTP 被拒绝并提示必须使用 HTTPS（仅回环允许 HTTP）', () => {
  const httpsMessage = 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）';
  const remoteHttp = [
    'http://api.deepseek.com',
    'http://api.openai.com/v1',
    'http://example.com:8080',
    'http://127.0.0.1.evil.com',
    'http://localhost.evil.com',
    'http://0.0.0.0',
    'http://[2001:db8::1]',
    'http://[::ffff:8.8.8.8]',
    'http://[::ffff:7f00:1]',
    'http://[::2]',
    'http://127.1',
    'http://2130706433',
  ];
  for (const input of remoteHttp) {
    const res = F.validateBaseUrlInput(input);
    assert.deepEqual(res, { ok: false, message: httpsMessage }, input);
    assert.equal(F.buildEndpointPreview(input), '');
  }
  assert.equal(F.isLoopbackHost('localhost'), true);
  assert.equal(F.isLoopbackHost('LOCALHOST'), true);
  assert.equal(F.isLoopbackHost('[::1]'), true);
  assert.equal(F.isLoopbackHost('[::ffff:127.0.0.1]'), true);
  assert.equal(F.isLoopbackHost('127.9.8.7'), true);
  assert.equal(F.isLoopbackHost('128.0.0.1'), false);
  assert.equal(F.isLoopbackHost('localhost.localdomain'), false);
  assert.equal(F.isLoopbackHost('127.0.0.1.evil.com'), false);
  assert.equal(F.isLoopbackHost(null), false);
});

test('validateBaseUrlInput: 非法协议/凭据/查询片段/空白/控制字符/超长被拒绝', () => {
  const invalidMessage = '请输入合法的 Base URL';
  const invalid = [
    '',
    '   ',
    null,
    undefined,
    123,
    {},
    'api.deepseek.com',
    '//api.deepseek.com',
    'ftp://api.deepseek.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://',
    'https:///v1',
    'https://user:pass@api.deepseek.com',
    'https://user@api.deepseek.com',
    'http://user:pass@127.0.0.1',
    'https://api.deepseek.com?x=1',
    'https://api.deepseek.com/v1#frag',
    'https://api.deepseek.com/a b',
    'https://api.deepseek.com/\u0000',
    'https://api.deepseek.com/\tv1',
    'https://api.deepseek.com/\nv1',
    'https://exa mple.com',
    'https:\\api.deepseek.com',
    'https://api.deepseek.com:abc',
    'https://api.deepseek.com:0',
    'https://api.deepseek.com:70000',
    'http://127.0.0.256',
    'https://[::1%25eth0]:8000',
    'https://api.deepseek.com/%ZZ',
    `https://api.deepseek.com/${'a'.repeat(520)}`,
  ];
  for (const input of invalid) {
    const res = F.validateBaseUrlInput(input);
    assert.deepEqual(res, { ok: false, message: invalidMessage }, JSON.stringify(input));
    assert.equal(F.buildEndpointPreview(input), '');
  }
});

test('validateModelInput: 去空白、必填、长度上限与不支持的字符', () => {
  const okCases = [
    ['deepseek-chat', 'deepseek-chat'],
    ['  openai/gpt-4o-mini  ', 'openai/gpt-4o-mini'],
    ['qwen-max', 'qwen-max'],
    ['google/gemini-2.0-flash-exp:free', 'google/gemini-2.0-flash-exp:free'],
    ['@cf/meta/llama-3-8b-instruct', '@cf/meta/llama-3-8b-instruct'],
    // 不做过度严格的白名单：非空白可见字符（含 ; 与中文）与主进程一致放行
    ['model;v1-beta', 'model;v1-beta'],
    ['模型-v1', '模型-v1'],
    ['a'.repeat(128), 'a'.repeat(128)],
  ];
  for (const [input, expected] of okCases) {
    assert.deepEqual(F.validateModelInput(input), { ok: true, value: expected });
  }
  const badCases = [
    ['', '请输入模型名'],
    ['   ', '请输入模型名'],
    [null, '请输入模型名'],
    [undefined, '请输入模型名'],
    ['bad model', '模型名包含不支持的字符'],
    ['bad\tmodel', '模型名包含不支持的字符'],
    ['bad\nmodel', '模型名包含不支持的字符'],
    ['bad\u0000model', '模型名包含不支持的字符'],
    ['bad\u007fmodel', '模型名包含不支持的字符'],
    ['a'.repeat(129), '模型名不能超过 128 个字符'],
  ];
  for (const [input, message] of badCases) {
    assert.deepEqual(F.validateModelInput(input), { ok: false, message }, JSON.stringify(input));
  }
});

test('validateTimeoutInput: 空值默认 20000，仅接受 1000–120000 的整数', () => {
  const defaultValue = { ok: true, value: 20000, defaulted: true };
  assert.deepEqual(F.validateTimeoutInput(''), defaultValue);
  assert.deepEqual(F.validateTimeoutInput('   '), defaultValue);
  assert.deepEqual(F.validateTimeoutInput(null), defaultValue);
  assert.deepEqual(F.validateTimeoutInput(undefined), defaultValue);
  assert.deepEqual(F.validateTimeoutInput('1000'), { ok: true, value: 1000, defaulted: false });
  assert.deepEqual(F.validateTimeoutInput(' 120000 '), { ok: true, value: 120000, defaulted: false });
  assert.deepEqual(F.validateTimeoutInput(20000), { ok: true, value: 20000, defaulted: false });
  const invalidMessage = '请求超时需为 1000–120000 之间的整数（毫秒）';
  for (const input of [
    '999',
    '120001',
    '0',
    '-1',
    '12.5',
    '1e4',
    '0x10',
    'abc',
    '1000ms',
    '1000 2000',
    1000.5,
    -1000,
    true,
    {},
    NaN,
    Infinity,
  ]) {
    assert.deepEqual(F.validateTimeoutInput(input), { ok: false, message: invalidMessage }, String(input));
  }
});

test('validateApiKeyInput: 非空白且无内部空白/控制字符，错误文案不回显输入', () => {
  assert.deepEqual(F.validateApiKeyInput('  sk-test_123.abc-XYZ  '), {
    ok: true,
    value: 'sk-test_123.abc-XYZ',
  });
  assert.deepEqual(F.validateApiKeyInput('plain-token'), { ok: true, value: 'plain-token' });
  // 不强制 ASCII 或 sk- 前缀（与主进程一致：仅拒绝空白/控制字符与超长）
  assert.deepEqual(F.validateApiKeyInput('ak-密钥'), { ok: true, value: 'ak-密钥' });
  for (const empty of ['', '   ', null, undefined, 123]) {
    assert.deepEqual(F.validateApiKeyInput(empty), { ok: false, message: '请输入 API Key' });
  }
  for (const bad of [
    'sk-abc def',
    'sk-\nabc',
    'sk-\tabc',
    'secret-key-with-\u0000-null',
    'sk-\u007fabc',
    'k'.repeat(513),
  ]) {
    const res = F.validateApiKeyInput(bad);
    assert.deepEqual(res, { ok: false, message: 'API Key 格式无效' });
    assert.equal(res.message.includes(bad), false);
    assert.equal(res.message.includes('abc'), false);
  }
});

test('formatBytes 与 formatClickStats: 可读大小/条数/最近时间，0 条显示暂无点击记录', () => {
  assert.equal(F.formatBytes(0), '0 B');
  assert.equal(F.formatBytes(1), '1 B');
  assert.equal(F.formatBytes(1023), '1023 B');
  assert.equal(F.formatBytes(1024), '1 KB');
  assert.equal(F.formatBytes(1536), '1.5 KB');
  assert.equal(F.formatBytes(1024 * 1024), '1 MB');
  assert.equal(F.formatBytes(1024 * 1024 * 1.25), '1.3 MB');
  assert.equal(F.formatBytes(-1), '—');
  assert.equal(F.formatBytes('12'), '—');
  assert.equal(F.formatBytes(NaN), '—');

  const empty = F.formatClickStats({ count: 0, bytes: 0, lastAt: null, exists: false });
  assert.equal(empty.count, 0);
  assert.equal(empty.empty, true);
  assert.equal(empty.text, '暂无点击记录');
  assert.equal(empty.fullText, '暂无点击记录');
  assert.equal(empty.detail, '');
  assert.equal(F.formatClickStats(null).text, '暂无点击记录');
  assert.equal(F.formatClickStats({ count: -3 }).empty, true);

  const some = F.formatClickStats({
    count: 3,
    bytes: 1536,
    lastAt: '2026-12-30T10:00:00.000Z',
    exists: true,
  });
  assert.equal(some.count, 3);
  assert.equal(some.empty, false);
  assert.equal(some.text, '已记录 3 条点击记录');
  assert.equal(some.bytesText, '1.5 KB');
  // UTC 时间转换为北京时间（Asia/Shanghai +08:00）展示
  assert.equal(some.lastText, '最近 2026-12-30 18:00');
  assert.equal(some.detail, '1.5 KB · 最近 2026-12-30 18:00');
  assert.equal(some.fullText, '已记录 3 条点击记录 · 1.5 KB · 最近 2026-12-30 18:00');

  const shanghai = F.formatClickStats({ count: 1, bytes: 512, lastAt: '2026-12-30T18:00:00+08:00' });
  assert.equal(shanghai.fullText, '已记录 1 条点击记录 · 512 B · 最近 2026-12-30 18:00');
  const noLast = F.formatClickStats({ count: 2, bytes: 100, lastAt: null });
  assert.equal(noLast.fullText, '已记录 2 条点击记录 · 100 B');
});

test('formatAiKeyStatus: 未配置/已保存/环境变量/无法解密/待清除/加密不可用状态文案', () => {
  const none = F.formatAiKeyStatus({
    source: 'none',
    keyState: 'none',
    hasSavedKey: false,
    encryptionAvailable: true,
    envKeyName: '',
    pendingClear: false,
  });
  assert.equal(none.text, '未配置');
  assert.equal(none.tone, 'muted');
  assert.equal(none.canClear, false);
  assert.equal(none.hasUsableKey, false);
  assert.equal(none.placeholder, '未配置');
  assert.equal(none.showEncryptionWarning, false);

  const saved = F.formatAiKeyStatus({
    source: 'settings',
    keyState: 'saved',
    hasSavedKey: true,
    encryptionAvailable: true,
    envKeyName: '',
    pendingClear: false,
  });
  assert.equal(saved.text, '已保存（加密）');
  assert.equal(saved.tone, 'saved');
  assert.equal(saved.canClear, true);
  assert.equal(saved.hasUsableKey, true);
  assert.equal(saved.placeholder, '已保存（加密），输入新值可替换');

  const env = F.formatAiKeyStatus({
    source: 'env:BRIEFING_LLM_API_KEY',
    keyState: 'none',
    hasSavedKey: false,
    encryptionAvailable: true,
    envKeyName: '',
  });
  assert.equal(env.text, '由环境变量 BRIEFING_LLM_API_KEY 提供');
  assert.equal(env.tone, 'env');
  assert.equal(env.envProvided, true);
  assert.equal(env.envKeyName, 'BRIEFING_LLM_API_KEY');
  assert.equal(env.hasUsableKey, true);
  assert.equal(env.canClear, false);
  assert.match(env.placeholder, /BRIEFING_LLM_API_KEY/);
  assert.match(env.detail, /清除应用内 Key 不影响它/);

  const envDeepSeek = F.formatAiKeyStatus({
    source: 'env:DEEPSEEK_API_KEY',
    keyState: 'none',
    hasSavedKey: false,
    encryptionAvailable: true,
  });
  assert.equal(envDeepSeek.text, '由环境变量 DEEPSEEK_API_KEY 提供');
  assert.equal(envDeepSeek.envKeyName, 'DEEPSEEK_API_KEY');

  const envAndSaved = F.formatAiKeyStatus({
    source: 'env:BRIEFING_LLM_API_KEY',
    keyState: 'saved',
    hasSavedKey: true,
    encryptionAvailable: true,
    envKeyName: 'BRIEFING_LLM_API_KEY',
  });
  assert.equal(envAndSaved.text, '由环境变量 BRIEFING_LLM_API_KEY 提供');
  assert.equal(envAndSaved.canClear, true);
  assert.match(envAndSaved.detail, /环境变量优先；清除应用内 Key 不影响它/);

  const undecryptable = F.formatAiKeyStatus({
    source: 'none',
    keyState: 'undecryptable',
    hasSavedKey: true,
    encryptionAvailable: true,
  });
  assert.equal(undecryptable.text, '已保存的 Key 无法解密，请重新输入');
  assert.equal(undecryptable.tone, 'error');
  assert.equal(undecryptable.canClear, true);
  assert.equal(undecryptable.hasUsableKey, false);

  const undecryptableWithEnv = F.formatAiKeyStatus({
    source: 'env:BRIEFING_LLM_API_KEY',
    keyState: 'undecryptable',
    hasSavedKey: true,
    encryptionAvailable: true,
  });
  assert.equal(undecryptableWithEnv.text, '由环境变量 BRIEFING_LLM_API_KEY 提供');
  assert.match(undecryptableWithEnv.detail, /无法解密/);
  assert.equal(undecryptableWithEnv.hasUsableKey, true);

  const pendingClear = F.formatAiKeyStatus({
    source: 'settings',
    keyState: 'saved',
    hasSavedKey: true,
    encryptionAvailable: true,
    pendingClear: true,
  });
  assert.equal(pendingClear.text, '已标记清除，保存后生效');
  assert.equal(pendingClear.tone, 'warn');
  assert.equal(pendingClear.canClear, false);
  assert.match(pendingClear.placeholder, /已标记清除/);

  const pendingClearEnv = F.formatAiKeyStatus({
    source: 'env:BRIEFING_LLM_API_KEY',
    keyState: 'saved',
    hasSavedKey: true,
    encryptionAvailable: true,
    pendingClear: true,
  });
  assert.equal(pendingClearEnv.text, '已标记清除，保存后生效');
  assert.match(pendingClearEnv.detail, /仍提供 Key/);

  const unavailable = F.formatAiKeyStatus({
    source: 'none',
    keyState: 'unavailable',
    hasSavedKey: false,
    encryptionAvailable: false,
  });
  assert.equal(unavailable.text, '系统无法安全加密保存 Key，请配置环境变量或稍后重试');
  assert.equal(unavailable.tone, 'warn');
  assert.equal(unavailable.showEncryptionWarning, true);
  assert.equal(unavailable.hasUsableKey, false);
  assert.equal(unavailable.canClear, false);
  assert.match(unavailable.placeholder, /无法加密保存/);

  // 非法输入安全兜底
  const fallback = F.formatAiKeyStatus(null);
  assert.equal(fallback.text, '未配置');
  assert.equal(fallback.tone, 'muted');
});

test('formatEnvOverrideNotice: 仅被环境变量覆盖的字段返回固定提示', () => {
  const overrides = { enabled: true, baseUrl: true, model: false, timeoutMs: true };
  assert.equal(
    F.formatEnvOverrideNotice(overrides, 'enabled'),
    '由环境变量 BRIEFING_LLM_ENABLED 覆盖，移除前不生效',
  );
  assert.equal(
    F.formatEnvOverrideNotice(overrides, 'baseUrl'),
    '由环境变量 BRIEFING_LLM_BASE_URL 覆盖，移除前不生效',
  );
  assert.equal(F.formatEnvOverrideNotice(overrides, 'model'), '');
  assert.equal(
    F.formatEnvOverrideNotice(overrides, 'timeoutMs'),
    '由环境变量 BRIEFING_LLM_TIMEOUT_MS 覆盖，移除前不生效',
  );
  assert.equal(F.formatEnvOverrideNotice(overrides, 'unknown'), '');
  assert.equal(F.formatEnvOverrideNotice(null, 'baseUrl'), '');
  assert.equal(F.formatEnvOverrideNotice({ apiKey: true }, 'baseUrl'), '');
});

test('formatOfflineNoticeText: 按默认/环境变量/外部后端/待重启状态区分离线提示', () => {
  const defaultText = '离线模式：AI 摘要仅在在线采集时生效。';
  assert.equal(F.formatOfflineNoticeText({}), defaultText);
  assert.equal(F.formatOfflineNoticeText(null), defaultText);
  assert.equal(F.formatOfflineNoticeText(undefined), defaultText);
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: false,
      offlineSetting: { envOverride: false, pendingRestart: false, target: true },
    }),
    defaultText,
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: false,
      offlineSetting: { envOverride: true, pendingRestart: false, target: true },
    }),
    '由 BRIEFING_OFFLINE 强制离线；调整环境变量并重启应用后生效。',
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: true,
      offlineSetting: { envOverride: false, pendingRestart: false, target: true },
    }),
    '',
    '外部后端不推断实际运行模式，离线提示应隐藏',
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: true,
      offlineSetting: { envOverride: true, pendingRestart: false, target: true },
    }),
    '',
    '外部后端即使环境变量覆盖也不应声称当前离线/生效值',
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: false,
      offlineSetting: { envOverride: true, pendingRestart: false, target: true, backendStopped: true },
    }),
    '本地服务未运行：AI 摘要仅在线采集时调用；请重新保存设置重试重启本地服务。',
    '后端停止时离线提示不得再说当前离线模式',
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: false,
      offlineSetting: { envOverride: false, pendingRestart: false, target: true, backendStopped: true },
    }),
    '本地服务未运行：AI 摘要仅在线采集时调用；请重新保存设置重试重启本地服务。',
  );
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      externalBackend: false,
      offlineSetting: { envOverride: false, pendingRestart: true, target: false },
    }),
    '已保存为在线模式，待重启本地服务生效。',
  );
  // pendingRestart 但目标为离线时（实际在线，离线提示本不显示）回退默认文案
  assert.equal(
    F.formatOfflineNoticeText({
      offline: false,
      externalBackend: false,
      offlineSetting: { envOverride: false, pendingRestart: true, target: true },
    }),
    defaultText,
  );
});

test('formatOfflineNoticeText: 外部后端与后端停止/未知生效状态不误报', () => {
  const externalCases = [
    { offline: true, externalBackend: true },
    { offline: false, externalBackend: true },
    { offline: true, externalBackend: true, offlineSetting: { envOverride: true, pendingRestart: true, target: false } },
    { offline: true, externalBackend: true, offlineSetting: { backendStopped: true, pendingRestart: true } },
  ];
  for (const ai of externalCases) {
    assert.equal(F.formatOfflineNoticeText(ai), '', JSON.stringify(ai));
  }
  // 仅 offlineSetting 标记 externalBackend 也按外部后端隐藏
  assert.equal(
    F.formatOfflineNoticeText({
      offline: true,
      offlineSetting: { externalBackend: true, effectiveKnown: false, source: 'settings' },
    }),
    '',
  );
  const stoppedText = F.formatOfflineNoticeText({
    offline: true,
    offlineSetting: { backendStopped: true, pendingRestart: true, target: true },
  });
  assert.equal(stoppedText, '本地服务未运行：AI 摘要仅在线采集时调用；请重新保存设置重试重启本地服务。');
  assert.equal(stoppedText.includes('当前离线模式'), false);
  assert.equal(stoppedText.includes('当前实际仍为离线模式'), false);
});
