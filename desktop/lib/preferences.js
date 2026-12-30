'use strict';

/**
 * 本地内容偏好与点击记录。
 *
 * 只使用数据目录下的两个文件，不引入任何远程推荐服务：
 * - preferences.json：首次偏好的话题集合（以及是否已完成首次选择）
 * - interactions.jsonl：用户打开新闻的本地点击日志，供本地排序使用
 *
 * 文件格式与 Java 端 PersonalizationService 共享，修改前需同步服务端解析。
 */

const fs = require('node:fs');
const path = require('node:path');

const TOPIC_CATALOG = Object.freeze([
  Object.freeze({ id: 'ai', label: 'AI 与大模型' }),
  Object.freeze({ id: 'dev', label: '编程与开发' }),
  Object.freeze({ id: 'product', label: '产品与商业' }),
  Object.freeze({ id: 'hardware', label: '硬件与数码' }),
  Object.freeze({ id: 'science', label: '科学与前沿' }),
  Object.freeze({ id: 'finance', label: '财经与投资' }),
  Object.freeze({ id: 'life', label: '效率与生活' }),
]);

const TOPIC_IDS = Object.freeze(TOPIC_CATALOG.map((topic) => topic.id));
const DEFAULT_TOPICS = Object.freeze(['ai', 'dev', 'product']);
const PREFERENCES_VERSION = 1;
const MAX_TITLE_LENGTH = 300;
const MAX_SUMMARY_LENGTH = 600;
const MAX_SOURCE_LENGTH = 120;

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function normalizeTopics(raw) {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set(TOPIC_IDS);
  const result = [];
  for (const value of raw) {
    if (typeof value === 'string' && allowed.has(value) && !result.includes(value)) {
      result.push(value);
    }
  }
  return result;
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const withoutControls = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return withoutControls.slice(0, maxLength);
}

class PreferencesStore {
  constructor(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
      throw new Error('PreferencesStore requires a data directory');
    }
    this.dataDir = dataDir;
    this.preferencesPath = path.join(dataDir, 'preferences.json');
    this.interactionsPath = path.join(dataDir, 'interactions.jsonl');
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
  }

  read() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.preferencesPath, 'utf8'));
    } catch {
      raw = null;
    }
    const topics = raw ? normalizeTopics(raw.topics) : [];
    const onboarded = Boolean(raw && raw.onboarded === true && topics.length > 0);
    return {
      onboarded,
      topics: topics.length > 0 ? topics : [...DEFAULT_TOPICS],
      topicCatalog: TOPIC_CATALOG.map((topic) => ({ ...topic })),
    };
  }

  save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return fail('INVALID_REQUEST', '内容偏好请求格式无效');
    }
    const topics = normalizeTopics(input.topics);
    if (topics.length === 0) {
      return fail('INVALID_REQUEST', '请至少选择一项内容偏好');
    }
    const record = {
      version: PREFERENCES_VERSION,
      onboarded: true,
      topics,
      updated_at: this.now().toISOString(),
    };
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.preferencesPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    } catch {
      return fail('INTERNAL_ERROR', '保存内容偏好失败');
    }
    return { ok: true, data: this.read() };
  }

  recordClick(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return fail('INVALID_REQUEST', '点击记录请求格式无效');
    }
    const title = cleanText(input.title, MAX_TITLE_LENGTH);
    if (!title) {
      return fail('INVALID_REQUEST', '点击记录缺少新闻标题');
    }
    const record = {
      at: this.now().toISOString(),
      title,
      summary: cleanText(input.summary, MAX_SUMMARY_LENGTH),
      source: cleanText(input.source, MAX_SOURCE_LENGTH),
    };
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.appendFileSync(this.interactionsPath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch {
      return fail('INTERNAL_ERROR', '记录点击失败');
    }
    return { ok: true, data: { recorded: true } };
  }
}

module.exports = {
  TOPIC_CATALOG,
  TOPIC_IDS,
  DEFAULT_TOPICS,
  PREFERENCES_VERSION,
  MAX_TITLE_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_SOURCE_LENGTH,
  normalizeTopics,
  PreferencesStore,
};
