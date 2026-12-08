// presetSync 的写操作不能在宿主配置事务里直接执行：
// dsh-config-editor 的 edit() 在 HMR/文件锁事务内运行；如果在 loader/volatile-update
// 或 scope cleanup 里同步调用它，会撞 “HMR transactions cannot be nested” 或
// 同进程 atomic-write 锁不可重入。
//
// 调度器在模块首次 import 时创建（冷启动路径在事务外；运行期安装/HMR 重载时模块可能在事务内求值，此时写入会 give-up，需重启 DSH），之后 apply() 只复用；
// 常驻 interval 不在事务内创建。schedule() 只入队，真正的 edit/restore
// 由 interval 回调执行，任务的 AsyncLocalStorage 上下文因此来自 import，而
// 不是触发配置保存/重载的那个事务。
//
// close() 有宽限期：Cordis 的父/子 fiber cleanup 不在同一微任务里，close 可能
// 先于 scope cleanup 的“排队还原”执行；宽限期内 schedule() 仍接受任务，避免
// 还原被静默丢弃。

export function createPresetScheduler({
  intervalMs = 250,
  closeGraceMs = 30000,
  log = () => {},
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let queue = []
  let running = false
  let closing = false
  let stopped = false
  let stopping = null
  let timer = null

  const stop = () => {
    if (stopping) {
      clearTimeoutFn(stopping)
      stopping = null
    }
    if (!timer) {
      stopped = true
      closing = false
      return
    }
    clearIntervalFn(timer)
    timer = null
    stopped = true
    closing = false
  }

  const armStop = () => {
    if (!closing || stopping) return
    stopping = setTimeoutFn(() => {
      stopping = null
      if (queue.length > 0 || running) {
        armStop()
        return
      }
      stop()
    }, closeGraceMs)
    if (stopping && typeof stopping.unref === 'function') stopping.unref()
  }

  const flush = async () => {
    if (running) return
    running = true
    try {
      while (queue.length > 0) {
        const task = queue.shift()
        try {
          await task()
        } catch (error) {
          log('preset-sync-scheduler-failed', { error: String(error && error.message ? error.message : error) })
        }
      }
    } finally {
      running = false
      if (closing && queue.length === 0) armStop()
    }
  }

  const start = () => {
    if (timer) return
    stopped = false
    timer = setIntervalFn(() => {
      if (queue.length > 0 && !running) void flush()
    }, intervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  start()

  return {
    /** 只置 pending，不在调用方的上下文里创建 timer。 */
    schedule(task) {
      if (stopped || typeof task !== 'function') {
        log('preset-sync-scheduler-dropped', { stopped })
        return false
      }
      queue.push(task)
      return true
    },
    /** 宽限期后才停；等待子 fiber cleanup 的还原任务排进来。 */
    close() {
      if (stopped) return
      closing = true
      armStop()
    },
    /** 插件被重新 apply 时复用；取消宽限期，若已真正停止则重开。 */
    reopen() {
      if (stopping) {
        clearTimeoutFn(stopping)
        stopping = null
      }
      closing = false
      if (stopped) start()
    },
    get pending() {
      return queue.length > 0
    },
  }
}
