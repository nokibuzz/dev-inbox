/**
 * SYNTHETIC Jira data, shaped like Jira REST search results (`{ issues: [{ key, fields }] }`).
 * Keys match the synthetic GitLab merge requests. Approval is a status; the approver is the assignee.
 */
export interface JiraUser { accountId: string; displayName: string; emailAddress: string }
export interface JiraIssue {
  key: string;
  fields: {
    summary: string;
    status: { name: string; statusCategory: { key: 'new' | 'indeterminate' | 'done' } };
    priority: { name: string };
    issuetype: { name: string };
    assignee: JiraUser | null;
    reporter: JiraUser;
    updated: string;
    created: string;
  };
}

const HOST = 'https://acme.example.atlassian.net';
export const jiraUrl = (key: string) => `${HOST}/browse/${key}`;

const person = (id: string, name: string): JiraUser => ({ accountId: id, displayName: name, emailAddress: `${id}@example.com` });
export const JIRA_ME = person('dev.user', 'Dev User');
const ANA = person('ana.k', 'Ana K');
const MARKO = person('marko.p', 'Marko P');
const NIKOLA = person('nikola.v', 'Nikola V');

const CATEGORY: Record<string, 'new' | 'indeterminate' | 'done'> = {
  'To Do': 'new',
  'In Progress': 'indeterminate',
  'In Review': 'indeterminate',
  'Awaiting Approval': 'indeterminate',
  Done: 'done',
};

export function generateJira(now: Date): JiraIssue[] {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const issue = (
    key: string,
    summary: string,
    status: string,
    priority: string,
    assignee: JiraUser | null,
    reporter: JiraUser,
    minutesAgo: number,
    opts: { type?: string } = {},
  ): JiraIssue => ({
    key,
    fields: {
      summary,
      status: { name: status, statusCategory: { key: CATEGORY[status] ?? 'indeterminate' } },
      priority: { name: priority },
      issuetype: { name: opts.type ?? 'Story' },
      assignee,
      reporter,
      updated: ago(minutesAgo),
      created: ago(minutesAgo + 3 * 24 * 60),
    },
  });

  return [
    issue('PAY-102', 'Retry Kafka producer on transient errors', 'In Progress', 'Medium', JIRA_ME, ANA, 40),
    issue('PAY-108', 'Refunds over 10k fail with 500', 'To Do', 'Highest', JIRA_ME, NIKOLA, 50, { type: 'Bug' }),
    issue('WEB-210', 'Fix flaky checkout e2e test', 'In Review', 'Medium', JIRA_ME, MARKO, 5 * 60),
    issue('OPS-77', 'Migrate settlement job to new scheduler', 'In Review', 'Medium', JIRA_ME, ANA, 90),
    issue('AUTH-35', 'Investigate memory growth in auth-service', 'To Do', 'Low', JIRA_ME, NIKOLA, 5 * 24 * 60),
    // Pipeline green, the ticket moved to approval and was assigned to me to approve.
    issue('WEB-215', 'Expose p99 latency in Grafana dashboard', 'Awaiting Approval', 'High', JIRA_ME, ANA, 29 * 60),
    issue('PAY-110', 'Settlement report rounds to whole cents twice', 'Awaiting Approval', 'Medium', JIRA_ME, MARKO, 3 * 60),
    issue('AUTH-33', 'Add rate limit to login endpoint', 'In Review', 'High', ANA, ANA, 110),
    issue('PAY-101', 'Add idempotency key to refund endpoint', 'In Review', 'High', MARKO, MARKO, 26 * 60),
    issue('PAY-90', 'Remove wallet v1 endpoints', 'Done', 'Low', JIRA_ME, ANA, 2 * 24 * 60),
  ];
}

/**
 * A tiny JQL subset, enough for the queries the Jira adapter sends. Unknown clauses throw,
 * so a query the synthetic server cannot answer fails loudly instead of returning wrong data.
 */
export function runJql(issues: JiraIssue[], jql: string, me: JiraUser = JIRA_ME): JiraIssue[] {
  const where = jql.replace(/\s+ORDER\s+BY\s+.*$/i, '').trim();
  if (!where) return issues;
  const preds = where.split(/\s+AND\s+/i).map((clause): ((i: JiraIssue) => boolean) => {
    const c = clause.trim();
    let m = /^(assignee|reporter)\s*=\s*currentUser\(\)$/i.exec(c);
    if (m) {
      const field = m[1]!.toLowerCase();
      return (i) => (field === 'assignee' ? i.fields.assignee : i.fields.reporter)?.accountId === me.accountId;
    }
    m = /^status\s*(=|!=)\s*"([^"]+)"$/i.exec(c);
    if (m) {
      const [, op, name] = m;
      return (i) => (i.fields.status.name === name) === (op === '=');
    }
    m = /^status\s+(not\s+in|in)\s*\(([^)]*)\)$/i.exec(c);
    if (m) {
      const negate = /not/i.test(m[1]!);
      const names = [...m[2]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
      return (i) => names.includes(i.fields.status.name) !== negate;
    }
    m = /^statusCategory\s*(=|!=)\s*"?([A-Za-z ]+?)"?$/i.exec(c);
    if (m) {
      const [, op, cat] = m;
      const key = cat!.toLowerCase() === 'done' ? 'done' : cat!.toLowerCase() === 'to do' ? 'new' : 'indeterminate';
      return (i) => (i.fields.status.statusCategory.key === key) === (op === '=');
    }
    throw new Error(`synthetic Jira: unsupported JQL clause "${c}"`);
  });
  return issues.filter((i) => preds.every((p) => p(i)));
}
