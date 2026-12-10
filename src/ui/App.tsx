import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceStats } from '../core/item.js';
import type { Bucket, Rule } from '../core/rules.js';
import { triage, type Card, type TriageOptions } from '../core/triage.js';
import type { PollResult } from '../sources/runner.js';
import { applyState, MemoryStore, snoozeUntil, stateFor, type StateStore } from '../store/state.js';
import { KIND_LABEL, age, clock, fit } from './format.js';

export interface AppProps {
  synthetic: boolean;
  pollSeconds: number;
  poll: () => Promise<PollResult>;
  now?: () => Date;
  rules?: Rule[];
  triageOptions?: TriageOptions;
  /** Where done and snooze live. Defaults to memory (tests); the CLI passes SQLite. */
  store?: StateStore;
  /** Opens a URL; injected so tests never launch a browser. */
  openUrl?: (url: string) => void;
}

const systemNow = () => new Date();
const SECTION: Record<Bucket | 'hidden', { label: string; color: string }> = {
  now: { label: 'NEEDS YOU NOW', color: 'red' },
  today: { label: 'TODAY', color: 'yellow' },
  digest: { label: 'DIGEST', color: 'gray' },
  hidden: { label: 'HIDDEN BY YOU · u to restore', color: 'blue' },
};

type Row = { type: 'header'; bucket: Bucket | 'hidden'; count: number } | { type: 'card'; card: Card };

