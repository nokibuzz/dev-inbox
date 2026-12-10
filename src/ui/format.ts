import type { EventKind } from '../core/event.js';

export const KIND_LABEL: Record<EventKind, string> = {
  review_requested: 'REVIEW',
  assigned: 'ASSIGN',
  mentioned: 'MENTION',
  build_failed: 'BUILD✗',
  approval_required: 'APPROVE',
  pipeline_failed: 'CI✗',
  other: 'OTHER',
};

export function age(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (24 * 60))}d`;
}
