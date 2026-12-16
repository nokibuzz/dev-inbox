import { readFileSync } from 'node:fs';
import { expandEnvValue } from '../config.js';
import { gitlabRestSource, graphSource, jiraRestSource } from '../sources/catalog.js';
import type { SourceConfig } from '../sources/types.js';
import { postTeams, teamsPayload, validWebhook } from '../teams.js';
import { checkSource, type Check } from './doctor.js';
import type { Ask } from './initHealth.js';

/**
 * Wizard steps for the REST sources (Jira, GitLab), Microsoft 365 (Teams, Outlook) and Teams alerts.
 * Every step can test right away and shows what it verified: the account, the boards or groups, the result.
 * Defaults come from a team profile (`dev-inbox wizard --profile <file>`); tokens are never in a profile.
 */
export interface InboxDefaults {
  /** The profile's name, shown once. */
  profile?: string;
  jira?: { site?: string; boards?: Array<{ id: number; name?: string }>; approvalStatuses?: string[] };
  gitlab?: { url?: string; groups?: string[]; projects?: string[] };
  microsoft?: { tenant?: string; clientId?: string; teams?: boolean; mail?: boolean; calendar?: boolean };
}

type Print = (s: string) => void;

/** Reads the `inbox` section of a ViperTerm team profile (or a bare inbox JSON). Unknown keys are ignored. */
export function readInboxDefaults(file: string): InboxDefaults | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { error: `cannot read profile ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const p = (raw ?? {}) as { name?: unknown; inbox?: unknown };
  const inbox = (p.inbox ?? raw) as Record<string, Record<string, unknown> | undefined>;
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : undefined);
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const boards = Array.isArray(inbox.jira?.boards)
    ? (inbox.jira!.boards as unknown[]).flatMap((b) => {
        const o = (typeof b === 'number' ? { id: b } : b) as { id?: unknown; name?: unknown };
        const id = Number(o?.id);
        return Number.isInteger(id) && id > 0 ? [{ id, ...(str(o.name) ? { name: str(o.name) } : {}) }] : [];
      })
    : undefined;
  if (secretKeys(inbox).length) return { error: 'the profile has a token, password or secret field: tokens belong only in the wizard, never in a profile' };
  return {
    profile: str(p.name),
    jira: inbox.jira ? { site: str(inbox.jira.site), boards, approvalStatuses: strs(inbox.jira.approvalStatuses) } : undefined,
    gitlab: inbox.gitlab ? { url: str(inbox.gitlab.url), groups: strs(inbox.gitlab.groups), projects: strs(inbox.gitlab.projects) } : undefined,
    microsoft: inbox.microsoft
      ? { tenant: str(inbox.microsoft.tenant), clientId: str(inbox.microsoft.clientId), teams: inbox.microsoft.teams !== false, mail: inbox.microsoft.mail !== false, calendar: inbox.microsoft.calendar !== false }
      : undefined,
  };
}

/** Keys that look like credentials, anywhere in the object. */
function secretKeys(v: unknown, path = ''): string[] {
  if (!v || typeof v !== 'object') return [];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => [...(/token|password|secret|apikey|api_key/i.test(k) ? [`${path}${k}`] : []), ...secretKeys(x, `${path}${k}.`)]);
}

const list = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const withHttps = (s: string) => (/^https?:\/\//.test(s) ? s : `https://${s}`).replace(/\/+$/, '');

/** Runs the real read-only poll once with the secrets typed so far. */
export async function testNow(s: SourceConfig, secrets: Record<string, string>, print: Print, check: typeof checkSource = checkSource): Promise<Check> {
  for (const [k, v] of Object.entries(secrets)) process.env[k] = v;
  let expanded: SourceConfig;
  try {
    expanded = expandEnvValue(s) as SourceConfig;
  } catch (err) {
    const c: Check = { name: s.id, state: 'untested', detail: `not tested: ${err instanceof Error ? err.message.replace('config: ', '') : String(err)}` };
    print(`  ? ${c.detail}`);
    return c;
  }
  print('  Testing…');
  const c = await check(expanded, [], 25_000);
  print(`  ${c.state === 'ok' ? '✓' : '✗'} ${c.detail}`);
  return c;
}

/** After a failed test: type the token again, keep the source off, or save it anyway. */
async function afterFail(p: Ask): Promise<'retry' | 'off' | 'save'> {
  const a = (await p.ask('  Try again with another token, keep it off, or save anyway? (r / o / s)', 'r')).toLowerCase();
  return a.startsWith('o') ? 'off' : a.startsWith('s') ? 'save' : 'retry';
}

export async function gitlabRestStep(p: Ask, d: InboxDefaults['gitlab'], current: SourceConfig | undefined, secrets: Record<string, string>, print: Print, dim: (s: string) => string): Promise<SourceConfig | undefined> {
  const opts = (current?.options ?? {}) as { groups?: string[]; projects?: string[] };
  const oldUrl = current?.server.transport === 'rest' ? current.server.baseUrl.replace(/\/api\/v4$/, '') : current?.server.transport === 'http' ? current.server.url.replace(/\/api\/v4\/mcp$/, '') : undefined;
  const url = withHttps(await p.ask('GitLab URL', d?.url ?? oldUrl ?? 'https://gitlab.com'));
  const groups = list(await p.ask(`Only MRs in these groups ${dim('(comma separated, Enter for all)')}`, (d?.groups ?? opts.groups ?? []).join(', ')));
  const projects = d?.projects ?? opts.projects;
  const source = gitlabRestSource(url, { groups, projects });
  print(dim(`  Create a token: ${url}/-/user_settings/personal_access_tokens  scope: read_api (read-only)`));
  for (;;) {
    const token = await p.secret('GitLab token');
    if (token) secrets.GITLAB_TOKEN = token;
    else if (!process.env.GITLAB_TOKEN) return { ...source, enabled: false };
    const c = await testNow(source, secrets, print);
    if (c.state === 'ok') return source;
    const next = await afterFail(p);
    if (next === 'off') return { ...source, enabled: false };
    if (next === 'save') return source;
  }
}

/** Atlassian publishes the cloud id of a site at /_edge/tenant_info (no auth). */
export async function fetchCloudId(siteUrl: string): Promise<string | undefined> {
  try {
    const res = await fetch(new URL('/_edge/tenant_info', siteUrl), { signal: AbortSignal.timeout(8000) });
    return ((await res.json()) as { cloudId?: string }).cloudId;
  } catch {
    return undefined;
  }
}

export async function jiraRestStep(p: Ask, d: InboxDefaults['jira'], current: SourceConfig | undefined, secrets: Record<string, string>, print: Print, dim: (s: string) => string): Promise<SourceConfig | undefined> {
  const opts = (current?.options ?? {}) as { siteUrl?: string; boards?: Array<{ id: number; name?: string }>; approvalStatuses?: string[] };
  const site = withHttps(await p.ask('Jira site', d?.site ?? opts.siteUrl ?? 'your-company.atlassian.net'));
  const cloudId = await fetchCloudId(site);
  const boardDefault = (d?.boards ?? opts.boards ?? []).map((b) => b.id).join(', ');
  const boardIds = list(await p.ask(`Board ids ${dim('(from the board URL …/boards/<id>; comma separated, Enter for none)')}`, boardDefault)).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const named = new Map((d?.boards ?? opts.boards ?? []).map((b) => [b.id, b.name]));
  const boards = boardIds.map((id) => ({ id, ...(named.get(id) ? { name: named.get(id) } : {}) }));
  const approvalStatuses = (await p.ask('Status that means "waiting for my approval"', (d?.approvalStatuses ?? opts.approvalStatuses ?? ['Awaiting Approval']).join(', ')))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const email = await p.ask('Your Atlassian e-mail');
  print(dim('  Create an API token: https://id.atlassian.com/manage-profile/security/api-tokens  (classic or scoped; Dev Inbox only reads)'));
  for (;;) {
    const token = await p.secret('Atlassian API token');
    if (email && token) secrets.JIRA_AUTH = Buffer.from(`${email}:${token}`).toString('base64');
    else if (!process.env.JIRA_AUTH) return { ...jiraRestSource({ siteUrl: site, cloudId, boards, approvalStatuses }), enabled: false };
    const classic = jiraRestSource({ siteUrl: site, cloudId, boards, approvalStatuses });
    let c = await testNow(classic, secrets, print);
    if (c.state === 'ok') return classic;
    // A scoped token is rejected by the site but works on the API gateway with the cloud id.
    if (/\b401\b/.test(c.detail) && cloudId) {
      print(dim('  Trying the API gateway (scoped tokens)…'));
      const gateway = jiraRestSource({ siteUrl: site, cloudId, gateway: true, boards, approvalStatuses });
      c = await testNow(gateway, secrets, print);
      if (c.state === 'ok') return gateway;
    }
    const next = await afterFail(p);
    if (next === 'off') return { ...classic, enabled: false };
    if (next === 'save') return classic;
  }
}

export async function microsoftStep(p: Ask, d: InboxDefaults['microsoft'], current: SourceConfig | undefined, print: Print, dim: (s: string) => string): Promise<{ source: SourceConfig; signIn: boolean } | undefined> {
  const old = current?.server.transport === 'rest' ? current.server.microsoft : undefined;
  print(dim('  Needs an app registration in your Microsoft tenant (your admin, once): see docs/microsoft.md'));
  print(dim('  Public client, delegated read-only scopes: User.Read, Chat.Read, Mail.Read, Calendars.Read, offline_access.'));
  const tenant = await p.ask('Tenant (domain or id)', d?.tenant ?? old?.tenant ?? 'organizations');
  const clientId = await p.ask('Application (client) id', d?.clientId ?? old?.clientId ?? '');
  if (!clientId) {
    print(dim('  No client id: skipped. Ask your admin for one, then run dev-inbox wizard again.'));
    return undefined;
  }
  const teams = await p.yes('Teams: messages that mention you, and 1:1 chats?', d?.teams ?? true);
  const mail = await p.yes('Outlook: unread mail (Focused)?', d?.mail ?? true);
  const calendar = await p.yes("Outlook: today's meetings?", d?.calendar ?? true);
  const source = graphSource({ tenant, clientId, teams, mail, calendar });
  const signIn = await p.yes('Sign in now? (shows a code for microsoft.com/devicelogin)', true);
  return { source, signIn };
}

/** Teams alerts: the Workflows webhook URL (hidden), checked, and a test card if you want one. */
export async function teamsAlertStep(p: Ask, had: boolean, secrets: Record<string, string>, print: Print, dim: (s: string) => string): Promise<{ webhook: string } | undefined | 'keep' | 'off'> {
  if (had) {
    const a = (await p.ask(`Teams alerts are set up. Keep, replace the URL, or turn off? ${dim('k / r / o')}`, 'k')).toLowerCase();
    if (a.startsWith('o')) return 'off';
    if (!a.startsWith('r')) return 'keep';
  } else if (!(await p.yes('Also post these alerts to a Teams channel or chat (Teams Workflows webhook)?', false))) return undefined;
  print(dim('  In Teams: channel ⋯ → Workflows → "Post to a channel when a webhook request is received" → copy the URL.'));
  for (;;) {
    const url = await p.secret('Workflows webhook URL');
    if (!url) return undefined;
    const bad = validWebhook(url);
    if (bad) {
      print(`  ✗ ${bad}`);
      continue;
    }
    secrets.TEAMS_WEBHOOK_URL = url;
    if (await p.yes('Send a test card now?', true)) {
      const r = await postTeams(url, teamsPayload({ title: 'Dev Inbox is connected', body: 'Test card from dev-inbox wizard. Alerts that need you now will appear here.', priority: 'default' }, { test: true }));
      print(`  ${r.state === 'accepted' ? '✓' : '✗'} ${r.detail}`);
      if (r.state === 'accepted') print(dim('  Check the channel now: Teams Workflows does not report delivery back.'));
      else if (r.state === 'rejected' && !(await p.yes('Save this URL anyway?', false))) continue;
    }
    return { webhook: '${TEAMS_WEBHOOK_URL}' };
  }
}
