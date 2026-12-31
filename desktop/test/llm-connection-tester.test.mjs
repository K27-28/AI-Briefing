import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { testAiConnection, MAX_RESPONSE_BYTES } = require('../lib/llm-connection-tester.js');

const SECRET_KEY = 'sk-test-connection-secret-key-1234567890';
const TIMEOUT_MSG = '请求超时需为 1000–120000 之间的整数（毫秒）';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      res.on('error', () => {});
      req.on('error', () => {});
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const entry = {
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        requests.push(entry);
        try {
          handler(req, res, entry);
        } catch {
          try {
            res.writeHead(500);
            res.end();
          } catch {
            /* ignore */
          }
        }
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) {
              try {
                socket.destroy();
              } catch {
                /* ignore */
              }
            }
            server.close(() => done());
          }),
      });
    });
  });
}

async function withHttpServer(handler, fn) {
  const server = await startHttpServer(handler);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

function startRawHttpResponder() {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        } catch {
          /* ignore */
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function assertNoSecret(result, ...secrets) {
  const serialized = JSON.stringify(result);
  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false, `结果不应包含敏感内容：${secret}`);
  }
}

test('testAiConnection: 成功请求校验方法/路径/头/请求体并返回耗时与模型', async () => {
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    },
    async (server) => {
      const result = await testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}/v1/`,
        model: '  deepseek-chat  ',
        apiKey: `  ${SECRET_KEY}  `,
        timeoutMs: 5000,
      });
      assert.equal(result.ok, true);
      assert.equal(result.data.model, 'deepseek-chat');
      assert.equal(result.data.httpStatus, 200);
      assert.equal(Number.isInteger(result.data.latencyMs), true);
      assert.ok(result.data.latencyMs >= 0);
      assertNoSecret(result, SECRET_KEY);

      assert.equal(server.requests.length, 1);
      const request = server.requests[0];
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/chat/completions');
      assert.equal(request.headers.authorization, `Bearer ${SECRET_KEY}`);
      assert.match(request.headers['content-type'], /^application\/json/);
      assert.match(request.headers.accept, /^application\/json/);
      assert.deepEqual(JSON.parse(request.body), {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      });
    },
  );
});

test('testAiConnection: 根地址自动追加 /chat/completions 且接受数字字符串超时', async () => {
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
    },
    async (server) => {
      const result = await testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: 'qwen-max',
        apiKey: SECRET_KEY,
        timeoutMs: '5000',
      });
      assert.equal(result.ok, true);
      assert.equal(server.requests[0].url, '/chat/completions');
      assertNoSecret(result, SECRET_KEY);
    },
  );
});

test('testAiConnection: 认可 OpenAI 兼容结构与 text 字段，拒绝非法 JSON/结构', async () => {
  const cases = [
    ['message-content', true, JSON.stringify({ choices: [{ message: { content: 'pong' } }] })],
    ['message-content-empty', true, JSON.stringify({ choices: [{ message: { content: '' } }] })],
    ['text', true, JSON.stringify({ choices: [{ text: 'pong' }] })],
    ['message-and-text', true, JSON.stringify({ choices: [{ message: { content: 'a' }, text: 'b' }] })],
    ['not-json', false, 'not json at all'],
    ['empty-body', false, ''],
    ['json-null', false, 'null'],
    ['json-array', false, '[]'],
    ['json-string', false, '"hello"'],
    ['no-choices', false, '{}'],
    ['choices-object', false, '{"choices":{}}'],
    ['choices-empty', false, '{"choices":[]}'],
    ['choice-null', false, '{"choices":[null]}'],
    ['choice-empty', false, '{"choices":[{}]}'],
    ['message-null', false, '{"choices":[{"message":null}]}'],
    ['message-string', false, '{"choices":[{"message":"pong"}]}'],
    ['content-number', false, '{"choices":[{"message":{"content":123}}]}'],
    ['content-null', false, '{"choices":[{"message":{"content":null}}]}'],
    ['content-object', false, '{"choices":[{"message":{"content":{"text":"x"}}}]}'],
    ['text-number', false, '{"choices":[{"text":123}]}'],
  ];
  const map = new Map(cases.map(([name, ok, body]) => [name, { ok, body }]));
  await withHttpServer(
    (req, res) => {
      const match = /^\/case\/([^/]+)\/chat\/completions$/.exec(req.url);
      const entry = match ? map.get(match[1]) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(entry ? entry.body : '{}');
    },
    async (server) => {
      for (const [name, expectedOk] of cases) {
        const result = await testAiConnection({
          baseUrl: `http://127.0.0.1:${server.port}/case/${name}`,
          model: 'test-model',
          apiKey: SECRET_KEY,
          timeoutMs: 5000,
        });
        if (expectedOk) {
          assert.equal(result.ok, true, `case=${name} 应成功`);
          assert.equal(result.data.httpStatus, 200);
          assert.equal(result.data.model, 'test-model');
        } else {
          assert.equal(result.ok, false, `case=${name} 应失败`);
          assert.deepEqual(result.error, {
            code: 'TEST_INVALID_RESPONSE',
            message: '服务返回了无法解析的响应，请确认接口兼容 /chat/completions',
            httpStatus: 200,
            latencyMs: result.error.latencyMs,
          });
          assert.equal(Number.isInteger(result.error.latencyMs), true);
        }
        assertNoSecret(result, SECRET_KEY);
      }
    },
  );
});

