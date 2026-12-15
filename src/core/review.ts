import type { InboxItem } from './item.js';
import type { Card } from './triage.js';

/**
 * Review helpers (wave 3), tier 0: a queue ordered by cost, a time estimate, and a polite nudge.
 * The estimate is rough on purpose and labeled "about": files changed is the only size GitLab's list
 * gives cheaply.
 */
export interface QueueEntry {
  card: Card;
  item: InboxItem;
  minutes: number;
}

const reviewItem = (c: Card) => c.items.map(({ item }) => item).find((i) => i.kind === 'review' || (i.kind === 'approval' && i.mr));

/** Minutes for one review: 5 to read the context, plus 3 per file, at most 60. Unknown size: 15. */
export const reviewMinutes = (i: InboxItem) => (i.mr?.files === undefined ? 15 : Math.min(60, 5 + 3 * i.mr.files));

/** Reviews you owe, smallest and oldest first: quick wins unblock people sooner. Failing CI goes last. */
export function reviewQueue(cards: Card[]): QueueEntry[] {
  return cards
    .map((card) => ({ card, item: reviewItem(card) }))
    .filter((e): e is { card: Card; item: InboxItem } => !!e.item)
    .map((e) => ({ ...e, minutes: reviewMinutes(e.item) }))
    .sort(
      (a, b) =>
        Number(a.item.mr?.ci === 'failed') - Number(b.item.mr?.ci === 'failed') ||
        a.minutes - b.minutes ||
        Date.parse(a.item.waiting?.since ?? a.item.createdAt) - Date.parse(b.item.waiting?.since ?? b.item.createdAt),
    );
}

/** A short, friendly message asking for a review of my MR. The user pastes it where the team talks. */
export function nudgeText(card: Card): string | undefined {
  const mr = card.items.map(({ item }) => item).find((i) => i.kind === 'mr' && i.mine);
  if (!mr) return undefined;
  const who = mr.mr?.reviewers?.length ? mr.mr.reviewers.map((r) => `@${r}`).join(' ') : 'Could someone';
  const ask = mr.mr?.reviewers?.length ? `${who}, could you take a look at` : `${who} take a look at`;
  const size = mr.mr?.files !== undefined ? ` (${mr.mr.files} file${mr.mr.files === 1 ? '' : 's'})` : '';
  return `${ask} ${mr.ref ?? 'my MR'}: "${mr.title}"${size} when you have a moment? ${mr.url ?? ''}`.trim();
}
