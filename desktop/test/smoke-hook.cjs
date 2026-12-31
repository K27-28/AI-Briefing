'use strict';

/**
 * 集成冒烟测试钩子（只在 BRIEFING_SMOKE_TEST=1 时由 main.js 加载）。
 *
 * 它在真实的 Electron 渲染进程里驱动界面，验证：
 * - 首屏简报渲染（日期/天气/AQI/标题/新闻/数据源三态/生成时间）；
 * - preload 暴露面与安全边界（无 Node/Electron/token；外链拒绝危险协议）；
 * - 待办的新增、空输入校验、勾选完成、内联编辑、删除（经真实 IPC → 主进程 → 后端）；
 * - 立即刷新：409 冲突提示（模拟后端时）、job 轮询、完成后重新加载 latest/todos、提示更新；
 * - 后端不可用场景（scenario=backend-down）：非白屏降级界面与重试入口。
 *
 * 结果写入 BRIEFING_SMOKE_RESULT_FILE，同时在标准输出打印 SMOKE_TEST_PASSED /
 * SMOKE_TEST_FAILED 标记，供 test/run-smoke.cjs 判断。
 */

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shanghaiDateAfterDays(days) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
  const get = (type) => parts.find((part) => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function envFlag(name) {
  const value = process.env[name];
  return value === '1' || value === 'true';
}

function parseJsonEnv(name) {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function listFilesRecursive(dir) {
  const files = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(dir);
  return files;
}

function scanDirForSecrets(dir, secrets) {
  const hits = [];
  const skipped = [];
  for (const file of listFilesRecursive(dir)) {
    let content;
    try {
      content = fs.readFileSync(file);
    } catch (err) {
      // 运行中的 SQLite/日志可能被后端独占；退出后由 run-smoke/run-packaged-smoke 再次全量扫描。
      skipped.push({ file: path.basename(file), code: err && err.code });
      continue;
    }
    for (const secret of secrets) {
      if (content.includes(Buffer.from(secret, 'utf8'))) hits.push({ file: path.basename(file) });
    }
  }
  return { hits, skipped };
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(new Error(`invalid json from ${url}: ${err.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
  });
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        },
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('control request timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

// 在渲染进程内读取一份结构化 UI 快照（纯读取，不修改界面）。
const READ_UI_SCRIPT = `(() => {
  const q = (id) => document.getElementById(id);
  const text = (id) => { const node = q(id); return node ? (node.textContent || '').trim() : ''; };
  const qtext = (sel) => { const node = document.querySelector(sel); return node ? (node.textContent || '').trim() : ''; };
  const all = (sel) => Array.from(document.querySelectorAll(sel));
  const btn = q('refresh-button');
  return {
    bootstrapped: document.documentElement.dataset.bootstrapped === 'true',
    headline: text('briefing-heading'),
    eveningReminderHidden: q('evening-todo-reminder') ? q('evening-todo-reminder').hidden : true,
    eveningReminderText: text('evening-todo-reminder-text'),
    eveningReminderTone: q('evening-todo-reminder') ? (q('evening-todo-reminder').dataset.tone || '') : '',
    date: text('briefing-date'),
    slot: text('briefing-slot'),
    generated: text('briefing-generated'),
    temp: qtext('[data-testid="weather-temp"]'),
    aqi: qtext('[data-testid="aqi-value"]'),
    weatherState: q('weather-panel') ? (q('weather-panel').dataset.state || '') : '',
    weatherText: q('weather-panel') ? (q('weather-panel').textContent || '').trim() : '',
    briefingViewHidden: q('briefing-view').hidden,
    emptyViewHidden: q('empty-view').hidden,
    emptyTitle: text('empty-title'),
    emptyDetail: text('empty-detail'),
    emptyErrorHidden: q('empty-error').hidden,
    emptyError: text('empty-error'),
    emptyGeneratingHidden: q('empty-generating').hidden,
    emptyGeneratingText: text('empty-generating-text'),
    staleHidden: q('stale-banner').hidden,
    staleText: (q('stale-banner').textContent || '').trim(),
    refreshingHidden: q('refreshing-banner').hidden,
    refreshingText: (q('refreshing-banner').textContent || '').trim(),
    errorHidden: q('briefing-error').hidden,
    errorText: text('briefing-error-text'),
    fatalHidden: q('fatal-state').hidden,
    fatalTitle: ((document.querySelector('#fatal-state .state-title') || {}).textContent || '').trim(),
    fatalDetail: text('fatal-detail'),
    retryDisabled: q('retry-backend-button').disabled,
    openLogsPresent: Boolean(q('open-logs-button')),
    openLogsDisabled: q('open-logs-button') ? q('open-logs-button').disabled : null,
    openLogsText: text('open-logs-button'),
    startupHidden: q('startup-state').hidden,
    workspaceHidden: q('workspace').hidden,
    newsTitles: all('[data-testid="news-title"]').map((n) => (n.textContent || '').trim()),
    newsSources: all('[data-testid="news-source"]').map((n) => (n.textContent || '').trim()),
    sourceChips: all('[data-testid="source-chip"]').map((n) => ({
      status: n.dataset.status || '',
      name: ((n.querySelector('.source-name') || {}).textContent || '').trim(),
      text: ((n.querySelector('.source-text') || {}).textContent || '').trim(),
    })),
    todoItems: all('[data-testid="todo-item"]').map((li) => {
      const checkbox = li.querySelector('[data-testid="todo-checkbox"]');
      const textNode = li.querySelector('[data-testid="todo-text"]');
      const dueNode = li.querySelector('[data-testid="todo-due"]') || li.querySelector('.todo-due');
      const editDueInput = li.querySelector('.todo-edit-due-input');
      return {
        id: li.dataset.todoId || '',
        done: li.dataset.done === 'true',
        pending: li.classList.contains('pending'),
        editing: li.classList.contains('editing'),
        text: textNode ? (textNode.textContent || '') : '',
        due: dueNode ? (dueNode.textContent || '').trim() : '',
        editDueValue: editDueInput ? editDueInput.value : '',
        snooze: Boolean(li.querySelector('[data-testid="todo-snooze"]')),
        checked: Boolean(checkbox && checkbox.checked),
        checkboxDisabled: Boolean(checkbox && checkbox.disabled),
      };
    }),
    todoEmptyHidden: q('todo-empty').hidden,
    todoErrorHidden: q('todo-error').hidden,
    todoErrorText: text('todo-error-text'),
    formErrorHidden: q('todo-form-error').hidden,
    formErrorText: text('todo-form-error'),
    todoInputValue: q('todo-input').value,
    todoDueInputValue: q('todo-due-input') ? q('todo-due-input').value : '',
    todoVoicePresent: Boolean(q('todo-voice')),
    todoVoicePressed: q('todo-voice') ? (q('todo-voice').getAttribute('aria-pressed') || '') : '',
    todoVoiceDisabled: q('todo-voice') ? q('todo-voice').disabled : null,
    todoVoiceLabel: q('todo-voice') ? (q('todo-voice').getAttribute('aria-label') || '') : '',
    todoVoiceCancelHidden: q('todo-voice-cancel') ? q('todo-voice-cancel').hidden : true,
    todoVoiceCancelDisabled: q('todo-voice-cancel') ? q('todo-voice-cancel').disabled : null,
    todoInferHidden: q('todo-infer') ? q('todo-infer').hidden : true,
    todoInferText: text('todo-infer-text'),
    todoInferChipHidden: q('todo-infer-chip') ? q('todo-infer-chip').hidden : true,
    todoDuePanelHidden: q('todo-due-panel') ? q('todo-due-panel').hidden : true,
    voiceStatusHidden: q('voice-status') ? q('voice-status').hidden : true,
    voiceStatusText: text('voice-status'),
    preferencesModalHidden: q('preferences-modal') ? q('preferences-modal').hidden : true,
    settingsModalHidden: q('settings-modal') ? q('settings-modal').hidden : true,
    settingsLoaded: Boolean(q('settings-modal') && !q('settings-modal').hidden && q('settings-form') && !q('settings-form').hidden),
    settingsLoadingHidden: q('settings-loading') ? q('settings-loading').hidden : true,
    settingsLoadErrorHidden: q('settings-load-error') ? q('settings-load-error').hidden : true,
    settingsTopicValues: all('#settings-topics input[type="checkbox"]').filter((c) => c.checked).map((c) => c.value),
    settingsTopicsErrorHidden: q('settings-topics-error') ? q('settings-topics-error').hidden : true,
    settingsTopicsErrorText: text('settings-topics-error'),
    settingsResetTopicsConfirmHidden: q('settings-reset-topics-confirm') ? q('settings-reset-topics-confirm').hidden : true,
    settingsClickPersonalization: q('settings-click-personalization') ? Boolean(q('settings-click-personalization').checked) : null,
    settingsClickStatsText: text('settings-click-stats'),
    settingsClearHistoryDisabled: q('settings-clear-history') ? q('settings-clear-history').disabled : null,
    settingsClearHistoryConfirmHidden: q('settings-clear-history-confirm') ? q('settings-clear-history-confirm').hidden : true,
    settingsClearHistoryConfirmText: text('settings-clear-history-confirm-text'),
    settingsClearHistoryErrorHidden: q('settings-clear-history-error') ? q('settings-clear-history-error').hidden : true,
    settingsDataDirText: text('settings-data-dir'),
    settingsOfflineNoticeHidden: q('settings-offline-notice') ? q('settings-offline-notice').hidden : true,
    settingsExternalNoticeHidden: q('settings-external-notice') ? q('settings-external-notice').hidden : true,
    settingsOnlineModeChecked: q('settings-online-mode') ? Boolean(q('settings-online-mode').checked) : null,
    settingsModeEffectiveText: text('settings-mode-effective'),
    settingsModeOverrideText: text('settings-online-mode-override'),
    settingsModeOverrideHidden: q('settings-online-mode-override') ? q('settings-online-mode-override').hidden : true,
    settingsAiEnabled: q('settings-ai-enabled') ? Boolean(q('settings-ai-enabled').checked) : null,
    settingsAiBaseUrl: q('settings-ai-base-url') ? q('settings-ai-base-url').value : '',
    settingsAiEndpointText: text('settings-ai-endpoint'),
    settingsAiBaseUrlErrorHidden: q('settings-ai-base-url-error') ? q('settings-ai-base-url-error').hidden : true,
    settingsAiBaseUrlErrorText: text('settings-ai-base-url-error'),
    settingsAiModel: q('settings-ai-model') ? q('settings-ai-model').value : '',
    settingsAiModelErrorHidden: q('settings-ai-model-error') ? q('settings-ai-model-error').hidden : true,
    settingsAiKeyValue: q('settings-ai-key') ? q('settings-ai-key').value : '',
    settingsAiKeyType: q('settings-ai-key') ? q('settings-ai-key').type : '',
    settingsAiKeyStatusText: text('settings-ai-key-status'),
    settingsAiKeyClearDisabled: q('settings-ai-key-clear') ? q('settings-ai-key-clear').disabled : null,
    settingsAiKeyClearConfirmHidden: q('settings-ai-key-clear-confirm') ? q('settings-ai-key-clear-confirm').hidden : true,
    settingsAiKeyErrorHidden: q('settings-ai-key-error') ? q('settings-ai-key-error').hidden : true,
    settingsAiKeyErrorText: text('settings-ai-key-error'),
    settingsAiTimeout: q('settings-ai-timeout') ? q('settings-ai-timeout').value : '',
    settingsTestAiDisabled: q('settings-test-ai') ? q('settings-test-ai').disabled : null,
    settingsTestAiLabel: text('settings-test-ai-label'),
    settingsAiTestResultText: text('settings-ai-test-result'),
    settingsSaveDisabled: q('settings-save') ? q('settings-save').disabled : null,
    settingsSaveLabel: text('settings-save'),
    settingsSaveErrorHidden: q('settings-save-error') ? q('settings-save-error').hidden : true,
    settingsSaveErrorText: text('settings-save-error'),
    settingsApplyErrorHidden: q('settings-apply-error') ? q('settings-apply-error').hidden : true,
    settingsApplyErrorText: text('settings-apply-error-text'),
    settingsApplyStatusHidden: q('settings-apply-status') ? q('settings-apply-status').hidden : true,
    settingsApplyStatusText: text('settings-apply-status-text'),
    settingsDiscardConfirmHidden: q('settings-discard-confirm') ? q('settings-discard-confirm').hidden : true,
    settingsPanelOverflow: (() => {
      const p = document.getElementById('settings-panel');
      return p ? p.scrollWidth > p.clientWidth : null;
    })(),
    appInert: Boolean(document.getElementById('app') && document.getElementById('app').inert),
    todoAddDisabled: q('todo-add').disabled,
    todoCountText: text('todos-count'),
    footer: text('footer-status-text'),
    refreshDisabled: btn.disabled,
    refreshLabel: text('refresh-label'),
    refreshBusy: btn.classList.contains('busy'),
    toasts: all('#toast-region .toast').map((n) => (n.textContent || '').trim()),
    bodyTextLength: (document.body.innerText || '').trim().length,
  };
})()`;

function attach(context) {
  const app = context.app;
  const getWindow = context.getWindow;
  const quit = context.quit;

  const scenario = process.env.BRIEFING_SMOKE_SCENARIO || 'happy';
  const resultFile = process.env.BRIEFING_SMOKE_RESULT_FILE || '';
  const checks = [];
  let finished = false;

  const log = (line) => {
    try {
      process.stdout.write(`[smoke] ${line}\n`);
    } catch {
      /* ignore */
    }
  };

  function assert(condition, message) {
    if (!condition) throw new Error(`断言失败：${message}`);
  }

  function record(name) {
    checks.push(name);
    log(`PASS ${name}`);
  }

  async function finish(ok, error) {
    if (finished) return;
    finished = true;
    const message = error ? (error && error.stack ? error.stack : String(error)) : null;
    const payload = { ok, scenario, checks, error: message, at: new Date().toISOString() };
    if (resultFile) {
      try {
        fs.mkdirSync(path.dirname(resultFile), { recursive: true });
        fs.writeFileSync(resultFile, JSON.stringify(payload, null, 2), 'utf8');
      } catch {
        /* ignore */
      }
    }
    if (!ok && resultFile) {
      try {
        const win = getWindow();
        if (win && !win.isDestroyed()) {
          const image = await Promise.race([win.webContents.capturePage(), sleep(1500).then(() => null)]);
          if (image && !image.isEmpty()) {
            fs.writeFileSync(`${resultFile}.fail.png`, image.toPNG());
          }
        }
      } catch {
        /* ignore */
      }
    }
    log(ok ? 'SMOKE_TEST_PASSED' : `SMOKE_TEST_FAILED: ${error && error.message ? error.message : error}`);
    await sleep(120);
    if (typeof quit === 'function') {
      try {
        await quit(ok ? 0 : 1);
        return;
      } catch {
        /* fallthrough */
      }
    }
    app.exit(ok ? 0 : 1);
  }

  async function exec(script) {
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('主窗口不存在或已销毁');
    return win.webContents.executeJavaScript(script, true);
  }

  const readUi = () => exec(READ_UI_SCRIPT);

  // 可选：设置 BRIEFING_SMOKE_SCREENSHOT_DIR 时保存各状态截图，便于人工检查观感。
  const screenshotDir = process.env.BRIEFING_SMOKE_SCREENSHOT_DIR || '';
  async function capture(name) {
    if (!screenshotDir) return;
    try {
      const win = getWindow();
      if (!win || win.isDestroyed()) return;
      // 等待 CSS 过渡（例如按钮 disabled → enabled 的 opacity 过渡）稳定后再截图
      await sleep(220);
      if (win.isDestroyed()) return;
      const image = await win.webContents.capturePage();
      fs.mkdirSync(screenshotDir, { recursive: true });
      fs.writeFileSync(path.join(screenshotDir, `${name}.png`), image.toPNG());
    } catch {
      /* 截图失败不影响测试结果 */
    }
  }

  async function waitFor(description, probe, options = {}) {
    const timeoutMs = options.timeoutMs || 15000;
    const intervalMs = options.intervalMs || 100;
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    for (;;) {
      try {
        const value = await probe();
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待超时（${timeoutMs}ms）：${description}${lastError ? `；最后错误：${lastError.message}` : ''}`);
      }
      await sleep(intervalMs);
    }
  }

  async function waitToastsWithout(text, timeoutMs) {
    await waitFor(
      `toast 提示「${text}」消失`,
      async () => {
        const snap = await readUi();
        return snap.toasts.some((t) => t.includes(text)) ? null : true;
      },
      { timeoutMs: timeoutMs || 7000, intervalMs: 120 },
    );
  }

  // -------------------------------------------------------------------------
  // 打包运行时断言（仅 BRIEFING_SMOKE_EXPECT_PACKAGED=1 时启用）
  // -------------------------------------------------------------------------

  function verifyPackagedRuntime(label, expectedOffline, options = {}) {
    const info = typeof context.getRuntimeInfo === 'function' ? context.getRuntimeInfo() : null;
    assert(info && info.isPackaged === true, `打包自测要求 app.isPackaged=true：${JSON.stringify(info)}`);
    const resources = info.resourcesPath;
    assert(typeof resources === 'string' && resources.length > 0, '缺少 process.resourcesPath');
    const expectedJava = path.join(resources, 'jre', 'bin', 'java.exe');
    const expectedJar = path.join(resources, 'server', 'briefing-server-0.1.0.jar');
    const expectedFixtures = path.join(resources, 'data', 'fixtures');
    const expectedPrompt = options.expectedPrompt || path.join(resources, 'prompts', 'morning.txt');
    const expectedVoiceScript = path.join(resources, 'voice', 'recognize.ps1');
    const expectedVoiceEngineDir = path.join(resources, 'voice');
    const promptSource = options.promptLabel || 'bundled resources';

    assert(info.serverJar === expectedJar, `serverJar 应来自 bundled resources：${info.serverJar}`);
    assert(info.fixturesDir === expectedFixtures, `fixturesDir 应来自 bundled resources：${info.fixturesDir}`);
    assert(info.promptPath === expectedPrompt, `promptPath 应来自 ${promptSource}：${info.promptPath}`);
    assert(info.voiceScriptPath === expectedVoiceScript, `voiceScriptPath 应来自 bundled resources：${info.voiceScriptPath}`);
    assert(info.voiceEngineDir === expectedVoiceEngineDir, `voiceEngineDir 应来自 bundled resources：${info.voiceEngineDir}`);
    assert(path.isAbsolute(info.promptPath), `runtimeInfo.promptPath 应为绝对路径：${info.promptPath}`);
    assert(info.javaPath === expectedJava, `javaPath 应为 bundled JRE：${info.javaPath}`);
    assert(info.cwd === resources, `打包期 cwd 应为 resourcesPath：${info.cwd}`);
    assert(!info.cwd.includes('app.asar'), `cwd 不应指向 app.asar：${info.cwd}`);
    assert(!info.serverJar.includes('app.asar'), `serverJar 不应位于 app.asar：${info.serverJar}`);

    const resourceFiles = [
      ['server jar', expectedJar],
      ['fixture briefing-latest.json', path.join(expectedFixtures, 'briefing-latest.json')],
      ['bundled java.exe', expectedJava],
      ['bundled voice script', expectedVoiceScript],
      ['bundled sherpa-onnx engine', path.join(expectedVoiceEngineDir, 'bin', 'sherpa-onnx-offline.exe')],
      ['bundled onnxruntime.dll', path.join(expectedVoiceEngineDir, 'bin', 'onnxruntime.dll')],
      ['bundled onnxruntime_providers_shared.dll', path.join(expectedVoiceEngineDir, 'bin', 'onnxruntime_providers_shared.dll')],
      ['bundled voice model', path.join(expectedVoiceEngineDir, 'model', 'model.int8.onnx')],
      ['bundled voice tokens', path.join(expectedVoiceEngineDir, 'model', 'tokens.txt')],
    ];
    if (!options.skipPromptExists) resourceFiles.push(['prompt morning.txt', expectedPrompt]);
    for (const [name, file] of resourceFiles) {
      assert(fs.existsSync(file), `打包资源不存在（${name}）：${file}`);
    }

    const launch = typeof context.getLastLaunchInfo === 'function' ? context.getLastLaunchInfo() : null;
    assert(launch, '尚未记录 Java 子进程启动信息');
    assert(launch.javaPath === expectedJava, `实际启动未使用 bundled JRE：${launch.javaPath}`);
    assert(launch.serverJar === expectedJar, `实际启动未使用 bundled server jar：${launch.serverJar}`);
    assert(launch.fixturesDir === expectedFixtures, `实际启动未使用 bundled fixtures：${launch.fixturesDir}`);
    assert(launch.promptPath === expectedPrompt, `传给子进程的 prompt 路径不符（应为 ${expectedPrompt}）：${launch.promptPath}`);
    assert(path.isAbsolute(launch.promptPath), `launchInfo.promptPath 应为绝对路径：${launch.promptPath}`);
    assert(launch.offline === expectedOffline, `子进程 offline 应为 ${expectedOffline}，实际 ${launch.offline}`);
    assert(launch.cwd === resources, `子进程 cwd 应为 resourcesPath：${launch.cwd}`);
    assert(Array.isArray(launch.args) && launch.args[0] === '-jar' && launch.args[1] === expectedJar, `子进程参数应指向 bundled jar：${JSON.stringify(launch.args)}`);
    assert(!Object.keys(launch).some((key) => /token/i.test(key)), '启动诊断信息不得包含令牌字段');
    record(label);
  }

  // -------------------------------------------------------------------------
  // 场景一：正常闭环（mock 或真实 Java 后端）
  // -------------------------------------------------------------------------

  async function runHappy() {
    const expected = parseJsonEnv('BRIEFING_SMOKE_EXPECT') || {};
    const lenient = envFlag('BRIEFING_SMOKE_LENIENT_INITIAL');
    const refreshedHeadline = process.env.BRIEFING_SMOKE_REFRESHED_HEADLINE || '';
    const requireRefreshSuccess = envFlag('BRIEFING_SMOKE_REQUIRE_REFRESH_SUCCESS');
    const controlUrl = process.env.BRIEFING_SMOKE_CONTROL_URL || '';
    const secret = process.env.BRIEFING_SMOKE_SECRET || '';

    // 1. 等待首屏渲染
    const ui = await waitFor(
      '首屏简报渲染完成',
      async () => {
        const snap = await readUi();
        return snap.fatalHidden && !snap.workspaceHidden && !snap.briefingViewHidden && snap.headline ? snap : null;
      },
      { timeoutMs: 60000, intervalMs: 150 },
    );
    record('首屏渲染出简报（非白屏）');

    // F1 回归防护：合法长摘要（≤300 码点）不得被行数截断；临时替换文本后恢复。
    const summaryProbe = await exec(`(() => {
      const target = document.querySelector('[data-testid="news-summary"]');
      if (!target) return { ok: false, reason: 'missing news-summary' };
      const original = target.textContent;
      const longSummary = '长摘要内容'.repeat(40).slice(0, 196);
      target.textContent = longSummary;
      const style = getComputedStyle(target);
      const result = {
        ok: style.webkitLineClamp === 'none' && style.overflow !== 'hidden' && target.scrollHeight <= target.clientHeight + 1,
        webkitLineClamp: style.webkitLineClamp,
        overflow: style.overflow,
        scrollHeight: target.scrollHeight,
        clientHeight: target.clientHeight,
      };
      target.textContent = original;
      return result;
    })()`);
    assert(summaryProbe.ok, `长摘要应完整显示且未被行数截断：${JSON.stringify(summaryProbe)}`);
    record('新闻摘要完整显示，不被行数截断');

    if (envFlag('BRIEFING_SMOKE_EXPECT_PACKAGED')) {
      verifyPackagedRuntime('打包运行时使用 bundled JRE/server/fixtures/prompts 且 cwd=resources', true);
    }

    assert(ui.bootstrapped === true, '页面应完成引导（dataset.bootstrapped）');
    if (!lenient) {
      if (expected.headline) {
        assert(ui.headline === expected.headline, `headline 应为「${expected.headline}」，实际「${ui.headline}」`);
      }
      assert(ui.slot === '晨报', `slot 标签应为“晨报”，实际“${ui.slot}”`);
      assert(ui.date === '2026年12月29日', `日期应显示 2026年12月29日，实际 ${ui.date}`);
      assert(ui.generated.includes('2026-12-29 08:00:31'), `生成时间应包含 2026-12-29 08:00:31，实际 ${ui.generated}`);
      if (expected.tempText) assert(ui.temp === expected.tempText, `温度应为 ${expected.tempText}，实际 ${ui.temp}`);
      if (expected.aqiText) assert(ui.aqi === expected.aqiText, `AQI 应为 ${expected.aqiText}，实际 ${ui.aqi}`);
      assert(ui.staleHidden === true, '正常简报不应显示旧快照警告');
      assert(ui.refreshingHidden === true, '正常简报不应显示“正在刷新”横幅');
      assert(ui.footer.includes('08:00:31'), `底部状态应显示更新时间，实际 ${ui.footer}`);
      if (expected.firstNewsTitle) {
        assert(
          ui.newsTitles[0] === expected.firstNewsTitle,
          `首条新闻标题应为「${expected.firstNewsTitle}」，实际「${ui.newsTitles[0]}」`,
        );
      }
      assert(ui.newsTitles.length >= 2, `应渲染至少 2 条新闻，实际 ${ui.newsTitles.length}`);
      assert(ui.newsSources.includes('Hacker News'), '新闻应显示来源 Hacker News');
      assert(ui.todoEmptyHidden === false, '空待办应显示空状态提示');

      const statuses = new Set(ui.sourceChips.map((c) => c.status));
      assert(
        statuses.has('ok') && statuses.has('empty') && statuses.has('error'),
        `数据源应同时渲染 ok/empty/error 三态，实际 ${JSON.stringify(ui.sourceChips)}`,
      );
      const okChip = ui.sourceChips.find((c) => c.status === 'ok');
      const emptyChip = ui.sourceChips.find((c) => c.status === 'empty');
      const errorChip = ui.sourceChips.find((c) => c.status === 'error');
      assert(okChip.text.includes('正常') && okChip.text.includes('5'), `ok 数据源文案异常：${okChip.text}`);
      assert(emptyChip.text.includes('无内容'), `empty 数据源文案异常：${emptyChip.text}`);
      assert(
        errorChip.text.includes('异常') && errorChip.text.includes('timeout'),
        `error 数据源文案异常：${errorChip.text}`,
      );
      record('简报内容正确：日期/天气/AQI/标题/新闻/来源/数据源三态/生成时间');
    } else {
      assert(ui.headline.length > 0, '应渲染非空 headline');
      assert(ui.date.length > 0 && ui.slot.length > 0 && ui.generated.length > 0, '应渲染日期/slot/生成时间');
      assert(ui.newsTitles.length >= 1, '应渲染至少 1 条新闻');
      assert(ui.sourceChips.length >= 1, '应渲染至少 1 个数据源状态');
      assert(ui.weatherState === 'available' || ui.weatherText.includes('天气暂不可用'), '天气区域应有内容');
      record('真实后端首屏简报已渲染（宽松断言）');
    }
    // 可选截图：BRIEFING_SMOKE_SCREENSHOT_DIR 设置时保存首屏（用于视觉验收）
    await capture('00-happy-initial');

    // 2. preload 暴露面与进程隔离
    const bridge = await exec(`(() => {
      const api = window.briefing || {};
      return {
        keys: Object.keys(api).sort(),
        allFunctions: Object.keys(api).every((k) => typeof api[k] === 'function'),
        hasRequire: typeof window.require !== 'undefined',
        hasProcess: typeof window.process !== 'undefined',
        hasModule: typeof window.module !== 'undefined',
        hasIpcRenderer: 'ipcRenderer' in window,
        tokenishKey: Object.keys(api).some((k) => /token|secret|ipc|http/i.test(k)),
      };
    })()`);
    const expectedKeys = [
      'cancelVoiceInput',
      'clearClickHistory',
      'createTodo',
      'deleteTodo',
      'finishVoiceInput',
      'getBackendStatus',
      'getJob',
      'getLatestBriefing',
      'getPreferences',
      'getSettings',
      'hideWindow',
      'listTodos',
      'notifyReady',
      'onBackendStatus',
      'onCloseSettings',
      'onOpenSettings',
      'onTodoReminderAcknowledged',
      'onVoiceState',
      'onWindowShown',
      'openExternal',
      'openLogs',
      'recordNewsClick',
      'refresh',
      'retryBackend',
      'savePreferences',
      'saveSettings',
      'setSettingsPanelOpen',
      'startVoiceInput',
      'testAiConnection',
      'updateTodo',
    ].sort();
    assert(JSON.stringify(bridge.keys) === JSON.stringify(expectedKeys), `window.briefing 暴露键不符：${JSON.stringify(bridge.keys)}`);
    assert(bridge.allFunctions === true, 'window.briefing 的值应全部为函数');
    assert(
      bridge.hasRequire === false && bridge.hasProcess === false && bridge.hasModule === false && bridge.hasIpcRenderer === false,
      `渲染进程不应能访问 Node/Electron 原始能力：${JSON.stringify(bridge)}`,
    );
    assert(bridge.tokenishKey === false, 'window.briefing 不应暴露 token/ipc/http 相关成员');
    record('preload 暴露有限 API，渲染进程无 Node/Electron/token 权限');

    const latestRes = await exec('window.briefing.getLatestBriefing()');
    assert(
      latestRes && latestRes.ok === true && latestRes.data && latestRes.data.briefing,
      `getLatestBriefing 应返回简报：${JSON.stringify(latestRes)}`,
    );
    assert(latestRes.data.briefing.headline === ui.headline, '桥接 API 返回的 headline 应与页面一致');
    record('window.briefing.getLatestBriefing() 经主进程代理返回统一包络');

    const leak = await exec(`(() => {
      const secret = ${JSON.stringify(secret)};
      let htmlHas = false;
      let storageHas = false;
      try { htmlHas = secret ? document.documentElement.outerHTML.includes(secret) : false; } catch (e) {}
      try { storageHas = secret ? JSON.stringify(window.localStorage).includes(secret) : false; } catch (e) {}
      return { htmlHas, storageHas, globals: Object.keys(window).filter((k) => /token|secret/i.test(k)) };
    })()`);
    if (secret) {
      assert(leak.htmlHas === false && leak.storageHas === false, '页面 DOM/localStorage 中出现令牌');
      assert(!JSON.stringify(latestRes).includes(secret), '桥接返回数据中出现令牌');
    }
    assert(leak.globals.length === 0, `window 上不应出现 token 相关全局变量：${JSON.stringify(leak.globals)}`);
    record('页面与桥接返回值中未发现令牌');

    const blockedUrls = [
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      'ms-msdt:/id PCWDiagnostic',
      'data:text/html,<b>x</b>',
      'mailto:a@b.com',
      'ftp://example.com/a',
    ];
    for (const bad of blockedUrls) {
      const res = await exec(`window.briefing.openExternal(${JSON.stringify(bad)})`);
      assert(
        res && res.ok === false && res.error && res.error.code === 'INVALID_URL',
        `openExternal 应拒绝 ${bad}：${JSON.stringify(res)}`,
      );
    }
    record('openExternal 拒绝全部非 http/https 协议');

    const notifyRes = await exec('window.briefing.notifyReady({ headline: "冒烟测试：简报已更新" })');
    assert(
      notifyRes && notifyRes.ok === true && notifyRes.data && typeof notifyRes.data.shown === 'boolean',
      `notifyReady 应返回 {ok:true,data:{shown}}：${JSON.stringify(notifyRes)}`,
    );
    await sleep(250);
    record('app:notifyReady 经主进程触发系统通知');

    // 2.5 语音键入：点击麦克风 → 聆听 → 识别文本填入输入框（不自动创建待办）
    const voiceText = process.env.BRIEFING_SMOKE_VOICE_TEXT || '';
    const withVoice = await readUi();
    assert(withVoice.todoVoicePresent === true, '待办表单缺少语音键入按钮');
    if (voiceText) {
      await exec(`(() => {
        const input = document.getElementById('todo-input');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('todo-voice').click();
      })()`);
      const readySnap = await waitFor(
        '语音键入进入聆听态',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'true' && !snap.voiceStatusHidden && snap.voiceStatusText.includes('正在聆听')
            ? snap
            : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      record('语音键入：点击麦克风后进入聆听态');
      assert(readySnap.todoVoiceLabel === '结束录音并识别', '聆听后第二次点击应表示结束并识别');
      assert(readySnap.todoVoiceCancelHidden === false, '聆听时应显示明确的取消按钮');
      assert(readySnap.todoVoiceCancelDisabled === false, '聆听时取消按钮应可用');
      // 第二次点击麦克风 = 结束录音并识别，不再取消已有录音。
      await exec("document.getElementById('todo-voice').click()");
      record('语音键入：第二次点击改为结束录音并识别');
      const voiceSnap = await waitFor(
        '语音识别结果填入待办输入框',
        async () => {
          const snap = await readUi();
          return snap.todoInputValue === voiceText &&
            snap.todoVoicePressed === 'false' &&
            snap.voiceStatusText.includes('已填入')
            ? snap
            : null;
        },
        { timeoutMs: 15000, intervalMs: 100 },
      );
      assert(voiceSnap.todoItems.length === 0, `语音键入不应自动创建待办：${JSON.stringify(voiceSnap.todoItems)}`);
      assert(voiceSnap.todoVoiceDisabled === false, '语音结束后按钮应恢复可用');
      record('语音键入：识别文本填入输入框但不自动创建待办');
      await capture('12-voice-input');
      await exec(`(() => {
        const input = document.getElementById('todo-input');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);

      // 明确的取消按钮：丢弃本次录音，不写入输入框；结束后按钮隐藏。
      await exec("document.getElementById('todo-voice').click()");
      const cancelReadySnap = await waitFor(
        '语音键入进入聆听态（取消按钮测试）',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'true' && snap.voiceStatusText.includes('正在聆听') ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      assert(cancelReadySnap.todoVoiceCancelHidden === false, '录音中应显示取消按钮');
      await exec("document.getElementById('todo-voice-cancel').click()");
      const cancelledSnap = await waitFor(
        '点击取消按钮后丢弃本次语音',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'false' &&
            snap.voiceStatusText.includes('已取消') &&
            snap.todoVoiceCancelHidden === true
            ? snap
            : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      assert(cancelledSnap.todoInputValue === '', '点击取消按钮不应写入输入框');
      record('语音键入：取消按钮丢弃录音，不写入输入框');

      // 2.6 聆听中打开设置面板：必须先取消语音，避免结果写入被 inert 的输入框
      await exec("document.getElementById('todo-voice').click()");
      await waitFor(
        '语音键入再次进入聆听态',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'true' && snap.voiceStatusText.includes('正在聆听') ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      await exec("document.getElementById('settings-button').click()");
      await waitFor(
        '设置面板打开并取消在途语音',
        async () => {
          const snap = await readUi();
          return snap.settingsModalHidden === false &&
            snap.todoVoicePressed === 'false' &&
            !snap.voiceStatusHidden &&
            snap.voiceStatusText.includes('已取消')
            ? snap
            : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      const afterModalCancel = await readUi();
      assert(afterModalCancel.todoInputValue === '', '设置面板取消语音后不应写入输入框');
      await exec("document.getElementById('settings-cancel').click()");
      await waitFor(
        '设置面板关闭',
        async () => ((await readUi()).settingsModalHidden === true ? true : null),
        { timeoutMs: 5000, intervalMs: 80 },
      );
      record('语音键入：打开设置面板时取消在途识别且不写入输入框');

      // 2.7 Esc 取消：保留按钮焦点（aria-disabled 而非 disabled），不写入输入框
      await exec(`(() => {
        const input = document.getElementById('todo-input');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const button = document.getElementById('todo-voice');
        button.focus();
        button.click();
      })()`);
      await waitFor(
        '语音键入进入聆听态（Esc 测试）',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'true' && snap.voiceStatusText.includes('正在聆听') ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      await exec(
        "document.getElementById('todo-voice').focus(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));",
      );
      await waitFor(
        'Esc 取消在途语音',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'false' &&
            !snap.voiceStatusHidden &&
            snap.voiceStatusText.includes('已取消')
            ? snap
            : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      const afterEsc = await readUi();
      assert(afterEsc.todoInputValue === '', 'Esc 取消语音不应写入输入框');
      const activeAfterEsc = await exec('document.activeElement && document.activeElement.id');
      assert(activeAfterEsc === 'todo-voice', `取消后应保留语音按钮焦点，实际：${activeAfterEsc}`);
      record('语音键入：Esc 取消并保留按钮焦点');

      // 2.8 输入框已满 500 字：明确提示上限，不能假装已追加
      const fullText = '测'.repeat(500);
      await exec(`(() => {
        const input = document.getElementById('todo-input');
        input.value = ${JSON.stringify(fullText)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('todo-voice').click();
      })()`);
      const fullReadySnap = await waitFor(
        '输入框已满时语音进入聆听态',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'true' && snap.voiceStatusText.includes('正在聆听') ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 50 },
      );
      assert(fullReadySnap.todoVoiceLabel === '结束录音并识别', '输入框已满时第二次点击也应结束并识别');
      await exec("document.getElementById('todo-voice').click()");
      const fullSnap = await waitFor(
        '语音键入在输入框已满时提示上限',
        async () => {
          const snap = await readUi();
          return snap.todoVoicePressed === 'false' &&
            !snap.voiceStatusHidden &&
            snap.voiceStatusText.includes('已达 500 字上限')
            ? snap
            : null;
        },
        { timeoutMs: 15000, intervalMs: 100 },
      );
      assert(fullSnap.todoInputValue === fullText, `输入框满 500 字时内容不应改变：length=${fullSnap.todoInputValue.length}`);
      assert(fullSnap.todoItems.length === 0, '输入框满时不应创建待办');
      record('语音键入：输入框已满 500 字时提示未追加');
      await exec(`(() => {
        const input = document.getElementById('todo-input');
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
    }

    // 2.9 设置页：内容偏好/点击历史/AI 配置/测试连接/保存与 Key 脱敏
    const settingsDataDir = process.env.BRIEFING_DATA_DIR || '';
    if (settingsDataDir) {
      const clickOne = await exec(
        "window.briefing.recordNewsClick({ title: '冒烟点击一', summary: '摘要一', source: '来源' })",
      );
      const clickTwo = await exec(
        "window.briefing.recordNewsClick({ title: '冒烟点击二', summary: '摘要二', source: '来源' })",
      );
      assert(
        clickOne && clickOne.ok === true && clickOne.data && clickOne.data.recorded === true,
        `recordNewsClick 应记录点击：${JSON.stringify(clickOne)}`,
      );
      assert(clickTwo && clickTwo.ok === true && clickTwo.data && clickTwo.data.recorded === true, 'recordNewsClick 第二次应记录');

      const llmRequests = [];
      const smokeKey = 'sk-smoke-secret-key-123456';
      const badKey = 'sk-smoke-wrong-key-000';
      const mockLlm = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody = null;
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = null;
          }
          llmRequests.push({
            method: req.method,
            url: req.url,
            authorization: req.headers.authorization || '',
            body: parsedBody,
          });
          res.setHeader('Content-Type', 'application/json');
          if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: { message: 'not found' } }));
            return;
          }
          if (req.headers.authorization !== `Bearer ${smokeKey}`) {
            res.statusCode = 401;
            res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
            return;
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              id: 'mock-chatcmpl',
              object: 'chat.completion',
              choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
            }),
          );
        });
      });
      await new Promise((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
      const llmPort = mockLlm.address().port;
      const keyFilePath = path.join(settingsDataDir, 'secrets', 'llm-key.dat');
      try {
        await exec("document.getElementById('settings-button').click()");
        await waitFor(
          '设置面板打开并加载完成',
          async () => {
            const snap = await readUi();
            return snap.settingsLoaded && snap.settingsTopicValues.length > 0 ? snap : null;
          },
          { timeoutMs: 10000, intervalMs: 100 },
        );
        let snap = await readUi();
        assert(snap.appInert === true, '设置面板打开时 #app 应为 inert');
        assert(snap.settingsPanelOverflow === false, '设置面板在 420x680 下不应横向溢出');
        assert(snap.settingsDataDirText.includes(settingsDataDir), `设置页应展示只读数据目录：${snap.settingsDataDirText}`);
        assert(snap.settingsClickStatsText.includes('2'), `点击历史应显示 2 条：${snap.settingsClickStatsText}`);
        assert(snap.settingsClickPersonalization === true, '默认应开启点击个性化');
        assert(
          snap.settingsAiEnabled === true &&
            snap.settingsAiBaseUrl === 'https://api.deepseek.com' &&
            snap.settingsAiModel === 'deepseek-chat' &&
            snap.settingsAiTimeout === '20000',
          `AI 默认值不符：${JSON.stringify({ enabled: snap.settingsAiEnabled, baseUrl: snap.settingsAiBaseUrl, model: snap.settingsAiModel, timeout: snap.settingsAiTimeout })}`,
        );
        assert(snap.settingsAiKeyValue === '' && snap.settingsAiKeyType === 'password', 'Key 输入框应为空密码框');
        assert(snap.settingsAiKeyStatusText.includes('未配置'), `未保存 Key 时应显示未配置：${snap.settingsAiKeyStatusText}`);
        await capture('13-settings-panel');
        record('设置页：打开加载默认配置/数据目录/点击统计且无横向溢出');

        // 清空点击历史：取消不改动 → 确认清空后归零、偏好不变
        await exec("document.getElementById('settings-clear-history').click()");
        await waitFor('清空点击历史确认区出现', async () => {
          const s = await readUi();
          return !s.settingsClearHistoryConfirmHidden ? s : null;
        });
        snap = await readUi();
        assert(
          snap.settingsClearHistoryConfirmText.includes('2') &&
            snap.settingsClearHistoryConfirmText.includes('无法恢复'),
          `清空确认文案应包含条数与不可恢复：${snap.settingsClearHistoryConfirmText}`,
        );
        await exec("document.getElementById('settings-clear-history-cancel').click()");
        await waitFor('取消清空点击历史', async () => {
          const s = await readUi();
          return s.settingsClearHistoryConfirmHidden && s.settingsClickStatsText.includes('2') ? s : null;
        });
        await exec("document.getElementById('settings-clear-history').click()");
        await waitFor('清空点击历史确认区再次出现', async () => {
          const s = await readUi();
          return !s.settingsClearHistoryConfirmHidden ? s : null;
        });
        await exec("document.getElementById('settings-clear-history-apply').click()");
        await waitFor(
          '确认清空后统计归零并提示',
          async () => {
            const s = await readUi();
            if (!s.settingsClearHistoryErrorHidden) return null;
            const zero = s.settingsClickStatsText.includes('0') || s.settingsClickStatsText.includes('暂无');
            return zero && s.toasts.some((t) => t.includes('点击历史已清空')) ? s : null;
          },
          { timeoutMs: 6000, intervalMs: 100 },
        );
        assert(fs.existsSync(path.join(settingsDataDir, 'interactions.jsonl')) === false, '清空后 interactions.jsonl 应删除');
        record('设置页：清空点击历史需确认、取消不改动、确认后归零');

        // 空选话题保存 → 行内错误不发 IPC；恢复默认话题确认取消不改动
        await exec(`(() => {
          document.querySelectorAll('#settings-topics input[type="checkbox"]').forEach((c) => { if (c.checked) c.click(); });
          document.getElementById('settings-save').click();
        })()`);
        await waitFor('空选话题保存显示行内错误', async () => {
          const s = await readUi();
          return !s.settingsTopicsErrorHidden && s.settingsTopicsErrorText.includes('请至少选择一项内容偏好') && !s.settingsModalHidden ? s : null;
        });
        await exec("document.getElementById('settings-reset-topics').click()");
        await waitFor('恢复默认话题确认区出现', async () => {
          const s = await readUi();
          return !s.settingsResetTopicsConfirmHidden ? s : null;
        });
        await exec("document.getElementById('settings-reset-topics-cancel').click()");
        await waitFor('取消恢复默认话题', async () => {
          const s = await readUi();
          return s.settingsResetTopicsConfirmHidden && s.settingsTopicValues.length === 0 ? s : null;
        });
        record('设置页：空选话题拒绝保存、恢复默认话题需确认且取消不改动');

        // 保存内容偏好（ai, dev, finance）+ 关闭点击个性化（AI 配置保持默认）
        await exec(`(() => {
          for (const id of ['ai', 'dev', 'finance']) {
            const el = document.querySelector('#settings-topics [data-testid="settings-topic-' + id + '"]');
            if (el && !el.checked) el.click();
          }
          const cp = document.getElementById('settings-click-personalization');
          if (cp.checked) cp.click();
          document.getElementById('settings-save').click();
        })()`);
        await waitFor(
          '保存内容偏好后关闭面板并提示下次生成生效',
          async () => {
            const s = await readUi();
            return s.settingsModalHidden === true && s.toasts.some((t) => t.includes('下次生成生效')) ? s : null;
          },
          { timeoutMs: 10000, intervalMs: 100 },
        );
        const prefsAfterSave = JSON.parse(fs.readFileSync(path.join(settingsDataDir, 'preferences.json'), 'utf8'));
        assert(
          JSON.stringify(prefsAfterSave.topics) === JSON.stringify(['ai', 'dev', 'finance']) &&
            prefsAfterSave.onboarded === true &&
            prefsAfterSave.click_personalization === false,
          `保存后的 preferences.json 不符：${JSON.stringify(prefsAfterSave)}`,
        );
        const clickDisabledRes = await exec(
          "window.briefing.recordNewsClick({ title: '关闭后点击', summary: '', source: '' })",
        );
        assert(
          clickDisabledRes && clickDisabledRes.ok === true && clickDisabledRes.data.recorded === false &&
            fs.existsSync(path.join(settingsDataDir, 'interactions.jsonl')) === false,
          `关闭点击个性化后不应追加记录：${JSON.stringify(clickDisabledRes)}`,
        );
        record('设置页：保存话题与点击个性化开关，关闭后不再记录点击');

        // 重新打开：显示已保存偏好与未保存 Key 状态（绝不回显 Key）
        await exec("document.getElementById('settings-button').click()");
        await waitFor('设置面板重新打开并显示已保存偏好', async () => {
          const s = await readUi();
          return (
            s.settingsLoaded &&
            s.settingsTopicValues.slice().sort().join(',') === 'ai,dev,finance' &&
            s.settingsClickPersonalization === false &&
            s.settingsAiKeyValue === '' &&
            s.settingsAiKeyStatusText.includes('未配置')
          );
        });

        // 非法 Base URL：行内校验，不发请求
        await exec(`(() => {
          const b = document.getElementById('settings-ai-base-url');
          b.value = 'http://example.com';
          b.dispatchEvent(new Event('input', { bubbles: true }));
          const k = document.getElementById('settings-ai-key');
          k.value = ${JSON.stringify(smokeKey)};
          k.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('settings-test-ai').click();
        })()`);
        await waitFor('非法 Base URL 行内报错且不发送请求', async () => {
          const s = await readUi();
          return !s.settingsAiBaseUrlErrorHidden && s.settingsAiBaseUrlErrorText.includes('必须使用 HTTPS') ? s : null;
        });
        assert(llmRequests.length === 0, '非法 Base URL 不应发起测试请求');
        record('设置页：非法 Base URL 行内拦截且不发送请求');

        // 合法草稿测试连接成功；请求只含 ping 合成消息
        await exec(`(() => {
          const b = document.getElementById('settings-ai-base-url');
          b.value = 'http://127.0.0.1:${llmPort}/v1';
          b.dispatchEvent(new Event('input', { bubbles: true }));
          const m = document.getElementById('settings-ai-model');
          m.value = 'mock-model';
          m.dispatchEvent(new Event('input', { bubbles: true }));
          const k = document.getElementById('settings-ai-key');
          k.value = ${JSON.stringify(smokeKey)};
          k.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('settings-test-ai').click();
        })()`);
        await waitFor('测试连接成功并显示模型与耗时', async () => {
          const s = await readUi();
          return (
            s.settingsAiTestResultText.includes('连接成功') &&
            s.settingsAiTestResultText.includes('mock-model') &&
            s.settingsAiTestResultText.includes('ms') &&
            s.settingsTestAiDisabled === false
          );
        }, { timeoutMs: 10000, intervalMs: 100 });
        assert(llmRequests.length === 1, `测试连接应发起 1 次请求：${llmRequests.length}`);
        const req0 = llmRequests[0];
        assert(
          req0.method === 'POST' &&
            req0.url === '/v1/chat/completions' &&
            req0.authorization === `Bearer ${smokeKey}` &&
            req0.body &&
            req0.body.model === 'mock-model' &&
            req0.body.stream === false &&
            req0.body.max_tokens === 1 &&
            Array.isArray(req0.body.messages) &&
            req0.body.messages.length === 1 &&
            req0.body.messages[0].content === 'ping',
          `测试连接请求体/路径/头不符：${JSON.stringify({ method: req0.method, url: req0.url, body: req0.body, hasAuth: Boolean(req0.authorization) })}`,
        );
        const shownKey = await exec(`(() => {
          document.getElementById('settings-ai-key-toggle').click();
          const k = document.getElementById('settings-ai-key');
          const t = document.getElementById('settings-ai-key-toggle');
          const shown = { type: k.type, pressed: t.getAttribute('aria-pressed') };
          t.click();
          return { shown, hidden: { type: k.type, pressed: t.getAttribute('aria-pressed') } };
        })()`);
        assert(
          shownKey.shown.type === 'text' && shownKey.shown.pressed === 'true' &&
            shownKey.hidden.type === 'password' && shownKey.hidden.pressed === 'false',
          `Key 显隐切换不符：${JSON.stringify(shownKey)}`,
        );
        record('设置页：测试连接仅发送 ping 合成消息，成功显示模型/耗时，Key 可显隐');

        // 错误 Key → 401 固定脱敏文案
        await exec(`(() => {
          const k = document.getElementById('settings-ai-key');
          k.value = ${JSON.stringify(badKey)};
          k.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('settings-test-ai').click();
        })()`);
        const failedTest = await waitFor('错误 Key 测试连接显示 401 固定文案', async () => {
          const s = await readUi();
          return s.settingsAiTestResultText.includes('认证失败（HTTP 401）') && s.settingsTestAiDisabled === false ? s : null;
        }, { timeoutMs: 10000, intervalMs: 100 });
        assert(!failedTest.settingsAiTestResultText.includes(badKey), '测试失败结果不应包含 Key');
        assert(llmRequests.length === 2 && llmRequests[1].authorization === `Bearer ${badKey}`, '错误 Key 应发起第二次请求');
        record('设置页：测试连接 401 固定脱敏提示，不泄露 Key');

        // 离线模式保存 AI 配置：延迟生效、不重启后端；settings.json/密文写入，明文 Key 零命中
        await exec(`(() => {
          const k = document.getElementById('settings-ai-key');
          k.value = ${JSON.stringify(smokeKey)};
          k.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('settings-save').click();
        })()`);
        await waitFor('离线模式保存 AI 设置后关闭面板并提示离线生效', async () => {
          const s = await readUi();
          return s.settingsModalHidden === true && s.toasts.some((t) => t.includes('离线模式')) ? s : null;
        }, { timeoutMs: 12000, intervalMs: 100 });
        const settingsFile = JSON.parse(fs.readFileSync(path.join(settingsDataDir, 'settings.json'), 'utf8'));
        assert(
          settingsFile.version === 1 &&
            settingsFile.llm.enabled === true &&
            settingsFile.llm.baseUrl === `http://127.0.0.1:${llmPort}/v1` &&
            settingsFile.llm.model === 'mock-model' &&
            settingsFile.llm.timeoutMs === 20000,
          `settings.json 不符：${JSON.stringify(settingsFile)}`,
        );
        assert(fs.existsSync(keyFilePath), '保存 Key 后应生成密文文件');
        const keyFileBuf = fs.readFileSync(keyFilePath);
        assert(!keyFileBuf.includes(Buffer.from(smokeKey, 'utf8')), '密文文件不得含明文 Key');
        const scanAfterSave = scanDirForSecrets(settingsDataDir, [smokeKey, badKey]);
        assert(scanAfterSave.hits.length === 0, `数据目录文件不得含明文 Key：${JSON.stringify(scanAfterSave.hits)}`);
        const viewAfterSave = await exec('window.briefing.getSettings()');
        assert(
          viewAfterSave && viewAfterSave.ok === true &&
            viewAfterSave.data.ai.apiKey.hasSavedKey === true &&
            viewAfterSave.data.ai.apiKey.keyState === 'saved' &&
            !JSON.stringify(viewAfterSave).includes(smokeKey) &&
            !JSON.stringify(viewAfterSave).includes(badKey),
          `getSettings 返回不应包含 Key 且应标记已保存：${JSON.stringify(viewAfterSave && viewAfterSave.data && viewAfterSave.data.ai && viewAfterSave.data.ai.apiKey)}`,
        );
        record('设置页：离线保存 AI 配置写入 settings.json/密文，明文 Key 不落盘不进视图');

        // 重新打开：不回显 Key、仅显示已保存；清除 Key 需确认，保存后密文删除
        await exec("document.getElementById('settings-button').click()");
        await waitFor('重新打开设置显示已保存 Key 状态且输入为空', async () => {
          const s = await readUi();
          return (
            s.settingsLoaded &&
            s.settingsAiKeyValue === '' &&
            s.settingsAiKeyType === 'password' &&
            s.settingsAiKeyStatusText.includes('已保存') &&
            s.settingsAiKeyClearDisabled === false &&
            s.settingsAiBaseUrl === `http://127.0.0.1:${llmPort}/v1` &&
            s.settingsAiModel === 'mock-model'
          );
        });
        record('设置页：重新打开不回显已保存 Key，仅显示已保存状态');

        await exec("document.getElementById('settings-ai-key-clear').click()");
        await waitFor('清除 Key 确认区出现', async () => {
          const s = await readUi();
          return !s.settingsAiKeyClearConfirmHidden ? s : null;
        });
        await exec("document.getElementById('settings-ai-key-clear-cancel').click()");
        await waitFor('取消清除 Key 后仍保持已保存', async () => {
          const s = await readUi();
          return s.settingsAiKeyClearConfirmHidden && s.settingsAiKeyStatusText.includes('已保存') ? s : null;
        });
        await exec("document.getElementById('settings-ai-key-clear').click()");
        await waitFor('再次打开清除 Key 确认区', async () => {
          const s = await readUi();
          return !s.settingsAiKeyClearConfirmHidden ? s : null;
        });
        await exec("document.getElementById('settings-ai-key-clear-apply').click()");
        await waitFor('标记清除后显示保存后生效状态', async () => {
          const s = await readUi();
          return s.settingsAiKeyClearConfirmHidden && (s.settingsAiKeyStatusText.includes('已标记清除') || s.settingsAiKeyStatusText.includes('保存后')) ? s : null;
        });
        await exec("document.getElementById('settings-save').click()");
        await waitFor('清除 Key 保存后关闭面板', async () => {
          const s = await readUi();
          return s.settingsModalHidden === true ? s : null;
        }, { timeoutMs: 12000, intervalMs: 100 });
        assert(!fs.existsSync(keyFilePath), '清除 Key 保存后密文文件应删除');
        const viewAfterClear = await exec('window.briefing.getSettings()');
        assert(
          viewAfterClear && viewAfterClear.ok === true &&
            viewAfterClear.data.ai.apiKey.hasSavedKey === false &&
            viewAfterClear.data.ai.apiKey.keyState === 'none',
          `清除 Key 后 getSettings 状态不符：${JSON.stringify(viewAfterClear && viewAfterClear.data && viewAfterClear.data.ai && viewAfterClear.data.ai.apiKey)}`,
        );
        record('设置页：清除已保存 Key 需确认、取消不改动、保存后删除密文');

        // 最终全目录扫描：两个假 Key 明文零命中（运行中被占用的 SQLite/日志由 run-smoke 退出后复扫）
        const scanFinal = scanDirForSecrets(settingsDataDir, [smokeKey, badKey]);
        assert(scanFinal.hits.length === 0, `最终扫描发现明文 Key：${JSON.stringify(scanFinal.hits)}`);
        log(`设置页 Key 扫描：检查数据目录完成，运行中跳过 ${scanFinal.skipped.length} 个占用文件（退出后将复扫）`);
        record('设置页：全部流程后数据目录可读文件无明文 Key');
      } finally {
        await new Promise((resolve) => mockLlm.close(resolve));
      }
    }

    // 3. 待办：空校验 → 新增 → 勾选完成 → 内联编辑
    await exec(`(() => {
      const input = document.getElementById('todo-input');
      input.value = '   ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('todo-add').click();
    })()`);
    await waitFor(
      '空待办输入显示校验错误',
      async () => {
        const snap = await readUi();
        return !snap.formErrorHidden && snap.formErrorText.includes('请输入待办内容') && snap.todoItems.length === 0;
      },
      { timeoutMs: 5000, intervalMs: 80 },
    );
    record('待办空输入校验生效');

    const todoText = '冒烟测试：写周报';
    const editedText = '冒烟测试：写周报（已编辑）';
    await exec(`(() => {
      const input = document.getElementById('todo-input');
      input.value = ${JSON.stringify(todoText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('todo-add').click();
    })()`);
    await waitFor(
      '新增待办出现在列表并清空输入框',
      async () => {
        const snap = await readUi();
        return snap.todoItems.some((t) => t.text === todoText) && snap.todoInputValue === '' && snap.todoAddDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    record('新增待办并清空输入框');

    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(todoText)});
      if (item) item.querySelector('[data-testid="todo-checkbox"]').click();
    })()`);
    await waitFor(
      '勾选待办后界面显示已完成',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.text === todoText);
        return item && item.done === true && item.checked === true && item.pending === false && item.checkboxDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    let todosRes = await exec('window.briefing.listTodos()');
    assert(todosRes && todosRes.ok === true && Array.isArray(todosRes.data), `listTodos 应成功：${JSON.stringify(todosRes)}`);
    let saved = todosRes.data.find((t) => t.text === todoText);
    assert(saved && saved.done === true, `勾选状态应已通过 PATCH 持久化：${JSON.stringify(todosRes.data)}`);
    record('勾选完成（PATCH done）并持久化');

    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(todoText)});
      if (item) item.querySelector('[data-testid="todo-edit"]').click();
    })()`);
    await waitFor(
      '进入内联编辑模式',
      async () => (await readUi()).todoItems.some((t) => t.editing),
      { timeoutMs: 5000, intervalMs: 80 },
    );
    await exec(`(() => {
      const input = document.querySelector('.todo-edit-input');
      input.value = ${JSON.stringify(editedText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="todo-save"]').click();
    })()`);
    await waitFor(
      '编辑保存成功',
      async () => {
        const snap = await readUi();
        return snap.todoItems.some((t) => t.text === editedText && t.done === true && !t.editing && !t.pending) ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    todosRes = await exec('window.briefing.listTodos()');
    saved = todosRes.data.find((t) => t.text === editedText);
    assert(saved && saved.done === true, `编辑后的文本应已持久化：${JSON.stringify(todosRes.data)}`);
    record('内联编辑待办（PATCH text）并持久化');

    // 4. 409 冲突提示（仅模拟后端可通过控制端点强制下一次 generate 返回 409）
    if (controlUrl) {
      const ctrl = await postJson(`${controlUrl}/__mock/force-conflict`, {});
      assert(ctrl.status === 200, `设置冲突标记失败：HTTP ${ctrl.status}`);
      await exec("document.getElementById('refresh-button').click()");
      await waitFor(
        '409 冲突提示出现',
        async () => {
          const snap = await readUi();
          return snap.toasts.some((t) => t.includes('已有生成任务正在进行')) ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 60 },
      );
      await waitFor(
        '冲突后按钮恢复可用',
        async () => {
          const snap = await readUi();
          return snap.refreshDisabled === false && !snap.refreshBusy && snap.refreshLabel.includes('立即刷新') ? snap : null;
        },
        { timeoutMs: 5000, intervalMs: 80 },
      );
      await waitToastsWithout('已有生成任务正在进行', 7000);
      record('generate 返回 409 时显示冲突提示且按钮恢复可用');
    }

    // 5. 正常手动刷新
    await waitFor(
      '进入可手动刷新的稳定状态',
      async () => {
        const snap = await readUi();
        return snap.refreshDisabled === false && snap.refreshingHidden === true ? snap : null;
      },
      { timeoutMs: lenient ? 105000 : 15000, intervalMs: 150 },
    );

    let accepted = false;
    let conflictSeen = false;
    for (let attempt = 0; attempt < 4 && !accepted; attempt += 1) {
      await exec("document.getElementById('refresh-button').click()");
      const outcome = await waitFor(
        '刷新请求被受理或提示冲突',
        async () => {
          const snap = await readUi();
          if (snap.refreshDisabled && snap.refreshLabel.includes('生成中')) return { kind: 'accepted' };
          if (snap.toasts.some((t) => t.includes('已有生成任务正在进行'))) return { kind: 'conflict', snap };
          if (snap.toasts.some((t) => t.includes('触发刷新失败'))) return { kind: 'error', snap };
          return null;
        },
        { timeoutMs: 10000, intervalMs: 60 },
      );
      if (outcome.kind === 'accepted') {
        accepted = true;
        break;
      }
      if (outcome.kind === 'conflict') {
        conflictSeen = true;
        await waitFor(
          '等待已有生成任务结束并回到稳定状态',
          async () => {
            const snap = await readUi();
            return snap.refreshDisabled === false && snap.refreshingHidden === true ? snap : null;
          },
          { timeoutMs: 105000, intervalMs: 200 },
        );
        await waitToastsWithout('已有生成任务正在进行', 7000);
        continue;
      }
      throw new Error(`触发刷新失败：${JSON.stringify(outcome.snap && outcome.snap.toasts)}`);
    }
    assert(accepted, '手动刷新请求未被受理');
    record(conflictSeen ? '已有任务运行时先等待其结束，再成功受理手动刷新' : '点击“立即刷新”后按钮禁用并显示“生成中…”');

    const after = await waitFor(
      '生成完成、重新加载数据并恢复按钮',
      async () => {
        const snap = await readUi();
        return snap.refreshDisabled === false && !snap.refreshBusy ? snap : null;
      },
      { timeoutMs: 105000, intervalMs: 150 },
    );

    if (requireRefreshSuccess) {
      assert(after.staleHidden === true, `刷新应成功，但界面显示旧快照警告：${after.staleText}`);
      assert(after.emptyViewHidden === true && after.briefingViewHidden === false, '刷新成功后应展示简报视图');
    }
    if (refreshedHeadline) {
      assert(after.headline === refreshedHeadline, `刷新后 headline 应为「${refreshedHeadline}」，实际「${after.headline}」`);
      assert(after.slot === '手动刷新', `手动刷新后 slot 标签应为“手动刷新”，实际“${after.slot}”`);
      assert(after.generated.includes('2026-12-29 14:30:08'), `刷新后生成时间应为 2026-12-29 14:30:08，实际 ${after.generated}`);
      assert(after.footer.includes('14:30:08'), `刷新后底部状态应显示 14:30:08，实际 ${after.footer}`);
    }
    if (requireRefreshSuccess) {
      let successToastSeen = after.toasts.some((t) => t.includes('简报已更新'));
      if (!successToastSeen) {
        successToastSeen = await waitFor(
          '“简报已更新”提示出现',
          async () => ((await readUi()).toasts.some((t) => t.includes('简报已更新')) ? true : null),
          { timeoutMs: 2000, intervalMs: 80 },
        ).catch(() => false);
      }
      assert(successToastSeen === true, `刷新成功后应提示“简报已更新”，当前 toasts=${JSON.stringify(after.toasts)}`);
    }
    assert(
      after.todoItems.some((t) => t.text === editedText && t.done === true),
      `刷新后应重新加载待办并保留已有数据：${JSON.stringify(after.todoItems)}`,
    );
    record('刷新成功：job 轮询完成、重新加载 latest/todos、恢复按钮并提示更新');

    // 6. 删除待办
    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(editedText)});
      if (item) item.querySelector('[data-testid="todo-delete"]').click();
    })()`);
    await waitFor(
      '删除待办后列表为空并显示空状态',
      async () => {
        const snap = await readUi();
        return snap.todoItems.length === 0 && snap.todoEmptyHidden === false ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const finalTodos = await exec('window.briefing.listTodos()');
    assert(
      finalTodos && finalTodos.ok === true && Array.isArray(finalTodos.data) && finalTodos.data.length === 0,
      `删除后后端待办应为空：${JSON.stringify(finalTodos)}`,
    );
    record('删除待办并同步后端');

    // 7. 限时待办：本地校验过去时间 → 创建未来截止（北京时间）→ 编辑清空截止 → 删除清理
    const timedText = '冒烟测试：限时待办';
    await exec(`(() => {
      const input = document.getElementById('todo-input');
      const due = document.getElementById('todo-due-input');
      input.value = ${JSON.stringify(timedText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      due.value = '2020-01-01T09:00';
      due.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('todo-add').click();
    })()`);
    await waitFor(
      '过去截止时间在本地被拒绝并聚焦截止输入框',
      async () => {
        const snap = await readUi();
        return !snap.formErrorHidden &&
          snap.formErrorText.includes('截止时间必须晚于当前时间') &&
          snap.todoItems.length === 0
          ? snap
          : null;
      },
      { timeoutMs: 5000, intervalMs: 80 },
    );
    const focusedAfterPastDue = await exec('document.activeElement && document.activeElement.id');
    assert(focusedAfterPastDue === 'todo-due-input', `校验失败应聚焦截止输入框，实际：${focusedAfterPastDue}`);
    record('限时待办：过去截止时间本地提示并聚焦截止输入框（不触达后端）');

    await exec(`(() => {
      const input = document.getElementById('todo-input');
      const due = document.getElementById('todo-due-input');
      input.value = ${JSON.stringify(timedText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      due.value = '2030-01-01T09:00';
      due.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('todo-add').click();
    })()`);
    const timedSnap = await waitFor(
      '新增限时待办并显示截止/提醒时间',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.text === timedText);
        return item &&
          item.due.includes('09:00 截止') &&
          item.due.includes('08:45 提醒') &&
          snap.todoInputValue === '' &&
          snap.todoDueInputValue === '' &&
          snap.todoAddDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const createdTimedTodos = await exec('window.briefing.listTodos()');
    assert(
      createdTimedTodos && createdTimedTodos.ok === true && Array.isArray(createdTimedTodos.data),
      `listTodos 应成功：${JSON.stringify(createdTimedTodos)}`,
    );
    const createdTimed = createdTimedTodos.data.find((t) => t.text === timedText);
    assert(
      createdTimed && createdTimed.due_at === '2030-01-01T09:00:00.000+08:00',
      `创建限时待办应提交 due_at（+08:00）：${JSON.stringify(createdTimed)}`,
    );
    assert(
      createdTimed.reminder_at === '2030-01-01T08:45:00.000+08:00',
      `后端应返回默认提前 15 分钟的 reminder_at：${JSON.stringify(createdTimed)}`,
    );
    assert(
      createdTimed.due_date === '2030-01-01',
      `使用 due_at 创建时 due_date 应派生为 Asia/Shanghai 业务日期：${JSON.stringify(createdTimed)}`,
    );
    record('限时待办：创建提交 due_at（+08:00），列表显示截止与提醒时间并清空表单');
    if (screenshotDir) await waitToastsWithout('简报已更新', 7000);
    await exec("document.getElementById('todos-region').scrollIntoView({ block: 'end' });");
    await capture('10-timed-todo-list');

    // 编辑：预填当前 due_at（YYYY-MM-DDTHH:mm），清空后保存只发送 due_at: null
    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(timedText)});
      if (item) item.querySelector('[data-testid="todo-edit"]').click();
    })()`);
    await waitFor(
      '进入限时待办编辑模式并预填截止时间',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.editing);
        return item && item.editDueValue === '2030-01-01T09:00' ? snap : null;
      },
      { timeoutMs: 5000, intervalMs: 80 },
    );
    await exec("document.querySelector('.todo-item.editing').scrollIntoView({ block: 'end' });");
    await capture('11-timed-todo-edit');
    await exec(`(() => {
      const dueInput = document.querySelector('.todo-edit-due-input');
      dueInput.value = '';
      dueInput.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="todo-save"]').click();
    })()`);
    await waitFor(
      '编辑清空截止时间后保存成功',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.text === timedText);
        return item && !item.editing && !item.pending && item.due === '' ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const afterEditTimedTodos = await exec('window.briefing.listTodos()');
    assert(
      afterEditTimedTodos && afterEditTimedTodos.ok === true && Array.isArray(afterEditTimedTodos.data),
      `编辑后 listTodos 应成功：${JSON.stringify(afterEditTimedTodos)}`,
    );
    const editedTimed = afterEditTimedTodos.data.find((t) => t.text === timedText);
    assert(editedTimed && editedTimed.due_at === null, `清空截止后 due_at 应为 null：${JSON.stringify(editedTimed)}`);
    assert(
      editedTimed && editedTimed.reminder_at === null,
      `清空截止后 reminder_at 应为 null：${JSON.stringify(editedTimed)}`,
    );
    assert(
      editedTimed && editedTimed.due_date === null,
      `清空截止后派生 due_date 也应清空：${JSON.stringify(editedTimed)}`,
    );
    record('限时待办：编辑预填当前截止，清空后 PATCH due_at=null 并清除提醒');

    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(timedText)});
      if (item) item.querySelector('[data-testid="todo-delete"]').click();
    })()`);
    await waitFor(
      '删除限时待办后列表为空',
      async () => {
        const snap = await readUi();
        return snap.todoItems.length === 0 && snap.todoEmptyHidden === false ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const afterTimedTodos = await exec('window.briefing.listTodos()');
    assert(
      afterTimedTodos && afterTimedTodos.ok === true && Array.isArray(afterTimedTodos.data) && afterTimedTodos.data.length === 0,
      `清理后后端待办应为空：${JSON.stringify(afterTimedTodos)}`,
    );
    record('删除限时待办并同步后端（最终待办为空）');

    // 7.1 方案 A：本地推断时间预览 → 创建、间隔提醒、稍后提醒
    const naturalText = '明天下午三点前提交周报';
    await exec(`(() => {
      const input = document.getElementById('todo-input');
      input.value = ${JSON.stringify(naturalText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const inferred = await waitFor(
      '自然语言输入出现待办时间推断预览',
      async () => {
        const snap = await readUi();
        return (
          snap.todoInferHidden === false &&
          snap.todoInferText.includes('明天 15:00') &&
          snap.todoInferText.includes('提前 15 分钟') &&
          snap.todoInferChipHidden === false &&
          snap.todoDuePanelHidden === true
        )
          ? snap
          : null;
      },
      { timeoutMs: 5000, intervalMs: 80 },
    );
    assert(inferred.todoInferText.includes('截止'), '预览应明确显示推断的截止时间');
    await capture('14-natural-inference-preview');
    record('自然语言待办：输入时显示“明天 15:00”推断与提前 15 分钟提醒');
    await exec("document.getElementById('todo-add').click()");
    const naturalAdded = await waitFor(
      '自然语言待办按推断的截止时间保存',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.text === naturalText);
        return item && item.due.includes('15:00 截止') && item.due.includes('提前 15 分钟') ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    assert(naturalAdded.todoInferHidden === true, '提交后应清空推断预览');
    assert(
      naturalAdded.todoItems.find((t) => t.text === naturalText).snooze === false,
      '尚未到提醒时间的 due 待办不应提前显示“10 分钟后提醒我”',
    );
    const naturalList = await exec('window.briefing.listTodos()');
    const naturalTodo = naturalList.data.find((t) => t.text === naturalText);
    assert(naturalTodo && naturalTodo.reminder_mode === 'due', '应保存为截止前提醒');
    assert(naturalTodo.reminder_lead_minutes === 15, '自然语言推断应默认提前 15 分钟');
    assert(String(naturalTodo.due_at).endsWith('15:00:00.000+08:00'), '应保存推断出的 due_at');
    record('自然语言待办：高置信度时间保存为截止前提醒');
    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(naturalText)});
      if (item) item.querySelector('[data-testid="todo-delete"]').click();
    })()`);
    await waitFor('删除推断时间待办', async () => ((await readUi()).todoItems.length === 0 ? true : null), {
      timeoutMs: 5000,
      intervalMs: 80,
    });

    const vagueText = '明天交报销单';
    const expectedVagueDueDate = shanghaiDateAfterDays(1);
    await exec(`(() => {
      const input = document.getElementById('todo-input');
      input.value = ${JSON.stringify(vagueText)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const vagueInferred = await waitFor(
      '只有日期时显示模糊到期与间隔提醒',
      async () => {
        const snap = await readUi();
        return snap.todoInferText.includes('模糊') && snap.todoInferText.includes('每 4 小时') ? snap : null;
      },
      { timeoutMs: 5000, intervalMs: 80 },
    );
    assert(vagueInferred.todoDuePanelHidden === true, '自动推断无需展开手动截止面板');
    await exec("document.getElementById('todo-add').click()");
    const vagueAdded = await waitFor(
      '模糊日期待办以间隔提醒保存',
      async () => {
        const snap = await readUi();
        const item = snap.todoItems.find((t) => t.text === vagueText);
        return item && item.due.includes('每 4 小时') && item.due.includes('模糊') ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    assert(vagueAdded.todoItems.length === 1, '应只添加当前这条待办');
    assert(vagueAdded.todoItems[0].snooze === true, 'interval 待办应可重新安排为 10 分钟后提醒');
    const vagueList = await exec('window.briefing.listTodos()');
    const vagueTodo = vagueList.data.find((t) => t.text === vagueText);
    assert(vagueTodo && vagueTodo.due_at === null, '模糊日期不应伪造精确 due_at');
    assert(vagueTodo.reminder_mode === 'interval', '模糊日期应使用间隔提醒');
    assert(vagueTodo.reminder_interval_minutes === 240, '默认每 4 小时提醒');
    assert(
      vagueTodo.due_date === expectedVagueDueDate,
      `模糊日期应保留为明天的上海日期 ${expectedVagueDueDate}，实际：${vagueTodo.due_date}`,
    );
    await capture('15-fuzzy-interval-reminder');
    record('模糊日期待办：只记录日期，不伪造精确截止；每 4 小时提醒');

    const beforeSnooze = Date.parse(vagueTodo.reminder_at);
    await exec("document.querySelector('[data-testid=\"todo-snooze\"]').click()");
    await waitFor(
      '点击稍后提醒后更新下次提醒时间',
      async () => {
        const res = await exec('window.briefing.listTodos()');
        const todo = res && res.ok && Array.isArray(res.data)
          ? res.data.find((t) => t.text === vagueText)
          : null;
        return todo && Date.parse(todo.reminder_at) !== beforeSnooze && Date.parse(todo.reminder_at) > Date.now()
          ? todo
          : null;
      },
      { timeoutMs: 5000, intervalMs: 100 },
    );
    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === ${JSON.stringify(vagueText)});
      if (item) item.querySelector('[data-testid="todo-delete"]').click();
    })()`);
    await waitFor('清理自然语言待办', async () => ((await readUi()).todoItems.length === 0 ? true : null), {
      timeoutMs: 5000,
      intervalMs: 80,
    });
    record('稍后提醒：10 分钟后再提醒，仍保留模糊日期与间隔策略');
  }

  // -------------------------------------------------------------------------
  // 场景二：后端不可用（降级界面 + 重试入口）
  // -------------------------------------------------------------------------

  async function runBackendDown() {
    const ui = await waitFor(
      '后端不可用降级界面出现',
      async () => {
        const snap = await readUi();
        return !snap.fatalHidden &&
          snap.workspaceHidden === true &&
          snap.fatalDetail.length > 0 &&
          snap.retryDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 20000, intervalMs: 100 },
    );
    assert(ui.fatalTitle === '后端不可用', `降级标题应为“后端不可用”，实际“${ui.fatalTitle}”`);
    assert(ui.bodyTextLength > 10, '降级界面不应为空白');
    assert(ui.startupHidden === true, '降级时不应继续显示启动面板');
    assert(ui.openLogsPresent === true, '失败面板缺少“查看日志”按钮');
    assert(ui.openLogsDisabled === false, '“查看日志”按钮应可点击');
    assert(ui.openLogsText.includes('查看日志'), `“查看日志”按钮文案不符：${ui.openLogsText}`);
    await capture('09-backend-down');
    record('后端不可用时显示明确降级界面（非白屏），包含“重试”和“查看日志”入口');

    // “查看日志”：点击按钮与直接调用 preload API 都应成功；烟雾测试下不拉起外部编辑器，只创建日志文件。
    const dataDir = process.env.BRIEFING_DATA_DIR || '';
    const logPath = dataDir ? path.join(dataDir, 'logs', 'server.log') : '';
    await exec("document.getElementById('open-logs-button').click()");
    if (logPath) {
      await waitFor(
        '点击“查看日志”后创建 server.log',
        async () => fs.existsSync(logPath),
        { timeoutMs: 4000, intervalMs: 80 },
      );
    }
    const logsRes = await exec('window.briefing.openLogs()');
    assert(
      logsRes && logsRes.ok === true && logsRes.data && logsRes.data.opened === true,
      `window.briefing.openLogs() 应返回 {ok:true,data:{opened:true}}：${JSON.stringify(logsRes)}`,
    );
    if (logPath) {
      assert(fs.existsSync(logPath), `日志文件应存在：${logPath}`);
      const logText = fs.readFileSync(logPath, 'utf8');
      const token = process.env.BRIEFING_LOCAL_TOKEN || '';
      if (token) assert(!logText.includes(token), '日志文件中不得出现本地令牌');
    }
    record('“查看日志”按钮/API 创建日志文件并返回成功（自动化测试不弹窗）');

    await exec("document.getElementById('retry-backend-button').click()");
    await sleep(150);
    const during = await readUi();
    assert(during.fatalHidden === false || during.startupHidden === false, '点击重试后应显示启动中或后端不可用界面');
    await waitFor(
      '重试后仍显示后端不可用且可再次重试',
      async () => {
        const snap = await readUi();
        return !snap.fatalHidden &&
          snap.fatalTitle === '后端不可用' &&
          snap.fatalDetail.length > 0 &&
          snap.retryDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 20000, intervalMs: 100 },
    );
    record('点击“重试”会重新尝试启动后端，失败后仍可再次重试');
  }

  // -------------------------------------------------------------------------
  // 场景三：逐一切换 latest fixture，验证所有展示状态（模拟后端）
  // -------------------------------------------------------------------------

  async function runStates() {
    const fixtures = parseJsonEnv('BRIEFING_SMOKE_FIXTURES') || {};
    const controlUrl = process.env.BRIEFING_SMOKE_CONTROL_URL || '';
    assert(controlUrl.length > 0, 'states 场景需要 BRIEFING_SMOKE_CONTROL_URL');
    for (const key of ['ready', 'stale', 'running', 'evening', 'manual', 'empty', 'failed-no-snapshot', 'running-no-snapshot']) {
      assert(fixtures[key] && typeof fixtures[key] === 'object', `states 场景缺少 fixture：${key}`);
    }

    const setLatestRaw = async (data) => {
      const res = await postJson(`${controlUrl}/__mock/set-latest`, { latest: data });
      assert(res.status === 200, `设置 latest 失败：HTTP ${res.status} ${res.body}`);
    };
    const setLatest = (key) => setLatestRaw(fixtures[key]);
    const setTodos = async (todos) => {
      const res = await postJson(`${controlUrl}/__mock/set-todos`, { todos });
      assert(res.status === 200, `设置待办列表失败：HTTP ${res.status} ${res.body}`);
    };
    const reload = () => {
      const win = getWindow();
      assert(win && !win.isDestroyed(), '窗口不存在');
      win.webContents.reload();
    };
    const waitState = (description, probe, timeoutMs) =>
      waitFor(
        description,
        async () => {
          const snap = await readUi();
          return snap.bootstrapped ? probe(snap) : null;
        },
        { timeoutMs: timeoutMs || 8000, intervalMs: 100 },
      );

    const initialSnap = await waitFor(
      'states：初始 ready 渲染完成',
      async () => {
        const snap = await readUi();
        return snap.bootstrapped && !snap.briefingViewHidden && snap.headline ? snap : null;
      },
      { timeoutMs: 30000, intervalMs: 150 },
    );
    // 非晚报（晨报）不显示晚报待办提醒
    assert(
      initialSnap.eveningReminderHidden === true && initialSnap.eveningReminderText === '',
      `非晚报不应显示待办提醒：${JSON.stringify({ hidden: initialSnap.eveningReminderHidden, text: initialSnap.eveningReminderText })}`,
    );

    // 1) stale：旧快照 + 失败提示 + 原 generated_at + AQI 暂无
    await setLatest('stale');
    reload();
    let snap = await waitState('stale 状态', (s) => (!s.staleHidden && s.headline && s.slot === '晨报' ? s : null));
    assert(snap.staleText.includes('本次更新失败，当前显示的是上一份简报'), `stale 提示文案不符：${snap.staleText}`);
    assert(snap.staleText.includes('LLM 返回无法解析'), `stale 应展示失败原因：${snap.staleText}`);
    assert(snap.generated.includes('2026-12-29 08:00:31'), `stale 应保留旧 generated_at：${snap.generated}`);
    assert(snap.aqi === '暂无', `AQI 不可用时应显示“暂无”而不是 0，实际：${snap.aqi}`);
    assert(snap.weatherState === 'available', 'stale 中天气可用，应正常显示天气');
    assert(snap.footer.includes('上次更新失败'), `stale 底部状态应为上次更新失败：${snap.footer}`);
    assert(snap.refreshDisabled === false, 'stale 状态应允许立即刷新');
    assert(snap.refreshingHidden === true, 'stale 不应显示刷新中横幅');
    assert(snap.newsTitles.length === 1, 'stale 应保留旧快照的 1 条新闻');
    assert(snap.headline === fixtures.stale.briefing.headline, 'stale 应展示旧快照 headline');
    await capture('01-stale');
    record('状态 stale：显示“本次更新失败，当前显示的是上一份简报”、失败原因、旧生成时间，AQI 显示“暂无”');

    // 2) running（有快照 + 正在刷新）：刷新横幅 + 旧内容保留 + 自动轮询恢复
    await setLatest('running');
    reload();
    snap = await waitState('running（有快照）状态', (s) => (!s.refreshingHidden && s.headline && s.refreshDisabled ? s : null));
    assert(snap.refreshingText.includes('正在刷新简报'), `刷新横幅应显示“正在刷新简报…”：${snap.refreshingText}`);
    assert(snap.headline === fixtures.running.briefing.headline, '刷新期间应保留旧快照 headline');
    assert(snap.generated.includes('2026-12-29 08:00:31'), '刷新期间应保留旧 generated_at');
    assert(snap.staleHidden === true, '有快照且 running 时不应显示失败警告');
    assert(snap.refreshLabel.includes('生成中') && snap.refreshBusy === true, '刷新期间按钮应禁用并显示“生成中…”');
    assert(snap.footer.includes('正在刷新'), `刷新期间底部状态应提示正在刷新：${snap.footer}`);
    await capture('02-refreshing');
    await setLatest('ready');
    snap = await waitState(
      'running 通过自动轮询恢复为 ready',
      (s) =>
        s.refreshingHidden &&
        s.headline === fixtures.ready.briefing.headline &&
        s.refreshDisabled === false &&
        s.footer.includes('更新于 08:00:31')
          ? s
          : null,
      8000,
    );
    record('状态 running（有快照）：显示“正在刷新简报…”，按钮禁用，随后自动轮询恢复为最新简报');

    // 3) evening：天气不可用 + 晚报 + 晚报待办提醒（本地模板，依据待办完成数）
    const eveningTodos = [
      {
        id: 1,
        text: '准备周报',
        done: false,
        due_date: '2026-12-29',
        created_at: '2026-12-29T08:10:00+08:00',
        updated_at: '2026-12-29T08:10:00+08:00',
      },
      {
        id: 2,
        text: '整理会议纪要',
        done: true,
        due_date: null,
        created_at: '2026-12-29T08:20:00+08:00',
        updated_at: '2026-12-29T09:00:00+08:00',
      },
    ];
    await setTodos(eveningTodos);
    await setLatest('evening');
    reload();
    snap = await waitState(
      'evening 状态（含晚报待办提醒）',
      (s) => (s.headline === fixtures.evening.briefing.headline && !s.briefingViewHidden && !s.eveningReminderHidden ? s : null),
    );
    assert(snap.slot === '晚报', `evening 的 slot 标签应为“晚报”：${snap.slot}`);
    assert(snap.date === '2026年12月29日', `evening 日期显示异常：${snap.date}`);
    assert(snap.weatherState === 'unavailable' && snap.weatherText.includes('天气暂不可用'), `weather=null 应显示“天气暂不可用”：${JSON.stringify({ state: snap.weatherState, text: snap.weatherText })}`);
    assert(snap.aqi === '', '天气不可用时不应渲染 AQI 数值');
    assert(snap.newsTitles.length === 1, `evening 应有 1 条新闻，实际 ${snap.newsTitles.length}`);
    assert(
      snap.sourceChips.length === 2 &&
        snap.sourceChips.some((c) => c.status === 'ok') &&
        snap.sourceChips.some((c) => c.status === 'empty'),
      `evening 数据源应渲染 ok + empty：${JSON.stringify(snap.sourceChips)}`,
    );
    assert(snap.footer.includes('18:00:27'), `evening 底部应显示 18:00:27：${snap.footer}`);
    assert(snap.staleHidden === true && snap.refreshingHidden === true, 'evening 不应显示任何警告横幅');
    assert(snap.todoItems.length === 2, `evening 应加载 2 条待办，实际 ${snap.todoItems.length}`);
    assert(
      snap.eveningReminderText === '今日还有 1 项未完成',
      `晚报且有 1 项未完成时应显示“今日还有 1 项未完成”，实际“${snap.eveningReminderText}”`,
    );
    assert(snap.eveningReminderTone === 'pending', `未完成提醒样式应为 pending，实际 ${snap.eveningReminderTone}`);
    await capture('03-evening');
    record('状态 evening：天气暂不可用、晚报标签、ok/empty 数据源与“今日还有 1 项未完成”提醒正确');

    // 3b) 勾选完成剩余待办：晚报提醒应实时刷新为“今日待办已全部完成”（本地模板，不改简报 payload）
    await exec(`(() => {
      const item = Array.from(document.querySelectorAll('[data-testid="todo-item"]'))
        .find((li) => ((li.querySelector('[data-testid="todo-text"]') || {}).textContent || '') === '准备周报');
      if (item) item.querySelector('[data-testid="todo-checkbox"]').click();
    })()`);
    snap = await waitState('勾选全部待办后晚报提醒变为已完成', (s) =>
      !s.eveningReminderHidden &&
      s.eveningReminderText === '今日待办已全部完成' &&
      s.eveningReminderTone === 'done' &&
      s.todoItems.length === 2 &&
      s.todoItems.every((t) => t.done === true && !t.pending)
        ? s
        : null,
    );
    record('晚报提醒随待办勾选刷新：“今日待办已全部完成”（全部完成态）');

    // 4) manual：手动刷新标签 + 天气 + AQI 48（非晚报：待办提醒隐藏）
    await setLatest('manual');
    reload();
    snap = await waitState('manual 状态', (s) => (s.headline === fixtures.manual.briefing.headline && !s.briefingViewHidden ? s : null));
    assert(snap.slot === '手动刷新', `slot 为 null 时应显示“手动刷新”：${snap.slot}`);
    assert(snap.temp === '12°', `manual 温度应为 12°，实际 ${snap.temp}`);
    assert(snap.aqi === '48', `manual AQI 应为 48，实际 ${snap.aqi}`);
    assert(snap.newsTitles[0] === fixtures.manual.briefing.news[0].title, 'manual 首条新闻标题不符');
    assert(snap.footer.includes('14:30:08'), `manual 底部应显示 14:30:08：${snap.footer}`);
    assert(
      snap.eveningReminderHidden === true && snap.eveningReminderText === '',
      `非晚报（手动刷新）应隐藏待办提醒：${JSON.stringify({ hidden: snap.eveningReminderHidden, text: snap.eveningReminderText })}`,
    );
    await capture('04-manual');
    record('状态 manual：手动刷新标签、天气、AQI 48、新闻渲染正确，非晚报隐藏待办提醒');

    // 5) empty：无快照且无尝试
    await setLatest('empty');
    reload();
    snap = await waitState('empty 状态', (s) => (s.briefingViewHidden && !s.emptyViewHidden && s.emptyTitle === '暂无简报' ? s : null));
    assert(snap.briefingViewHidden === true, 'empty 不应显示简报内容');
    assert(snap.emptyDetail.includes('立即刷新'), `empty 应引导用户立即刷新：${snap.emptyDetail}`);
    assert(snap.refreshDisabled === false && snap.refreshLabel.includes('立即刷新'), 'empty 状态应可直接刷新');
    assert(snap.footer.includes('暂无简报'), `empty 底部状态应显示“暂无简报”：${snap.footer}`);
    const kickerProbe = await exec(`(() => {
      const node = document.getElementById('empty-kicker');
      return node ? { children: node.children.length, text: node.textContent || '' } : null;
    })()`);
    assert(kickerProbe === null, `空状态不再保留冗余 kicker：${JSON.stringify(kickerProbe)}`);
    record('空状态去除冗余英文 kicker，仅保留标题与指引');
    await capture('05-empty');
    record('状态 empty（无快照、last_attempt=null）：显示“暂无简报”');

    // 6) failed-no-snapshot：首次生成失败
    await setLatest('failed-no-snapshot');
    reload();
    snap = await waitState('failed-no-snapshot 状态', (s) => (!s.emptyViewHidden && s.emptyTitle === '首次生成失败' ? s : null));
    assert(snap.emptyErrorHidden === false && snap.emptyError.includes('LLM 返回无法解析'), `首次失败应显示失败原因：${snap.emptyError}`);
    assert(snap.footer.includes('首次生成失败'), `首次失败底部状态应提示失败：${snap.footer}`);
    assert(snap.refreshDisabled === false, '首次失败后应可再次刷新');
    assert(snap.emptyGeneratingHidden === true, '首次失败不应显示生成中');
    await capture('06-first-failed');
    record('状态 first-failed（无快照、上次失败）：显示“首次生成失败”与失败原因');

    // 7) generating（无快照 running）：生成中 → 自动轮询到失败
    await setLatest('running-no-snapshot');
    reload();
    snap = await waitState('running-no-snapshot 状态', (s) => (!s.emptyViewHidden && s.emptyTitle === '正在生成简报…' ? s : null));
    assert(snap.emptyGeneratingHidden === false && snap.emptyGeneratingText.includes('正在生成'), `应显示正在生成：${snap.emptyGeneratingText}`);
    assert(snap.emptyErrorHidden === true, '生成中不应显示上一次失败原因');
    assert(snap.refreshDisabled === true && snap.refreshLabel.includes('生成中'), '生成中按钮应禁用');
    assert(snap.footer.includes('正在生成'), `生成中底部应提示正在生成：${snap.footer}`);
    await capture('07-generating-no-snapshot');
    await setLatest('failed-no-snapshot');
    snap = await waitState(
      '无快照 running 自动轮询到首次失败',
      (s) => (!s.emptyViewHidden && s.emptyTitle === '首次生成失败' && !s.emptyErrorHidden && s.refreshDisabled === false ? s : null),
      8000,
    );
    assert(snap.emptyError.includes('LLM 返回无法解析'), `自动轮询后应展示失败原因：${snap.emptyError}`);
    record('状态 generating（无快照 running）：显示“正在生成简报…”，自动轮询后展示首次失败');

    // 8) generating（无快照 queued）：排队中 → 自动轮询到 ready
    await setLatestRaw({
      briefing: null,
      is_stale: false,
      last_attempt: { status: 'queued', finished_at: null, error: null },
    });
    reload();
    snap = await waitState(
      'queued 无快照状态',
      (s) => (!s.emptyViewHidden && s.emptyTitle === '正在生成简报…' && s.emptyGeneratingText.includes('排队中') ? s : null),
    );
    assert(snap.emptyGeneratingHidden === false, '排队中应显示生成中徽标');
    assert(snap.refreshDisabled === true, '排队中按钮应禁用');
    await setLatest('ready');
    snap = await waitState(
      'queued 自动轮询恢复为 ready',
      (s) => (!s.briefingViewHidden && s.headline === fixtures.ready.briefing.headline && s.refreshDisabled === false ? s : null),
      8000,
    );
    await capture('08-ready-restored');
    record('状态 generating（无快照 queued）：显示“排队中…”，自动轮询后恢复为最新简报');
  }

  // 在线 + 托管后端集成：默认离线启动 → 设置页切换在线模式并保存 AI 配置 → 强制重启 Java
  // → 重新打开设置确认模式生效 → 手动刷新真实使用新配置生成。
  async function runOnlineSettings() {
    const base = process.env.BRIEFING_SMOKE_COLLECT_BASE || '';
    assert(base, 'online-settings 场景需要 BRIEFING_SMOKE_COLLECT_BASE');
    const onlineKey = 'sk-smoke-online-key-123';
    const onlineModel = 'mock-online-model';
    const onlineHeadline = '在线设置生效：摘要已更新';

    await waitFor(
      '默认可离线后端就绪且刷新按钮可用',
      async () => {
        const snap = await readUi();
        return snap.bootstrapped && snap.fatalHidden && snap.startupHidden && snap.refreshDisabled === false
          ? snap
          : null;
      },
      { timeoutMs: 60000, intervalMs: 150 },
    );
    const launchBefore = typeof context.getLastLaunchInfo === 'function' ? context.getLastLaunchInfo() : null;
    assert(launchBefore && launchBefore.offline === true, `初始应为离线启动：${JSON.stringify(launchBefore)}`);
    const before = await getJson(`${base}/__stats`);
    assert(
      before.llm.length === 0 && before.rss === 0 && before.weather === 0,
      `离线启动不应采集或调用 LLM：${JSON.stringify(before)}`,
    );

    await exec("document.getElementById('settings-button').click()");
    await waitFor(
      '离线模式设置面板加载完成',
      async () => {
        const snap = await readUi();
        return snap.settingsLoaded && snap.settingsTopicValues.length > 0 ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const offlinePanel = await readUi();
    assert(offlinePanel.settingsOfflineNoticeHidden === false, '默认离线模式应显示离线提示');
    assert(offlinePanel.settingsOnlineModeChecked === false, '默认在线模式开关应为关闭');
    assert(
      offlinePanel.settingsModeEffectiveText.includes('离线') &&
        offlinePanel.settingsModeEffectiveText.includes('默认'),
      `默认模式提示不符：${offlinePanel.settingsModeEffectiveText}`,
    );

    await exec(`(() => {
      const sw = document.getElementById('settings-online-mode');
      sw.checked = true;
      sw.dispatchEvent(new Event('change', { bubbles: true }));
      const b = document.getElementById('settings-ai-base-url');
      b.value = ${JSON.stringify(`${base}/v1`)};
      b.dispatchEvent(new Event('input', { bubbles: true }));
      const m = document.getElementById('settings-ai-model');
      m.value = ${JSON.stringify(onlineModel)};
      m.dispatchEvent(new Event('input', { bubbles: true }));
      const k = document.getElementById('settings-ai-key');
      k.value = ${JSON.stringify(onlineKey)};
      k.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('settings-save').click();
    })()`);
    await waitFor(
      '设置页切换在线模式并保存 AI 配置后重启后端并提示已生效',
      async () => {
        const snap = await readUi();
        return snap.settingsModalHidden === true && snap.toasts.some((t) => t.includes('设置已保存并生效'))
          ? snap
          : null;
      },
      { timeoutMs: 90000, intervalMs: 150 },
    );
    const launch = typeof context.getLastLaunchInfo === 'function' ? context.getLastLaunchInfo() : null;
    assert(launch, '重启后应记录最近一次 Java 启动信息');
    assert(launch.offline === false, `保存后重启应注入 BRIEFING_OFFLINE=false：${JSON.stringify(launch)}`);
    const settingsOnDisk = JSON.parse(
      fs.readFileSync(path.join(process.env.BRIEFING_DATA_DIR || '', 'settings.json'), 'utf8'),
    );
    assert(settingsOnDisk.offline === false, 'settings.json 应持久化 offline=false');
    const launchJson = JSON.stringify(launch);
    assert(
      !launchJson.includes(onlineKey) && !launchJson.includes(onlineModel),
      `启动诊断信息不应包含 Key/模型：${launchJson}`,
    );
    const afterSave = await getJson(`${base}/__stats`);
    assert(
      afterSave.llm.length === 0 && afterSave.rss === 0 && afterSave.weather === 0,
      `保存/重启本身不应触发采集或 LLM 请求：${JSON.stringify(afterSave)}`,
    );

    // 重新打开设置：新运行模式已生效且不再提示离线
    await exec("document.getElementById('settings-button').click()");
    await waitFor(
      '重新打开设置检查在线模式状态',
      async () => {
        const snap = await readUi();
        return snap.settingsLoaded && snap.settingsTopicValues.length > 0 ? snap : null;
      },
      { timeoutMs: 10000, intervalMs: 100 },
    );
    const onlinePanel = await readUi();
    assert(onlinePanel.settingsOnlineModeChecked === true, '重新打开时在线模式开关应为开启');
    assert(onlinePanel.settingsOfflineNoticeHidden === true, '在线模式不应显示离线提示');
    assert(
      onlinePanel.settingsModeEffectiveText.includes('在线') &&
        onlinePanel.settingsModeEffectiveText.includes('设置页'),
      `在线模式提示不符：${onlinePanel.settingsModeEffectiveText}`,
    );
    await exec("document.getElementById('settings-close').click()");
    await waitFor(
      '关闭设置面板',
      async () => {
        const snap = await readUi();
        return snap.settingsModalHidden === true ? snap : null;
      },
      { timeoutMs: 5000, intervalMs: 100 },
    );

    await exec("document.getElementById('refresh-button').click()");
    const refreshed = await waitFor(
      '在线刷新使用设置页保存的 Base URL/模型/Key 生成成功',
      async () => {
        const snap = await readUi();
        return snap.headline === onlineHeadline && snap.refreshDisabled === false ? snap : null;
      },
      { timeoutMs: 90000, intervalMs: 200 },
    );
    assert(
      refreshed.newsSources.includes('中国新闻网·要闻'),
      `默认新闻源应显示新来源名：${JSON.stringify(refreshed.newsSources)}`,
    );
    const stats = await getJson(`${base}/__stats`);
    assert(stats.llm.length >= 1, `刷新后应调用 mock LLM：${JSON.stringify(stats)}`);
    assert(
      stats.llm.every((r) => r.path === '/v1/chat/completions' && r.model === onlineModel && r.authOk),
      `LLM 请求配置不符：${JSON.stringify(stats.llm)}`,
    );
    assert(
      stats.rss === 6 && stats.weather >= 2,
      `默认 6 源采集 mock 调用不符：${JSON.stringify({ rss: stats.rss, paths: stats.rssPaths, weather: stats.weather })}`,
    );
    const liveScan = scanDirForSecrets(process.env.BRIEFING_DATA_DIR || '', [onlineKey]);
    assert(liveScan.hits.length === 0, `数据目录不得含明文 Key：${JSON.stringify(liveScan.hits)}`);
    record('在线+托管：设置页切换在线模式并保存 AI 配置后重启后端，重新打开设置确认生效');
    record('在线+托管：真实刷新使用新 Base URL/模型/Key 生成成功，启动诊断与数据目录无明文 Key/模型');
  }

  // 打包在线开关检查：只验证已传给子进程的启动环境（不等待在线采集/LLM 完成）。
  async function runPackagedEnvCheck() {
    assert(envFlag('BRIEFING_SMOKE_EXPECT_PACKAGED'), 'packaged-env 场景需要 BRIEFING_SMOKE_EXPECT_PACKAGED=1');
    await waitFor(
      'Java 子进程已启动并记录启动信息',
      async () => {
        const launch = typeof context.getLastLaunchInfo === 'function' ? context.getLastLaunchInfo() : null;
        return launch || null;
      },
      { timeoutMs: 20000, intervalMs: 100 },
    );
    verifyPackagedRuntime(
      '打包在线开关：BRIEFING_OFFLINE=false 时向子进程传 bundled prompt/JRE/jar/fixtures',
      false,
    );
  }

  // 相对 BRIEFING_LLM_PROMPT_PATH 解析一致性：runtime-paths.js 解析为绝对路径，BackendManager 不再二次解析。
  async function runPackagedPromptCheck() {
    assert(envFlag('BRIEFING_SMOKE_EXPECT_PACKAGED'), 'packaged-prompt 场景需要 BRIEFING_SMOKE_EXPECT_PACKAGED=1');
    const raw = process.env.BRIEFING_LLM_PROMPT_PATH || '';
    assert(raw.length > 0 && !path.isAbsolute(raw), `需要相对 BRIEFING_LLM_PROMPT_PATH，实际：${raw}`);
    const expectedPrompt = path.resolve(raw);
    await waitFor(
      'Java 子进程已启动并记录启动信息',
      async () => {
        const launch = typeof context.getLastLaunchInfo === 'function' ? context.getLastLaunchInfo() : null;
        return launch || null;
      },
      { timeoutMs: 20000, intervalMs: 100 },
    );
    verifyPackagedRuntime(
      '打包相对 prompt 路径统一解析：runtimeInfo/launchInfo/子进程 env 一致且为绝对路径',
      false,
      { expectedPrompt, promptLabel: '解析后的绝对路径', skipPromptExists: true },
    );
    const info = context.getRuntimeInfo();
    const launch = context.getLastLaunchInfo();
    assert(
      info.promptPath === launch.promptPath,
      `runtimeInfo 与 launchInfo 的 promptPath 不一致：${info.promptPath} vs ${launch.promptPath}`,
    );
    assert(
      info.promptPath === expectedPrompt,
      `promptPath 应为 path.resolve(${JSON.stringify(raw)}) = ${expectedPrompt}，实际 ${info.promptPath}`,
    );
    assert(
      launch.promptPath === expectedPrompt,
      `子进程 env promptPath 应为 ${expectedPrompt}，实际 ${launch.promptPath}`,
    );
    assert(launch.promptPath !== raw, '子进程 env 不应保留原始相对路径');
    record('相对 BRIEFING_LLM_PROMPT_PATH 在 runtimeInfo/launchInfo/子进程 env 三处一致且为绝对路径');
  }

  app
    .whenReady()
    .then(async () => {
      try {
        log(`scenario=${scenario}`);
        if (scenario === 'backend-down') {
          await runBackendDown();
        } else if (scenario === 'states') {
          await runStates();
        } else if (scenario === 'packaged-env') {
          await runPackagedEnvCheck();
        } else if (scenario === 'packaged-prompt') {
          await runPackagedPromptCheck();
        } else if (scenario === 'online-settings') {
          await runOnlineSettings();
        } else {
          await runHappy();
        }
        await finish(true);
      } catch (err) {
        await finish(false, err);
      }
    })
    .catch((err) => finish(false, err));
}

module.exports = { attach };
