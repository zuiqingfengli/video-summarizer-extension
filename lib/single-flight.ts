// 单飞（single-flight）：同一 key 的并发调用复用同一 in-flight Promise，避免
// 「两个标签页同时总结同一视频 / 连点两次」触发两次付费 LLM/ASR 调用。
// 结算（成功或失败）后清除条目，后续调用重新执行（失败可重试）。
export function createSingleFlight<K = string>() {
  const inflight = new Map<K, Promise<unknown>>();
  return function run<T>(key: K, fn: () => Promise<T>): Promise<T> {
    const existing = inflight.get(key);
    if (existing) return existing as Promise<T>;
    // 用 Promise.resolve().then 把 fn 推迟到微任务：保证 inflight 先落表，
    // 同一 tick 内到达的第二个调用一定能命中复用，而不是与 fn 起跑竞态。
    const p = Promise.resolve()
      .then(fn)
      .finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
    inflight.set(key, p);
    return p;
  };
}
