import { describe, it, expect } from 'vitest';
import { buildFinalPrompt, buildNotesPrompt, buildReducePrompt, buildRepairPrompt } from '../lib/summarize/prompt';

describe('prompts', () => {
  it('final prompt includes schema keys, language and timestamps rule', () => {
    const p = buildFinalPrompt('[0:01] hello', 'zh');
    expect(p.system).toContain('tldr');
    expect(p.system).toContain('chapters');
    expect(p.user).toContain('[0:01] hello');
    expect(p.system + p.user).toMatch(/中文/);
  });
  it('final prompt asks for verdict field', () => {
    expect(buildFinalPrompt('x', 'zh').system).toContain('verdict');
  });
  it('english language request', () => {
    expect(buildFinalPrompt('x', 'en').system).toMatch(/English/);
  });
  it('schema explains timestamp format and mm:ss → seconds conversion', () => {
    const p = buildFinalPrompt('x', 'zh');
    expect(p.system).toContain('[h:mm:ss]');
    expect(p.system).toContain('ts:83');
    expect(p.system).toContain('ts:3723');
  });
  it('notes prompt marks chunk index', () => {
    const p = buildNotesPrompt('chunk text', 2, 5, 'zh');
    expect(p.user).toContain('2/5');
    expect(p.system).toMatch(/中文/);
  });
  it('notes prompt respects english lang', () => {
    expect(buildNotesPrompt('x', 1, 3, 'en').system).toMatch(/English/);
  });
  it('reduce prompt embeds notes', () => {
    expect(buildReducePrompt('NOTE_A', 'zh').user).toContain('NOTE_A');
  });
  it('repair prompt embeds broken output', () => {
    expect(buildRepairPrompt('BROKEN', 'zh').user).toContain('BROKEN');
  });
  it('repair prompt respects english lang', () => {
    expect(buildRepairPrompt('BROKEN', 'en').system).toMatch(/English/);
  });
});
