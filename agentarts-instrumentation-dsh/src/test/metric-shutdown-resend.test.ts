// 关闭时的指标补发（回归测试）：此前导出失败留下的数据块，在 shutdownOtel 的最终导出中必须被补发，
// 而不是因为模块级 producer 引用已置空就被整体丢弃。
// 用本地 OTLP gRPC 接收端 + 真实 initOtel / shutdownOtel，验证包装器绑定的是本管线的 producer。
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as grpc from "@grpc/grpc-js"
import { initOtel, recordCallMetric, shutdownOtel } from "../otel-reporter.js"

const METRICS_PATH = "/opentelemetry.proto.collector.metrics.v1.MetricsService/Export"
// 接收端原样透传字节：不做 protobuf 编解码
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const identity = (value: any): any => value

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) return false
    await sleep(100)
  }
  return true
}

/** 本地接收端：前 failFirst 次导出调用返回 UNAVAILABLE，之后成功；记录每次请求的原始字节 */
async function startReceiver(failFirst: number) {
  const server = new grpc.Server()
  const requests: Buffer[] = []
  server.addService(
    {
      Export: {
        path: METRICS_PATH,
        requestStream: false,
        responseStream: false,
        requestSerialize: identity,
        requestDeserialize: identity,
        responseSerialize: identity,
        responseDeserialize: identity
      }
    },
    {
      Export: (call: grpc.ServerUnaryCall<Buffer, Buffer>, callback: grpc.sendUnaryData<Buffer>) => {
        requests.push(Buffer.from(call.request))
        if (requests.length <= failFirst) {
          callback({ code: grpc.status.UNAVAILABLE, details: "injected failure" })
          return
        }
        callback(null, Buffer.alloc(0))
      }
    }
  )
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
      error ? reject(error) : resolve(bound)
    )
  })
  return {
    port,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve())
      })
  }
}

test(
  "关闭时补发：最终导出先补发此前失败的数据块（原始字节不变），再发送本窗口",
  { timeout: 60_000 },
  async () => {
    // 一次导出的 3 次尝试（退避 2s / 8s）全部失败后，数据块才进入待补发队列
    const receiver = await startReceiver(3)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-metric-shutdown-"))
    const healthPath = path.join(dir, "health.json")
    try {
      initOtel(
        {
          agentarts_agentops_otel_agent_apm_enable: false,
          agentarts_agentops_otel_agent_aom_enable: true,
          agentarts_agentops_aom_exporter_endpoint: `http://127.0.0.1:${receiver.port}`,
          agentarts_agentops_aom_access_code: "test-access-code",
          agentarts_agentops_aom_prometheus_id: "prom-test",
          agentarts_project_id: "project-test",
          agentarts_agent_project_id: "agent-project-test",
          agent_resource_id: "r-shutdown",
          metrics: { exportIntervalSeconds: 10 }
        },
        { userId: "u1", healthFilePath: healthPath }
      )
      recordCallMetric({
        spanKind: "LLM",
        modelName: "m1",
        conversationId: "c1",
        userId: "u1",
        durationSeconds: 0.5,
        ttftSeconds: 0.1,
        inputTokens: 3,
        outputTokens: 2
      })

      // 第一次周期导出（10 秒后）的 3 次尝试全部失败
      assert.ok(await waitFor(() => receiver.requests.length >= 3, 40_000), `首次导出的失败尝试未到达：${receiver.requests.length}`)
      await sleep(500)

      await shutdownOtel()

      // 最终导出：先补发失败的那块（与第一次失败的请求字节一致），再发送本窗口
      assert.ok(receiver.requests.length >= 5, `最终导出应包含补发块与本窗口，实际共 ${receiver.requests.length} 次请求`)
      assert.ok(
        receiver.requests[3].equals(receiver.requests[0]),
        "补发的应是原始数据块：序列化结果与第一次失败的请求一致"
      )
      assert.ok(!receiver.requests[4].equals(receiver.requests[0]), "本窗口的数据与补发块不同")

      const health = JSON.parse(fs.readFileSync(healthPath, "utf-8")) as {
        channels: { metrics: { exportOk: number; exportFail: number; dropped: number } }
      }
      assert.equal(health.channels.metrics.exportFail, 1, "首次导出记为一次失败")
      assert.ok(health.channels.metrics.exportOk >= 2, "补发块与本窗口各记为一次成功")
      assert.equal(health.channels.metrics.dropped, 0, "关闭时没有数据被丢弃")
    } finally {
      await receiver.stop()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
)
