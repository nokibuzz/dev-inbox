import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { explainError, redactReport } from '../src/commands/doctor.js';
import { existingChoice } from '../src/commands/init.js';
import { sourceEvents } from '../src/commands/watch.js';
import { COMMANDS, VERSION } from '../src/version.js';

const stats = (source: string, errors: string[] = [], items = 2) => ({ source, toolCalls: 2, bytes: 10, ms: 5, items, errors });

describe('version handshake', () => {
  it('matches package.json and lists the commands ViperTerm needs', () => {
    expect(JSON.parse(readFileSync('package.json', 'utf8')).version).toBe(VERSION);
    for (const c of ['wizard', 'doctor', 'events']) expect(COMMANDS).toContain(c);
  });
});

describe('source health in the events stream', () => {
  it('reports a failing source once, and again when it recovers', () => {
    const at = '2026-12-16T09:00:00.000Z';
    const first = sourceEvents(undefined, [stats('gitlab'), stats('jira', ['searchJiraIssuesUsingJql: 401 Unauthorized'], 0)], at);
    expect(first).toEqual([
      { type: 'source', id: 'gitlab', ok: true, items: 2, at },
      { type: 'source', id: 'jira', ok: false, error: 'searchJiraIssuesUsingJql: 401 Unauthorized', items: 0, at },
    ]);
    const prev = [stats('gitlab'), stats('jira', ['searchJiraIssuesUsingJql: 401 Unauthorized'], 0)];
    expect(sourceEvents(prev, prev, at)).toEqual([]);
    expect(sourceEvents(prev, [stats('gitlab'), stats('jira')], at)).toEqual([{ type: 'source', id: 'jira', ok: true, items: 2, at }]);
  });
});

describe('doctor', () => {
  it('explains query errors in words you can act on', () => {
    expect(explainError('MCP error: 401 Unauthorized')).toContain('sign-in rejected');
    expect(explainError('403 Forbidden')).toContain('no permission');
    expect(explainError('no answer in 15s')).toContain('VPN');
    expect(explainError('weird')).toBe('');
  });
  it('redacts hosts, e-mails, tokens and the home folder for a bug report', () => {
    const r = redactReport('✓ gitlab https://gitlab.corp.example.com/api/v4/mcp · petar@example.com · glpat-abcdefghijkl1234 · /Users/p/.dev-inbox/config.json · argo.pipeline.example.com', '/Users/p');
    expect(r).not.toMatch(/corp|petar@|glpat-abc|\/Users\/p|pipeline/);
    expect(r).toContain('~/.dev-inbox/config.json');
  });
});

describe('wizard with an earlier config', () => {
  it('keeps by default, and understands reconfigure and turn off', () => {
    expect(existingChoice('')).toBe('keep');
    expect(existingChoice('k')).toBe('keep');
    expect(existingChoice('r')).toBe('reconfigure');
    expect(existingChoice('o')).toBe('off');
    expect(existingChoice('turn off')).toBe('off');
  });
});
