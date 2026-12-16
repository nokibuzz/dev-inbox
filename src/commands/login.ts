import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { configPath, missingEnv } from '../config.js';
import { featureEnv, featureOn, type FeatureFlags } from '../features.js';
import { FileOAuthProvider, forgetTokens, waitForCallback } from '../mcp/oauth.js';
import { loadSecrets } from '../secrets.js';
import type { SourceConfig } from '../sources/types.js';

/**
 * `dev-inbox login <source>`: the only place that opens a browser for OAuth.
 * Flow: try to connect → server says 401 → SDK finds the auth server, opens the sign-in page →
 * the browser comes back to http://127.0.0.1:<port>/callback → exchange the code → connect again.
 */
function openBrowser(url: URL) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [url.toString()], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

async function oauthSource(id: string | undefined, file: string): Promise<{ source?: SourceConfig; features?: FeatureFlags; error?: string }> {
  let parsed: { sources?: SourceConfig[]; features?: FeatureFlags };
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return { error: `no config at ${file}. Run dev-inbox wizard first.` };
  }
  const withOauth = (parsed.sources ?? []).filter((s) => (s.server.transport === 'http' && s.server.oauth) || (s.server.transport === 'rest' && s.server.microsoft));
  const source = withOauth.find((s) => s.id === id) ?? (!id && withOauth.length === 1 ? withOauth[0] : undefined);
  if (!source) return { error: `usage: dev-inbox login <source>. OAuth sources: ${withOauth.map((s) => s.id).join(', ') || 'none'}` };
  return { source, features: parsed.features };
}

export async function loginCommand(args: string[], config = configPath()): Promise<number> {
  loadSecrets();
  const { source, features, error } = await oauthSource(args[0], config);
  if (!source) {
    console.error(error);
    return 2;
  }
  if (source.server.transport === 'rest' && source.server.microsoft) {
    // Microsoft: device code flow, works without a local callback port and behind company SSO.
    const { deviceCodeLogin } = await import('../rest/microsoft.js');
    const r = await deviceCodeLogin(source.id, source.server.microsoft, (message, url, code) => {
      console.log(message || `Open ${url} and enter the code ${code}`);
      openBrowser(new URL(url));
    });
    if (!r.ok) {
      console.error(`${source.id}: sign-in failed: ${r.error}${/AADSTS65001|consent/i.test(r.error) ? ' → your admin must approve the app (admin consent)' : /AADSTS7000218|public client/i.test(r.error) ? ' → the app registration needs "Allow public client flows" = Yes' : ''}`);
      return 1;
    }
    console.log(`✓ Signed in to ${source.id}. Check it: dev-inbox doctor`);
    return 0;
  }
  if (!featureOn('oauth', features)) {
    console.error(`OAuth is turned off (features.oauth or ${featureEnv('oauth')}). Turn it on: dev-inbox feature oauth on`);
    return 2;
  }
  const missing = missingEnv(source.server);
  if (missing.length) {
    console.error(`${missing.join(', ')} not set. Run dev-inbox wizard, or add it to ~/.dev-inbox/secrets.env.`);
    return 2;
  }
  const { expandEnvValue } = await import('../config.js');
  const server = expandEnvValue(source.server) as Extract<SourceConfig['server'], { transport: 'http' }>;
  const result = await signIn(source.id, server, (url) => {
    console.log(`Opening your browser to sign in to ${source.id}. If it does not open, visit:\n${url.toString()}\n`);
    openBrowser(url);
  });
  if (!result.ok) {
    console.error(`${source.id}: sign-in failed: ${result.error}`);
    return 1;
  }
  console.log(result.already ? `${source.id}: already signed in.` : `✓ Signed in to ${source.id}.`);
  console.log(`  ${result.tools.length} tools: ${result.tools.slice(0, 8).join(', ')}${result.tools.length > 8 ? ', …' : ''}`);
  return 0;
}

type HttpServer = Extract<SourceConfig['server'], { transport: 'http' }>;

/** The OAuth sign-in itself, without config or console: `open` shows the sign-in page to the user. */
export async function signIn(
  sourceId: string,
  server: HttpServer,
  open: (url: URL) => void,
  timeoutMs?: number,
): Promise<{ ok: true; already: boolean; tools: string[] } | { ok: false; error: string }> {
  const provider = new FileOAuthProvider(sourceId, server.oauth ?? {}, open);
  const callback = waitForCallback(provider, timeoutMs);
  callback.code.catch(() => {});
  const transport = () => new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers }, authProvider: provider });
  let client = new Client({ name: 'dev-inbox/login', version: '0.0.1' });
  try {
    let already = true;
    const first = transport();
    try {
      await client.connect(first);
    } catch (err) {
      if (!(err instanceof UnauthorizedError)) throw err;
      already = false;
      await first.finishAuth(await callback.code);
      client = new Client({ name: 'dev-inbox/login', version: '0.0.1' });
      await client.connect(transport());
    }
    const { tools } = await client.listTools();
    return { ok: true, already, tools: tools.map((x) => x.name) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    callback.close();
    await client.close().catch(() => {});
  }
}

export function logoutCommand(args: string[]): number {
  const id = args[0];
  if (!id) {
    console.error('usage: dev-inbox logout <source>');
    return 2;
  }
  console.log(forgetTokens(id) ? `Signed out of ${id} (local tokens deleted).` : `${id}: no saved sign-in.`);
  return 0;
}