test('testAiConnection: HTTP 状态码映射为固定错误码/文案且不泄露响应体与 Key', async () => {
  const cases = [
    [401, 'TEST_AUTH_FAILED', '认证失败（HTTP 401）：请检查 API Key'],
    [403, 'TEST_AUTH_FAILED', '认证失败（HTTP 403）：请检查 API Key'],
    [404, 'TEST_NOT_FOUND', '接口或模型不存在（HTTP 404）：请检查 Base URL 与模型名'],
    [429, 'TEST_RATE_LIMITED', '请求过于频繁或额度不足（HTTP 429）'],
    [500, 'TEST_SERVER_ERROR', '服务暂时不可用（HTTP 500）'],
    [503, 'TEST_SERVER_ERROR', '服务暂时不可用（HTTP 503）'],
    [400, 'TEST_HTTP_ERROR', '服务返回错误（HTTP 400）'],
    [418, 'TEST_HTTP_ERROR', '服务返回错误（HTTP 418）'],
  ];
  const upstreamBody = 'upstream-secret-body-with-details';
  await withHttpServer(
    (req, res) => {
      const match = /^\/status\/(\d+)\/chat\/completions$/.exec(req.url);
      const status = match ? Number(match[1]) : 500;
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(upstreamBody);
    },
    async (server) => {
      for (const [status, code, message] of cases) {
        const result = await testAiConnection({
          baseUrl: `http://127.0.0.1:${server.port}/status/${status}`,
          model: 'test-model',
          apiKey: SECRET_KEY,
          timeoutMs: 5000,
        });
        assert.equal(result.ok, false, `status=${status}`);
        assert.equal(result.error.code, code, `status=${status}`);
        assert.equal(result.error.message, message, `status=${status}`);
        assert.equal(result.error.httpStatus, status);
        assert.equal(Number.isInteger(result.error.latencyMs), true);
        assert.equal(result.error.message.includes(upstreamBody), false);
        assert.equal(result.error.message.includes(`127.0.0.1:${server.port}`), false);
        assertNoSecret(result, SECRET_KEY, upstreamBody);
      }
    },
  );
});

test('testAiConnection: 3xx 不跟随重定向，重定向目标不会收到请求', async () => {
  let targetRequests = 0;
  await withHttpServer(
    (req, res) => {
      targetRequests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
    },
    async (target) => {
      await withHttpServer(
        (req, res) => {
          const match = /^\/redirect\/(\d+)\/chat\/completions$/.exec(req.url);
          const status = match ? Number(match[1]) : 302;
          res.writeHead(status, {
            Location: `http://127.0.0.1:${target.port}/stolen/chat/completions`,
            'Content-Type': 'text/plain',
          });
          res.end('redirect-body');
        },
        async (redirector) => {
          for (const status of [301, 302, 303, 307, 308]) {
            const result = await testAiConnection({
              baseUrl: `http://127.0.0.1:${redirector.port}/redirect/${status}`,
              model: 'test-model',
              apiKey: SECRET_KEY,
              timeoutMs: 5000,
            });
            assert.equal(result.ok, false);
            assert.deepEqual(
              { code: result.error.code, message: result.error.message, httpStatus: result.error.httpStatus },
              {
                code: 'TEST_REDIRECT',
                message: '服务返回了重定向响应，请检查 Base URL',
                httpStatus: status,
              },
            );
            assert.equal(Number.isInteger(result.error.latencyMs), true);
            assertNoSecret(result, SECRET_KEY, 'redirect-body');
          }
          assert.equal(targetRequests, 0);
          assert.equal(target.requests.length, 0);
        },
      );
    },
  );
});

