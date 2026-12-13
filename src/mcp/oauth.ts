import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { devInboxHome } from '../config.js';

/**
 * OAuth for MCP servers over HTTP (behind the `oauth` feature flag).
 * The MCP SDK does discovery, PKCE, token exchange and refresh; this class only stores state:
 * ~/.dev-inbox/oauth/<source>.json, mode 600. Polling never opens a browser: only `dev-inbox login` does.
 */
export interface OAuthOptions {
  /** Pre-registered client (Google needs one). Without it, the server must support dynamic registration. */
  clientId?: string;
  clientSecret?: string;
  /** Scopes to ask for. They replace the server's list, so a read-only client stays read-only. */
  scopes?: string[];
  /** Fixed loopback port: a registered redirect URI must not change between runs. */
  redirectPort?: number;
  /** Extra authorization URL parameters, e.g. { "access_type": "offline" } for Google. */
  authParams?: Record<string, string>;
}

interface Stored {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  verifier?: string;
  savedAt?: string;
}

export const DEFAULT_REDIRECT_PORT = 33418;
export const oauthPath = (sourceId: string) => join(devInboxHome(), 'oauth', `${sourceId.replace(/[^\w.-]/g, '_')}.json`);

export function hasTokens(sourceId: string): boolean {
  try {
    return Boolean((JSON.parse(readFileSync(oauthPath(sourceId), 'utf8')) as Stored).tokens?.access_token);
  } catch {
    return false;
  }
}

export function forgetTokens(sourceId: string): boolean {
  const path = oauthPath(sourceId);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}

export class NotSignedInError extends Error {
  constructor(readonly sourceId: string) {
    super(`not signed in: run dev-inbox login ${sourceId}`);
  }
}

export class FileOAuthProvider implements OAuthClientProvider {
  private data: Stored;
  private expectedState?: string;
  /** `savedAt` of the tokens this process last handed to the SDK. */
  private usedSavedAt?: string;

  constructor(
    readonly sourceId: string,
    private opts: OAuthOptions,
    /** Only `dev-inbox login` passes a browser opener. Without it, a needed sign-in is an error. */
    private openBrowser?: (url: URL) => void,
  ) {
    this.data = this.read();
  }

  private read(): Stored {
    try {
      return JSON.parse(readFileSync(oauthPath(this.sourceId), 'utf8')) as Stored;
    } catch {
      return {};
    }
  }

  private save() {
    const path = oauthPath(this.sourceId);
    mkdirSync(join(devInboxHome(), 'oauth'), { recursive: true, mode: 0o700 });
    // Write and rename: another Dev Inbox process (TUI, cron poll, MCP server) never reads half a file.
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  }

  get redirectUrl() {
    return `http://127.0.0.1:${this.opts.redirectPort ?? DEFAULT_REDIRECT_PORT}/callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Dev Inbox',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.opts.clientSecret ? 'client_secret_post' : 'none',
      ...(this.opts.scopes?.length ? { scope: this.opts.scopes.join(' ') } : {}),
    };
  }

  state() {
    this.expectedState = randomBytes(16).toString('hex');
    return this.expectedState;
  }

  checkState(state: string | null): boolean {
    return Boolean(this.expectedState) && state === this.expectedState;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.opts.clientId) return { client_id: this.opts.clientId, ...(this.opts.clientSecret ? { client_secret: this.opts.clientSecret } : {}) };
    return this.data.client;
  }

  saveClientInformation(info: OAuthClientInformationMixed) {
    this.data.client = info;
    this.save();
  }

  tokens() {
    // Read the file each time: another process may have refreshed the tokens since we started.
    // Using an old refresh token fails at providers that rotate them.
    const disk = this.read();
    if (disk.tokens) {
      this.data.tokens = disk.tokens;
      this.data.savedAt = disk.savedAt;
    }
    this.usedSavedAt = this.data.savedAt;
    return this.data.tokens;
  }

  saveTokens(tokens: OAuthTokens) {
    // A refresh response may omit the refresh token: keep the one we have.
    this.data.tokens = { ...tokens, refresh_token: tokens.refresh_token ?? this.data.tokens?.refresh_token };
    this.data.savedAt = new Date().toISOString();
    this.save();
  }

  redirectToAuthorization(url: URL) {
    if (!this.openBrowser) throw new NotSignedInError(this.sourceId);
    if (this.opts.scopes?.length) url.searchParams.set('scope', this.opts.scopes.join(' '));
    for (const [k, v] of Object.entries(this.opts.authParams ?? {})) url.searchParams.set(k, v);
    this.openBrowser(url);
  }

  saveCodeVerifier(verifier: string) {
    this.data.verifier = verifier;
    this.save();
  }

  codeVerifier() {
    if (!this.data.verifier) throw new Error('no PKCE code verifier saved');
    return this.data.verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'tokens') {
      // Our refresh lost a race: another process already saved newer tokens. Use them, delete nothing.
      const disk = this.read();
      if (disk.tokens && disk.savedAt && disk.savedAt !== this.usedSavedAt) {
        this.data.tokens = disk.tokens;
        this.data.savedAt = disk.savedAt;
        return;
      }
    }
    if (scope === 'all' || scope === 'client') delete this.data.client;
    if (scope === 'all' || scope === 'tokens') delete this.data.tokens;
    if (scope === 'all' || scope === 'verifier') delete this.data.verifier;
    this.save();
  }
}

/** Waits for the browser to come back to the loopback redirect, and returns the authorization code. */
export function waitForCallback(provider: FileOAuthProvider, timeoutMs = 5 * 60_000): { code: Promise<string>; close: () => void } {
  const url = new URL(provider.redirectUrl);
  let close = () => {};
  const code = new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', url);
      if (u.pathname !== url.pathname) {
        res.writeHead(404).end();
        return;
      }
      const error = u.searchParams.get('error');
      const got = u.searchParams.get('code');
      const ok = !error && got && provider.checkState(u.searchParams.get('state'));
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h3>Dev Inbox: signed in. You can close this tab.</h3>' : `<h3>Dev Inbox: sign-in failed (${error ?? 'bad state'}).</h3>`);
      close();
      if (ok) resolve(got);
      else reject(new Error(`sign-in failed: ${error ?? 'state did not match'}`));
    });
    const timer = setTimeout(() => {
      close();
      reject(new Error('sign-in timed out after 5 minutes'));
    }, timeoutMs);
    close = () => {
      clearTimeout(timer);
      server.close();
    };
    server.on('error', (err) => reject(new Error(`cannot listen on ${url.host}: ${err.message}`)));
    server.listen(Number(url.port), '127.0.0.1');
  });
  return { code, close: () => close() };
}
