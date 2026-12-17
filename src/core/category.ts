import type { InboxItem } from './item.js';
import type { Card } from './triage.js';

/**
 * Where a card comes from, in a few words: the name you gave a Jira board or dashboard ("Payments sprint"),
 * "Jira · other" for an issue on none of them, or the tool (GitLab, Teams, Outlook, Argo CD, Agent).
 */
export function itemCategory(item: InboxItem): string {
  if (item.category) return item.category;
  const labels = item.labels ?? [];
  if (item.kind === 'task') return 'Task';
  if (item.kind === 'agent') return 'Agent';
  if (item.kind === 'job') return 'Command';
  if (item.kind === 'health') return 'Health';
  if (labels.includes('chat')) return item.project && item.status === 'watched chat' ? item.project : 'Teams';
  if (labels.includes('mail')) return 'Outlook';
  const s = item.source.toLowerCase();
  if (s.startsWith('jira')) return 'Jira';
  if (s.startsWith('gitlab')) return 'GitLab';
  if (s.startsWith('github')) return 'GitHub';
  if (s.startsWith('argo')) return 'Argo CD';
  if (s.startsWith('calendar') || item.kind === 'meeting') return 'Calendar';
  return item.source;
}

/** A card's category: the first item that has its own (a Jira board wins over the GitLab MR it links to). */
export function cardCategory(card: Pick<Card, 'lead' | 'items'>): string {
  return card.items.map(({ item }) => item.category).find(Boolean) ?? itemCategory(card.lead);
}
