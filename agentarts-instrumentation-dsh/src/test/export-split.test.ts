// 按字节分批的切分逻辑测试。
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  DEFAULT_MAX_EXPORT_BYTES,
  estimateSpanBytes,
  resolveExportMaxBytes,
  splitSpansBySize
} from "../otel-reporter.js"

// 仅用于体积估算的轻量 span 桩（字段取估算函数实际访问的部分）
function fakeSpan(name: string, attrBytes: number): any {
  return {
    name,
    kind: 2,
    attributes: { "gen_ai.input.messages": "x".repeat(attrBytes) },
    events: [],
    status: { code: 0 }
  }
}

test("resolveExportMaxBytes：默认 3MiB，可覆盖，非法值回退", () => {
  assert.equal(DEFAULT_MAX_EXPORT_BYTES, 3 * 1024 * 1024)
  assert.equal(resolveExportMaxBytes(undefined), DEFAULT_MAX_EXPORT_BYTES)
  assert.equal(resolveExportMaxBytes("1048576"), 1024 * 1024)
  assert.equal(resolveExportMaxBytes("abc"), DEFAULT_MAX_EXPORT_BYTES)
  // 小于 64KB 视为非法（避免切得过碎）
  assert.equal(resolveExportMaxBytes("1024"), DEFAULT_MAX_EXPORT_BYTES)
})

test("estimateSpanBytes：随内容增长，且有基础开销", () => {
  const small = estimateSpanBytes(fakeSpan("s", 10))
  const big = estimateSpanBytes(fakeSpan("s", 10_000))
  assert.ok(small > 500, "应包含固定开销")
  assert.ok(big > small + 9_000, "内容越大估算越大")
})

test("splitSpansBySize：全部很小则单批", () => {
  const spans = Array.from({ length: 10 }, (_, i) => fakeSpan(`s${i}`, 10))
  const chunks = splitSpansBySize(spans, 1024 * 1024)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].length, 10)
})

test("splitSpansBySize：按字节预算切分", () => {
  // 每个 span 约 100KB，预算 250KB → 每批 2 个
  const spans = Array.from({ length: 7 }, (_, i) => fakeSpan(`s${i}`, 100_000))
  const chunks = splitSpansBySize(spans, 250_000)
  assert.ok(chunks.length >= 3, `实际 ${chunks.length} 批`)
  for (const chunk of chunks) {
    const bytes = chunk.reduce((sum, span) => sum + estimateSpanBytes(span), 0)
    // 单批超出预算只允许发生在该批只有一个 span 的情况
    assert.ok(bytes <= 250_000 || chunk.length === 1, `批大小 ${bytes} 超预算且 span 数 ${chunk.length}`)
  }
})

test("splitSpansBySize：单个超大 span 单独成批且不丢失", () => {
  const spans = [fakeSpan("small", 10), fakeSpan("huge", 5 * 1024 * 1024), fakeSpan("small2", 10)]
  const chunks = splitSpansBySize(spans, 1024 * 1024)
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  assert.equal(total, 3, "不能丢 span")
  assert.ok(chunks.some((c) => c.length === 1 && c[0].name === "huge"), "超大 span 应单独成批")
})

test("splitSpansBySize：数量上限作为次级约束", () => {
  const spans = Array.from({ length: 10 }, (_, i) => fakeSpan(`s${i}`, 10))
  const chunks = splitSpansBySize(spans, 1024 * 1024, 4)
  assert.equal(chunks.length, 3)
  assert.equal(chunks[0].length, 4)
  assert.equal(chunks[2].length, 2)
})

test("splitSpansBySize：空输入返回空数组", () => {
  assert.deepEqual(splitSpansBySize([]), [])
})
