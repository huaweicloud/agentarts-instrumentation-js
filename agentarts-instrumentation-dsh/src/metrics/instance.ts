// 进程级实例标识：探针自监控指标的 instance 标签。
//
// 用于区分同一用户同时运行的多个 DSH 进程（如 desktop 与 web）：各进程的序列由 instance 区分，不会相互覆盖。
// 标识只由进程号与启动时间组成，不含主机名等设备信息。
export function createInstanceId(startedAtMs: number = Date.now()): string {
  return `dsh-${process.pid}-${startedAtMs}`
}
