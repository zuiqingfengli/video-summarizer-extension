import type { ProgressInfo, Settings, VideoRef } from './types';
import type {
  AskRequest, ExportRequest, MindmapRequest, ShareRequest, SummarizeRequest,
} from './summarize-service';

// —— 扩展内运行时消息协议 ——
// 此前 type 字符串散落在 panel/content/background/options/offscreen 五处，
// 全靠 any 收发，改协议名没有编译期兜底。集中定义后：
//   - 发送方用 MT.X 构造消息（拼错编译期报错）
//   - 接收方 switch (msg.type) 可穷举检查
// 消息值仍是旧字符串字面量——协议未变，只收敛定义点
export const MT = {
  // content/panel/options → SW
  SUMMARIZE: 'SUMMARIZE',
  MINDMAP: 'MINDMAP',
  GET_TRANSCRIPT: 'GET_TRANSCRIPT',
  ASK_VIDEO: 'ASK_VIDEO',
  GET_QA_HISTORY: 'GET_QA_HISTORY',
  EXPORT: 'EXPORT',
  SHARE: 'SHARE',
  GET_SETTINGS: 'GET_SETTINGS',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
  OPEN_OPTIONS: 'OPEN_OPTIONS',
  CLEAR_CACHE: 'CLEAR_CACHE',
  VS_PING: 'VS_PING',
  // SW → content（tabs.sendMessage）
  PROGRESS: 'PROGRESS',
  FETCH_AUDIO: 'FETCH_AUDIO',
  TOGGLE_PANEL: 'TOGGLE_PANEL',
} as const;
export type MessageType = (typeof MT)[keyof typeof MT];

// Gemini Nano 的 Prompt API 需要 window 上下文——经 offscreen 文档代理；
// target 字段把消息路由到 nano.ts 的监听器，区别于 type 分发
export const NANO_TARGET = 'nano-offscreen';

// content/panel/options → SW 的请求消息体（判别联合）
export type RuntimeMessage =
  | ({ type: typeof MT.SUMMARIZE } & SummarizeRequest)
  | ({ type: typeof MT.MINDMAP } & MindmapRequest)
  | ({ type: typeof MT.GET_TRANSCRIPT } & SummarizeRequest)
  | ({ type: typeof MT.ASK_VIDEO } & AskRequest)
  | ({ type: typeof MT.GET_QA_HISTORY } & VideoRef)
  | ({ type: typeof MT.EXPORT } & ExportRequest)
  | ({ type: typeof MT.SHARE } & ShareRequest)
  | { type: typeof MT.GET_SETTINGS }
  | { type: typeof MT.SAVE_SETTINGS; settings: Partial<Settings> }
  | { type: typeof MT.OPEN_OPTIONS }
  | { type: typeof MT.CLEAR_CACHE }
  | { type: typeof MT.VS_PING };

// SW → content 的下行消息
export type TabMessage =
  | ({ type: typeof MT.PROGRESS } & ProgressInfo)
  | { type: typeof MT.FETCH_AUDIO; url: string; start: number; end: number }
  | { type: typeof MT.TOGGLE_PANEL };

// SW → offscreen 文档（nano.ts 监听）。kind/prompt 线上始终成对出现，
// 但字段保持可选——跨边界消息是运行时数据，接收方按缺省容忍
export interface NanoMessage {
  target: typeof NANO_TARGET;
  kind: 'availability' | 'complete';
  prompt?: { system?: string; user?: string };
}

// Nano 流式：sendMessage 单次响应回不了增量，走 runtime.connect 长连接。
// SW 侧 connect({name}) → offscreen onConnect 监听同名 port，请求帧沿 port 下行
export const NANO_STREAM_PORT = 'nano-stream';

// port 下行帧（SW → offscreen）：复用 NanoMessage 形状，kind 固定 'stream'
export type NanoStreamRequest = Omit<NanoMessage, 'kind'> & { kind: 'stream' };

// port 上行帧（offscreen → SW）：delta 增量若干 → 终态 result 一帧
export type NanoStreamEvent =
  | { type: 'delta'; delta: string }
  | { type: 'result'; res: unknown };
