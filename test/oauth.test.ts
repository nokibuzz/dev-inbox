import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { signIn } from '../src/commands/login.js';
import { loadConfig } from '../src/config.js';
import { featureOn } from '../src/features.js';
import { connect } from '../src/mcp/connect.js';
import { hasTokens, oauthPath } from '../src/mcp/oauth.js';

/**
 * A fake OAuth-protected MCP server: protected resource metadata, authorization server metadata,
 * dynamic client registration, PKCE (S256) and refresh. It checks what a real server checks.
 */
const body = (req: IncomingMessage) => new Promise<string>((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

let server: Server;
let base = '';
const codes = new Map<string, { challenge: string; scope: string | null }>();
const log: string[] = [];
let validToken = 'access-1';

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    const json = (code: number, v: unknown) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['read', 'write'] });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], grant_types_supported: ['authorization_code', 'refresh_token'] });
    if (url.pathname === '/register') {
      const meta = JSON.parse(await body(req));
      log.push('register');
      return json(201, { ...meta, client_id: 'client-1' });
    }
    if (url.pathname === '/authorize') {
      const code = `code-${codes.size + 1}`;
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, scope: url.searchParams.get('scope') });
      log.push(`authorize scope=${url.searchParams.get('scope')}`);
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state')!);
      return res.writeHead(302, { location: back.toString() }).end();
    }
    if (url.pathname === '/token') {
      const p = new URLSearchParams(await body(req));
      if (p.get('grant_type') === 'authorization_code') {
        const c = codes.get(p.get('code')!);
        const ok = c && createHash('sha256').update(p.get('code_verifier')!).digest('base64url') === c.challenge;
        log.push(`token pkce=${ok ? 'ok' : 'bad'}`);
        if (!ok) return json(400, { error: 'invalid_grant' });
        return json(200, { access_token: 'access-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
      }
      if (p.get('grant_type') === 'refresh_token' && p.get('refresh_token') === 'refresh-1') {
        log.push('refresh');
        return json(200, { access_token: 'access-2', token_type: 'Bearer', expires_in: 3600 });
      }
      return json(400, { error: 'invalid_grant' });
    }
    if (url.pathname === '/mcp') {
      if (req.headers.authorization !== `Bearer ${validToken}`) {
        return res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
      }
      const mcp = new McpServer({ name: 'fake-calendar', version: '1' });
      mcp.registerTool('list_events', { inputSchema: {} }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ events: [] }) }] }));
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(t);
      return t.handleRequest(req, res, JSON.parse((await body(req)) || 'null'));
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('OAuth', () => {
  it('signs in with discovery, registration and PKCE, keeps tokens private, then refreshes without a browser', async () => {
    process.env.DEV_INBOX_HOME = mkdtempSync(join(tmpdir(), 'dev-inbox-oauth-'));
    const http = { transport: 'http' as const, url: `${base}/mcp`, oauth: { scopes: ['read'], redirectPort: 33500 + Math.floor(Math.random() * 400) } };

    // Polling never opens a browser: without tokens it fails with a clear message.
    await expect(connect('cal', http)).rejects.toThrow(/not signed in: run dev-inbox login cal/);

    // The "browser": follow the authorize redirect back to the loopback callback.
    const result = await signIn('cal', http, (url) => {
      void fetch(url, { redirect: 'manual' }).then((r) => fetch(r.headers.get('location')!));
    });
    expect(result).toEqual({ ok: true, already: false, tools: ['list_events'] });
    expect(log).toEqual(['register', 'authorize scope=read', 'token pkce=ok']);
    expect(hasTokens('cal')).toBe(true);
    expect(statSync(oauthPath('cal')).mode & 0o777).toBe(0o600);

    // Token expired on the server: the next poll refreshes it, no browser.
    validToken = 'access-2';
    const conn = await connect('cal', http);
    expect((await conn.callJson('list_events')).value).toEqual({ events: [] });
    await conn.close();
    expect(log.at(-1)).toBe('refresh');
    expect(JSON.parse(readFileSync(oauthPath('cal'), 'utf8')).tokens).toMatchObject({ access_token: 'access-2', refresh_token: 'refresh-1' });
  });

  it('is behind a feature flag: env wins over config, default on', async () => {
    expect(featureOn('oauth')).toBe(true);
    expect(featureOn('oauth', { oauth: false })).toBe(false);
    process.env.DEV_INBOX_FEATURE_OAUTH = 'on';
    expect(featureOn('oauth', { oauth: false })).toBe(true);
    process.env.DEV_INBOX_FEATURE_OAUTH = 'off';
    expect(featureOn('oauth')).toBe(false);
  });

  it('turns an OAuth source off when the flag is off or nobody signed in', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dev-inbox-oauth-'));
    process.env.DEV_INBOX_HOME = home;
    const file = join(home, 'config.json');
    const source = { id: 'calendar', type: 'declarative', server: { transport: 'http', url: `${base}/mcp`, oauth: {} }, options: { calls: [] } };
    writeFileSync(file, JSON.stringify({ sources: [source] }));
    expect((await loadConfig(file)).disabled).toEqual([{ id: 'calendar', reason: 'not signed in: run dev-inbox login calendar' }]);
    writeFileSync(file, JSON.stringify({ features: { oauth: false }, sources: [source] }));
    expect((await loadConfig(file)).disabled?.[0]?.reason).toMatch(/^OAuth feature off/);
    // A config with only flags keeps the synthetic demo sources.
    writeFileSync(file, JSON.stringify({ features: { oauth: false } }));
    const c = await loadConfig(file);
    expect([c.synthetic, c.sources.length, c.features]).toEqual([true, 4, { oauth: false }]);
  });
});
