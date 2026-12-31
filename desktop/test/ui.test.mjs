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

// ---------------------------------------------------------------------------
// 设置页面静态与安全断言
// ---------------------------------------------------------------------------

const HTML_PATH = path.resolve(__dirname, '..', 'renderer', 'index.html');
const APP_PATH = path.resolve(__dirname, '..', 'renderer', 'app.js');
const FORMAT_PATH = path.resolve(__dirname, '..', 'renderer', 'format.js');
const html = fs.readFileSync(HTML_PATH, 'utf8');
const appJs = fs.readFileSync(APP_PATH, 'utf8');
const formatJs = fs.readFileSync(FORMAT_PATH, 'utf8');

function assertHasId(source, id, label = id) {
  assert.match(source, new RegExp(`\\bid="${id}"`), `缺少 #${label}`);
}

function tagWithId(id) {
  const match = new RegExp(`<[^>]*\\bid="${id}"[^>]*>`).exec(html);
  assert.ok(match, `缺少 #${id}`);
  return match[0];
}

test('UI: 设置入口替换旧话题按钮，报头仅保留设置与隐藏两个图标按钮', () => {
  assert.match(html, /\bid="settings-button"/);
  assert.equal(/preferences-button/.test(html), false, '报头不应再出现旧 #preferences-button');
  assert.equal(/preferencesButton|preferences-button/.test(appJs), false, 'app.js 不应再引用旧偏好按钮');
  const settingsTag = tagWithId('settings-button');
  assert.match(settingsTag, /aria-label="设置"/);
  assert.match(settingsTag, /title="设置"/);
  assert.match(settingsTag, /type="button"/);

  const mastheadBlock = /<div class="masthead-actions">([\s\S]*?)<\/div>/.exec(html)?.[1] || '';
  const buttons = mastheadBlock.match(/<button\b/g) || [];
  assert.equal(buttons.length, 2, '报头操作区最多两个图标按钮');
  const settingsIndex = mastheadBlock.indexOf('id="settings-button"');
  const hideIndex = mastheadBlock.indexOf('id="hide-button"');
  assert.ok(settingsIndex >= 0 && hideIndex > settingsIndex, '#settings-button 应位于 #hide-button 左侧');
  assert.match(html, /id="preferences-modal"/, '首次引导弹窗保留');
  assert.match(appJs, /onboarded/, '首次引导须保留 onboarded 判定');
});

