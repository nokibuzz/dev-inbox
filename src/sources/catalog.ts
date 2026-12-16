import { GOOGLE_CALENDAR_CALLS } from '../config.js';
import type { DeclarativeCall } from './declarative.js';
import type { SourceConfig } from './types.js';
import { GRAPH_SCOPES } from '../rest/microsoft.js';

/**
 * What Dev Inbox can connect to, what each one gives you, and what you lose without it.
 * `init` builds sources from this list, `doctor` checks against it.
 */
export interface Integration {
  id: string;
  label: string;
  /** The feature that is off while this is not set up. */
  feature: string;
  /** Matches a configured source by its type (and, for declarative sources, its id). */
  matches: (s: SourceConfig) => boolean;
  /** Matches a source id, also for sources that were turned off at load time. Default: the same id. */
  matchesId?: (id: string) => boolean;
  /** MCP tools the source needs; doctor checks that the server has them. */
  tools?: (s: SourceConfig) => string[];
  /** Set when Dev Inbox cannot connect to this yet, and why. */
  unavailable?: string;
}

/** GitHub notifications through the official GitHub MCP server. EXPERIMENTAL: not tested against the real server. */
export const GITHUB_CALLS: DeclarativeCall[] = [
  {
    tool: 'list_notifications',
    args: { filter: 'default' },
    items: '',
    kind: 'mention',
    map: {
      id: 'gh-{id}',
      title: '{subject.title}',
      createdAt: '{updated_at}',
      project: '{repository.full_name}',
      url: '{repository.html_url}',
      status: '{reason}',
    },
  },
];

export const INTEGRATIONS: Integration[] = [
  {
    id: 'gitlab',
    label: 'GitLab',
    feature: 'reviews, your MRs, CI and deploy follow-through',
    matches: (s) => s.type === 'gitlab' || s.type === 'gitlab-rest',
    tools: (s) => (s.type === 'gitlab-rest' ? [] : ['get_user', 'list_todos', 'list_merge_requests', 'list_pipelines']),
  },
  {
    id: 'github',
    label: 'GitHub',
    feature: 'GitHub notifications (experimental)',
    matches: (s) => s.type === 'declarative' && s.id === 'github',
    tools: () => ['list_notifications'],
  },
  {
    id: 'jira',
    label: 'Jira',
    feature: 'assigned tickets, approvals and your board',
    matches: (s) => s.type === 'jira' || s.type === 'jira-rest',
    tools: (s) => (s.type === 'jira-rest' ? [] : ['searchJiraIssuesUsingJql']),
  },
  {
    id: 'argocd',
    label: 'Argo CD',
    feature: 'deploy health after merge',
    matches: (s) => s.type === 'argocd',
    tools: () => ['list_applications'],
  },
  {
    id: 'google-calendar',
    label: 'Google Calendar',
    feature: 'meeting strip and meeting prep',
    matches: (s) => s.type === 'declarative' && /calendar/i.test(s.id),
    matchesId: (id) => /calendar/i.test(id),
    tools: (s) => ((s.options?.calls ?? []) as DeclarativeCall[]).map((c) => c.tool),
  },
  {
    id: 'microsoft',
    label: 'Teams and Outlook',
    feature: 'Teams mentions, unread Outlook mail and Outlook meetings',
    matches: (s) => s.type === 'graph',
    matchesId: (id) => id === 'microsoft' || /teams|outlook|graph/i.test(id),
    tools: () => [],
  },
  {
    id: 'codex-cloud',
    label: 'Codex Cloud',
    feature: 'status of your Codex Cloud tasks',
    matches: (s) => s.id === 'codex-cloud',
    unavailable: '`codex cloud` is experimental, no stable task status yet (planned)',
  },
];

export const gitlabSource = (baseUrl: string): SourceConfig => ({
  id: 'gitlab',
  type: 'gitlab',
  server: { transport: 'http', url: `${baseUrl.replace(/\/+$/, '')}/api/v4/mcp`, headers: { Authorization: 'Bearer ${GITLAB_TOKEN}' } },
});

