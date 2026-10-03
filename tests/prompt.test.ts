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
  it('english language request', () => {
    expect(buildFinalPrompt('x', 'en').system).toMatch(/English/);
  });
  it('notes prompt marks chunk index', () => {
    const p = buildNotesPrompt('chunk text', 2, 5);
    expect(p.user).toContain('2/5');
  });
  it('reduce prompt embeds notes', () => {
    expect(buildReducePrompt('NOTE_A', 'zh').user).toContain('NOTE_A');
  });
  it('repair prompt embeds broken output', () => {
    expect(buildRepairPrompt('BROKEN').user).toContain('BROKEN');
  });
});
