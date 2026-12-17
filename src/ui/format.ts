import type { ItemKind } from '../core/item.js';

export const KIND_LABEL: Record<ItemKind, string> = {
  review: 'REVIEW',
  approval: 'APPROVE',
  mention: 'MENTION',
  issue: 'ISSUE',
  mr: 'MR',
  pipeline: 'CI',
  meeting: 'MEET',
  deploy: 'DEPLOY',
  app: 'APP',
  agent: 'AGENT',
  job: 'JOB',
  health: 'HEALTH',
  task: 'TASK',
  other: 'OTHER',
};

export function age(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (24 * 60))}d`;
}

export const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export const fit = (text: string, width: number) => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width));
