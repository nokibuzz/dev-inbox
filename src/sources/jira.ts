import type { InboxItem } from '../core/item.js';
import type { JiraIssue, JiraUser } from '../synthetic/jiraData.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * Jira through the Atlassian Rovo MCP server's tool names. Neither Jira nor Rovo has a notification feed,
 * so "notifications" are JQL queries polled in parallel. Teams differ, so every JQL is configurable.
 */
export interface JiraOptions {
  cloudId?: string;
  /** Base URL for links when the result has no browsable URL, e.g. https://acme.atlassian.net */
  siteUrl?: string;
  /** Statuses that mean "waiting for approval". The approver is the assignee while the ticket is in one. */
  approvalStatuses?: string[];
  /** Full JQL overrides, for teams that model approval differently. */
  jql?: { assigned?: string; approvals?: string };
  maxResults?: number;
}

export const DEFAULT_APPROVAL_STATUSES = ['Awaiting Approval'];

const quoted = (statuses: string[]) => statuses.map((s) => `"${s.replace(/"/g, '\\"')}"`).join(', ');

/** Approval is modeled by status: an assigned ticket in an approval status is an approval, not plain work. */
export function defaultJql(approvalStatuses: string[] = DEFAULT_APPROVAL_STATUSES) {
  const list = quoted(approvalStatuses);
  return {
    assigned: `assignee = currentUser() AND statusCategory != Done AND status not in (${list}) ORDER BY updated DESC`,
    approvals: `assignee = currentUser() AND status in (${list}) ORDER BY updated ASC`,
  };
}

export function createJiraAdapter(config: SourceConfig): SourceAdapter {
  const opts = (config.options ?? {}) as JiraOptions;
  const jql = { ...defaultJql(opts.approvalStatuses), ...opts.jql };
  const base = { ...(opts.cloudId ? { cloudId: opts.cloudId } : {}), maxResults: opts.maxResults ?? 50 };
  const id = config.id;

  return {
    id,
    type: 'jira',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const [me, assigned, approvals] = await Promise.all([
        ctx.call<JiraUser>('getJiraCurrentUser', opts.cloudId ? { cloudId: opts.cloudId } : {}),
        ctx.call<{ issues: JiraIssue[] }>('searchJiraIssuesUsingJql', { ...base, jql: jql.assigned }),
        ctx.call<{ issues: JiraIssue[] }>('searchJiraIssuesUsingJql', { ...base, jql: jql.approvals }),
      ]);
      const url = (i: JiraIssue & { self?: string }) => (opts.siteUrl ? `${opts.siteUrl}/browse/${i.key}` : i.self);
      return [
        ...(assigned?.issues ?? []).map((i): InboxItem => ({
          ...common(id, i, url(i)),
          id: `${id}:assigned:${i.key}`,
          kind: 'issue',
          mine: true,
        })),
        ...(approvals?.issues ?? []).map((i): InboxItem => ({
          ...common(id, i, url(i)),
          id: `${id}:approval:${i.key}`,
          kind: 'approval',
          // The reporter asked for the work, so the reporter waits. If I reported it myself, nobody is blocked
          // on me, but it still needs my approval: keep it as mine.
          ...(!i.fields.reporter || i.fields.reporter.accountId === me?.accountId
            ? { mine: true }
            : // `updated` is the best signal Jira search gives for when the ticket entered the status.
              { waiting: { who: i.fields.reporter.displayName ?? 'Someone', since: i.fields.updated, for: 'approval' as const } }),
        })),
      ];
    },
  };
}

function common(source: string, i: JiraIssue, url: string | undefined) {
  return {
    source,
    title: i.fields.summary ?? i.key,
    url,
    project: i.key.split('-')[0],
    // Team-managed projects often have no priority, and a reporter can be a deleted user (null).
    author: i.fields.reporter?.displayName,
    createdAt: i.fields.updated,
    status: i.fields.status?.name,
    priority: i.fields.priority?.name,
    ref: i.key,
    keys: [`issue:${i.key}`],
  };
}