test('UI: 设置面板具备 dialog 语义、加载/失败/内容/吸底操作区与确认子层', () => {
  assert.match(html, /<div id="settings-modal"[^>]*class="modal settings-modal"[^>]*hidden>/);
  const panelTag = tagWithId('settings-panel');
  assert.match(panelTag, /role="dialog"/);
  assert.match(panelTag, /aria-modal="true"/);
  assert.match(panelTag, /aria-labelledby="settings-title"/);
  assert.match(panelTag, /aria-describedby="settings-desc"/);
  assert.match(html, /id="settings-title"[^>]*>设置</);
  assert.match(html, /id="settings-desc"/);

  const requiredIds = [
    'settings-close',
    'settings-loading',
    'settings-load-error',
    'settings-load-error-text',
    'settings-retry',
    'settings-form',
    'settings-topics',
    'settings-topics-error',
    'settings-reset-topics',
    'settings-reset-topics-confirm',
    'settings-reset-topics-cancel',
    'settings-reset-topics-apply',
    'settings-click-personalization',
    'settings-click-stats',
    'settings-clear-history',
    'settings-clear-history-confirm',
    'settings-clear-history-confirm-text',
    'settings-clear-history-cancel',
    'settings-clear-history-apply',
    'settings-clear-history-error',
    'settings-data-dir',
    'settings-preferences-file',
    'settings-interactions-file',
    'settings-ai-settings-file',
    'settings-key-file',
    'settings-online-mode',
    'settings-online-mode-override',
    'settings-mode-effective',
    'settings-offline-notice',
    'settings-offline-notice-text',
    'settings-external-notice',
    'settings-ai-settings-warning',
    'settings-ai-enabled',
    'settings-ai-enabled-override',
    'settings-ai-base-url',
    'settings-ai-base-url-error',
    'settings-ai-base-url-override',
    'settings-ai-endpoint',
    'settings-ai-model',
    'settings-ai-model-error',
    'settings-ai-model-override',
    'settings-ai-key',
    'settings-ai-key-toggle',
    'settings-ai-key-status',
    'settings-ai-encryption-warning',
    'settings-ai-key-clear',
    'settings-ai-key-clear-confirm',
    'settings-ai-key-clear-confirm-text',
    'settings-ai-key-clear-cancel',
    'settings-ai-key-clear-apply',
    'settings-ai-key-error',
    'settings-ai-advanced',
    'settings-ai-timeout',
    'settings-ai-timeout-error',
    'settings-ai-timeout-override',
    'settings-test-ai',
    'settings-ai-test-result',
    'settings-apply-status',
    'settings-apply-error',
    'settings-save-error',
    'settings-cancel',
    'settings-save',
    'settings-discard-confirm',
    'settings-discard-cancel',
    'settings-discard-apply',
  ];
  for (const id of requiredIds) assertHasId(html, id);

  // 唯一 ID（避免 label/aria 引用错位）
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'HTML 中存在重复 id');

  // 设置面板包含三个分区（内容偏好/运行模式/AI 自动摘要），去除装饰性英文与冗长说明
  assert.match(html, />内容偏好<\/h3>/);
  assert.match(html, />运行模式<\/h3>/);
  assert.match(html, />AI 自动摘要<\/h3>/);
  assert.equal(/PREFERENCES|RUNTIME|AI SUMMARY|SETTINGS <span|UNSAVED CHANGES/.test(html), false);
  assert.equal(html.includes('settings-effect-hint'), false, '分区顶部不再重复长篇生效方式说明');
  assert.match(html, /模式变化保存后自动重启本地服务/);
  assert.match(html, /id="settings-reset-topics-confirm"[\s\S]*?恢复默认话题？当前选择将被替换。/);
  assert.match(html, /id="settings-ai-key-clear-confirm"[\s\S]*?清除后需重新输入 Key 或配置环境变量才能使用 AI 摘要/);
  assert.match(html, /id="settings-discard-confirm"[\s\S]*?放弃未保存的修改？/);
  assert.match(html, /id="settings-discard-cancel"[^>]*>继续编辑</);
  assert.match(html, /id="settings-discard-apply"[^>]*>放弃修改</);
  assert.match(html, /id="settings-apply-status"[\s\S]*?正在应用设置并重启本地服务…/);
  assert.match(html, /id="settings-save"[^>]*>保存设置</);
  assert.match(html, /id="settings-cancel"[^>]*>取消</);

  // 可滚动主体 + 吸底操作区
  assert.match(html, /<div class="settings-body">/);
  assert.match(html, /<footer class="settings-footer">/);
  assert.match(panelTag, /class="[^"]*settings-panel/);

  // 三个危险操作确认区默认隐藏，且默认焦点由 JS 放到“取消”
  for (const id of [
    'settings-reset-topics-confirm',
    'settings-clear-history-confirm',
    'settings-ai-key-clear-confirm',
    'settings-discard-confirm',
  ]) {
    assert.match(tagWithId(id), /\bhidden\b/, `#${id} 应默认隐藏`);
  }
  assert.match(appJs, /settingsResetTopicsCancel\.focus\(\)/);
  assert.match(appJs, /settingsClearHistoryCancel\.focus\(\)/);
  assert.match(appJs, /settingsAiKeyClearCancel\.focus\(\)/);
  assert.match(appJs, /settingsDiscardCancel\.focus\(\)/);
});

