import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const H = require('../renderer/holiday.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const RENDERER_DIR = path.join(DESKTOP_DIR, 'renderer');
const css = fs.readFileSync(path.join(RENDERER_DIR, 'holiday.css'), 'utf8');
const html = fs.readFileSync(path.join(RENDERER_DIR, 'index.html'), 'utf8');
const appSource = fs.readFileSync(path.join(RENDERER_DIR, 'app.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(DESKTOP_DIR, 'main.js'), 'utf8');

function hexToRgb(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `需要 #rrggbb 颜色值，实际 ${hex}`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
}

function parseColor(value, baseRgb) {
  const text = value.trim();
  if (text.startsWith('#')) return hexToRgb(text);
  const match = /^rgba?\(([^)]+)\)$/i.exec(text);
  assert.ok(match, `无法解析颜色 ${value}`);
  const parts = match[1].split(',').map((part) => Number(part.trim()));
  const [r, g, b, a = 1] = parts;
  if (a >= 1) return [r, g, b];
  return [r, g, b].map((channel, index) => channel * a + baseRgb[index] * (1 - a));
}

function luminance(rgb) {
  const channels = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function parseTokens(block) {
  const tokens = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
}

test('节假日日期按北京时间（UTC+08:00）计算，不依赖系统时区', () => {
  assert.equal(H.toShanghaiDateKey('2026-02-17'), '2026-02-17');
  // 2026-12-31T16:30:00Z = 2027-01-01 00:30 北京时间
  assert.equal(H.toShanghaiDateKey(Date.UTC(2026, 11, 31, 16, 30)), '2027-01-01');
  assert.equal(H.toShanghaiDateKey(Date.UTC(2026, 11, 31, 15, 59, 59)), '2026-12-31');
  assert.equal(H.toShanghaiDateKey('2026-02-30'), null);
  assert.equal(H.toShanghaiDateKey('not-a-date'), null);
  assert.equal(H.toShanghaiDateKey(Number.NaN), null);
});

test('元旦：当天及前后 3 天生效，跨年窗口落到下一年 1 月 1 日', () => {
  const on = H.getHolidayForDate('2027-01-01');
  assert.equal(on.id, 'new-year');
  assert.equal(on.name, '元旦');
  assert.equal(on.phase, 'on');
  assert.equal(on.dayOffset, 0);
  assert.equal(on.holidayDate, '2027-01-01');
  assert.equal(on.badgeText, '元旦 · 元旦快乐');

  const before = H.getHolidayForDate('2026-12-31');
  assert.equal(before.id, 'new-year');
  assert.equal(before.phase, 'before');
  assert.equal(before.dayOffset, -1);
  assert.equal(before.holidayDate, '2027-01-01');
  assert.equal(before.greeting, '元旦将至');

  const start = H.getHolidayForDate('2026-12-29');
  assert.equal(start.id, 'new-year');
  assert.equal(start.dayOffset, -3);

  const end = H.getHolidayForDate('2027-01-04');
  assert.equal(end.id, 'new-year');
  assert.equal(end.phase, 'after');
  assert.equal(end.dayOffset, 3);
  assert.equal(end.greeting, '新年新气象');

  assert.equal(H.getHolidayForDate('2027-01-05'), null);
});

test('圣诞节：12 月 22–28 日生效，之后无缝衔接元旦窗口', () => {
  const on = H.getHolidayForDate('2026-12-25');
  assert.equal(on.id, 'christmas');
  assert.equal(on.phase, 'on');
  assert.equal(on.holidayDate, '2026-12-25');
  assert.equal(on.badgeText, '圣诞节 · 圣诞快乐');

  assert.equal(H.getHolidayForDate('2026-12-22').phase, 'before');
  assert.equal(H.getHolidayForDate('2026-12-28').phase, 'after');
  assert.equal(H.getHolidayForDate('2026-12-21'), null);

  const next = H.getHolidayForDate('2026-12-29');
  assert.equal(next.id, 'new-year');
  assert.equal(next.phase, 'before');
  assert.equal(next.holidayDate, '2027-01-01');
});

test('春节：按农历正月初一查表，前后 3 天生效', () => {
  const on = H.getHolidayForDate('2026-02-17');
  assert.equal(on.id, 'spring-festival');
  assert.equal(on.name, '春节');
  assert.equal(on.phase, 'on');
  assert.equal(on.holidayDate, '2026-02-17');
  assert.equal(on.badgeText, '春节 · 新春快乐');

  assert.equal(H.getHolidayForDate('2026-02-14').phase, 'before');
  assert.equal(H.getHolidayForDate('2026-02-14').dayOffset, -3);
  assert.equal(H.getHolidayForDate('2026-02-20').phase, 'after');
  assert.equal(H.getHolidayForDate('2026-02-20').dayOffset, 3);
  assert.equal(H.getHolidayForDate('2026-02-13'), null);
  assert.equal(H.getHolidayForDate('2026-02-21'), null);

  // 覆盖表中若干年份（含日期较晚/较早的年份）
  for (const date of ['2025-01-29', '2027-02-06', '2028-01-26', '2030-02-03', '2033-01-31', '2034-02-19', '2050-01-23']) {
    const info = H.getHolidayForDate(date);
    assert.ok(info, `${date} 应有春节主题`);
    assert.equal(info.id, 'spring-festival');
    assert.equal(info.holidayDate, date);
  }
  // 超出日期表范围时不误判
  assert.equal(H.getHolidayForDate('2019-02-05'), null);
  assert.equal(H.getHolidayForDate('2051-02-01'), null);
});

test('节假日目录与背景色和 holiday.css 保持一致', () => {
  assert.deepEqual(
    H.listHolidays().map((item) => item.id),
    ['new-year', 'spring-festival', 'christmas'],
  );
  for (const holiday of H.listHolidays()) {
    const blocks = [...css.matchAll(new RegExp(`html\\[data-holiday="${holiday.id}"\\]\\s*\\{([^}]*)\\}`, 'g'))].map(
      (match) => match[1],
    );
    assert.equal(blocks.length, 2, `${holiday.id} 应有亮色与暗色两份 token 定义`);
    const lightTokens = parseTokens(blocks[0]);
    const darkTokens = parseTokens(blocks[1]);
    assert.equal(lightTokens['--color-bg'].toLowerCase(), H.holidayBackgroundColor(holiday.id, false));
    assert.equal(darkTokens['--color-bg'].toLowerCase(), H.holidayBackgroundColor(holiday.id, true));
    assert.equal(holiday.background.light, H.holidayBackgroundColor(holiday.id, false));
    assert.equal(holiday.background.dark, H.holidayBackgroundColor(holiday.id, true));
  }
  assert.equal(H.holidayBackgroundColor('unknown', false), null);
});

test('节假日亮/暗主题文字与按钮对比度保持 AA（>=4.5:1）', () => {
  for (const holiday of H.listHolidays()) {
    const blocks = [...css.matchAll(new RegExp(`html\\[data-holiday="${holiday.id}"\\]\\s*\\{([^}]*)\\}`, 'g'))].map(
      (match) => match[1],
    );
    for (const [mode, block] of [
      ['light', blocks[0]],
      ['dark', blocks[1]],
    ]) {
      const tokens = parseTokens(block);
      const page = hexToRgb(tokens['--color-bg']);
      const surface = parseColor(tokens['--color-surface'], page);
      const surface2 = parseColor(tokens['--color-surface-2'], page);
      const badgeBg = parseColor(tokens['--holiday-badge-bg'], page);
      const pairs = [
        ['--color-text', '--color-surface', '正文'],
        ['--color-text-muted', '--color-surface', '次要正文'],
        ['--color-text-faint', '--color-surface', '弱化文字'],
        ['--color-text-muted', '--color-surface-2', '禁用按钮'],
        ['--color-clay-text', '--color-surface', '强调文字'],
      ];
      for (const [fgVar, bgVar, label] of pairs) {
        const fg = hexToRgb(tokens[fgVar]);
        const bg = bgVar === '--color-surface-2' ? surface2 : surface;
        const ratio = contrast(fg, bg);
        assert.ok(
          ratio >= 4.5,
          `${holiday.id} ${mode} ${label}: ${tokens[fgVar]} 对比度 ${ratio.toFixed(2)} < 4.5`,
        );
      }
      // 主按钮使用不透明强调色
      const primary = contrast(hexToRgb(tokens['--color-on-clay']), hexToRgb(tokens['--color-clay-strong']));
      assert.ok(primary >= 4.5, `${holiday.id} ${mode} 主按钮对比度 ${primary.toFixed(2)} < 4.5`);
      // 节日徽标
      const badge = contrast(hexToRgb(tokens['--holiday-badge-fg']), badgeBg);
      assert.ok(badge >= 4.5, `${holiday.id} ${mode} 节日徽标对比度 ${badge.toFixed(2)} < 4.5`);
    }
  }
});

test('holiday.css：三种节日主题、半透明卡片、节日背景元素且无外部资源', () => {
  assert.equal(/https?:\/\//i.test(css), false, 'holiday.css 不应包含外部 URL');
  assert.equal(/@import\b/i.test(css), false, 'holiday.css 不应使用 @import');
  assert.equal(/\burl\s*\(/i.test(css), false, 'holiday.css 应只使用 CSS 渐变/内联 SVG，不引用外部图片');

  for (const [id, layer] of [
    ['spring-festival', '.holiday-layer-spring-festival'],
    ['christmas', '.holiday-layer-christmas'],
    ['new-year', '.holiday-layer-new-year'],
  ]) {
    assert.ok(css.includes(`html[data-holiday="${id}"]`), `缺少 ${id} 主题选择器`);
    assert.ok(css.includes(layer), `缺少 ${id} 装饰层样式`);
    assert.ok(
      new RegExp(`html\\[data-holiday="${id}"\\]\\s*\\.app\\s*\\{[^}]*background-image:`).test(css),
      `${id} 缺少节日背景`,
    );
  }
  // 半透明卡片：surface token 使用 rgba，卡片叠加背景模糊
  assert.match(css, /--color-surface:\s*rgba\(/);
  assert.match(css, /backdrop-filter:\s*blur\(/);
  for (const selector of ['.news-item', '.weather-section', '.sources-list', '.todo-list:not(:empty)', '.state-card', '.modal-panel']) {
    assert.ok(css.includes(`html[data-holiday] ${selector}`), `卡片 ${selector} 应参与半透明磨砂`);
  }
  // 三种节日的代表性元素
  assert.ok(css.includes('.cny-lantern'));
  assert.ok(css.includes('.cny-seal'));
  assert.ok(css.includes('.cny-blossom'));
  assert.ok(css.includes('.xmas-snow'));
  assert.ok(css.includes('.xmas-snowflake'));
  assert.ok(css.includes('.xmas-tree'));
  assert.ok(css.includes('.ny-firework'));
  assert.ok(css.includes('.ny-sparkle'));
  // 亮/暗主题与减少动态效果
  assert.ok((css.match(/@media\s*\(prefers-color-scheme:\s*dark\)/g) || []).length >= 3);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('渲染层接入：装饰层、徽标、脚本顺序与主进程窗口底色', () => {
  assert.match(html, /<link rel="stylesheet" href="holiday\.css" \/>/);
  assert.match(html, /id="holiday-decor"/);
  assert.match(html, /holiday-layer-spring-festival/);
  assert.match(html, /holiday-layer-christmas/);
  assert.match(html, /holiday-layer-new-year/);
  assert.match(html, /id="holiday-badge"/);
  assert.match(html, /id="h-snowflake"/);
  assert.match(html, /id="h-tree"/);
  const holidayScript = html.indexOf('<script src="holiday.js" defer></script>');
  const appScript = html.indexOf('<script src="app.js" defer></script>');
  assert.ok(holidayScript > -1 && appScript > holidayScript, 'holiday.js 应在 app.js 之前加载');
  // 装饰层不包含内联样式/事件
  assert.equal(/\sstyle\s*=/i.test(html), false, 'HTML 不应包含内联样式');

  assert.ok(appSource.includes('dataset.holiday'), 'app.js 应设置 html[data-holiday]');
  assert.ok(appSource.includes('getHolidayForDate'), 'app.js 应调用节假日判定逻辑');
  assert.ok(appSource.includes('msUntilNextShanghaiMidnight'), 'app.js 应在零点后自动刷新主题');
  assert.ok(appSource.includes('startHolidayTheme()'), 'app.js 应在初始化时启动节假日主题');
  assert.ok(appSource.includes('els.holidayBadge.textContent = info.badgeText'), '徽标文本应使用 textContent');
  assert.equal(appSource.includes('.innerHTML'), false, 'app.js 不应使用 innerHTML');

  assert.ok(mainSource.includes("require('./renderer/holiday.js')"), 'main.js 应复用节假日逻辑');
  assert.ok(mainSource.includes('holidayBackgroundColor(holiday.id, dark)'), '窗口底色应跟随节假日主题');
  assert.ok(mainSource.includes('msUntilNextShanghaiMidnight(Date.now())'), '主进程应在零点同步窗口底色');

  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.test.includes('test/holiday.test.mjs'), 'npm test 应包含节假日测试');
});

test('零点刷新延迟：返回距离下一个北京时间零点的毫秒数', () => {
  // 北京时间 2026-12-31 23:30:00 → 距 2027-01-01 00:00 还有 30 分钟（含 500ms 缓冲）
  const beforeMidnight = Date.UTC(2026, 11, 31, 15, 30, 0);
  assert.equal(H.msUntilNextShanghaiMidnight(beforeMidnight), 30 * 60 * 1000 + 500);
  // 北京时间 2027-01-01 00:00:00 → 距下一个零点 24 小时（含 500ms 缓冲）
  const atMidnight = Date.UTC(2026, 11, 31, 16, 0, 0);
  assert.equal(H.msUntilNextShanghaiMidnight(atMidnight), 24 * 60 * 60 * 1000 + 500);
  // 非法输入回退为 60 秒，避免忙等
  assert.equal(H.msUntilNextShanghaiMidnight('bad'), 60 * 1000);
});
