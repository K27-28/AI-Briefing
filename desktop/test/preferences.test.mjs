import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  TOPIC_CATALOG,
  TOPIC_IDS,
  DEFAULT_TOPICS,
  PreferencesStore,
  normalizeTopics,
} = require('../lib/preferences.js');

function tempStore(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-preferences-'));
  const fixedNow = new Date('2026-12-30T01:02:03.000Z');
  const store = new PreferencesStore(dir, {
    now: () => fixedNow,
    ...options,
  });
  return { dir, store, fixedNow };
}

test('preferences: 首次读取返回默认话题并要求引导', () => {
  const { dir, store } = tempStore();
  try {
    const data = store.read();
    assert.equal(data.onboarded, false);
    assert.deepEqual(
      data.topics,
      [...DEFAULT_TOPICS],
    );
    assert.deepEqual(
      data.topicCatalog.map((topic) => topic.id),
      [...TOPIC_IDS],
    );
    assert.equal(TOPIC_CATALOG.length, 7);
    assert.deepEqual(data.topics, ['ai', 'dev', 'product']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 保存时过滤未知/重复话题并原子地标记已完成引导', () => {
  const { dir, store, fixedNow } = tempStore();
  try {
    const result = store.save({ topics: ['dev', 'unknown', 'dev', 'ai'] });
    assert.equal(result.ok, true);
    assert.equal(result.data.onboarded, true);
    assert.deepEqual(result.data.topics, ['dev', 'ai']);

    const file = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(file, {
      version: 1,
      onboarded: true,
      topics: ['dev', 'ai'],
      click_personalization: true,
      updated_at: fixedNow.toISOString(),
    });
    assert.equal(store.read().onboarded, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 没有有效话题时拒绝保存', () => {
  const { dir, store } = tempStore();
  try {
    for (const input of [
      null,
      {},
      { topics: 'ai' },
      { topics: [] },
      { topics: ['unknown'] },
      { topics: [1, 'unknown'] },
    ]) {
      const result = store.save(input);
      assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`);
      if (result.ok === false) assert.equal(result.error.code, 'INVALID_REQUEST');
    }
    // 唯一合法项仍应能保存
    assert.equal(store.save({ topics: [1, 'ai', 'unknown'] }).ok, true);
    assert.deepEqual(store.read().topics, ['ai']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 损坏的偏好文件回退到默认值', () => {
  const { dir, store } = tempStore();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'preferences.json'), '{broken', 'utf8');
    const data = store.read();
    assert.equal(data.onboarded, false);
    assert.deepEqual(data.topics, ['ai', 'dev', 'product']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 记录新闻点击时只保留本地需要的字段', () => {
  const { dir, store, fixedNow } = tempStore();
  try {
    const result = store.recordClick({
      title: '  OpenAI 发布新模型 \u0000 ',
      summary: '一段摘要',
      source: 'Hacker News',
      url: 'https://example.com/should-not-be-stored',
      extra: 'ignored',
    });
    assert.equal(result.ok, true);
    const lines = fs.readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]);
    assert.deepEqual(record, {
      at: fixedNow.toISOString(),
      title: 'OpenAI 发布新模型',
      summary: '一段摘要',
      source: 'Hacker News',
    });
    assert.equal(JSON.stringify(record).includes('example.com'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 点击记录拒绝空标题和非法结构', () => {
  const { dir, store } = tempStore();
  try {
    for (const input of [null, 'x', {}, { title: '  ' }, { title: 123 }]) {
      const result = store.recordClick(input);
      assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`);
      if (result.ok === false) assert.equal(result.error.code, 'INVALID_REQUEST');
    }
    assert.equal(fs.existsSync(path.join(dir, 'interactions.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 忽略未知版本的偏好文件', () => {
  const { dir, store } = tempStore();
  try {
    fs.writeFileSync(
      path.join(dir, 'preferences.json'),
      JSON.stringify({ version: 99, onboarded: true, topics: ['science'] }),
      'utf8',
    );
    const data = store.read();
    assert.equal(data.onboarded, false);
    assert.deepEqual(data.topics, [...DEFAULT_TOPICS]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 文本按 code point 截断，不切开 emoji', () => {
  const { dir, store } = tempStore();
  try {
    // 299 个 a + 1 个 emoji：按 UTF-16 slice(0, 300) 会留下半个代理对。
    const title = 'a'.repeat(299) + '😀' + 'b';
    assert.equal(store.recordClick({ title }).ok, true);
    const line = fs.readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8').trim();
    const record = JSON.parse(line);
    assert.equal(record.title, 'a'.repeat(299) + '😀');
    assert.equal([...record.title].length, 300);
    assert.equal(record.title.length, 301);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 点击日志超过阈值时只保留最近 N 条', () => {
  const { dir, store } = tempStore({ maxInteractionBytes: 1, maxInteractionEvents: 3 });
  try {
    for (let index = 0; index < 5; index += 1) {
      assert.equal(store.recordClick({ title: `点击 ${index}` }).ok, true);
    }
    const lines = fs.readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).title, '点击 2');
    assert.equal(JSON.parse(lines[2]).title, '点击 4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: normalizeTopics 去重并保持已知话题顺序', () => {
  assert.deepEqual(normalizeTopics(['life', 'ai', 'life', 'unknown', null, 2]), ['life', 'ai']);
  assert.deepEqual(normalizeTopics('ai'), []);
  assert.deepEqual(normalizeTopics(undefined), []);
});

test('preferences: clickPersonalization 默认 true，可保存/保留/拒绝非法值', () => {
  const { dir, store } = tempStore();
  try {
    assert.equal(store.read().clickPersonalization, true);

    // 保存 false 并持久化
    const disabled = store.save({ topics: ['ai', 'science'], clickPersonalization: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.data.clickPersonalization, false);
    assert.deepEqual(disabled.data.topics, ['ai', 'science']);
    let file = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
    assert.equal(file.click_personalization, false);

    // 未提供 clickPersonalization 时保留已有文件值
    const preserved = store.save({ topics: ['dev'] });
    assert.equal(preserved.ok, true);
    assert.equal(preserved.data.clickPersonalization, false);
    assert.deepEqual(preserved.data.topics, ['dev']);
    file = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
    assert.equal(file.click_personalization, false);

    // 显式 true 可重新开启
    const enabled = store.save({ topics: ['dev'], clickPersonalization: true });
    assert.equal(enabled.ok, true);
    assert.equal(enabled.data.clickPersonalization, true);
    file = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
    assert.equal(file.click_personalization, true);

    // 非法类型拒绝且不改文件
    const before = fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8');
    for (const bad of ['false', 'true', 0, 1, null, {}, []]) {
      const result = store.save({ topics: ['dev'], clickPersonalization: bad });
      assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
      assert.deepEqual(result.error, { code: 'INVALID_REQUEST', message: '内容偏好请求格式无效' });
    }
    assert.equal(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 偏好文件缺少 click_personalization 兼容为 true，损坏文件回退默认', () => {
  const { dir, store } = tempStore();
  try {
    // 旧版本文件没有该字段
    fs.writeFileSync(
      path.join(dir, 'preferences.json'),
      JSON.stringify({ version: 1, onboarded: true, topics: ['ai'], updated_at: '2026-01-01T00:00:00.000Z' }),
      'utf8',
    );
    let data = store.read();
    assert.equal(data.clickPersonalization, true);
    assert.equal(data.onboarded, true);
    assert.deepEqual(data.topics, ['ai']);

    // 非布尔值按缺省 true 处理
    fs.writeFileSync(
      path.join(dir, 'preferences.json'),
      JSON.stringify({ version: 1, onboarded: true, topics: ['ai'], click_personalization: 'false' }),
      'utf8',
    );
    assert.equal(store.read().clickPersonalization, true);

    // 损坏文件回退
    fs.writeFileSync(path.join(dir, 'preferences.json'), '{broken', 'utf8');
    data = store.read();
    assert.equal(data.clickPersonalization, true);
    assert.equal(data.onboarded, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 关闭点击个性化后 recordClick 不追加文件并返回 recorded:false', () => {
  const { dir, store, fixedNow } = tempStore();
  try {
    assert.equal(
      store.save({ topics: ['ai', 'dev'], clickPersonalization: false }).ok,
      true,
    );
    assert.equal(fs.existsSync(path.join(dir, 'interactions.jsonl')), false);

    const skipped = store.recordClick({ title: '不应记录', summary: '摘要', source: '来源' });
    assert.deepEqual(skipped, { ok: true, data: { recorded: false } });
    assert.equal(fs.existsSync(path.join(dir, 'interactions.jsonl')), false);

    // 入参校验仍然生效
    for (const bad of [null, 'x', {}, { title: '   ' }, { title: 123 }]) {
      const result = store.recordClick(bad);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'INVALID_REQUEST');
    }
    assert.equal(fs.existsSync(path.join(dir, 'interactions.jsonl')), false);

    // 已有关闭前的记录保留：重新开启后只追加新点击
    assert.equal(store.save({ topics: ['ai', 'dev'], clickPersonalization: true }).ok, true);
    assert.deepEqual(store.recordClick({ title: '第一条' }), { ok: true, data: { recorded: true } });
    assert.equal(store.save({ topics: ['ai', 'dev'], clickPersonalization: false }).ok, true);
    assert.deepEqual(store.recordClick({ title: '第二条' }), { ok: true, data: { recorded: false } });
    const lines = fs
      .readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(lines.length, 1);
    assert.equal(JSON.parse(lines[0]).title, '第一条');
    assert.equal(JSON.parse(lines[0]).at, fixedNow.toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: getInteractionStats 统计缺失/空/正常/损坏/CRLF 且不返回点击内容', () => {
  const { dir, store, fixedNow } = tempStore();
  try {
    // 缺失
    assert.deepEqual(store.getInteractionStats(), {
      count: 0,
      bytes: 0,
      lastAt: null,
      exists: false,
    });

    const interactionsPath = path.join(dir, 'interactions.jsonl');
    // 空文件
    fs.writeFileSync(interactionsPath, '', 'utf8');
    assert.deepEqual(store.getInteractionStats(), {
      count: 0,
      bytes: 0,
      lastAt: null,
      exists: true,
    });

    const line1 = JSON.stringify({
      at: '2026-01-01T00:00:00.000Z',
      title: '秘密标题一',
      summary: '秘密摘要一',
      source: '来源一',
    });
    const line2 = JSON.stringify({
      at: '2026-01-02T03:04:05.000Z',
      title: '秘密标题二',
      summary: '秘密摘要二',
      source: '来源二',
    });
    const content = `\n${line1}\n   \n${line2}\n\n`;
    fs.writeFileSync(interactionsPath, content, 'utf8');
    const stats = store.getInteractionStats();
    assert.deepEqual(stats, {
      count: 2,
      bytes: Buffer.byteLength(content, 'utf8'),
      lastAt: '2026-01-02T03:04:05.000Z',
      exists: true,
    });
    assert.equal(JSON.stringify(stats).includes('秘密'), false);
    assert.equal('title' in stats || 'summary' in stats || 'source' in stats, false);

    // 最后一条非空行损坏 -> count 仍计入，lastAt 为 null
    const withCorruptTail = `${line1}\nnot-json\n`;
    fs.writeFileSync(interactionsPath, withCorruptTail, 'utf8');
    assert.deepEqual(store.getInteractionStats(), {
      count: 2,
      bytes: Buffer.byteLength(withCorruptTail, 'utf8'),
      lastAt: null,
      exists: true,
    });

    // 最后一条合法 JSON 但缺少字符串 at -> lastAt null
    fs.writeFileSync(interactionsPath, `${line1}\n{"at":123,"title":"x"}\n`, 'utf8');
    assert.equal(store.getInteractionStats().lastAt, null);

    // CRLF 行 endings 与空白行
    const crlf = `${line1}\r\n\r\n${line2}\r\n`;
    fs.writeFileSync(interactionsPath, crlf, 'utf8');
    assert.deepEqual(store.getInteractionStats(), {
      count: 2,
      bytes: Buffer.byteLength(crlf, 'utf8'),
      lastAt: '2026-01-02T03:04:05.000Z',
      exists: true,
    });

    // 通过 recordClick 写入后的统计
    fs.rmSync(interactionsPath);
    assert.equal(store.recordClick({ title: '新闻', summary: '摘要', source: '源' }).ok, true);
    const afterRecord = store.getInteractionStats();
    assert.equal(afterRecord.count, 1);
    assert.equal(afterRecord.exists, true);
    assert.ok(afterRecord.bytes > 0);
    assert.equal(afterRecord.lastAt, fixedNow.toISOString());

    // 读取失败回退 0/false（路径为目录）
    fs.rmSync(interactionsPath);
    fs.mkdirSync(interactionsPath);
    assert.deepEqual(store.getInteractionStats(), {
      count: 0,
      bytes: 0,
      lastAt: null,
      exists: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: 轮转后 getInteractionStats 与文件非空行一致', () => {
  const { dir, store } = tempStore({ maxInteractionBytes: 1, maxInteractionEvents: 3 });
  try {
    for (let index = 0; index < 5; index += 1) {
      assert.equal(store.recordClick({ title: `点击 ${index}` }).ok, true);
    }
    const content = fs.readFileSync(path.join(dir, 'interactions.jsonl'), 'utf8');
    const stats = store.getInteractionStats();
    assert.equal(stats.count, 3);
    assert.equal(stats.count, content.split('\n').filter((line) => line.trim().length > 0).length);
    assert.equal(stats.bytes, Buffer.byteLength(content, 'utf8'));
    assert.equal(stats.exists, true);
    assert.equal(typeof stats.lastAt, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: clearInteractions 幂等清空且不影响 preferences.json 与 onboarded', () => {
  const { dir, store } = tempStore();
  try {
    assert.equal(
      store.save({ topics: ['science', 'life'], clickPersonalization: true }).ok,
      true,
    );
    for (const title of ['一', '二', '三']) {
      assert.equal(store.recordClick({ title }).ok, true);
    }
    const prefsPath = path.join(dir, 'preferences.json');
    const prefsBefore = fs.readFileSync(prefsPath, 'utf8');
    const prefsStateBefore = store.read();
    assert.equal(store.getInteractionStats().count, 3);

    const cleared = store.clearInteractions();
    assert.equal(cleared.ok, true);
    assert.deepEqual(cleared.data, {
      stats: { count: 0, bytes: 0, lastAt: null, exists: false },
    });
    assert.equal(fs.existsSync(path.join(dir, 'interactions.jsonl')), false);
    // preferences.json 原样保留，onboarded 不受影响
    assert.equal(fs.readFileSync(prefsPath, 'utf8'), prefsBefore);
    assert.deepEqual(store.read(), prefsStateBefore);
    assert.equal(store.read().onboarded, true);
    assert.equal(store.read().clickPersonalization, true);

    // 幂等：重复清空仍成功
    const again = store.clearInteractions();
    assert.equal(again.ok, true);
    assert.equal(again.data.stats.count, 0);
    assert.equal(again.data.stats.exists, false);
    assert.equal(fs.readFileSync(prefsPath, 'utf8'), prefsBefore);

    // 数据目录尚不存在时也成功
    const freshDir = path.join(dir, 'not-created-yet');
    const freshStore = new PreferencesStore(freshDir, { now: () => new Date('2026-12-30T01:02:03.000Z') });
    const fresh = freshStore.clearInteractions();
    assert.equal(fresh.ok, true);
    assert.equal(fresh.data.stats.count, 0);
    assert.equal(fs.existsSync(freshDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: clearInteractions 失败时返回 INTERNAL_ERROR 且不改动文件', () => {
  const { dir, store } = tempStore();
  try {
    assert.equal(store.save({ topics: ['ai', 'dev'] }).ok, true);
    const prefsPath = path.join(dir, 'preferences.json');
    const prefsBefore = fs.readFileSync(prefsPath, 'utf8');
    const interactionsPath = path.join(dir, 'interactions.jsonl');
    // 用同名目录制造 unlink 失败
    fs.mkdirSync(interactionsPath);
    fs.writeFileSync(path.join(interactionsPath, 'keep.txt'), 'keep', 'utf8');

    const result = store.clearInteractions();
    assert.deepEqual(result, {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '清空点击历史失败' },
    });
    assert.equal(fs.statSync(interactionsPath).isDirectory(), true);
    assert.equal(fs.readFileSync(path.join(interactionsPath, 'keep.txt'), 'utf8'), 'keep');
    assert.equal(fs.readFileSync(prefsPath, 'utf8'), prefsBefore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferences: resetTopics 恢复默认话题，保持 onboarded 与 clickPersonalization', () => {
  const { dir, store, fixedNow } = tempStore();
  try {
    assert.equal(
      store.save({ topics: ['science', 'finance', 'life'], clickPersonalization: false }).ok,
      true,
    );
    const reset = store.resetTopics();
    assert.equal(reset.ok, true);
    assert.deepEqual(reset.data.topics, [...DEFAULT_TOPICS]);
    assert.deepEqual(reset.data.topics, ['ai', 'dev', 'product']);
    assert.equal(reset.data.onboarded, true);
    assert.equal(reset.data.clickPersonalization, false);

    const file = JSON.parse(fs.readFileSync(path.join(dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(file, {
      version: 1,
      onboarded: true,
      topics: [...DEFAULT_TOPICS],
      click_personalization: false,
      updated_at: fixedNow.toISOString(),
    });

    // 开启点击个性化后 reset 仍保持 true
    assert.equal(store.save({ topics: ['hardware'], clickPersonalization: true }).ok, true);
    const resetEnabled = store.resetTopics();
    assert.equal(resetEnabled.ok, true);
    assert.deepEqual(resetEnabled.data.topics, [...DEFAULT_TOPICS]);
    assert.equal(resetEnabled.data.clickPersonalization, true);

    // 无偏好文件时 reset 也写入默认并标记 onboarded（默认 clickPersonalization true）
    const freshDir = path.join(dir, 'fresh');
    const freshStore = new PreferencesStore(freshDir, { now: () => fixedNow });
    const freshReset = freshStore.resetTopics();
    assert.equal(freshReset.ok, true);
    assert.equal(freshReset.data.onboarded, true);
    assert.deepEqual(freshReset.data.topics, [...DEFAULT_TOPICS]);
    assert.equal(freshReset.data.clickPersonalization, true);
    const freshFile = JSON.parse(fs.readFileSync(path.join(freshDir, 'preferences.json'), 'utf8'));
    assert.equal(freshFile.onboarded, true);
    assert.equal(freshFile.click_personalization, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