export function App({ synthetic, pollSeconds, poll, now = systemNow, rules, triageOptions, openUrl, store: givenStore }: AppProps) {
  const [fallbackStore] = useState(() => new MemoryStore());
  const store = givenStore ?? fallbackStore;
  const [stateVersion, setStateVersion] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [result, setResult] = useState<PollResult>({ items: [], stats: [] });
  const [polledAt, setPolledAt] = useState<Date | undefined>();
  const [selected, setSelected] = useState(0);
  const [showDigest, setShowDigest] = useState(false);
  const [loading, setLoading] = useState(false);

  // Props held in refs so a new function identity never restarts the poll loop.
  const pollRef = useRef(poll);
  const nowRef = useRef(now);
  pollRef.current = poll;
  nowRef.current = now;
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      setResult(await pollRef.current());
      setPolledAt(nowRef.current());
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), pollSeconds * 1000);
    return () => clearInterval(timer);
  }, [refresh, pollSeconds]);

  const at = polledAt ?? now();
  const view = useMemo(() => applyState(triage(result.items, at, rules, triageOptions), store.list(), at), [result, at, rules, triageOptions, store, stateVersion]);

  const rows: Row[] = [];
  const selectable: Card[] = [];
  const whyHidden = new Map(view.hidden.map((h) => [h.card.id, h.why]));
  if (showHidden) {
    rows.push({ type: 'header', bucket: 'hidden', count: view.hidden.length });
    for (const h of view.hidden) {
      rows.push({ type: 'card', card: h.card });
      selectable.push(h.card);
    }
  } else {
    for (const bucket of ['now', 'today', 'digest'] as const) {
      const cards = view.buckets[bucket];
      rows.push({ type: 'header', bucket, count: cards.length });
      if (bucket === 'digest' && !showDigest) continue;
      for (const card of cards) {
        rows.push({ type: 'card', card });
        selectable.push(card);
      }
    }
  }
  const current = selectable[Math.min(selected, selectable.length - 1)];

  const act = (message: string, change: () => void) => {
    change();
    setStateVersion((v) => v + 1);
    setNotice(message);
  };

  useInput((input, key) => {
    if (input === 'q' || key.escape) exit();
    if (input === 'r') void refresh();
    if (input === 'd') setShowDigest((v) => !v);
    if (input === 'h') {
      setShowHidden((v) => !v);
      setSelected(0);
    }
    if (input === 'j' || key.downArrow) setSelected((s) => Math.min(s + 1, selectable.length - 1));
    if (input === 'k' || key.upArrow) setSelected((s) => Math.max(s - 1, 0));
    if ((input === 'o' || key.return) && current?.lead.url && openUrl) openUrl(current.lead.url);
    if (!current) return;
    if (showHidden && input === 'u') act(`Restored: ${current.title}`, () => store.clear(current.id));
    if (showHidden) return;
    if (input === 'x') act(`Done until it changes: ${current.title}`, () => store.set(stateFor(current, 'done', at)));
    if (input === 's') act(`Snoozed 2h: ${current.title}`, () => store.set(stateFor(current, 'snoozed', at, snoozeUntil('hours', at))));
    if (input === 'S') act(`Snoozed until tomorrow 09:00: ${current.title}`, () => store.set(stateFor(current, 'snoozed', at, snoozeUntil('tomorrow', at))));
  });

  const width = Math.max(60, (stdout as NodeJS.WriteStream).columns ?? 100);
  const meetings = view.meetings.filter((m) => new Date(m.item.meeting!.end) > at);
  const height = Math.max(8, ((stdout as NodeJS.WriteStream).rows ?? 30) - 9 - meetings.length);
  const selRow = rows.findIndex((r) => r.type === 'card' && r.card === current);
  const start = Math.min(Math.max(0, selRow - Math.floor(height / 2)), Math.max(0, rows.length - height));
  const errors = result.stats.flatMap((s: SourceStats) => s.errors.map((e) => `${s.source}: ${e}`));
  // The reason is the point of the row: it gets room first, the title takes what is left.
  const reasonWidth = Math.max(24, Math.min(52, width - 32));

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text bold>Dev Inbox</Text>
        {synthetic && <Text color="yellow"> SYNTHETIC DATA</Text>}
        {view.hidden.length > 0 && <Text color="blue"> · {view.hidden.length} hidden (h)</Text>}
        <Text dimColor>
          {'  '}
          {result.stats.map((s) => `${s.source} ${s.toolCalls} calls`).join(' · ')} · {view.counts.items} items → {view.counts.cards} cards
          {polledAt ? ` · ${clock(polledAt.toISOString())}` : ''}
          {loading ? ' · polling…' : ''}
        </Text>
      </Text>
      {errors.length > 0 && <Text color="red" wrap="truncate-end">⚠ {errors.join('; ')}</Text>}

      {meetings.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          {meetings.map((m) => (
            <Text key={m.item.id} wrap="truncate-end" color={m.verdict.bucket === 'now' ? 'red' : undefined}>
              <Text dimColor>{clock(m.item.meeting!.start)}–{clock(m.item.meeting!.end)} </Text>
              {m.item.title}
              <Text dimColor> · {m.item.meeting!.attendees.length} people</Text>
              {m.verdict.bucket === 'now' && <Text> · {m.verdict.reason}</Text>}
              {m.related.length > 0 && <Text color="cyan"> · prep: {m.related.map((c) => c.lead.ref ?? c.lead.title).join(', ')}</Text>}
            </Text>
          ))}
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        {rows.slice(start, start + height).map((row) => {
          if (row.type === 'header') {
            const s = SECTION[row.bucket];
            const hidden = row.bucket === 'digest' && !showDigest;
            return (
              <Text key={`h-${row.bucket}`} bold color={s.color}>
                {s.label} ({row.count}){hidden ? <Text dimColor bold={false}> · d to show</Text> : null}
              </Text>
            );
          }
          const { card } = row;
          const isSel = card === current;
          const more = card.items.length - 1;
          const reason = showHidden ? `${whyHidden.get(card.id) ?? ''}: ${card.verdict.reason}` : card.verdict.reason;
          return (
            <Text key={card.id} inverse={isSel} wrap="truncate-end">
              {isSel ? '›' : ' '} {fit(KIND_LABEL[card.lead.kind], 7)} {view.resurfaced.has(card.id) ? <Text color="magenta">↺ </Text> : null}
              {fit(reason, reasonWidth)} <Text dimColor={!isSel}>{card.title}</Text>
              {more > 0 ? <Text color="cyan"> +{more}</Text> : null}
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1} flexDirection="column">
        {current && (
          <>
            <Text dimColor wrap="truncate-end">
              {current.lead.ref ?? current.lead.id} · {age(current.lead.waiting?.since ?? current.lead.createdAt, at)} · rule {current.verdict.ruleId} · {current.lead.url ?? 'no link'}
            </Text>
            {current.items.length > 1 && (
              <Text dimColor wrap="truncate-end">
                linked: {current.items.slice(1).map(({ item }) => `${KIND_LABEL[item.kind]} ${item.source} ${item.ref ?? ''}${item.status ? ` (${item.status})` : ''}`).join(' · ')}
              </Text>
            )}
          </>
        )}
        {notice && <Text color="green" wrap="truncate-end">{notice}</Text>}
        <Text dimColor>
          {showHidden ? 'j/k move · u restore · h back · q quit' : 'j/k move · o open · x done · s/S snooze · d digest · h hidden · r refresh · q quit'}
        </Text>
      </Box>
    </Box>
  );
}
