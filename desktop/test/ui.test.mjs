import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STYLE_PATH = path.resolve(__dirname, '..', 'renderer', 'style.css');
const css = fs.readFileSync(STYLE_PATH, 'utf8');

function relativeLuminance(hex) {
  const value = hex.trim().toLowerCase();
  assert.match(value, /^#[0-9a-f]{6}$/, `需要 #rrggbb 颜色值，实际 ${hex}`);
  const channels = value
    .slice(1)
    .match(/../g)
    .map((part) => parseInt(part, 16) / 255)
    .map((channel) => (channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function extractThemeTokens(source) {
  const tokens = {};
  for (const match of source.matchAll(/(--color-[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    tokens[match[1]] = match[2];
  }
  return tokens;
}

const lightRoot = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
const darkRoot = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
const light = extractThemeTokens(lightRoot);
const dark = { ...light, ...extractThemeTokens(darkRoot) };

function assertContrast(tokens, foreground, background, theme, label) {
  const ratio = contrastRatio(tokens[foreground], tokens[background]);
  assert.ok(
    ratio >= 4.5,
    `${theme} ${label}: ${tokens[foreground]} on ${tokens[background]} 对比度 ${ratio.toFixed(2)} < 4.5`,
  );
}

test('UI: 亮/暗主题按钮与禁用态颜色保持 AA（>=4.5:1）', () => {
  for (const [theme, tokens] of [
    ['light', light],
    ['dark', dark],
  ]) {
    assertContrast(tokens, '--color-on-clay', '--color-clay-strong', theme, '主按钮文字');
    assertContrast(tokens, '--color-clay-strong', '--color-on-clay', theme, '主按钮文字（反向）');
    assertContrast(tokens, '--color-text-muted', '--color-surface-2', theme, '禁用按钮（含主按钮）');
    assertContrast(tokens, '--color-text-faint', '--color-surface', theme, '禁用图标按钮');
    assertContrast(tokens, '--color-text', '--color-bg', theme, '正文');
    assertContrast(tokens, '--color-text-muted', '--color-surface', theme, '次要正文');
  }
  // 禁用/忙碌按钮不再整体叠加 opacity；主按钮禁用态与可用 clay 主按钮明确区分
  assert.match(css, /\.button:disabled\s*\{[^}]*opacity:\s*1/);
  assert.equal(/\.button(?:\.busy)?:disabled\s*\{[^}]*opacity:\s*0\.\d/.test(css), false);
  const primaryDisabled = /\.button\.primary:disabled\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  assert.match(primaryDisabled, /color:\s*var\(--color-text-muted\)/);
  assert.match(primaryDisabled, /background:\s*var\(--color-surface-2\)/);
  assert.match(primaryDisabled, /border-color:\s*var\(--color-border\)/);
  assert.equal(/--color-clay-strong|--color-on-clay/.test(primaryDisabled), false, '禁用主按钮不得复用可用主按钮的 clay 配色');
  assert.match(css, /\.button\.primary:not\(:disabled\)\s+\.spinner/, '禁用主按钮 spinner 应回退中性配色');
});

test('UI: 摘要不静默截断，小字号标签提升至至少 11px', () => {
  assert.equal(/-webkit-line-clamp|line-clamp\s*:/.test(css), false, '不得使用行数截断隐藏摘要');
  assert.equal(/font-size:\s*(9|9\.5|10)px/.test(css), false, '不应使用 9–10px 的标签字号');
  assert.match(css, /--text-2xs:\s*11px/);
  assert.match(css, /--text-xs:\s*11px/);
});

test('UI: 未使用的 italic 字体声明与文件已清理', () => {
  assert.equal(/font-style:\s*italic/.test(css), false);
  const fontsDir = path.resolve(__dirname, '..', 'renderer', 'fonts');
  assert.equal(fs.existsSync(path.join(fontsDir, 'newsreader-latin-standard-italic.woff2')), false);
  assert.equal(fs.existsSync(path.join(fontsDir, 'instrument-sans-latin-wght-italic.woff2')), false);
});
