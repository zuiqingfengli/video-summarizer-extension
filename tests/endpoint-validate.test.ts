import { describe, it, expect } from 'vitest';
import { validateEndpoint } from '../lib/settings';

describe('validateEndpoint', () => {
  it('https 远程端点合法', () => {
    expect(validateEndpoint('https://api.deepseek.com/v1')).toEqual({ ok: true });
  });
  it('http 本机回环合法（本地 Ollama 等）', () => {
    expect(validateEndpoint('http://localhost:11434/v1').ok).toBe(true);
    expect(validateEndpoint('http://127.0.0.1:11434').ok).toBe(true);
    expect(validateEndpoint('http://[::1]:11434').ok).toBe(true);
  });
  it('http 远程端点拒绝（避免密钥/字幕明文外泄）', () => {
    expect(validateEndpoint('http://api.example.com/v1')).toEqual({ ok: false, reason: 'insecure' });
  });
  it('非 http(s) scheme 拒绝', () => {
    expect(validateEndpoint('ftp://x.com')).toEqual({ ok: false, reason: 'scheme' });
    expect(validateEndpoint('file:///etc/passwd')).toEqual({ ok: false, reason: 'scheme' });
  });
  it('垃圾输入拒绝', () => {
    expect(validateEndpoint('not a url')).toEqual({ ok: false, reason: 'scheme' });
    expect(validateEndpoint('')).toEqual({ ok: false, reason: 'scheme' });
  });
});