test('UI: 主卡片精简（去冗余页眉/英文标签）与设置页文案、隐私说明、错误语义齐全', () => {
  // 顶部不再保留重复的英文 kicker 与右上角副标题；今日要点不再带英文翻译；空状态不再保留英文 kicker
  assert.equal(html.includes('masthead-kicker'), false);
  assert.equal(html.includes('header-subtitle'), false);
  assert.equal(html.includes('brand-subtitle'), false);
  assert.equal(html.includes('THE BRIEF'), false);
  assert.equal(html.includes('empty-kicker'), false);
  assert.equal(html.includes('WEATHER'), false);
  assert.equal(html.includes('NO BRIEFING'), false);
  assert.match(html, /<span class="eyebrow">天气<\/span>/);
  assert.match(html, /class="eyebrow headline-eyebrow">今日要点<\/p>/);
  assert.match(html, /<span id="holiday-badge"/, '节日徽标仍保留在报头品牌区');

  assert.match(html, /离线模式：AI 摘要仅在在线采集时生效。/);
  assert.match(html, /开启后采集真实新闻\/天气并调用 AI 摘要；关闭时使用离线演示数据。模式变化保存后自动重启本地服务。/);
  assert.match(html, /环境变量 BRIEFING_OFFLINE 非空时覆盖此开关/);
  assert.match(html, /端口、数据目录、代理需改环境变量并重启应用/);
  assert.match(html, /外部后端模式：需自行用环境变量重启外部服务后生效。/);
  assert.match(html, /开启后调用下方接口；关闭时使用本地摘要。接口失败不回退。/);
  assert.match(html, /自动追加 \/chat\/completions/);
  assert.match(html, /interactions\.jsonl/);
  assert.match(html, /preferences\.json/);
  assert.match(html, /settings\.json/);
  assert.match(html, /secrets\/llm-key\.dat/);
  assert.match(html, /仅保存在本机纯文本文件/);
  assert.match(html, /不保存结构化 URL 字段/);
  assert.match(html, /不使用云端推荐或配置服务器/);
  assert.match(html, /在线生成只向 LLM 发送排序后的候选列表，不发送偏好或点击字段。/);
  assert.match(html, /id="settings-topics-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-clear-history-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-ai-base-url-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-ai-model-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-ai-key-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-ai-timeout-error" class="form-error" role="alert"/);
  assert.match(html, /id="settings-save-error"[^>]*role="alert"/);
  assert.match(html, /id="settings-apply-error"[^>]*role="alert"/);
  const testResult = tagWithId('settings-ai-test-result');
  assert.match(testResult, /role="status"/);
  assert.match(testResult, /aria-live="polite"/);
  assert.match(tagWithId('settings-click-stats'), /aria-live="polite"/);
  assert.match(tagWithId('settings-apply-status'), /role="status"/);
  assert.match(tagWithId('settings-ai-key-status'), /role="status"/);

  const formatApp = formatJs + '\n' + appJs + '\n' + html;
  assert.match(formatApp, /请至少选择一项内容偏好/);
  assert.match(formatApp, /请输入合法的 Base URL/);
  assert.match(formatApp, /Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）/);
  assert.match(formatApp, /请输入模型名/);
  assert.match(formatApp, /模型名包含不支持的字符/);
  assert.match(formatApp, /模型名不能超过 128 个字符/);
  assert.match(formatApp, /请求超时需为 1000–120000 之间的整数（毫秒）/);
  assert.match(formatApp, /请输入 API Key/);
  assert.match(formatApp, /API Key 格式无效/);
  assert.match(formatApp, /已标记清除，保存后生效/);
  assert.match(formatApp, /已保存的 Key 无法解密，请重新输入/);
  assert.match(formatApp, /系统无法安全加密保存 Key，请配置环境变量或稍后重试/);
  assert.match(formatApp, /将删除全部 \$\{n\} 条点击记录，且无法恢复。/);
  assert.match(formatApp, /点击历史已清空/);
  assert.match(formatApp, /内容偏好已保存，下次生成生效/);
  assert.match(formatApp, /设置已保存并生效/);
  assert.match(formatApp, /连接成功（模型：/);
  assert.match(formatApp, /正在应用设置并重启本地服务…/);
});

