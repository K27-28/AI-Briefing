import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const contractDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(contractDir, "fixtures");
const schemaPath = path.join(contractDir, "schemas", "v1.schema.json");

const schema = JSON.parse(await readFile(schemaPath, "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
ajv.addSchema(schema);

const validators = new Map();
function validatorFor(definition) {
  if (!validators.has(definition)) {
    validators.set(
      definition,
      ajv.compile({ $ref: `${schema.$id}#/$defs/${definition}` })
    );
  }
  return validators.get(definition);
}

function assertValid(value, definition, label) {
  const validate = validatorFor(definition);
  const ok = validate(value);
  assert.equal(
    ok,
    true,
    `${label} 应满足 ${definition}：${JSON.stringify(validate.errors, null, 2)}`
  );
}

function assertInvalid(value, definition, label) {
  const validate = validatorFor(definition);
  const ok = validate(value);
  assert.equal(
    ok,
    false,
    `${label} 不应满足 ${definition}`
  );
}

async function readFixture(name) {
  return JSON.parse(await readFile(path.join(fixturesDir, name), "utf8"));
}

const fixtureMap = new Map([
  ["health.ready.json", "healthResponse"],
  ["briefing-latest.ready.json", "briefingLatestResponse"],
  ["briefing-latest.manual.json", "briefingLatestResponse"],
  ["briefing-latest.stale.json", "briefingLatestResponse"],
  ["briefing-latest.empty.json", "briefingLatestResponse"],
  ["briefing-generate.accepted.json", "briefingGenerateAcceptedResponse"],
  ["briefing-job.running.json", "briefingJobResponse"],
  ["briefing-job.succeeded.json", "briefingJobResponse"],
  ["briefing-job.failed.json", "briefingJobResponse"],
  ["todos.list.json", "todoListResponse"],
  ["todo.created.json", "todoResponse"],
  ["todo.updated.json", "todoResponse"],
  ["todo.deleted.json", "todoDeleteResponse"],
  ["error.invalid-request.json", "errorResponse"]
]);

test("schema 可被 Ajv 2020-12 严格模式加载", () => {
  assert.equal(schema.$id, "https://ai-briefing.local/contract/v1/schema.json");
  assert.equal(schema.$defs.briefingLatestResponse.properties.schema_version.const, 1);
});

test("fixtures 目录中的每个 JSON 都在测试清单内", async () => {
  const files = (await readdir(fixturesDir))
    .filter((name) => name.endsWith(".json"))
    .sort();
  assert.deepEqual(files, [...fixtureMap.keys()].sort());
});

for (const [file, definition] of fixtureMap) {
  test(`fixture ${file} 通过 ${definition} 校验`, async () => {
    const fixture = await readFixture(file);
    assertValid(fixture, definition, file);
  });
}

test("ready fixture：状态、天气与数据源语义一致", async () => {
  const { data } = await readFixture("briefing-latest.ready.json");
  const { briefing, is_stale, last_attempt } = data;

  assert.equal(is_stale, false);
  assert.equal(briefing.status, "ready");
  assert.equal(briefing.slot, "morning");
  assert.equal(last_attempt.status, "succeeded");
  assert.equal(last_attempt.error, null);
  assert.equal(
    Date.parse(last_attempt.finished_at),
    Date.parse(briefing.generated_at)
  );
  assert.equal(briefing.weather.aqi_status, "ok");
  assert.equal(typeof briefing.weather.aqi, "number");

  const byName = new Map(briefing.sources.map((source) => [source.name, source]));
  assert.equal(byName.get("Hacker News").status, "ok");
  assert.ok(byName.get("Hacker News").items > 0);
  assert.equal(byName.get("少数派").status, "empty");
  assert.equal(byName.get("少数派").items, 0);
  assert.equal(byName.get("TechCrunch AI").status, "error");
  assert.equal(byName.get("TechCrunch AI").error, "timeout");
  assert.equal(byName.get("TechCrunch AI").items, undefined);
});

test("manual fixture：手动简报 slot 为 null，不使用 morning/evening", async () => {
  const { data } = await readFixture("briefing-latest.manual.json");
  assert.equal(data.briefing.slot, null);
  assert.equal(data.is_stale, false);
  assert.equal(data.last_attempt.status, "succeeded");
});

test("stale fixture：保留旧 generated_at，最近尝试失败且 AQI 为 null", async () => {
  const { data } = await readFixture("briefing-latest.stale.json");
  const { briefing, last_attempt, is_stale } = data;

  assert.equal(is_stale, true);
  assert.equal(briefing.status, "ready");
  assert.equal(briefing.generated_at, "2026-12-29T08:00:31+08:00");
  assert.equal(last_attempt.status, "failed");
  assert.ok(Date.parse(briefing.generated_at) < Date.parse(last_attempt.finished_at));
  assert.equal(briefing.weather.aqi_status, "unavailable");
  assert.equal(briefing.weather.aqi, null);
  assert.notEqual(briefing.weather.aqi, 0);
});

test("empty fixture：无成功快照时 briefing 与 last_attempt 为 null 且非 stale", async () => {
  const { data } = await readFixture("briefing-latest.empty.json");
  assert.equal(data.briefing, null);
  assert.equal(data.last_attempt, null);
  assert.equal(data.is_stale, false);
});

test("job fixtures：manual 的 slot 为 null，非 manual 的 slot 必须为早晚时段", async () => {
  const running = (await readFixture("briefing-job.running.json")).data;
  const succeeded = (await readFixture("briefing-job.succeeded.json")).data;
  const failed = (await readFixture("briefing-job.failed.json")).data;

  assert.equal(running.trigger, "manual");
  assert.equal(running.slot, null);
  assert.equal(running.finished_at, null);
  assert.equal(running.error, null);

  assert.equal(succeeded.trigger, "schedule");
  assert.equal(succeeded.slot, "evening");
  assert.equal(succeeded.error, null);

  assert.equal(failed.trigger, "catchup");
  assert.equal(failed.slot, "evening");
  assert.equal(failed.status, "failed");
  assert.ok(failed.error.length > 0);
});

test("响应 envelope：schema_version 必须为 1，成功与错误互斥", async () => {
  const ready = await readFixture("briefing-latest.ready.json");
  assertInvalid({ ...structuredClone(ready), schema_version: 2 }, "briefingLatestResponse", "schema_version=2");
  const noVersion = structuredClone(ready);
  delete noVersion.schema_version;
  assertInvalid(noVersion, "briefingLatestResponse", "缺少 schema_version");
  assertInvalid(
    { ...structuredClone(ready), error: { code: "INVALID_REQUEST", message: "x" } },
    "briefingLatestResponse",
    "成功响应同时携带 error"
  );
});

test("briefing 字段与时间规则拒绝非法值", async () => {
  const ready = await readFixture("briefing-latest.ready.json");
  const failedStatus = structuredClone(ready);
  failedStatus.data.briefing.status = "failed";
  assertInvalid(failedStatus, "briefingLatestResponse", "latest 快照 status=failed");

  const utcTimestamp = structuredClone(ready);
  utcTimestamp.data.briefing.generated_at = "2026-12-29T00:00:31Z";
  assertInvalid(utcTimestamp, "briefingLatestResponse", "时间戳使用 Z 而不是 +08:00");

  const badSlot = structuredClone(ready);
  badSlot.data.briefing.slot = "manual";
  assertInvalid(badSlot, "briefingLatestResponse", "slot=manual");

  const unknownField = structuredClone(ready);
  unknownField.data.briefing.extra = true;
  assertInvalid(unknownField, "briefingLatestResponse", "快照包含未知字段");
});

test("天气与数据源异常值被拒绝", async () => {
  const ready = await readFixture("briefing-latest.ready.json");

  const aqiZeroUnavailable = structuredClone(ready);
  aqiZeroUnavailable.data.briefing.weather.aqi_status = "unavailable";
  aqiZeroUnavailable.data.briefing.weather.aqi = 0;
  assertInvalid(aqiZeroUnavailable, "briefingLatestResponse", "AQI 不可用却显示 0");

  const aqiMissing = structuredClone(ready);
  aqiMissing.data.briefing.weather.aqi_status = "ok";
  aqiMissing.data.briefing.weather.aqi = null;
  assertInvalid(aqiMissing, "briefingLatestResponse", "AQI 状态 ok 但值为 null");

  const unsafeUrl = structuredClone(ready);
  unsafeUrl.data.briefing.news[0].url = "javascript:alert(1)";
  assertInvalid(unsafeUrl, "briefingLatestResponse", "新闻 URL 使用 javascript 协议");

  const errorWithoutReason = structuredClone(ready);
  errorWithoutReason.data.briefing.sources[3].error = "";
  assertInvalid(errorWithoutReason, "briefingLatestResponse", "error 源缺少错误原因");

  const okWithZero = structuredClone(ready);
  okWithZero.data.briefing.sources[0].items = 0;
  assertInvalid(okWithZero, "briefingLatestResponse", "ok 源 items=0");

  const emptyWithError = structuredClone(ready);
  emptyWithError.data.briefing.sources[2].error = "oops";
  assertInvalid(emptyWithError, "briefingLatestResponse", "empty 源携带错误");
});

test("latest 的 is_stale 与 last_attempt 保持一致", async () => {
  const ready = await readFixture("briefing-latest.ready.json");
  const staleWithSuccessfulAttempt = structuredClone(ready);
  staleWithSuccessfulAttempt.data.is_stale = true;
  assertInvalid(staleWithSuccessfulAttempt, "briefingLatestResponse", "is_stale=true 但最近尝试成功");

  const staleFromStaleFixture = await readFixture("briefing-latest.stale.json");
  const failedWithoutMessage = structuredClone(staleFromStaleFixture);
  failedWithoutMessage.data.last_attempt.error = null;
  assertInvalid(failedWithoutMessage, "briefingLatestResponse", "失败尝试缺少 error");

  const failureWithoutStale = structuredClone(staleFromStaleFixture);
  failureWithoutStale.data.is_stale = false;
  assertInvalid(failureWithoutStale, "briefingLatestResponse", "有快照且最近尝试失败却 is_stale=false");

  const noSnapshotStale = structuredClone(await readFixture("briefing-latest.empty.json"));
  noSnapshotStale.data.is_stale = true;
  assertInvalid(noSnapshotStale, "briefingLatestResponse", "无快照却 is_stale=true");
});

test("job 状态与 trigger/slot 约束被拒绝", async () => {
  const running = await readFixture("briefing-job.running.json");

  const manualWithSlot = structuredClone(running);
  manualWithSlot.data.slot = "morning";
  assertInvalid(manualWithSlot, "briefingJobResponse", "manual 任务带 morning slot");

  const autoWithoutSlot = structuredClone(running);
  autoWithoutSlot.data.trigger = "schedule";
  autoWithoutSlot.data.slot = null;
  assertInvalid(autoWithoutSlot, "briefingJobResponse", "schedule 任务 slot=null");

  const runningWithFinish = structuredClone(running);
  runningWithFinish.data.finished_at = "2026-12-29T14:31:00+08:00";
  assertInvalid(runningWithFinish, "briefingJobResponse", "running 任务已有 finished_at");

  const failedWithoutError = structuredClone(await readFixture("briefing-job.failed.json"));
  failedWithoutError.data.error = null;
  assertInvalid(failedWithoutError, "briefingJobResponse", "failed 任务缺少 error");
});

test("生成请求与待办请求契约：只允许声明的字段并校验非空文本", () => {
  assertValid({}, "emptyRequest", "手动生成使用空对象请求体");
  assertInvalid({ force: true }, "emptyRequest", "手动生成携带未知字段");

  assertValid({ text: "写周报" }, "todoCreateRequest", "创建待办（省略 due_date）");
  assertValid({ text: "写周报", due_date: null }, "todoCreateRequest", "创建待办（due_date=null）");
  assertValid({ text: "写周报", due_date: "2026-12-30" }, "todoCreateRequest", "创建待办（带日期）");
  assertValid({ done: true }, "todoPatchRequest", "PATCH 只更新 done");
  assertValid({ due_date: null }, "todoPatchRequest", "PATCH 清空 due_date");
  assertValid({ text: "  改写后的文本  " }, "todoPatchRequest", "PATCH 更新文本");

  assertInvalid({ text: "   " }, "todoCreateRequest", "空白文本");
  assertInvalid({ text: "写周报", done: true }, "todoCreateRequest", "创建时传 done");
  assertInvalid({}, "todoPatchRequest", "PATCH 空对象");
  assertInvalid({ due_date: "2026-12-30T08:00:00+08:00" }, "todoPatchRequest", "due_date 使用时间戳");
});

test("错误 envelope 拒绝数据字段和未知错误码", async () => {
  const error = await readFixture("error.invalid-request.json");
  const withData = structuredClone(error);
  withData.data = {};
  assertInvalid(withData, "errorResponse", "错误响应同时携带 data");

  const unknownCode = structuredClone(error);
  unknownCode.error.code = "SOMETHING_ELSE";
  assertInvalid(unknownCode, "errorResponse", "未知错误码");

  const emptyMessage = structuredClone(error);
  emptyMessage.error.message = " ";
  assertInvalid(emptyMessage, "errorResponse", "空白错误消息");
});