test('testAiConnection: 超时返回 TEST_TIMEOUT（默认超时由 llm-config 处理）', async () => {
  await withHttpServer(
    () => {
      // 故意不响应，保持连接直到客户端超时销毁
    },
    async (server) => {
      const started = Date.now();
      const result = await testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        model: 'test-model',
        apiKey: SECRET_KEY,
        timeoutMs: 1000,
      });
      const elapsed = Date.now() - started;
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'TEST_TIMEOUT');
      assert.equal(result.error.message, '连接超时，请检查网络、代理或 Base URL');
      assert.equal(result.error.httpStatus, undefined);
      assert.equal(Number.isInteger(result.error.latencyMs), true);
      assert.ok(result.error.latencyMs >= 900, `latencyMs=${result.error.latencyMs}`);
      assert.ok(elapsed >= 900 && elapsed < 5000, `elapsed=${elapsed}`);
      assert.equal(server.requests.length, 1);
      assertNoSecret(result, SECRET_KEY);
    },
  );
});

test('testAiConnection: 连接拒绝映射为 TEST_NETWORK_ERROR', async () => {
  // 先占用再释放一个端口，拿到确定未被监听的端口
  const server = await startHttpServer(() => {});
  const closedPort = server.port;
  await server.close();

  const result = await testAiConnection({
    baseUrl: `http://127.0.0.1:${closedPort}/v1`,
    model: 'test-model',
    apiKey: SECRET_KEY,
    timeoutMs: 3000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'TEST_NETWORK_ERROR');
  assert.equal(result.error.message, '无法连接到服务');
  assert.equal(Number.isInteger(result.error.latencyMs), true);
  assertNoSecret(result, SECRET_KEY);
});

test('testAiConnection: HTTPS 连接到明文端口/TLS 失败返回 TEST_TLS_ERROR', async () => {
  const raw = await startRawHttpResponder();
  try {
    const result = await testAiConnection({
      baseUrl: `https://127.0.0.1:${raw.port}/v1`,
      model: 'test-model',
      apiKey: SECRET_KEY,
      timeoutMs: 5000,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'TEST_TLS_ERROR');
    assert.equal(result.error.message, 'TLS 证书校验失败，请检查网络环境');
    assert.equal(Number.isInteger(result.error.latencyMs), true);
    assertNoSecret(result, SECRET_KEY, 'TEST_NETWORK_ERROR');
  } finally {
    await raw.close();
  }

  // 对本地 HTTP 服务发起 HTTPS 请求同样按 TLS 失败处理
  await withHttpServer(
    (req, res) => {
      res.writeHead(200);
      res.end('{}');
    },
    async (server) => {
      const result = await testAiConnection({
        baseUrl: `https://127.0.0.1:${server.port}`,
        model: 'test-model',
        apiKey: SECRET_KEY,
        timeoutMs: 5000,
      });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'TEST_TLS_ERROR');
      assert.equal(result.error.message, 'TLS 证书校验失败，请检查网络环境');
      assertNoSecret(result, SECRET_KEY);
    },
  );
});

test('testAiConnection: 响应体超过 256 KiB 上限返回 TEST_RESPONSE_TOO_LARGE', async () => {
  await withHttpServer(
    (req, res) => {
      if (req.url.startsWith('/chunked/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        for (let i = 0; i < 6; i += 1) {
          try {
            res.write(chunk);
          } catch {
            /* ignore */
          }
        }
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      const big = JSON.stringify({
        choices: [{ message: { content: 'a'.repeat(MAX_RESPONSE_BYTES) } }],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(big)),
      });
      res.end(big);
    },
    async (server) => {
      for (const prefix of ['/content-length', '/chunked']) {
        const result = await testAiConnection({
          baseUrl: `http://127.0.0.1:${server.port}${prefix}`,
          model: 'test-model',
          apiKey: SECRET_KEY,
          timeoutMs: 5000,
        });
        assert.equal(result.ok, false, `prefix=${prefix}`);
        assert.equal(result.error.code, 'TEST_RESPONSE_TOO_LARGE', `prefix=${prefix}`);
        assert.equal(result.error.message, '服务返回的响应过大');
        assert.equal(result.error.httpStatus, 200);
        assert.equal(Number.isInteger(result.error.latencyMs), true);
        assertNoSecret(result, SECRET_KEY);
      }
    },
  );
});

test('testAiConnection: 响应体恰好在上限内可正常解析', async () => {
  const prefix = '{"choices":[{"message":{"content":"';
  const suffix = '"}}]}';
  const fillerLength = MAX_RESPONSE_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
  const exactBody = `${prefix}${'a'.repeat(fillerLength)}${suffix}`;
  assert.equal(Buffer.byteLength(exactBody), MAX_RESPONSE_BYTES);
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(exactBody)) });
      res.end(exactBody);
    },
    async (server) => {
      const result = await testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: 'test-model',
        apiKey: SECRET_KEY,
        timeoutMs: 5000,
      });
      assert.equal(result.ok, true);
      assert.equal(result.data.httpStatus, 200);
      assertNoSecret(result, SECRET_KEY);
    },
  );
});

