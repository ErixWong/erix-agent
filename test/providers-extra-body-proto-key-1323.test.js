// @ts-check
// issue #1323 —— `extraBody` 的 `__proto__` 自有键把 payload 的**原型**换了。
//
// 病根（`src/providers/http-shared.js` 的 `applyExtraBody`）：最后一行是 `payload[key] = value`。
// 当 `key === "__proto__"` 时这不是「加一个自有属性」，而是走 `Object.prototype` 上的
// `__proto__` **访问器**：
//   · 值是原始类型（字符串/数字）⇒ setter 静默忽略，宿主注入的字段人间蒸发；
//   · 值是对象 ⇒ 整个 payload 的**原型被换掉**，那些可枚举属性随后被 `JSON.stringify`
//     当成请求体的一部分发出去（注入线上请求体）。
// 前面那道 `hasOwn(payload, key)` 挡不住**第一次**——那时这个自有键确实还不存在。
//
// 修法（最小）：改用 `Object.defineProperty(payload, key, {value, enumerable, writable,
// configurable})`，与本文件 `applyDefaultHeaders` 里同一修法逐字同源（#181 独立验收就报过
// headers 那一格的同一个坑）。
//
// 四格：
//   T1 值是字符串 ⇒ 自有属性落地、原型没动、序列化带得上这个键。
//   T2 值是对象 ⇒ 原型**没被换**，注入只多一个自有键，别的全字不动。
//   T3 冲突面照旧：同名键第二次出现走 `onConflict`，不覆盖。
//   T4 端到端：`extraBody: {"__proto__": ...}` 经 provider 后，线上请求体里这个键是个普通字段。
import test from "node:test";
import assert from "node:assert/strict";

import { applyExtraBody, createRequestInjection } from "../src/providers/http-shared.js";
import { createOpenAIProvider } from "../src/providers/openai.js";

/** 真正带 `__proto__` **自有键**的对象（对象字面量写不出这个形状：那是原型赋值）。 */
const withProtoKey = (value) => JSON.parse(`{"__proto__":${JSON.stringify(value)}}`);

test("T1 `__proto__` 键值是字符串 ⇒ 自有属性，原型不动，可序列化", () => {
  const payload = { model: "m", messages: [] };
  const before = Object.getPrototypeOf(payload);

  applyExtraBody(payload, withProtoKey("injected-1323"));

  assert.equal(Object.prototype.hasOwnProperty.call(payload, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(payload), before, "原型不得被赋值改写");
  assert.equal(payload.__proto__, "injected-1323");
  assert.equal(JSON.parse(JSON.stringify(payload)).__proto__, "injected-1323");
});

test("T2 `__proto__` 键值是对象 ⇒ 不换原型，别的字段逐字不变", () => {
  const payload = { model: "m", messages: [{ role: "user", content: "hi" }] };
  const before = Object.getPrototypeOf(payload);

  applyExtraBody(payload, withProtoKey({ smuggled: "1323" }));

  assert.equal(Object.getPrototypeOf(payload), before, "payload 的原型不得被宿主换掉");
  assert.deepEqual(Object.getOwnPropertyDescriptor(payload, "__proto__"), {
    value: { smuggled: "1323" },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  // 除这一个自有键之外，不得多出任何东西（原型污染会漏进 body）：按**键清单**比，
  // 不用 `{...x, __proto__: undefined}` 去删——那个写法在字面量里是**原型赋值**，删不掉自有键。
  const wire = JSON.parse(JSON.stringify(payload));
  assert.deepEqual(Object.keys(wire).sort(), ["__proto__", "messages", "model"]);
  assert.deepEqual(Object.getPrototypeOf(wire), Object.prototype);
});

test("T3 同名键第二次出现仍走 onConflict，不覆盖第一次的值", () => {
  const payload = { model: "m" };
  applyExtraBody(payload, withProtoKey("first"));
  const conflicts = [];
  applyExtraBody(payload, withProtoKey("second"), (field) => conflicts.push(field));

  assert.deepEqual(conflicts, ["__proto__"]);
  assert.equal(payload.__proto__, "first");
});

test("T4 端到端：extraBody 的 `__proto__` 是一个普通请求体字段", async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push(JSON.parse(String(options.body)));
    return {
      status: 200,
      async json() {
        return { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
      },
    };
  };
  const provider = createOpenAIProvider({
    endpoint: "https://api.example.test/v1/",
    apiKey: "test-key",
    model: "test-model",
    fetchImpl,
    extraBody: withProtoKey("host-field-1323"),
  });

  await provider.chat({ messages: [{ role: "user", content: "hi" }] });

  const sent = calls[0];
  assert.equal(Object.prototype.hasOwnProperty.call(sent, "__proto__"), true);
  assert.equal(sent.__proto__, "host-field-1323");
  assert.equal(sent.model, "test-model", "引擎自有字段不受影响");
});

test("T4b 注入面的 applyExtraBody 包装同样安全", () => {
  const injection = createRequestInjection({
    engineHeaders: { Authorization: "Bearer x" },
    extraBody: withProtoKey({ nested: true }),
  });
  const payload = { model: "m" };
  injection.applyExtraBody(payload);

  assert.equal(Object.getPrototypeOf(payload), Object.prototype);
  assert.deepEqual(payload.__proto__, { nested: true });
});
