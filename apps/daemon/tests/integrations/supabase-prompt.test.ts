// Prompt-side contract for the per-project Supabase connection: the
// composed system prompt carries the url + publishable anon key inside a
// <project-backend> block, and the service-role key can never appear —
// backendPromptBlock is the only prompt-facing serializer and it does not
// read the field at all.

import { describe, expect, it } from 'vitest';
import { backendPromptBlock } from '../../src/integrations/supabase.js';
import { composeSystemPrompt } from '../../src/prompts/system.js';

const connection = {
  provider: 'supabase' as const,
  url: 'https://xyz.supabase.co',
  anonKey: 'anon-public-key',
  serviceRoleKey: 'service-role-SECRET',
};

describe('backendPromptBlock', () => {
  it('renders url + anon key and the supabase-js v2 CDN instruction', () => {
    const block = backendPromptBlock(connection);
    expect(block).toContain('<project-backend>');
    expect(block).toContain('url: https://xyz.supabase.co');
    expect(block).toContain('anonKey: anon-public-key');
    expect(block).toContain('@supabase/supabase-js@2');
    expect(block).toContain('createClient(url, anonKey)');
  });

  it('returns null when the project has no usable connection', () => {
    expect(backendPromptBlock(null)).toBeNull();
    expect(backendPromptBlock({ provider: 'supabase', url: '', anonKey: '' })).toBeNull();
    expect(backendPromptBlock({ provider: 'supabase', url: 'https://x.co', anonKey: '' })).toBeNull();
  });

  it('adds migration guidance when accessToken + projectRef are configured, without the token', () => {
    const block = backendPromptBlock(
      { ...connection, accessToken: 'sbp_access-token-SECRET', projectRef: 'xyzref' },
      'proj-1',
    );
    expect(block).toContain('od backend migrate --project proj-1');
    expect(block).toContain('--sql-file -');
    expect(block).toContain('od backend schema --project proj-1 --json');
    expect(block).toContain('Row Level Security');
    expect(block).not.toContain('sbp_access-token-SECRET');
    expect(block).not.toContain('accessToken');
  });

  it('omits migration guidance when the Management API is not configured', () => {
    const block = backendPromptBlock(connection, 'proj-1');
    expect(block).not.toContain('od backend migrate');
    expect(block).not.toContain('Row Level Security');
    const partial = backendPromptBlock(
      { ...connection, accessToken: 'sbp_access-token-SECRET' },
      'proj-1',
    );
    expect(partial).not.toContain('od backend migrate');
  });
});

describe('composeSystemPrompt with a connected backend', () => {
  it('injects the <project-backend> block and never the service-role key or access token', () => {
    const block = backendPromptBlock(
      { ...connection, accessToken: 'sbp_access-token-SECRET', projectRef: 'xyzref' },
      'proj-1',
    );
    expect(block).not.toBeNull();
    const prompt = composeSystemPrompt({
      agentId: 'claude',
      projectBackendBlock: block ?? undefined,
    });
    expect(prompt).toContain('<project-backend>');
    expect(prompt).toContain('anonKey: anon-public-key');
    expect(prompt).toContain('od backend migrate --project proj-1');
    expect(prompt).not.toContain('service-role-SECRET');
    expect(prompt).not.toContain('serviceRoleKey');
    expect(prompt).not.toContain('sbp_access-token-SECRET');
    expect(prompt).not.toContain('accessToken');
  });

  it('omits the block entirely when no backend is connected', () => {
    const prompt = composeSystemPrompt({ agentId: 'claude' });
    expect(prompt).not.toContain('<project-backend>');
  });
});
