import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FetchStats, InboxEvent } from '../core/event.js';
import { KIND_LABEL, age } from './format.js';

export interface AppProps {
  synthetic: boolean;
  pollSeconds: number;
  fetchAll: () => Promise<{ events: InboxEvent[]; stats: FetchStats[] }>;
  now?: () => Date;
}

const systemNow = () => new Date();

export function App({ synthetic, pollSeconds, fetchAll, now = systemNow }: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [events, setEvents] = useState<InboxEvent[]>([]);
  const [stats, setStats] = useState<FetchStats[]>([]);
  const [selected, setSelected] = useState(0);
  const [lastPoll, setLastPoll] = useState<Date | undefined>();
  const [loading, setLoading] = useState(false);

  // Props held in refs so a new function identity never restarts the poll loop.
  const fetchRef = useRef(fetchAll);
  const nowRef = useRef(now);
  fetchRef.current = fetchAll;
  nowRef.current = now;
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const result = await fetchRef.current();
      const sorted = [...result.events].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      setEvents(sorted);
      setStats(result.stats);
      setSelected((s) => Math.min(s, Math.max(0, sorted.length - 1)));
      setLastPoll(nowRef.current());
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

  useInput((input, key) => {
    if (input === 'q' || key.escape) exit();
    if (input === 'r') void refresh();
    if (input === 'j' || key.downArrow) setSelected((s) => Math.min(s + 1, events.length - 1));
    if (input === 'k' || key.upArrow) setSelected((s) => Math.max(s - 1, 0));
  });

  const rows = Math.max(3, ((stdout as NodeJS.WriteStream).rows ?? 24) - 8);
  const start = Math.min(Math.max(0, selected - Math.floor(rows / 2)), Math.max(0, events.length - rows));
  const visible = events.slice(start, start + rows);
  const current = events[selected];
  const errors = stats.flatMap((s) => s.errors);
  const at = now();

  return (
    <Box flexDirection="column">
      <Box gap={2}>
        <Text bold>Dev Inbox</Text>
        {synthetic && <Text color="yellow">SYNTHETIC DATA</Text>}
        <Text dimColor>
          {events.length} events · {stats.map((s) => `${s.source}: ${s.toolCalls} calls, ${s.ms}ms`).join(' · ')}
          {lastPoll ? ` · polled ${lastPoll.toLocaleTimeString()}` : ''}
          {loading ? ' · loading…' : ''}
        </Text>
      </Box>
      {errors.length > 0 && <Text color="red">errors: {errors.join('; ')}</Text>}
      <Box flexDirection="column" marginTop={1}>
        {visible.map((e, i) => {
          const isSel = start + i === selected;
          return (
            <Text key={e.id} inverse={isSel} wrap="truncate-end">
              {isSel ? '›' : ' '} {KIND_LABEL[e.kind].padEnd(8)} {age(e.createdAt, at).padStart(4)}  {e.project.padEnd(22)} {e.title}
            </Text>
          );
        })}
        {events.length === 0 && !loading && <Text dimColor>Nothing here.</Text>}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {current && (
          <Text dimColor wrap="truncate-end">
            {current.target.ref} · by {current.author ?? '?'} · {current.url}
          </Text>
        )}
        <Text dimColor>j/k move · r refresh · q quit</Text>
      </Box>
    </Box>
  );
}