test('UI: API Key 输入为密码框、无回显无持久化，显隐与超时控件属性正确', () => {
  const keyTag = tagWithId('settings-ai-key');
  assert.match(keyTag, /type="password"/);
  assert.match(keyTag, /autocomplete="new-password"/);
  assert.match(keyTag, /spellcheck="false"/);
  assert.match(keyTag, /autocapitalize="off"/);
  assert.match(keyTag, /autocorrect="off"/);
  assert.equal(/\bvalue=/.test(keyTag), false, 'API Key 输入框不得预填任何值');
  const toggleTag = tagWithId('settings-ai-key-toggle');
  assert.match(toggleTag, /aria-pressed="false"/);
  assert.match(toggleTag, /aria-label="显示新输入的 API Key"/);

  const advancedBlock = /<details id="settings-ai-advanced"[\s\S]*?<\/details>/.exec(html)?.[0] || '';
  assert.ok(advancedBlock, '缺少高级折叠区域');
  assert.match(advancedBlock, /<summary[^>]*>高级<\/summary>/);
  assert.match(advancedBlock, /id="settings-ai-timeout"/);
  assert.match(advancedBlock, /inputmode="numeric"/);
  assert.match(advancedBlock, /id="settings-ai-timeout-error"/);
  assert.match(advancedBlock, /id="settings-ai-timeout-override"/);

  const rendererJs = appJs + '\n' + formatJs;
  assert.equal(
    /(?:localStorage|sessionStorage|indexedDB)\s*(?:\.|\[)/.test(rendererJs),
    false,
    '渲染进程不得持久化 API Key/草稿',
  );
  assert.equal(/\.innerHTML\s*=|insertAdjacentHTML|document\.write\s*\(|eval\s*\(/.test(rendererJs + html), false);
  assert.equal(/console\.(log|info|warn|error)\([^)]*key/i.test(appJs), false, '不得在日志中输出 Key');
  assert.ok((appJs.match(/els\.settingsAiKey\.value = ''/g) || []).length >= 3, '关闭/加载/成功保存后应清空 Key 输入');
  assert.equal(/apiKeyAction/.test(appJs), true);
  assert.match(appJs, /api\.saveSettings\(payload\)/);
  assert.match(appJs, /api\.testAiConnection\(payload\)/);
  assert.match(appJs, /api\.clearClickHistory\(\)/);
  assert.match(appJs, /api\.getSettings\(\)/);
  assert.match(appJs, /api\.setSettingsPanelOpen\(Boolean\(open\)\)/);
  assert.match(appJs, /api\.onOpenSettings\(/);
  assert.match(appJs, /api\.onCloseSettings\(/);
  assert.match(appJs, /cancelVoiceIfListening\(\)/);
  assert.match(appJs, /function finishVoiceIfListening\(\)/);
  assert.match(appJs, /api\.finishVoiceInput\(\)/);
  assert.match(html, /id="todo-voice-cancel"/);
  assert.match(appJs, /els\.todoVoiceCancel\.addEventListener\('click', cancelVoiceIfListening\)/);
  assert.match(appJs, /正在结束录音并识别刚才说的话/);
  assert.match(appJs, /handleMainCloseSettings/);
  assert.match(appJs, /els\.app\.inert = true/);
  assert.match(appJs, /function handleFocusTrap/);
  assert.match(appJs, /function getFocusableElements/);
  assert.match(appJs, /typeof error\.message === 'string'/);
  assert.match(appJs, /\.textContent\s*=/);
});

test('UI: CSP/脚本约束保持不变，无内联脚本、内联样式或远程资源', () => {
  const csp =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'";
  const meta = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html);
  assert.ok(meta, '缺少 CSP meta');
  assert.equal(meta[1], csp, 'CSP 不得放宽');

  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)];
  assert.equal(scripts.length, 3, '只允许 format.js、holiday.js 与 app.js 三个脚本');
  assert.deepEqual(
    scripts.map((tag) => (/\bsrc="([^"]+)"/.exec(tag[1]) || [])[1]),
    ['format.js', 'holiday.js', 'app.js'],
    '脚本加载顺序应为 format.js → holiday.js → app.js',
  );
  for (const tag of scripts) {
    assert.match(tag[1], /\bsrc="/, '脚本必须外链本地文件');
    assert.equal(/\bon[a-z]+\s*=/.test(tag[1]), false);
  }
  // 标签属性中不得出现内联事件处理器或内联 style
  const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const openTags = [...htmlWithoutComments.matchAll(/<[a-zA-Z][^>]*>/g)].map((m) => m[0]);
  for (const tag of openTags) {
    assert.equal(/\son[a-z]+\s*=\s*["']/i.test(tag), false, `内联事件处理器: ${tag.slice(0, 80)}`);
    assert.equal(/\sstyle\s*=\s*["']/i.test(tag), false, `内联样式: ${tag.slice(0, 80)}`);
  }
  // 不允许外部资源引用（placeholder/说明文案中的示例 URL 不属于资源引用）
  assert.equal(/<(?:script|link|img|iframe|audio|video|source)\b[^>]*(?:src|href)="https?:\/\//i.test(html), false);
  assert.equal(/@import\s+url|url\(\s*["']?https?:/i.test(css), false);
  assert.equal(/<iframe\b|<object\b|<embed\b/i.test(html), false);
});

test('UI: 设置面板样式仅使用 tokens、无渐变、最小字号 >= 11px、420px 无横向溢出', () => {
  assert.equal(/gradient\s*\(/i.test(css), false, '不得使用渐变');
  const fontSizes = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)].map((m) => Number(m[1]));
  assert.ok(fontSizes.every((size) => size >= 11), '所有字号必须 >= 11px');
  assert.equal(/font-style:\s*italic/.test(css), false);

  const start = css.indexOf('14. 设置面板');
  const end = css.indexOf('15. 减少动态效果');
  assert.ok(start > 0 && end > start, '缺少设置面板样式分区');
  const settingsCss = css.slice(start, end);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(settingsCss), false, '设置样式不得硬编码颜色');
  assert.equal(/\brgba?\(/.test(settingsCss), false, '设置样式不得硬编码 rgba 颜色');
  assert.ok((settingsCss.match(/var\(--color-/g) || []).length >= 20, '设置样式应使用现有颜色 tokens');
  assert.equal(/box-shadow/.test(settingsCss), false, '设置面板不使用厚重阴影');

  for (const selector of [
    '.modal-panel.settings-panel',
    '.settings-header',
    '.settings-body',
    '.settings-footer',
    '.settings-input',
    '.settings-topics',
    '.settings-toggle-row',
    '.switch',
    '.switch-track',
    '.settings-confirm',
    '.settings-discard-layer',
    '.settings-notice',
    '.button.danger',
    '.settings-key-row',
    '.settings-advanced',
  ]) {
    assert.ok(settingsCss.includes(selector), `缺少样式 ${selector}`);
  }

  // 模态层覆盖 .app-header 的拖拽区：必须排除拖动区，否则真实鼠标点击右上角关闭按钮会被 Windows 当作拖动窗口
  const modalRule = /\.modal\s*\{([^}]*)\}/.exec(css)?.[1] || '';
  assert.match(modalRule, /-webkit-app-region:\s*no-drag/);
  const closeRule = /\.settings-close\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(closeRule, /-webkit-app-region:\s*no-drag/);

  const panelRule = /\.modal-panel\.settings-panel\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(panelRule, /display:\s*flex/);
  assert.match(panelRule, /flex-direction:\s*column/);
  assert.match(panelRule, /width:\s*min\(100%,\s*384px\)/);
  assert.match(panelRule, /max-height:\s*calc\(100vh - 36px\)/);
  assert.match(panelRule, /overflow:\s*hidden/);

  const bodyRule = /\.settings-body\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(bodyRule, /min-height:\s*0/);
  assert.match(bodyRule, /overflow-x:\s*hidden/);
  assert.match(bodyRule, /overflow-y:\s*auto/);

  const inputRule = /\.settings-input\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(inputRule, /box-sizing:\s*border-box/);
  assert.match(inputRule, /width:\s*100%/);
  assert.match(inputRule, /min-width:\s*0/);

  const topicsRule = /\.settings-topics\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(topicsRule, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);

  assert.ok((settingsCss.match(/overflow-wrap:\s*anywhere/g) || []).length >= 8, '长 URL/路径/模型名需可换行');
  assert.match(settingsCss, /\.settings-footer-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(settingsCss, /\.settings-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(settingsCss, /\.settings-key-row\s*\{[^}]*min-width:\s*0/);
  assert.match(settingsCss, /\.switch input:focus-visible \+ \.switch-track\s*\{[^}]*outline:\s*2px solid var\(--color-focus\)/);

  // 危险操作按钮禁用态保持中性配色（与基础 .button:disabled 一致，不残留 danger 色）
  const dangerDisabled = /\.button\.danger:disabled\s*\{([^}]*)\}/.exec(settingsCss)?.[1] || '';
  assert.match(dangerDisabled, /color:\s*var\(--color-text-muted\)/);
  assert.match(dangerDisabled, /background:\s*var\(--color-surface-2\)/);
  assert.match(dangerDisabled, /border-color:\s*var\(--color-border\)/);

  // 减少动态效果规则仍在全局生效
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation-duration:\s*0\.01ms !important/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?transition-duration:\s*0\.01ms !important/);
});

test('设置页：环境变量警告、字段来源/生效值提示、部分保存同步与清除标记保护存在', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  assert.ok(html.includes('id="settings-ai-env-warning"'), '缺少环境变量警告容器');
  assert.ok(app.includes('function formatFieldSourceNote'), '缺少字段来源/生效值提示');
  assert.ok(app.includes('formatEnvOverrideNotice(overrides, field)'), '仅环境变量覆盖时显示来源提示');
  assert.equal(app.includes('当前生效值来自设置页'), false, '默认/设置页来源不再重复显示提示行');
  assert.equal(app.includes('当前使用默认值'), false, '默认来源不再重复显示提示行');
  assert.ok(app.includes('function handlePartialSaveState'), '缺少部分保存结果处理');
  assert.ok(app.includes('handlePartialSaveState(data)'), '保存流程应处理 partial 结果');
  assert.ok(app.includes('clearPending'), '清除 Key 标记需在输入清空后保留');
  assert.ok(app.includes('function formatEnvWarning'), '需要将环境变量 warnings 转为可读提示');
  assert.equal(/innerHTML\s*=/.test(app), false);

  // 运行模式开关：保存载荷、来源提示、环境变量覆盖、partial 同步
  assert.ok(html.includes('id="settings-online-mode"'), '缺少在线模式开关');
  assert.ok(app.includes('mode: { offline: Boolean(draft.offline) }'), '保存载荷需包含运行模式');
  assert.ok(app.includes('function renderSettingsModeStatus'), '缺少运行模式生效状态渲染');
  assert.ok(app.includes('由环境变量 BRIEFING_OFFLINE 覆盖'), '缺少运行模式环境变量覆盖提示');
  assert.ok(app.includes('s.baseline.offline = nextBaseline.offline'), 'partial 保存需同步运行模式基线');
  assert.ok(app.includes('settingsOnlineMode.addEventListener'), '缺少在线模式开关监听');
  assert.ok(app.includes('setting.pendingRestart'), '运行模式应区分已保存待重启与当前实际生效');
  assert.ok(app.includes('待重启本地服务'), '待重启状态需要明确提示重新保存重试');
  assert.ok(app.includes('F.formatOfflineNoticeText(ai)'), '离线提示需按状态动态渲染');
  assert.ok(formatJs.includes('function formatOfflineNoticeText'), '缺少离线提示纯函数');
  assert.equal(app.includes('s.savedLocked = true'), false, '重启失败后应允许在同一面板重新保存重试');
  assert.ok(
    /function handleApplyFailedState[\s\S]*?s\.savedLocked = false;/.test(app),
    'handleApplyFailedState 不应锁定保存按钮（需支持同面板重试）',
  );
  const modeCss = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'style.css'), 'utf8');
  assert.match(modeCss, /\.settings-mode-effective\s*\{[^}]*font-weight:\s*var\(--weight-medium\)/s);
  assert.equal(modeCss.includes('var(--font-weight-medium)'), false, '不得引用不存在的字体权重变量');
});

test('UI: 外部后端不声称桌面端推算模式生效，后端停止时提示重启且隐藏离线提示', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const format = fs.readFileSync(path.resolve(__dirname, '..', 'renderer', 'format.js'), 'utf8');
  const modeFn = /function renderSettingsModeStatus\(\)[\s\S]*?\r?\n  \}\r?\n/.exec(app)?.[0] || '';
  assert.ok(modeFn, '缺少 renderSettingsModeStatus');

  // 外部后端：不显示“当前生效：离线/在线模式”，明确仅保存本机偏好并自行重启外部服务
  assert.ok(
    modeFn.includes(
      '外部后端模式：桌面端不管理运行模式，以下开关仅保存偏好，修改后需重启外部服务生效',
    ),
    '外部后端运行模式需明确不代表外部服务实际模式',
  );
  assert.ok(modeFn.includes("const external = ai.externalBackend === true || setting.externalBackend === true;"));
  assert.ok(modeFn.includes('if (external) {'));
  assert.ok(
    modeFn.indexOf('if (external) {') < modeFn.indexOf('当前：${effectiveLabel}'),
    '外部后端分支必须在“当前生效”文案之前返回',
  );
  assert.match(
    modeFn,
    /if \(external\) \{[\s\S]*?settingsOnlineModeOverride[\s\S]*?show\(els\.settingsOnlineModeOverride, false\);[\s\S]*?return;/,
    '外部后端不得显示桌面端推算的环境变量覆盖生效值',
  );
  assert.ok(
    app.includes('ai.externalBackend !== true') &&
      app.includes('F.formatOfflineNoticeText(ai)') &&
      app.includes('settingsExternalNotice'),
    '外部后端隐藏离线提示并保留外部后端提示',
  );
  assert.ok(format.includes("if (external) return '';"), 'formatOfflineNoticeText 外部后端应返回空串');
  assert.ok(
    format.includes('本地服务未运行：AI 摘要仅在线采集时调用；请重新保存设置重试重启本地服务。'),
    '后端停止时离线提示不得再断言当前离线模式',
  );

  // 后端停止/重启失败：模式状态改为提示本地服务未运行并需重新保存重试重启
  assert.ok(modeFn.includes('setting.backendStopped === true'));
  assert.ok(modeFn.includes('本地服务未运行：已保存为${targetLabel}，请重新保存设置重试重启本地服务'));
  const sanitizeFn = /function sanitizeSettingsView\(raw\)[\s\S]*?\r?\n  \}\r?\n/.exec(app)?.[0] || '';
  assert.ok(sanitizeFn.includes('backendStopped'));
  assert.ok(sanitizeFn.includes('effectiveKnown'));
  assert.ok(sanitizeFn.includes('externalBackend'));
  assert.ok(sanitizeFn.includes('pendingRestart: !externalBackend && (offlineSettingRaw.pendingRestart === true || backendStopped)'));
  assert.match(html, /id="settings-external-notice"/);
});
