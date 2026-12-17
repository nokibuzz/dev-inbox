import type { Alert } from './alerts.js';
import { maskSecrets } from './mask.js';
import { errorDetail, type FetchLike } from './rest/http.js';

/**
 * Teams alerts through a Teams Workflows webhook ("Send webhook alerts to a chat", posted by Flow bot in
 * your private chat with Flow bot). Dev Inbox only posts; it never reads Teams through this URL. The URL is a secret: it lives
 * in secrets.env as TEAMS_WEBHOOK_URL. Delivery is at most once: an alert is claimed before it is sent,
 * and an uncertain send (timeout, network error) is not repeated, so the chat never gets duplicates.
 */
export interface TeamsConfig {
  /** "${TEAMS_WEBHOOK_URL}" in config.json; the real URL only in secrets.env. */
  webhook?: string;
  /** Turn Teams alerts off without removing the URL. */
  enabled?: boolean;
}

/**
 * accepted: Teams Workflows answered 2xx (usually 202). It does not confirm the post reached the channel:
 * a flow that fails later (wrong channel, flow off) shows only in the flow's run history.
 * rejected: Teams said no (4xx/5xx). uncertain: no answer; it may or may not have been posted.
 */
export type TeamsState = 'accepted' | 'rejected' | 'uncertain';
export interface TeamsResult {
  state: TeamsState;
  status?: number;
  detail: string;
}

/** Workflows webhooks need https on a Microsoft host. Anything else is a typo or a wrong paste. */
export function validWebhook(url: string | undefined): string | undefined {
  if (!url) return 'no webhook URL';
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'not a URL';
  }
  if (u.protocol !== 'https:') return 'must start with https://';
  if (!/(\.logic\.azure\.com|\.powerplatform\.com|\.office\.com|\.microsoft\.com|\.azure-api\.net)$/i.test(u.hostname)) return `unexpected host ${u.hostname} (expected a Teams Workflows URL)`;
  return undefined;
}

/** The Adaptive Card message a Workflows webhook expects. Text only: no tokens, masked secrets. */
export function teamsPayload(alert: Pick<Alert, 'title' | 'body' | 'url' | 'priority'>, opts: { synthetic?: boolean; test?: boolean } = {}): object {
  const label = opts.test ? 'TEST · ' : opts.synthetic ? 'SYNTHETIC · ' : '';
  const body: object[] = [
    { type: 'TextBlock', text: `${label}Dev Inbox`, size: 'Small', isSubtle: true, wrap: true },
    { type: 'TextBlock', text: maskSecrets(alert.title), weight: 'Bolder', size: 'Medium', wrap: true, color: alert.priority === 'urgent' ? 'Attention' : 'Default' },
  ];
  if (alert.body) body.push({ type: 'TextBlock', text: maskSecrets(alert.body), wrap: true });
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          ...(alert.url && /^https:\/\//.test(alert.url) ? { actions: [{ type: 'Action.OpenUrl', title: 'Open', url: alert.url }] } : {}),
        },
      },
    ],
  };
}

export async function postTeams(url: string, payload: object, doFetch: FetchLike = (u, i) => fetch(u, i), timeoutMs = 10_000): Promise<TeamsResult> {
  const bad = validWebhook(url);
  if (bad) return { state: 'rejected', detail: bad };
  let res: Response;
  try {
    res = await doFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    return { state: 'uncertain', detail: `no answer (${err instanceof Error ? err.message : String(err)}): it may have been posted; not sent again` };
  }
  const text = await res.text().catch(() => '');
  if (res.ok) return { state: 'accepted', status: res.status, detail: `accepted by Teams Workflows (HTTP ${res.status}); delivery to the chat is not confirmed` };
  return { state: 'rejected', status: res.status, detail: `HTTP ${res.status}${text ? `: ${errorDetail(text)}` : ''}${res.status === 404 || res.status === 401 ? ' → the flow was deleted or the URL changed: paste the new URL in dev-inbox wizard' : ''}` };
}
