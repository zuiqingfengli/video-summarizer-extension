import type { ProgressInfo, ProgressReporter } from './types';

// SW→面板的流式 delta 合并器：SSE 端点每秒可推几十个增量，逐个 sendMessage
// 开销大且拖慢面板渲染——按 ≥FLUSH_BYTES 或 FLUSH_MS 窗口合并，顺序与内容不变。
// 非 stream 阶段消息先排空残 buffer 再直发，保证面板收到的事件顺序不乱；
// 调用方在最终响应前必须 flush()，否则尾部不足阈值的 delta 会丢（不影响结果——
// 完成后结构化渲染会整体替换流式文本，这里只保证感知完整）。
const FLUSH_MS = 80;
const FLUSH_BYTES = 512;

export function createProgressSender(send: (info: ProgressInfo) => void): {
  report: ProgressReporter; flush: () => void;
} {
  let deltaBuf = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (deltaBuf) { send({ stage: 'stream', delta: deltaBuf }); deltaBuf = ''; }
  };
  const report: ProgressReporter = (info) => {
    if (info.stage === 'stream' && typeof info.delta === 'string' && info.delta) {
      deltaBuf += info.delta;
      if (deltaBuf.length >= FLUSH_BYTES) flush();
      else if (!timer) timer = setTimeout(flush, FLUSH_MS);
      return;
    }
    flush();
    send(info);
  };
  return { report, flush };
}
