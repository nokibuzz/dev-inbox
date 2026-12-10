import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { connect, type McpConnection } from '../src/mcp/connect.js';
import { fetchGitlab } from '../src/sources/gitlab.js';
import { generateGitlab } from '../src/synthetic/gitlabData.js';
import { createSyntheticGitlabServer } from '../src/synthetic/gitlabServer.js';

const opts = { seed: 42, now: new Date('2026-12-09T09:00:00Z') };
let conn: McpConnection | undefined;
afterEach(async () => conn?.close());

async function connectSynthetic() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createSyntheticGitlabServer(opts).connect(serverSide);
  conn = await connect('gitlab', { transport: 'custom', create: () => clientSide });
  return conn;
}

describe('synthetic GitLab data', () => {
  it('is deterministic for a seed and clock', () => {
    expect(generateGitlab(opts)).toEqual(generateGitlab(opts));
    expect(generateGitlab({ ...opts, seed: 7 })).not.toEqual(generateGitlab(opts));
  });

  it('uses example.com hosts only', () => {
    expect(JSON.stringify(generateGitlab(opts))).not.toMatch(/https:\/\/(?!gitlab\.example\.com)/);
  });
});

describe('fetchGitlab over MCP', () => {
  it('exposes the official GitLab MCP tool names, read-only', async () => {
    const c = await connectSynthetic();
    const { tools } = await c.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['get_user', 'list_merge_requests', 'list_pipelines', 'list_todos']);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it('batches reads into one round of parallel calls and maps every result', async () => {
    const c = await connectSynthetic();
    const data = generateGitlab(opts);
    const { events, stats } = await fetchGitlab(c);

    expect(stats.errors).toEqual([]);
    expect(stats.toolCalls).toBe(5);
    const me = data.me.username;
    const expected =
      data.todos.length +
      data.mergeRequests.filter((m) => m.reviewers.some((u) => u.username === me)).length +
      data.mergeRequests.filter((m) => m.assignees.some((u) => u.username === me)).length +
      data.pipelines.filter((p) => p.status === 'failed' && p.user.username === me).length;
    expect(events).toHaveLength(expected);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    expect(events.every((e) => e.project && e.url.startsWith('https://gitlab.example.com/'))).toBe(true);
  });

  it('records tool errors instead of throwing', async () => {
    const c = await connectSynthetic();
    const broken: McpConnection = { ...c, callJson: async () => Promise.reject(new Error('boom')) };
    const { events, stats } = await fetchGitlab(broken);
    expect(events).toEqual([]);
    expect(stats.errors.length).toBeGreaterThan(0);
  });
});
