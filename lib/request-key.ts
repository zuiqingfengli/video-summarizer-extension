import { MT } from './messages';

// 单飞去重身份：只对「会触发付费外部调用（LLM/ASR）或重下载」的长操作生成键。
// 便宜/无副作用的消息（GET_SETTINGS/CLEAR_CACHE 等）返回 null，不参与单飞。
// 身份必须覆盖所有影响产物的维度：视频身份(source/videoId/cid/p)、显式选轨、
// 总结的 regenerate、问答的 question/web。provider/model/lang 不并入——同视频
// 同轨的并发请求结果一致，不同设置下的边界由缓存键各自兜底。
export interface DedupShape {
  type?: string;
  source?: string;
  videoId?: string;
  cid?: number;
  p?: number;
  pickedTrack?: { languageCode?: string };
  regenerate?: boolean;
  question?: string;
  web?: boolean;
}

export function requestIdentity(m: DedupShape | undefined): string | null {
  if (!m?.type) return null;
  const base = `${m.source ?? ''}|${m.videoId ?? ''}|${m.cid ?? ''}|${m.p ?? 1}|${m.pickedTrack?.languageCode ?? ''}`;
  switch (m.type) {
    case MT.SUMMARIZE:
      return `sum|${base}|${m.regenerate ? 'r' : ''}`;
    case MT.MINDMAP:
      return `mm|${base}`;
    case MT.GET_TRANSCRIPT:
      return `tr|${base}`;
    case MT.ASK_VIDEO:
      return `ask|${base}|${m.web ? 'w' : ''}|${(m.question ?? '').trim()}`;
    case MT.SHARE:
      return `share|${base}`;
    default:
      return null;
  }
}