/** GitLab REST with a personal access token (read_api). Groups and projects narrow the MR lists. */
export const gitlabRestSource = (baseUrl: string, o: { groups?: string[]; projects?: string[] } = {}): SourceConfig => ({
  id: 'gitlab',
  type: 'gitlab-rest',
  server: { transport: 'rest', baseUrl: `${baseUrl.replace(/\/+$/, '')}/api/v4`, headers: { 'PRIVATE-TOKEN': '${GITLAB_TOKEN}' } },
  options: { ...(o.groups?.length ? { groups: o.groups } : {}), ...(o.projects?.length ? { projects: o.projects } : {}) },
});

/**
 * Jira REST with a personal Atlassian API token (Basic e-mail:token). A classic token calls the site;
 * a scoped token calls the API gateway https://api.atlassian.com/ex/jira/<cloudId>.
 */
export const jiraRestSource = (o: { siteUrl: string; cloudId?: string; gateway?: boolean; boards?: Array<{ id: number; name?: string }>; approvalStatuses?: string[] }): SourceConfig => ({
  id: 'jira',
  type: 'jira-rest',
  server: { transport: 'rest', baseUrl: o.gateway && o.cloudId ? `https://api.atlassian.com/ex/jira/${o.cloudId}` : o.siteUrl.replace(/\/+$/, ''), headers: { Authorization: 'Basic ${JIRA_AUTH}' } },
  options: { siteUrl: o.siteUrl.replace(/\/+$/, ''), ...(o.cloudId ? { cloudId: o.cloudId } : {}), ...(o.boards?.length ? { boards: o.boards } : {}), ...(o.approvalStatuses?.length ? { approvalStatuses: o.approvalStatuses } : {}) },
});

/** Microsoft Graph (Teams, Outlook) with a public-client app registration and device code sign-in. */
export const graphSource = (o: { tenant: string; clientId: string; teams?: boolean; mail?: boolean; calendar?: boolean }): SourceConfig => ({
  id: 'microsoft',
  type: 'graph',
  server: { transport: 'rest', baseUrl: 'https://graph.microsoft.com/v1.0', microsoft: { tenant: o.tenant, clientId: o.clientId, scopes: GRAPH_SCOPES } },
  options: { teams: { enabled: o.teams !== false }, mail: { enabled: o.mail !== false }, calendar: { enabled: o.calendar !== false } },
});

export const githubSource = (): SourceConfig => ({
  id: 'github',
  type: 'declarative',
  server: { transport: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_TOKEN}' } },
  options: { calls: GITHUB_CALLS },
});

export const jiraSource = (o: { siteUrl: string; cloudId: string; approvalStatuses: string[] }): SourceConfig => ({
  id: 'jira',
  type: 'jira',
  server: { transport: 'http', url: 'https://mcp.atlassian.com/v2/mcp', headers: { Authorization: 'Basic ${ATLASSIAN_AUTH}' } },
  options: { cloudId: o.cloudId, siteUrl: o.siteUrl, approvalStatuses: o.approvalStatuses },
});

/**
 * Pinned on purpose: this package gets the Argo CD token in its environment, so a new release must not
 * run unreviewed. Raise the version by hand after reading its changelog.
 */
export const ARGOCD_MCP_PACKAGE = 'argocd-mcp@0.9.0';

export const argocdSource = (o: { baseUrl: string; search?: string }): SourceConfig => ({
  id: 'argocd',
  type: 'argocd',
  server: {
    transport: 'stdio',
    command: 'npx',
    args: ['-y', ARGOCD_MCP_PACKAGE, 'stdio'],
    env: { ARGOCD_BASE_URL: o.baseUrl, ARGOCD_API_TOKEN: '${ARGOCD_TOKEN}', MCP_READ_ONLY: 'true' },
  },
  options: { uiUrl: o.baseUrl, ...(o.search ? { search: o.search } : {}) },
});

/** Read-only scopes. They replace whatever the server lists, so Dev Inbox cannot write to your calendar. */
export const GOOGLE_CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar.events.readonly', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'];

export const googleCalendarSource = (clientId: string): SourceConfig => ({
  id: 'calendar',
  type: 'declarative',
  server: {
    transport: 'http',
    url: 'https://calendarmcp.googleapis.com/mcp/v1',
    oauth: { clientId, clientSecret: '${GOOGLE_CLIENT_SECRET}', scopes: GOOGLE_CALENDAR_SCOPES, authParams: { access_type: 'offline', prompt: 'consent' } },
  },
  options: { calls: GOOGLE_CALENDAR_CALLS },
});