test('testAiConnection: AbortSignal 取消在途请求与预取消请求返回 TEST_CANCELLED', async () => {
  let markReceived;
  const received = new Promise((resolve) => {
    markReceived = resolve;
  });
  await withHttpServer(
    () => {
      markReceived();
      // 不响应，等待客户端取消
    },
    async (server) => {
      // 预取消：不发请求
      const preController = new AbortController();
      preController.abort();
      const preResult = await testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: 'test-model',
        apiKey: SECRET_KEY,
        timeoutMs: 5000,
        signal: preController.signal,
      });
      assert.equal(preResult.ok, false);
      assert.equal(preResult.error.code, 'TEST_CANCELLED');
      assert.equal(preResult.error.message, '已取消测试连接');
      assert.equal(server.requests.length, 0);

      // 在途取消
      const controller = new AbortController();
      const pending = testAiConnection({
        baseUrl: `http://127.0.0.1:${server.port}`,
        model: 'test-model',
        apiKey: SECRET_KEY,
        timeoutMs: 10000,
        signal: controller.signal,
      });
      await received;
      controller.abort();
      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'TEST_CANCELLED');
      assert.equal(result.error.message, '已取消测试连接');
      assert.equal(Number.isInteger(result.error.latencyMs), true);
      assert.ok(result.error.latencyMs < 5000);
      assertNoSecret(result, SECRET_KEY);
    },
  );
});

test('testAiConnection: 校验失败直接返回固定错误且不发网络请求', async () => {
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }));
    },
    async (server) => {
      const base = `http://127.0.0.1:${server.port}`;
      const baseArgs = { baseUrl: base, model: 'test-model', apiKey: SECRET_KEY, timeoutMs: 3000 };

      const invalidUrlCases = [
        ['http://api.deepseek.com', 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）'],
        ['https://api.deepseek.com?x=1', '请输入合法的 Base URL'],
        ['ftp://127.0.0.1', '请输入合法的 Base URL'],
        ['https://', '请输入合法的 Base URL'],
        ['http://user:pass@127.0.0.1', '请输入合法的 Base URL'],
      ];
      for (const [baseUrl, message] of invalidUrlCases) {
        const result = await testAiConnection({ ...baseArgs, baseUrl });
        assert.equal(result.ok, false);
        assert.deepEqual(result.error, { code: 'TEST_INVALID_URL', message });
        assertNoSecret(result, SECRET_KEY);
      }

      for (const [model, message] of [
        ['', '请输入模型名'],
        ['   ', '请输入模型名'],
        ['bad model', '模型名包含不支持的字符'],
        ['a'.repeat(129), '模型名不能超过 128 个字符'],
      ]) {
        const result = await testAiConnection({ ...baseArgs, model });
        assert.equal(result.ok, false);
        assert.deepEqual(result.error, { code: 'TEST_INVALID_MODEL', message });
        assertNoSecret(result, SECRET_KEY);
      }

      for (const timeoutMs of [0, 999, 120001, 1000.5, 'abc']) {
        const result = await testAiConnection({ ...baseArgs, timeoutMs });
        assert.equal(result.ok, false);
        assert.deepEqual(result.error, { code: 'TEST_INVALID_TIMEOUT', message: TIMEOUT_MSG });
      }

      for (const apiKey of [undefined, null, '', '   ', 123]) {
        const result = await testAiConnection({ ...baseArgs, apiKey });
        assert.equal(result.ok, false);
        assert.deepEqual(result.error, {
          code: 'TEST_MISSING_KEY',
          message: '请先填写 API Key 或配置环境变量',
        });
      }

      const badKey = await testAiConnection({ ...baseArgs, apiKey: `${SECRET_KEY} extra` });
      assert.equal(badKey.ok, false);
      assert.deepEqual(badKey.error, { code: 'TEST_INVALID_API_KEY', message: 'API Key 格式无效' });
      assertNoSecret(badKey, SECRET_KEY);

      assert.equal(server.requests.length, 0);
    },
  );
});
