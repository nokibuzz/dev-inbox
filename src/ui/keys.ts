import type { Key } from 'ink';

/**
 * Every key in the inbox runs a named action, so keys can be rebound in config and the command palette
 * can list everything: "keys": { "n": "move-down", "j": null, "G": "action:Grafana" }.
 */
export const ACTIONS = {
  'move-down': 'Move down',
  'move-up': 'Move up',
  open: 'Open the link (agent and job cards: jump to their terminal)',
  jump: 'Jump to the terminal of the agent or job',
  agents: 'All agents and jobs (Enter jumps to one)',
  'review-queue': 'Review queue: smallest and oldest first, with a time estimate',
  nudge: 'Copy a polite "please review" message for your MR',
  timeline: "Today's timeline: agents, merges, deploys, reviews",
  standup: 'Copy a standup (yesterday, today, blockers)',
  explain: 'Ask Claude why this card is here (feature "ai", off by default)',
  done: 'Done until it changes',
  snooze: 'Snooze 2 hours',
  'snooze-tomorrow': 'Snooze until tomorrow 09:00',
  'snooze-event': 'Snooze until something happens…',
  hidden: 'Show hidden cards and why',
  restore: 'Restore a hidden card',
  digest: 'Show or hide the digest',
  focus: 'Start or stop focus',
  filter: 'Filter by text',
  'clear-focus-list': 'Clear the "arrived while you focused" list',
  refresh: 'Poll the sources now',
  copy: 'Copy the link (or ref) of the card',
  palette: 'Command palette',
  guide: 'Guide: what Dev Inbox watches and how to use it (/guide)',
  wizard: 'Setup wizard: sources, tokens, agent hooks (/wizard)',
  help: 'Help',
  quit: 'Quit',
} as const;

export type ActionId = keyof typeof ACTIONS;
/** A built-in action, or "action:<name>" for one of your custom actions. */
export type Binding = ActionId | `action:${string}`;

export const DEFAULT_KEYS: Record<string, Binding> = {
  j: 'move-down',
  down: 'move-down',
  k: 'move-up',
  up: 'move-up',
  o: 'open',
  enter: 'open',
  g: 'jump',
  a: 'agents',
  v: 'review-queue',
  n: 'nudge',
  x: 'done',
  s: 'snooze',
  S: 'snooze-tomorrow',
  e: 'snooze-event',
  h: 'hidden',
  u: 'restore',
  d: 'digest',
  f: 'focus',
  '/': 'filter',
  c: 'clear-focus-list',
  r: 'refresh',
  y: 'copy',
  w: 'explain',
  ':': 'palette',
  '?': 'help',
  q: 'quit',
  escape: 'quit',
};

export const isBinding = (v: string): v is Binding => Object.hasOwn(ACTIONS, v) || v.startsWith('action:');

/** Defaults plus your changes. `null` unbinds a key. Unknown action names are reported, not fatal. */
export function resolveKeys(user: Record<string, string | null> | undefined): { keys: Record<string, Binding>; errors: string[] } {
  const keys = { ...DEFAULT_KEYS };
  const errors: string[] = [];
  for (const [key, value] of Object.entries(user ?? {})) {
    if (value === null) delete keys[key];
    else if (isBinding(value)) keys[key] = value;
    else errors.push(`keys.${key}: unknown action "${value}"`);
  }
  return { keys, errors };
}

/** The name a key press has in the keymap: a character, or enter / escape / up / down / tab / space. */
export function keyName(input: string, key: Key): string | undefined {
  if (key.return) return 'enter';
  if (key.escape) return 'escape';
  if (key.upArrow) return 'up';
  if (key.downArrow) return 'down';
  if (key.tab) return 'tab';
  if (input === ' ') return 'space';
  if (key.ctrl && input) return `ctrl+${input}`;
  return input || undefined;
}

/** Keys bound to an action, for help and the palette: "j, down". */
export function keysFor(keys: Record<string, Binding>, action: Binding): string {
  return Object.entries(keys)
    .filter(([, a]) => a === action)
    .map(([k]) => k)
    .join(', ');
}
