import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPACTION_LAYER_IDS,
  COMPACTION_PIPELINE,
  getCompactionFallbackChain,
  getCompactionFallbackLayer,
  getCompactionLayer,
  getCompactionLayerForStrategy,
} from "../../src/compact/pipeline.js";

test("compaction registry declares the five layers in stable order", () => {
  assert.deepEqual(COMPACTION_LAYER_IDS, [
    "ttl",
    "slidingWindow",
    "foldStatistical",
    "foldLlm",
    "enforceSize",
  ]);
  assert.deepEqual(
    COMPACTION_PIPELINE.map((definition) => definition.id),
    COMPACTION_LAYER_IDS,
  );
  for (const definition of COMPACTION_PIPELINE) {
    assert.equal(definition.order, COMPACTION_LAYER_IDS.indexOf(definition.id) + 1);
    assert.equal(typeof definition.trigger, "string");
    assert.notEqual(definition.trigger.length, 0);
    assert.equal(typeof definition.output, "string");
    assert.notEqual(definition.output.length, 0);
    assert.ok(["single-result", "whole-round", "folded-source-fragments", "fields-and-messages"]
      .includes(definition.granularity));
  }
});

test("registry keeps TTL scheduling and strategy selection rules", () => {
  const ttl = getCompactionLayer("ttl");
  assert.equal(ttl.shouldSchedule({
    budgetRounds: 1,
    effectiveMaxRounds: 4,
    lowBudgetPrompted: false,
  }), true);
  assert.equal(ttl.shouldSchedule({
    budgetRounds: 2,
    effectiveMaxRounds: 4,
    lowBudgetPrompted: false,
  }), false);
  assert.equal(ttl.shouldSchedule({
    budgetRounds: 1,
    effectiveMaxRounds: 4,
    lowBudgetPrompted: true,
  }), false);
  assert.equal(getCompactionLayerForStrategy({ name: "fold-statistical" }).id, "foldStatistical");
  assert.equal(getCompactionLayerForStrategy({ name: "fold-llm" }).id, "foldLlm");
  // issue 261201-07：`sliding-window` 策略模块已删 ⇒ 名字不再映射到任何层。
  assert.equal(getCompactionLayerForStrategy({ name: "sliding-window" }), undefined);
  assert.equal(getCompactionLayerForStrategy({ name: "custom" }), undefined);
  // issue 261201-07：**没有兜底阶梯了**——预算折不到就拆轮，拆不动就让请求自己失败。
  assert.deepEqual(getCompactionFallbackChain(), []);
  assert.equal(getCompactionFallbackLayer("budget"), undefined);
  assert.equal(getCompactionFallbackLayer("safety"), undefined);
  // 声明面得跟着现状：两个旧兜底层不得再标 fallback，且 trigger 得说出它们已退役。
  const slidingWindow = getCompactionLayer("slidingWindow");
  assert.equal(slidingWindow.fallback, undefined, "slidingWindow 不再是兜底");
  assert.deepEqual(slidingWindow.strategyNames, [], "没有任何策略映射到 slidingWindow");
  assert.match(slidingWindow.trigger, /retired/i);
  const enforceSize = getCompactionLayer("enforceSize");
  assert.equal(enforceSize.fallback, undefined, "安全截断已删 ⇒ enforceSize 不再是兜底");
  assert.match(enforceSize.trigger, /safety truncation was retired/i);
  assert.doesNotMatch(enforceSize.output, /final message safety truncation/);
});

test("TTL scheduling conservatively rejects NaN and undefined inputs", () => {
  const ttl = getCompactionLayer("ttl");
  for (const input of [
    { budgetRounds: NaN, effectiveMaxRounds: 4, lowBudgetPrompted: false },
    { budgetRounds: 1, effectiveMaxRounds: NaN, lowBudgetPrompted: false },
    { budgetRounds: undefined, effectiveMaxRounds: 4, lowBudgetPrompted: false },
    { budgetRounds: 1, effectiveMaxRounds: undefined, lowBudgetPrompted: false },
  ]) {
    assert.equal(ttl.shouldSchedule(input), false);
  }
});
