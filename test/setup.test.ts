import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDoctor, localChecks } from '../src/commands/doctor.js';
import { loadConfig, missingEnv } from '../src/config.js';
import { addClaudeHooks, addCodexNotify, addStatusLine, CLAUDE_HOOK_EVENTS, hasClaudeHooks, hasCodexNotify } from '../src/local/install.js';
import { parseEnv, readSecrets, writeSecrets } from '../src/secrets.js';
import { DEMO_STEPS } from '../src/commands/demo.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dev-inbox-test-'));
const HOOK = '"/usr/bin/node" "/x/dev-inbox/dist/cli.js" hook claude';

describe('agent settings install', () => {
  it('adds the hook to every event once and keeps existing hooks', () => {
    const before = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
    const { settings, added } = addClaudeHooks(before, HOOK);
    expect(added).toEqual([...CLAUDE_HOOK_EVENTS]);
    expect(settings.model).toBe('opus');
    expect(settings.hooks!.Stop).toHaveLength(2);
    expect(settings.hooks!.Stop![0]!.hooks![0]!.command).toBe('say done');
    expect(hasClaudeHooks(settings)).toBe(true);
    expect(addClaudeHooks(settings, HOOK).added).toEqual([]);
  });

  it('never replaces an existing status line', () => {
    expect(addStatusLine({ statusLine: { type: 'command', command: 'mine' } }, 'x status').added).toBe(false);
    expect(addStatusLine({}, 'x status').settings.statusLine).toEqual({ type: 'command', command: 'x status' });
  });

  it('puts Codex notify at top level, before the first table, and keeps another notify', () => {
    const toml = 'model = "o3"\n\n[mcp_servers.x]\ncommand = "y"\n';
    const r = addCodexNotify(toml, ['/usr/bin/node', '/x/cli.js', 'hook', 'codex']);
    expect(r.toml).toBe('model = "o3"\n\nnotify = ["/usr/bin/node","/x/cli.js","hook","codex"]\n\n[mcp_servers.x]\ncommand = "y"\n');
    expect(hasCodexNotify(r.toml)).toBe(true);
    expect(addCodexNotify('', ['a', 'hook', 'codex']).toml).toBe('notify = ["a","hook","codex"]\n');
    const other = addCodexNotify('notify = ["terminal-notifier"]\n', ['a', 'hook', 'codex']);
    expect(other).toMatchObject({ added: false, conflict: true });
  });
});

describe('secrets and config', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('parses env files and writes secrets with mode 600', () => {
    expect(parseEnv("# c\nA=1\nB='x y'\n C = \"z\"\nbad line")).toEqual({ A: '1', B: 'x y', C: 'z' });
    const dir = tmp();
    const file = join(dir, 'secrets.env');
    writeSecrets({ GITLAB_TOKEN: 'glpat-1' }, file);
    writeSecrets({ ARGOCD_TOKEN: 'a' }, file);
    expect(readSecrets(file)).toEqual({ GITLAB_TOKEN: 'glpat-1', ARGOCD_TOKEN: 'a' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('turns a source with a missing token off instead of failing', async () => {
    const dir = tmp();
    process.env.DEV_INBOX_HOME = dir;
    delete process.env.DI_TEST_MISSING;
    process.env.DI_TEST_SET = 'ok';
    const file = join(dir, 'config.json');
    const server = (v: string) => ({ transport: 'http', url: 'https://x', headers: { Authorization: `Bearer \${${v}}` } });
    writeFileSync(
      file,
      JSON.stringify({ sources: [{ id: 'a', type: 'gitlab', server: server('DI_TEST_SET') }, { id: 'b', type: 'jira', server: server('DI_TEST_MISSING') }, { id: 'c', type: 'jira', enabled: false, server: server('DI_TEST_MISSING') }] }),
    );
    const config = await loadConfig(file);
    expect(config.sources.map((s) => s.id)).toEqual(['a']);
    expect(config.disabled).toEqual([
      { id: 'b', reason: 'DI_TEST_MISSING not set' },
      { id: 'c', reason: 'disabled in config' },
    ]);
    expect(missingEnv({ x: '${DI_TEST_SET} ${DI_TEST_MISSING}' })).toEqual(['DI_TEST_MISSING']);
    // ~/.dev-inbox/config.json is picked up without --config; --demo ignores it.
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ sources: [] }));
    expect((await loadConfig()).synthetic).toBe(false);
    expect((await loadConfig(undefined, { demo: true })).synthetic).toBe(true);
  });
});

describe('source on/off', () => {
  it('turns a source off and on again in config.json', async () => {
    const { sourceCommand } = await import('../src/commands/source.js');
    const file = join(tmp(), 'config.json');
    writeFileSync(file, JSON.stringify({ sources: [{ id: 'argocd', type: 'argocd', server: {} }] }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(sourceCommand(['argocd', 'off'], file)).toBe(0);
      expect(JSON.parse(readFileSync(file, 'utf8')).sources[0].enabled).toBe(false);
      expect(sourceCommand(['argocd', 'on'], file)).toBe(0);
      expect(JSON.parse(readFileSync(file, 'utf8')).sources[0].enabled).toBeUndefined();
      expect(sourceCommand(['nope', 'off'], file)).toBe(1);
      expect(sourceCommand(['argocd', 'maybe'], file)).toBe(2);
    } finally {
      log.mockRestore();
      err.mockRestore();
    }
  });
});

describe('doctor', () => {
  it('prints one line per check and a summary', () => {
    const out = formatDoctor([
      { name: 'gitlab', state: 'ok', detail: 'connected' },
      { name: 'jira', state: 'fix', detail: 'ATLASSIAN_AUTH not set' },
      { name: 'teams', state: 'off', detail: 'not available yet' },
    ]);
    expect(out).toBe(['Dev Inbox doctor', '  ✓ gitlab  connected', '  ✗ jira    ATLASSIAN_AUTH not set', '  – teams   not available yet', '', '1 ok · 1 to fix · 1 off', 'Fix or add: dev-inbox wizard'].join('\n'));
  });

  it('reads agent settings without changing them', () => {
    const home = tmp();
    expect(localChecks(home).find((c) => c.name === 'claude hooks')).toMatchObject({ state: 'off' });
  });
});

describe('demo', () => {
  it('runs its steps in time order', () => {
    const times = DEMO_STEPS.map((s) => s.at);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
});
