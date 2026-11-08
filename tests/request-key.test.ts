import { describe, it, expect } from 'vitest';
import { requestIdentity } from '../lib/request-key';
import { MT } from '../lib/messages';

describe('requestIdentity', () => {
  const base = { source: 'bilibili', videoId: 'BV1', cid: 123, p: 1 };
  it('相同总结请求身份一致', () => {
    expect(requestIdentity({ type: MT.SUMMARIZE, ...base }))
      .toBe(requestIdentity({ type: MT.SUMMARIZE, ...base }));
  });
  it('cid / 分P / 选轨 / regenerate 都影响身份', () => {
    const a = requestIdentity({ type: MT.SUMMARIZE, ...base });
    expect(requestIdentity({ type: MT.SUMMARIZE, ...base, cid: 999 })).not.toBe(a);
    expect(requestIdentity({ type: MT.SUMMARIZE, ...base, p: 2 })).not.toBe(a);
    expect(requestIdentity({ type: MT.SUMMARIZE, ...base, pickedTrack: { languageCode: 'en' } })).not.toBe(a);
    expect(requestIdentity({ type: MT.SUMMARIZE, ...base, regenerate: true })).not.toBe(a);
  });
  it('问答身份含问题与联网开关', () => {
    const a = requestIdentity({ type: MT.ASK_VIDEO, ...base, question: '总结一下' });
    expect(requestIdentity({ type: MT.ASK_VIDEO, ...base, question: '总结一下' })).toBe(a);
    expect(requestIdentity({ type: MT.ASK_VIDEO, ...base, question: '别的' })).not.toBe(a);
    expect(requestIdentity({ type: MT.ASK_VIDEO, ...base, question: '总结一下', web: true })).not.toBe(a);
  });
  it('总结 / 导图 / 字幕 / 分享 前缀互不相同', () => {
    const ids = new Set([
      requestIdentity({ type: MT.SUMMARIZE, ...base }),
      requestIdentity({ type: MT.MINDMAP, ...base }),
      requestIdentity({ type: MT.GET_TRANSCRIPT, ...base }),
      requestIdentity({ type: MT.SHARE, ...base }),
    ]);
    expect(ids.size).toBe(4);
  });
  it('便宜 / 无副作用消息不参与单飞（null）', () => {
    expect(requestIdentity({ type: MT.GET_SETTINGS })).toBeNull();
    expect(requestIdentity({ type: MT.CLEAR_CACHE })).toBeNull();
    expect(requestIdentity(undefined)).toBeNull();
  });
});
