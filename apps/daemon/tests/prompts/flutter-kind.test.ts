// The 'flutter' project kind steers the agent to build a real Flutter app via
// the flutter-app skill (not an HTML prototype) and to preview it in device
// frames — assert the kind-specific guidance lands in the composed prompt.

import { describe, expect, it } from 'vitest';
import { composeSystemPrompt } from '../../src/prompts/system.js';

describe('composeSystemPrompt for kind=flutter', () => {
  it('injects flutter-app guidance and device-frame preview instruction', () => {
    const prompt = composeSystemPrompt({
      agentId: 'claude',
      metadata: { kind: 'flutter' },
    });
    expect(prompt).toContain('flutter app project');
    expect(prompt).toContain('flutter-app');
    expect(prompt).toContain('device_preview');
    expect(prompt).toContain('no-web-resources-cdn');
  });

  it('does not inject flutter guidance for a prototype', () => {
    const prompt = composeSystemPrompt({ agentId: 'claude', metadata: { kind: 'prototype' } });
    expect(prompt).not.toContain('flutter app project');
  });
});
