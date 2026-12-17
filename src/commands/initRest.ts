import { readFileSync } from 'node:fs';
import { expandEnvValue } from '../config.js';
import { argocdSource, gitlabRestSource, graphSource, icsHttps, icsSource, jiraRestSource, nth } from '../sources/catalog.js';
import type { SourceConfig } from '../sources/types.js';
import { postTeams, teamsPayload, validWebhook } from '../teams.js';
import { chatIdOf, tenantOf } from '../sources/graph.js';
import { parseJiraUrl, type JiraBoardRef } from '../sources/jiraRest.js';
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
  jira?: JiraDefaults;
  /** Every Jira in the profile (another site, or the same site under another name); `jira` is the first. */
  jiras?: JiraDefaults[];
  gitlab?: { url?: string; groups?: string[]; projects?: string[] };
  /** Argo CD instances, each with your name for it ("Test cluster", "Prod"). */
  argocd?: Array<{ label?: string; url: string; search?: string }>;
  /** VictoriaLogs for the health checks: the UI or API URL, and the field that names a service. */
  victorialogs?: { url?: string; serviceField?: string };
  microsoft?: { tenant?: string; clientId?: string; teams?: boolean; mail?: boolean; calendar?: boolean };
}

export interface JiraDefaults {
  label?: string;
  site?: string;
  /** Boards, dashboards, filters or searches: their full link (`url`), or an old board `id`. */
  boards?: JiraBoardRef[];
  approvalStatuses?: string[];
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
  // A board is a full link ("https://…/boards/128", "…/dashboards/123"), { url, name }, or an old id.
  const boardsOf = (j: Record<string, unknown>) =>
    Array.isArray(j.boards)
      ? (j.boards as unknown[]).flatMap((b): JiraBoardRef[] => {
          const o = (typeof b === 'number' ? { id: b } : typeof b === 'string' ? { url: b } : b) as { id?: unknown; name?: unknown; url?: unknown };
          const name = str(o?.name) ? { name: str(o.name) } : {};
          const url = str(o?.url);
          if (url) return parseJiraUrl(url).view ? [{ url, ...name }] : [];
          const id = Number(o?.id);
          return Number.isInteger(id) && id > 0 ? [{ id, ...name }] : [];
        })
      : undefined;
  // The site comes from a board link when the profile does not name it.
  const siteOf = (j: Record<string, unknown>, boards: JiraBoardRef[] | undefined) => str(j.site) ?? boards?.map((b) => (b.url ? parseJiraUrl(b.url).site : undefined)).find(Boolean);
  if (secretKeys(inbox).length) return { error: 'the profile has a token, password or secret field: tokens belong only in the wizard, never in a profile' };
  // "jira" is one Jira or a list of them; "argocd" one instance or a list.
  const asList = (v: unknown) => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []) as Array<Record<string, unknown>>;
  const jiras = asList(inbox.jira).map((j): JiraDefaults => {
    const boards = boardsOf(j);
    return { ...(str(j.label) ? { label: str(j.label) } : {}), site: siteOf(j, boards), boards, approvalStatuses: strs(j.approvalStatuses) };
  });
  const argocd = asList(inbox.argocd).flatMap((a) => (str(a.url) ? [{ url: str(a.url)!, ...(str(a.label) ? { label: str(a.label) } : {}), ...(str(a.search) ? { search: str(a.search) } : {}) }] : []));
  const vl = inbox.victorialogs as Record<string, unknown> | undefined;
  return {
    profile: str(p.name),
    jira: jiras[0],
    ...(jiras.length ? { jiras } : {}),
    ...(argocd.length ? { argocd } : {}),
    ...(vl && typeof vl === 'object' ? { victorialogs: { url: str(vl.url), serviceField: str(vl.serviceField) } } : {}),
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

/**
 * One Jira. `n` > 0 is another one (jira-2…): another site, or the same site under another name
 * ("Incident Management"). It can reuse the first one's Atlassian login: one API token works on every
 * site of the account.
 */
export async function jiraRestStep(
  p: Ask,
  d: InboxDefaults['jira'],
  current: SourceConfig | undefined,
  secrets: Record<string, string>,
  print: Print,
  dim: (s: string) => string,
  o: { n?: number } = {},
): Promise<SourceConfig | undefined> {
  const opts = (current?.options ?? {}) as { siteUrl?: string; label?: string; boards?: JiraBoardRef[]; approvalStatuses?: string[] };
  const n = o.n ?? 0;
  const ids = nth('jira', 'JIRA_AUTH', n);
  const label = (await p.ask(`Name for this Jira ${dim('(shown on cards when you have more than one; Enter for none)')}`, d?.label ?? opts.label ?? '')) || undefined;
  // Full links, not ids: a team may follow a board (…/boards/128), a dashboard (…/dashboards/123), a filter or a search.
  const known = d?.boards ?? opts.boards ?? [];
  const oldSite = d?.site ?? opts.siteUrl;
  const linkOf = (b: JiraBoardRef) => b.url ?? (oldSite && b.id ? `${withHttps(oldSite)}/secure/RapidBoard.jspa?rapidView=${b.id}` : '');
  print(dim('  Paste the links of the boards or dashboards you follow (copy them from the browser address bar).'));
  print(dim('  Board …/boards/128, dashboard …/dashboards/12345, filter …?filter=10042 or a search …?jql=… all work.'));
  let boards: JiraBoardRef[] = [];
  let site = oldSite ? withHttps(oldSite) : '';
  for (;;) {
    const links = list(await p.ask(`Board or dashboard links ${dim('(comma separated, Enter for none)')}`, known.map(linkOf).filter(Boolean).join(', ')));
    const parsed = links.map((l) => ({ l, r: parseJiraUrl(l) }));
    const bad = parsed.find((x) => !x.r.view);
    if (bad) {
      print(`  ✗ ${bad.l.slice(0, 80)}: ${bad.r.error}`);
      continue;
    }
    const sites = [...new Set(parsed.map((x) => x.r.site!))];
    if (sites.length > 1) {
      print(`  ✗ These links are on ${sites.length} sites (${sites.join(', ')}). Add the other site as another Jira.`);
      continue;
    }
    if (sites[0]) site = sites[0];
    const byLink = new Map(known.map((b) => [linkOf(b), b.name]));
    boards = [];
    for (const { l, r } of parsed) {
      const what = r.view!.kind === 'jql' ? 'this search' : `${r.view!.kind} ${'id' in r.view! ? r.view!.id : ''}`.trim();
      // Your name is the category its cards show: "Payments sprint", "Incidents". Cards from elsewhere say "other".
      const name = await p.ask(`  Name for ${what} ${dim("(the category on its cards; Enter: Jira's name)")}`, byLink.get(l) ?? '');
      boards.push({ url: l, ...(name ? { name } : {}) });
    }
    break;
  }
  if (!site) site = withHttps(await p.ask('Jira site', 'your-company.atlassian.net'));
  if (boards.length) print(dim(`  Site: ${site} · ${boards.length} link${boards.length === 1 ? '' : 's'}`));
  const cloudId = await fetchCloudId(site);
  const approvalStatuses = (await p.ask('Status that means "waiting for my approval"', (d?.approvalStatuses ?? opts.approvalStatuses ?? ['Awaiting Approval']).join(', ')))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Another Jira can use the first one's login (the same Atlassian account).
  let shared = n > 0 && Boolean(secrets.JIRA_AUTH || process.env.JIRA_AUTH) && (await p.yes('Same Atlassian account as your first Jira?', true));
  let email = '';
  const envOf = () => (shared ? 'JIRA_AUTH' : ids.envName);
  const make = (gateway = false) => jiraRestSource({ id: ids.id, envName: envOf(), label, siteUrl: site, cloudId, gateway, boards, approvalStatuses });
  for (;;) {
    if (!shared && !email) {
      email = await p.ask('Your Atlassian e-mail');
      print(dim('  Create an API token: https://id.atlassian.com/manage-profile/security/api-tokens  (classic or scoped; Dev Inbox only reads)'));
    }
    const token = shared ? '' : await p.secret('Atlassian API token');
    if (email && token) secrets[envOf()] = Buffer.from(`${email}:${token}`).toString('base64');
    else if (!secrets[envOf()] && !process.env[envOf()]) return { ...make(), enabled: false };
    const classic = make();
    let c = await testNow(classic, secrets, print);
    if (c.state === 'ok') return classic;
    // A scoped token is rejected by the site but works on the API gateway with the cloud id.
    if (/\b401\b/.test(c.detail) && cloudId) {
      print(dim('  Trying the API gateway (scoped tokens)…'));
      const gateway = make(true);
      c = await testNow(gateway, secrets, print);
      if (c.state === 'ok') return gateway;
    }
    if (shared) {
      if (!(await p.yes('  Use another Atlassian account for this Jira?', true))) return { ...classic, enabled: false };
      shared = false;
      continue;
    }
    const next = await afterFail(p);
    if (next === 'off') return { ...classic, enabled: false };
    if (next === 'save') return classic;
  }
}

/** Argo CD instances: each with a name, a URL and its own token (read-only account). */
export async function argocdStep(p: Ask, d: InboxDefaults['argocd'], current: SourceConfig[], secrets: Record<string, string>, print: Print, dim: (s: string) => string): Promise<SourceConfig[]> {
  const out: SourceConfig[] = [];
  const known = d?.length ? d : current.map((s) => ({ url: String((s.options as { uiUrl?: string })?.uiUrl ?? ''), label: (s.options as { label?: string })?.label, search: (s.options as { search?: string })?.search }));
  print(dim('  More than one Argo CD (test and prod clusters)? Add each one with its own name; cards show the name.'));
  print(dim('  Token per instance: argocd account generate-token (a read-only account is enough).'));
  for (let n = 0; ; n++) {
    const k = known[n];
    if (n > 0 && !(await p.yes(`Add ${k ? `"${k.label ?? k.url}"` : 'another Argo CD'}?`, Boolean(k)))) break;
    const url = withHttps(await p.ask(`Argo CD URL${n ? ` (#${n + 1})` : ''}`, k?.url || 'https://argocd.your-company.com'));
    const label = (await p.ask('Name for it (shown on cards)', k?.label ?? '')) || undefined;
    const search = (await p.ask('Only apps whose name contains (optional, e.g. -prod)', k?.search ?? '')) || undefined;
    const ids = nth('argocd', 'ARGOCD_TOKEN', n);
    const token = await p.secret(`Token for ${label ?? url}`);
    if (token) secrets[ids.envName] = token;
    const s = argocdSource({ id: ids.id, envName: ids.envName, baseUrl: url, label, search });
    const has = Boolean(token || process.env[ids.envName]);
    out.push(has ? s : { ...s, enabled: false });
    if (!has) print(dim(`  No token: ${label ?? url} saved, turned off. Later: dev-inbox wizard, or ${ids.envName} in secrets.env and dev-inbox source ${ids.id} on`));
  }
  return out;
}

/**
 * A calendar from its secret ICS link (Outlook, Teams, Google, Apple). No admin and no sign-in.
 * The link goes to secrets.env; it is fetched once to check it really is a calendar.
 */
export async function icsStep(p: Ask, had: boolean, secrets: Record<string, string>, print: Print, dim: (s: string) => string, deps: { fetch?: typeof fetch } = {}): Promise<SourceConfig | undefined | 'keep'> {
  if (had && !(await p.yes('A calendar link is set up. Replace it?', false))) return 'keep';
  print(dim('  Outlook / Teams: outlook.office.com → Settings → Calendar → Shared calendars → Publish a calendar'));
  print(dim('    → pick your calendar, "Can view all details" → Publish → copy the ICS link (not HTML).'));
  print(dim('    If Publish is missing, your admin turned it off: use "Teams and Outlook" sign-in instead.'));
  print(dim('  Google: Calendar settings → your calendar → "Secret address in iCal format".'));
  print(dim('  Anyone with the link can read the calendar: it is kept in secrets.env (mode 600), never in config.json.'));
  for (;;) {
    const raw = await p.secret('Calendar ICS link');
    if (!raw) return undefined;
    const url = icsHttps(raw);
    if (!/^https:\/\/\S+$/i.test(url)) {
      print('  ✗ That is not an https or webcal link.');
      continue;
    }
    print('  Testing…');
    let problem: string | undefined;
    let count = 0;
    try {
      const res = await (deps.fetch ?? fetch)(url, { headers: { Accept: 'text/calendar, */*' }, signal: AbortSignal.timeout(20_000) });
      const text = await res.text();
      if (!res.ok) problem = `HTTP ${res.status}`;
      else if (!/BEGIN:VCALENDAR/i.test(text)) problem = 'the link did not return a calendar (an HTML page? use the ICS link)';
      else count = (text.match(/BEGIN:VEVENT/gi) ?? []).length;
    } catch (err) {
      problem = err instanceof Error ? err.message.slice(0, 120) : String(err);
    }
    print(problem ? `  ✗ ${problem}` : `  ✓ Calendar read: ${count} event${count === 1 ? '' : 's'} in the file`);
    if (problem && (await p.yes('  Try another link?', true))) continue;
    if (problem && !(await p.yes('  Save it anyway?', false))) return undefined;
    secrets.CALENDAR_ICS_URL = url;
    const label = (await p.ask('Name for this calendar (shown on cards; Enter for none)', 'Outlook')) || undefined;
    const email = (await p.ask('Your e-mail in that calendar (meetings you declined are hidden; Enter to skip)')) || undefined;
    return icsSource({ label, email });
  }
}

export async function microsoftStep(p: Ask, d: InboxDefaults['microsoft'], current: SourceConfig | undefined, print: Print, dim: (s: string) => string): Promise<{ source: SourceConfig; signIn: boolean } | undefined> {
  const old = current?.server.transport === 'rest' ? current.server.microsoft : undefined;
  const oldChats = ((current?.options as { teams?: { chats?: string[] } } | undefined)?.teams?.chats ?? []);
  print(dim('  Needs an app registration in your Microsoft tenant (your admin, once): see docs/microsoft.md'));
  print(dim('  Public client, delegated read-only scopes: User.Read, Chat.Read, Mail.Read, Calendars.Read, offline_access.'));
  const clientId = await p.ask('Application (client) id', d?.clientId ?? old?.clientId ?? '');
  if (!clientId) {
    print(dim('  No client id: skipped. Ask your admin for one, then run dev-inbox wizard again.'));
    print(dim('  Alerts to your private Teams chat need no client id: Alerts → Teams.'));
    return undefined;
  }
  const teams = await p.yes('Teams: messages that mention you, and 1:1 chats?', d?.teams ?? true);
  // Group chats to watch: every new message there is a card. Links carry the tenant, so nobody types it.
  let chats: string[] = oldChats;
  let linkTenant: string | undefined;
  if (teams) {
    print(dim('  Group chats to watch: in Teams, chat ⋯ → Copy link. Every new message from others becomes a card.'));
    for (;;) {
      const raw = list(await p.ask(`Group chat links ${dim('(comma separated; Enter keeps the list, - for none)')}`, ''));
      if (!raw.length) break;
      if (raw.length === 1 && raw[0] === '-') {
        chats = [];
        break;
      }
      const bad = raw.filter((r) => !chatIdOf(r));
      if (bad.length) {
        print(`  ✗ Not a Teams chat link: ${bad[0]!.slice(0, 60)}`);
        continue;
      }
      chats = [...new Set(raw.map((r) => chatIdOf(r)!))];
      linkTenant = raw.map(tenantOf).find(Boolean);
      print(`  ✓ ${chats.length} group chat${chats.length === 1 ? '' : 's'} to watch`);
      break;
    }
  }
  // The tenant comes from a chat link when there is one; else the profile, the old config, or "organizations".
  const tenant = linkTenant ?? d?.tenant ?? old?.tenant ?? 'organizations';
  if (linkTenant) print(dim(`  Tenant from the chat link: ${linkTenant}`));
  const mail = await p.yes('Outlook: unread mail (Focused)?', d?.mail ?? true);
  const calendar = await p.yes("Outlook: today's meetings?", d?.calendar ?? true);
  const source = graphSource({ tenant, clientId, teams, mail, calendar, chats });
  const signIn = await p.yes('Sign in now? (shows a code for microsoft.com/devicelogin)', true);
  return { source, signIn };
}

/**
 * How to get a webhook that posts only to you: the chat with Flow bot is a private 1:1 chat, so alerts
 * about your tickets and deploys never land in a group chat.
 */
export const TEAMS_PRIVATE_CHAT_HOWTO = [
  '  Alerts go to your private chat with Flow bot, not to a group chat. In Teams, once:',
  '   1. Apps → Workflows → Create → template "Send webhook alerts to a chat".',
  '   2. Post as: Flow bot · Post in: Chat with Flow bot. Save, then copy the webhook URL.',
  '  Only you see that chat. Do not pick a group chat or a channel: your alerts are personal.',
];

/** Teams alerts: the Workflows webhook URL (hidden), checked, and a test card if you want one. */
export async function teamsAlertStep(p: Ask, had: boolean, secrets: Record<string, string>, print: Print, dim: (s: string) => string): Promise<{ webhook: string } | undefined | 'keep' | 'off'> {
  if (had) {
    const a = (await p.ask(`Teams alerts are set up. Keep, replace the URL, or turn off? ${dim('k / r / o')}`, 'k')).toLowerCase();
    if (a.startsWith('o')) return 'off';
    if (!a.startsWith('r')) return 'keep';
  } else if (!(await p.yes('Also send these alerts to your private Teams chat (Teams Workflows webhook)?', false))) return undefined;
  for (const line of TEAMS_PRIVATE_CHAT_HOWTO) print(dim(line));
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
      if (r.state === 'accepted') print(dim('  Check your chat with Flow bot now: Teams Workflows does not report delivery back.'));
      else if (r.state === 'rejected' && !(await p.yes('Save this URL anyway?', false))) continue;
    }
    return { webhook: '${TEAMS_WEBHOOK_URL}' };
  }
}
