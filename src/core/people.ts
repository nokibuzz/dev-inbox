import type { InboxItem } from './item.js';

/**
 * The same person has a different name in every tool: `marko.p` in GitLab, "Marko P" in Jira,
 * marko.p@example.com in a calendar. Tier 0: normalize names to a key, prefer a configured name,
 * else the most human-looking variant seen. Configured identities win over the heuristic.
 */
export interface Identity {
  name: string;
  aliases: string[];
}

export const personKey = (name: string) => name.toLowerCase().split('@')[0]!.replace(/[^a-z0-9]/g, '');

export function resolvePeople(items: InboxItem[], identities: Identity[] = []): InboxItem[] {
  const display = new Map<string, string>();
  for (const id of identities) for (const alias of [id.name, ...id.aliases]) display.set(personKey(alias), id.name);

  const seen = new Map<string, string>();
  for (const i of items) {
    for (const n of [i.author, i.waiting?.who]) {
      if (!n) continue;
      const key = personKey(n);
      const prev = seen.get(key);
      // "Marko P" beats "marko.p": it has a space and a capital, so it reads like a name.
      if (!prev || (/\s/.test(n) && /[A-Z]/.test(n) && !/\s/.test(prev))) seen.set(key, n);
    }
  }
  const name = (n: string | undefined) => (n ? (display.get(personKey(n)) ?? seen.get(personKey(n)) ?? n) : n);

  return items.map((i) => ({
    ...i,
    author: name(i.author),
    ...(i.waiting ? { waiting: { ...i.waiting, who: name(i.waiting.who)! } } : {}),
  }));
}
