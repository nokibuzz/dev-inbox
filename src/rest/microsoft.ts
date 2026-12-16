import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { oauthPath } from '../mcp/oauth.js';
import { errorDetail, type FetchLike } from './http.js';

/**
 * Microsoft sign-in for Graph (Teams chats, Outlook mail and calendar) with the OAuth device code flow:
 * `dev-inbox login <source>` prints a code, you enter it at microsoft.com/devicelogin, Dev Inbox stores
 * the tokens in ~/.dev-inbox/oauth/<source>.json (mode 600). Polling refreshes the token; it never opens
 * a browser. Needs an app registration in your tenant (public client, delegated read scopes).
 */
export interface MicrosoftAuth {
  tenant: string;
  clientId: string;
  scopes: string[];
}

/** Delegated, read-only. offline_access gives the refresh token. */
export const GRAPH_SCOPES = ['User.Read', 'Chat.Read', 'Mail.Read', 'Calendars.Read', 'offline_access'];

interface StoredTokens {
  tokens?: { access_token: string; refresh_token?: string; expires_at?: number; scope?: string };
  savedAt?: string;
}

const authority = (tenant: string) => `https://login.microsoftonline.com/${encodeURIComponent(tenant || 'organizations')}/oauth2/v2.0`;

function read(id: string): StoredTokens {
  try {
    return JSON.parse(readFileSync(oauthPath(id), 'utf8')) as StoredTokens;
  } catch {
    return {};
  }
}

function save(id: string, data: StoredTokens): void {
  const path = oauthPath(id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ ...data, savedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

async function post(url: string, form: Record<string, string>, doFetch: FetchLike): Promise<{ ok: boolean; body: Record<string, unknown>; text: string }> {
  const res = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { ok: res.ok, body, text };
}

function store(id: string, body: Record<string, unknown>, previousRefresh?: string): void {
  save(id, {
    tokens: {
      access_token: String(body.access_token),
      refresh_token: (body.refresh_token as string | undefined) ?? previousRefresh,
      expires_at: Date.now() + Number(body.expires_in ?? 3600) * 1000,
      scope: body.scope as string | undefined,
    },
  });
}

/** Returns a valid access token, refreshing it when it expires in under 2 minutes. */
export function microsoftToken(id: string, auth: MicrosoftAuth, doFetch: FetchLike = (u, i) => fetch(u, i)): () => Promise<string> {
  return async () => {
    const t = read(id).tokens;
    if (!t?.access_token) throw new Error(`not signed in: run dev-inbox login ${id}`);
    if ((t.expires_at ?? 0) - Date.now() > 120_000) return t.access_token;
    if (!t.refresh_token) throw new Error(`HTTP 401 Unauthorized (sign-in expired): run dev-inbox login ${id}`);
    const r = await post(`${authority(auth.tenant)}/token`, { grant_type: 'refresh_token', client_id: auth.clientId, refresh_token: t.refresh_token, scope: auth.scopes.join(' ') }, doFetch);
    if (!r.ok || !r.body.access_token) throw new Error(`HTTP 401 Unauthorized (sign-in expired: ${errorDetail(r.text)}): run dev-inbox login ${id}`);
    store(id, r.body, t.refresh_token);
    return String(r.body.access_token);
  };
}

/** The device code flow. `show` prints the code and link; resolves when the user has signed in. */
export async function deviceCodeLogin(
  id: string,
  auth: MicrosoftAuth,
  show: (message: string, url: string, code: string) => void,
  deps: { fetch?: FetchLike; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const doFetch = deps.fetch ?? ((u, i) => fetch(u, i));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const start = await post(`${authority(auth.tenant)}/devicecode`, { client_id: auth.clientId, scope: auth.scopes.join(' ') }, doFetch);
  if (!start.ok || !start.body.device_code) return { ok: false, error: errorDetail(start.text) || 'device code request failed' };
  show(String(start.body.message ?? ''), String(start.body.verification_uri ?? 'https://microsoft.com/devicelogin'), String(start.body.user_code ?? ''));
  let interval = Number(start.body.interval ?? 5) * 1000;
  const until = Date.now() + Number(start.body.expires_in ?? 900) * 1000;
  while (Date.now() < until) {
    await sleep(interval);
    const r = await post(`${authority(auth.tenant)}/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: auth.clientId, device_code: String(start.body.device_code) }, doFetch);
    if (r.ok && r.body.access_token) {
      store(id, r.body);
      return { ok: true };
    }
    const code = String(r.body.error ?? '');
    if (code === 'authorization_pending') continue;
    if (code === 'slow_down') {
      interval += 5000;
      continue;
    }
    // AADSTS65001: admin consent missing; AADSTS7000218: "Allow public client flows" is off in the app registration.
    return { ok: false, error: errorDetail(r.text) || code || 'sign-in failed' };
  }
  return { ok: false, error: 'the code expired (15 min). Run dev-inbox login again.' };
}
