import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NewCard } from '../automations.js';
import { focusActive, suggestFocus, type FocusWindow } from '../core/focus.js';
import type { SourceStats } from '../core/item.js';
import type { Bucket, Rule } from '../core/rules.js';
import { triage, type Card, type TriageOptions } from '../core/triage.js';
import { doneActivity, previousWorkday, standupText, startOfDay, timelineRows, type Activity } from '../core/activity.js';
import { nudgeText, reviewQueue } from '../core/review.js';
import { toSnapshot } from '../store/snapshot.js';
import { formatChanges } from '../local/changes.js';
import { isLive, sessionItems, where, type SessionRow } from '../local/sessions.js';
import type { PollResult } from '../sources/runner.js';
import { actionApplies, type CustomAction } from '../actions.js';
import type { SessionInfo } from '../core/item.js';
import { applyState, MemoryStore, snoozeUntil, snoozeUntilEvent, stateFor, type StateStore, type Visible } from '../store/state.js';
import { KIND_LABEL, age, clock, fit } from './format.js';
import { cardCategory } from '../core/category.js';
import { ACTIONS, DEFAULT_KEYS, keyName, keysFor, type ActionId, type Binding } from './keys.js';
import { THEMES, type Theme } from './theme.js';
import type { InboxItem } from '../core/item.js';
import { guideSteps, isSlashCommand, SLASH_COMMANDS } from './guide.js';

export interface LocalState {
  sessions: SessionRow[];
  focus?: FocusWindow;
  /** Your own tasks, as items (src/local/tasks.ts). */
  tasks?: InboxItem[];
}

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
  /** Local agents, jobs and focus, read from disk every `localSeconds`. No network. */
  local?: () => LocalState;
  localSeconds?: number;
  setFocus?: (focus: FocusWindow | undefined) => void;
  focusMinutes?: number;
  /** Cards that appeared since the previous view: notifications and automations hang here. */
  onNewCards?: (cards: NewCard[]) => void;
  /** Every new view, e.g. to save a snapshot for `status` and the MCP server. */
  onView?: (view: Visible, at: Date, stats: SourceStats[]) => void;
  /** One line under the header, e.g. sources that are off. */
  sourceNotice?: string;
  theme?: Theme;
  /** Key → action. Default: DEFAULT_KEYS (see keys.ts). */
  keys?: Record<string, Binding>;
  /** Your commands in the palette (`:`), run on the selected card. */
  customActions?: CustomAction[];
  runAction?: (action: CustomAction, card: NewCard) => boolean;
  copy?: (text: string) => boolean;
  /** Brings the terminal of an agent or job to the front. Returns what happened, for the notice line. */
  jumpTo?: (session: SessionInfo) => string;
  /** Terminal height override (tests, embedding). Default: the terminal's rows. */
  rows?: number;
  /** Writes to the activity log (wave 4): "done" on a card is recorded. */
  record?: (a: Activity) => void;
  /** Reads the activity log, for the timeline and the standup. */
  activity?: (from: Date, to?: Date) => Activity[];
  /** Tier 1 explanation of a card (feature "ai"). Undefined when the feature is off. */
  explain?: (card: Card) => Promise<string>;
  /** Open the guide at start (first run). */
  showGuide?: boolean;
  /** The guide was finished or skipped. */
  onGuideDone?: () => void;
  /** Commands the TUI cannot run inside itself, e.g. the interactive setup wizard. */
  onCommand?: (name: 'wizard') => void;
}

interface MenuItem {
  label: string;
  hint?: string;
  run: () => void;
}
interface Menu {
  title: string;
  items: MenuItem[];
  query: string;
  sel: number;
}

const systemNow = () => new Date();
const noLocal = (): LocalState => ({ sessions: [] });
const SECTION_LABEL: Record<Bucket | 'hidden' | 'focus', string> = {
  now: 'NEEDS YOU NOW',
  today: 'TODAY',
  digest: 'DIGEST',
  hidden: 'HIDDEN BY YOU · u to restore',
  focus: 'ARRIVED WHILE YOU FOCUSED · c to clear',
};
const STATE_ICON = { working: '●', waiting: '◐', done: '✓', failed: '✗' } as const;
const stateColor = (t: Theme) => ({ working: t.ok, waiting: t.warn, done: t.digest, failed: t.error });
const toolName = (t: string) => ({ 'claude-code': 'Claude Code', codex: 'Codex', run: 'run' })[t] ?? t;


type Row = { type: 'header'; section: Bucket | 'hidden' | 'focus'; count: number; note?: string } | { type: 'card'; card: Card };

const healthOf = (card: Card) => card.items.find(({ item }) => item.health)?.item.health;

export function App({
  synthetic,
  pollSeconds,
  poll,
  now = systemNow,
  rules,
  triageOptions,
  openUrl,
  store: givenStore,
  local = noLocal,
  localSeconds = 2,
  setFocus,
  focusMinutes = 50,
  onNewCards,
  onView,
  sourceNotice,
  theme = THEMES.default!,
  keys = DEFAULT_KEYS,
  customActions = [],
  runAction,
  copy,
  jumpTo,
  showGuide = false,
  onGuideDone,
  onCommand,
  rows: terminalRows,
  record,
  activity,
  explain,
}: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [fallbackStore] = useState(() => new MemoryStore());
  const store = givenStore ?? fallbackStore;
  const [result, setResult] = useState<PollResult>({ items: [], stats: [] });
  const [polledAt, setPolledAt] = useState<Date | undefined>();
  const [localState, setLocalState] = useState<LocalState>({ sessions: [] });
  const [tick, setTick] = useState(0);
  const [selected, setSelected] = useState(0);
  const [showDigest, setShowDigest] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [filter, setFilter] = useState('');
  const [typing, setTyping] = useState(false);
  const [loading, setLoading] = useState(false);
  const [stateVersion, setStateVersion] = useState(0);
  const [notice, setNotice] = useState<string | undefined>();
  const [afterFocus, setAfterFocus] = useState<FocusWindow | undefined>();
  const [menu, setMenu] = useState<Menu | undefined>();
  const [guideStep, setGuideStep] = useState<number | undefined>(showGuide ? 0 : undefined);
  const guide = guideSteps(synthetic);
  const closeGuide = () => {
    setGuideStep(undefined);
    onGuideDone?.();
  };

  // Props held in refs so a new function identity never restarts the loops.
  const pollRef = useRef(poll);
  const nowRef = useRef(now);
  const localRef = useRef(local);
  pollRef.current = poll;
  nowRef.current = now;
  localRef.current = local;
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

  // Local state is cheap (one SQLite read), so it refreshes often: agents change by the second.
  useEffect(() => {
    const read = () => {
      setLocalState(localRef.current());
      setTick((t) => t + 1);
    };
    read();
    const timer = setInterval(read, localSeconds * 1000);
    return () => clearInterval(timer);
  }, [localSeconds]);

  const at = useMemo(() => now(), [tick, polledAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const liveSessions = useMemo(() => localState.sessions.filter((s) => isLive(s, at)), [localState, at]);
  const view = useMemo(
    () => applyState(triage([...result.items, ...sessionItems(liveSessions), ...(localState.tasks ?? [])], at, rules, triageOptions), store.list(), at),
    [result, liveSessions, at, rules, triageOptions, store, stateVersion],
  );

  const focus = focusActive(localState.focus, at) ? localState.focus : undefined;
  // Focus just ended (time ran out, or `f` from another window): show what arrived meanwhile.
  const lastFocus = useRef<FocusWindow | undefined>(undefined);
  useEffect(() => {
    if (lastFocus.current && !focus) setAfterFocus(lastFocus.current);
    lastFocus.current = focus;
  }, [focus]);

  // New cards since the previous view → notifications and automations. The first poll only sets the baseline.
  const known = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (!polledAt) return;
    const cards = (['now', 'today', 'digest'] as const).flatMap((bucket) => view.buckets[bucket].map((card) => ({ card, bucket })));
    const seen = known.current;
    known.current = new Set(cards.map((c) => c.card.id));
    if (seen) {
      const fresh = cards.filter((c) => !seen.has(c.card.id));
      if (fresh.length) onNewCards?.(fresh);
    }
    onView?.(view, at, result.stats);
  }, [view]); // eslint-disable-line react-hooks/exhaustive-deps

  const matchesFilter = (c: Card) => {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return [c.title, c.verdict.reason, c.lead.ref, c.lead.project, cardCategory(c), ...c.keys].some((t) => t?.toLowerCase().includes(f));
  };

  const rows: Row[] = [];
  const selectable: Card[] = [];
  const add = (card: Card) => {
    rows.push({ type: 'card', card });
    selectable.push(card);
  };
  const whyHidden = new Map(view.hidden.map((h) => [h.card.id, h.why]));
  if (showHidden) {
    const hidden = view.hidden.map((h) => h.card).filter(matchesFilter);
    rows.push({ type: 'header', section: 'hidden', count: hidden.length });
    hidden.forEach(add);
  } else {
    if (afterFocus && !focus) {
      const arrived = (['now', 'today', 'digest'] as const)
        .flatMap((b) => view.buckets[b])
        .filter((c) => c.items.some(({ item }) => Date.parse(item.createdAt) >= Date.parse(afterFocus.startedAt)))
        .filter(matchesFilter);
      rows.push({ type: 'header', section: 'focus', count: arrived.length });
      arrived.forEach(add);
    }
    for (const bucket of ['now', 'today', 'digest'] as const) {
      const cards = view.buckets[bucket].filter(matchesFilter);
      const held = !!focus && bucket !== 'now';
      const collapsed = held || (bucket === 'digest' && !showDigest);
      rows.push({ type: 'header', section: bucket, count: cards.length, note: held ? 'held while you focus' : collapsed ? 'd to show' : undefined });
      if (!collapsed) cards.forEach(add);
    }
  }
  const current = selectable[Math.min(selected, selectable.length - 1)];

  const act = (message: string, change: () => void) => {
    change();
    setStateVersion((v) => v + 1);
    setNotice(message);
  };

  const toggleFocus = () => {
    if (focus) {
      setFocus?.(undefined);
      setLocalState((s) => ({ ...s, focus: undefined }));
      setNotice('Focus stopped');
      return;
    }
    const { until, capped } = suggestFocus(at, view.meetings, focusMinutes);
    const window = { startedAt: at.toISOString(), until: until.toISOString() };
    setFocus?.(window);
    setLocalState((s) => ({ ...s, focus: window }));
    setAfterFocus(undefined);
    setNotice(`Focus until ${clock(window.until)}${capped ? `, before "${capped}"` : ''}. Only "needs you now" gets through.`);
  };

  const bucketOf = (card: Card): Bucket => (['now', 'today', 'digest'] as const).find((b) => view.buckets[b].includes(card)) ?? card.verdict.bucket;

  const jump = (card: Card | undefined): boolean => {
    const session = card?.lead.session;
    if (!session || !jumpTo) return false;
    setNotice(jumpTo(session));
    return true;
  };

  const openMenu = (title: string, items: MenuItem[]) => setMenu({ title, items, query: '', sel: 0 });

  const snoozeEventMenu = (card: Card) => {
    const upcoming = view.meetings.filter((m) => new Date(m.item.meeting!.end) > at).slice(0, 2);
    const items: MenuItem[] = [
      { label: 'Until its status changes', hint: `now: ${card.verdict.reason}`, run: () => act(`Snoozed until it changes: ${card.title}`, () => store.set(snoozeUntilEvent(card, 'status', at))) },
      ...(bucketOf(card) === 'now' ? [] : [{ label: 'Until it needs me now', hint: 'urgent only', run: () => act(`Snoozed until it needs you: ${card.title}`, () => store.set(snoozeUntilEvent(card, 'now', at))) }]),
      ...upcoming.map((m) => ({
        label: `Until after "${m.item.title}"`,
        hint: `${clock(m.item.meeting!.end)}`,
        run: () => act(`Snoozed until ${clock(m.item.meeting!.end)}: ${card.title}`, () => store.set(stateFor(card, 'snoozed', at, new Date(m.item.meeting!.end)))),
      })),
      { label: 'Until tomorrow 09:00', run: () => act(`Snoozed until tomorrow 09:00: ${card.title}`, () => store.set(stateFor(card, 'snoozed', at, snoozeUntil('tomorrow', at)))) },
    ];
    openMenu(`Snooze "${card.title}"`, items);
  };

  /** Every live agent and job, also the working ones: who needs you first, then the rest. Enter jumps. */
  const agentsMenu = () => {
    const order = { waiting: 0, failed: 1, done: 2, working: 3 } as const;
    const sessions = [...liveSessions].sort((a, b) => order[a.state] - order[b.state] || a.since.localeCompare(b.since));
    if (!sessions.length) return setNotice('No live agents or jobs. Claude Code sessions show up by themselves; see dev-inbox doctor.');
    openMenu(
      `Agents and jobs (${sessions.length})`,
      sessions.map((s) => ({
        label: `${STATE_ICON[s.state]} ${s.kind === 'job' ? `\`${s.command}\`` : `${toolName(s.tool)} · ${where(s)}`} · ${s.state}${s.waitingFor ? ` for ${s.waitingFor}` : ''} ${age(s.since, at)}`,
        hint: [s.title !== where(s) ? s.title : undefined, formatChanges(s.changes?.for === s.since ? s.changes : undefined), s.detail].filter(Boolean).join(' · ') || undefined,
        run: () => setNotice(jumpTo ? jumpTo(s) : 'Run: dev-inbox jump'),
      })),
    );
  };

  /** What happened today, oldest first. Enter opens the link. */
  const timelineMenu = () => {
    const rows = timelineRows(activity?.(startOfDay(at)) ?? [], at);
    if (!rows.length) return setNotice('Nothing recorded today yet. Dev Inbox records while the inbox or the daemon runs.');
    openMenu(
      `Today (${rows.length})`,
      rows.map((r) => ({
        label: `${clock(r.at)} ${r.title}`,
        hint: r.detail ?? '',
        run: () => (r.url && openUrl ? openUrl(r.url) : setNotice(r.ref ?? r.title)),
      })),
    );
  };

  /** Reviews you owe, cheapest first. Enter opens the MR. */
  const reviewMenu = () => {
    const queue = reviewQueue((['now', 'today', 'digest'] as const).flatMap((b) => view.buckets[b]));
    if (!queue.length) return setNotice('No reviews waiting for you.');
    const total = queue.reduce((n, e) => n + e.minutes, 0);
    openMenu(
      `Review queue (${queue.length} · about ${total < 90 ? `${total} min` : `${Math.round(total / 60)}h`})`,
      queue.map((e) => ({
        label: `~${e.minutes}m · ${e.card.title}`,
        hint: [e.item.mr?.agent ? `by ${e.item.mr.agent}` : e.item.waiting?.who, e.item.mr?.files !== undefined ? `${e.item.mr.files} files` : 'size unknown', e.item.mr?.ci ? `CI ${e.item.mr.ci}` : '', age(e.item.waiting?.since ?? e.item.createdAt, at)]
          .filter(Boolean)
          .join(' · '),
        run: () => (e.item.url && openUrl ? openUrl(e.item.url) : setNotice(e.item.ref ?? e.card.title)),
      })),
    );
  };

  const paletteMenu = () => {
    const builtIn = (Object.keys(ACTIONS) as ActionId[])
      .filter((a) => !['palette', 'move-up', 'move-down'].includes(a))
      .map((a) => ({ label: ACTIONS[a], hint: keysFor(keys, a), run: () => dispatch(a) }));
    const custom = current
      ? customActions
          .filter((a) => actionApplies(a, { card: current, bucket: bucketOf(current) }))
          .map((a) => ({ label: `▸ ${a.name}`, hint: keysFor(keys, `action:${a.name}`) || 'your action', run: () => dispatch(`action:${a.name}`) }))
      : [];
    openMenu('Command palette', [...custom, ...builtIn]);
  };

  function dispatch(action: Binding) {
    if (action.startsWith('action:')) {
      const custom = customActions.find((a) => a.name === action.slice(7));
      if (!custom) setNotice(`No action named "${action.slice(7)}"`);
      else if (!current) setNotice('Select a card first');
      else setNotice(runAction?.(custom, { card: current, bucket: bucketOf(current) }) ? `Ran ${custom.name}` : `Could not run ${custom.name}`);
      return;
    }
    switch (action as ActionId) {
      case 'quit':
        return exit();
      case 'help':
        return setShowHelp(true);
      case 'palette':
        return paletteMenu();
      case 'agents':
        return agentsMenu();
      case 'review-queue':
        return reviewMenu();
      case 'timeline':
        return timelineMenu();
      case 'standup': {
        if (!activity) return setNotice('The standup needs the activity log (run the full app, not a preview)');
        const text = standupText({ yesterday: activity(previousWorkday(at).from, previousWorkday(at).to), snapshot: toSnapshot(view, at, synthetic), now: at });
        setNotice(copy?.(text) ? `Copied the standup (${text.split('\n').filter((l) => l.startsWith('- ')).length} lines)` : text);
        return;
      }
      case 'guide':
        return setGuideStep(0);
      case 'wizard':
        if (onCommand) onCommand('wizard');
        else setNotice('Run: dev-inbox wizard');
        return;
      case 'filter':
        setTyping(true);
        setFilter('');
        return;
      case 'refresh':
        return void refresh();
      case 'digest':
        return setShowDigest((v) => !v);
      case 'focus':
        return toggleFocus();
      case 'clear-focus-list':
        return setAfterFocus(undefined);
      case 'hidden':
        setShowHidden((v) => !v);
        setSelected(0);
        return;
      case 'move-down':
        return setSelected((s) => Math.min(s + 1, selectable.length - 1));
      case 'move-up':
        return setSelected((s) => Math.max(s - 1, 0));
    }
    if (!current) return;
    switch (action as ActionId) {
      case 'open':
        if (current.lead.url && openUrl) openUrl(current.lead.url);
        else if (!jump(current)) setNotice('Nothing to open for this card');
        return;
      case 'jump':
        if (!jump(current)) setNotice('Jump works on agent and job cards');
        return;
      case 'explain': {
        if (!explain) return setNotice('Explanations are off. Turn them on: dev-inbox feature ai on (sends card summaries to the Anthropic API)');
        const card = current;
        setNotice(`Asking Claude about: ${card.title}…`);
        void explain(card).then(
          (text) => setNotice(text),
          (err: unknown) => setNotice(`Could not explain: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`),
        );
        return;
      }
      case 'nudge': {
        const text = nudgeText(current);
        if (!text) return setNotice('Nudge works on your own MR cards');
        setNotice(copy?.(text) ? `Copied: ${text}` : text);
        return;
      }
      case 'copy': {
        const text = current.lead.url ?? current.lead.ref ?? current.title;
        setNotice(copy?.(text) ? `Copied: ${text}` : 'Could not copy');
        return;
      }
      case 'restore':
        // States are matched by keys, and a card's id can change when items join it: clear by keys.
        if (showHidden)
          act(`Restored: ${current.title}`, () => {
            for (const st of store.list()) if (st.cardId === current.id || st.keys.some((k) => current.keys.includes(k))) store.clear(st.cardId);
          });
        return;
    }
    if (showHidden) return;
    switch (action as ActionId) {
      case 'done':
        return act(`Done until it changes: ${current.title}`, () => {
          store.set(stateFor(current, 'done', at));
          record?.(doneActivity(current, at));
        });
      case 'snooze':
        return act(`Snoozed 2h: ${current.title}`, () => store.set(stateFor(current, 'snoozed', at, snoozeUntil('hours', at))));
      case 'snooze-tomorrow':
        return act(`Snoozed until tomorrow 09:00: ${current.title}`, () => store.set(stateFor(current, 'snoozed', at, snoozeUntil('tomorrow', at))));
      case 'snooze-event':
        return snoozeEventMenu(current);
    }
  }

  const menuItems = menu ? menu.items.filter((i) => !menu.query || `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(menu.query.toLowerCase())) : [];

  const slash = filter.replace(/^\//, '').trim().toLowerCase();

  useInput((input, key) => {
    if (guideStep !== undefined) {
      if (input === 's' || input === 'q' || key.escape) closeGuide();
      else if (key.leftArrow || key.backspace || key.delete || input === 'p') setGuideStep(Math.max(0, guideStep - 1));
      else if (key.return || key.rightArrow || input === ' ' || input === 'n' || input === 'l') {
        if (guideStep >= guide.length - 1) closeGuide();
        else setGuideStep(guideStep + 1);
      }
      return;
    }
    if (menu) {
      if (key.escape) setMenu(undefined);
      else if (key.return) {
        const item = menuItems[Math.min(menu.sel, menuItems.length - 1)];
        setMenu(undefined);
        item?.run();
      } else if (key.downArrow || (key.ctrl && (input === 'n' || input === 'j'))) setMenu((m) => m && { ...m, sel: Math.min(m.sel + 1, menuItems.length - 1) });
      else if (key.upArrow || (key.ctrl && (input === 'p' || input === 'k'))) setMenu((m) => m && { ...m, sel: Math.max(m.sel - 1, 0) });
      else if (key.backspace || key.delete) setMenu((m) => m && { ...m, query: m.query.slice(0, -1), sel: 0 });
      else if (/^[1-9]$/.test(input) && !menu.query && menuItems[Number(input) - 1]) {
        setMenu(undefined);
        menuItems[Number(input) - 1]!.run();
      } else if (input && !key.ctrl && !key.meta) setMenu((m) => m && { ...m, query: m.query + input, sel: 0 });
      return;
    }
    if (typing) {
      if (key.return && isSlashCommand(slash)) {
        // "/guide", "/wizard", "/help" typed in the filter line are commands, not a filter.
        setTyping(false);
        setFilter('');
        dispatch(slash === 'help' ? 'help' : slash);
      } else if (key.return) setTyping(false);
      else if (key.escape) {
        setTyping(false);
        setFilter('');
      } else if (key.backspace || key.delete) setFilter((f) => f.slice(0, -1));
      else if (input && !key.ctrl && !key.meta) setFilter((f) => f + input);
      setSelected(0);
      return;
    }
    if (showHelp) {
      setShowHelp(false);
      return;
    }
    const name = keyName(input, key);
    // Esc first clears a filter or leaves the hidden view, then quits.
    if (name === 'escape' && filter) return setFilter('');
    if (name === 'escape' && showHidden) return setShowHidden(false);
    const action = name ? keys[name] : undefined;
    if (action) dispatch(action);
  });

  const width = Math.max(60, (stdout as NodeJS.WriteStream).columns ?? 100);
  const meetings = view.meetings.filter((m) => new Date(m.item.meeting!.end) > at);
  const agentLines = Math.min(liveSessions.length, 4);
  const height = Math.max(6, (terminalRows ?? (stdout as NodeJS.WriteStream).rows ?? 30) - 10 - meetings.length - agentLines);
  const selRow = rows.findIndex((r) => r.type === 'card' && r.card === current);
  const start = Math.min(Math.max(0, selRow - Math.floor(height / 2)), Math.max(0, rows.length - height));
  const errors = result.stats.flatMap((s: SourceStats) => s.errors.map((e) => `${s.source}: ${e}`));
  // The reason is the point of the row: it gets room first, the title takes what is left.
  // Where each card comes from (your board's name, Jira · other, GitLab…), when there is room for it.
  const catWidth = width >= 90 ? Math.min(16, Math.max(8, ...[...view.buckets.now, ...view.buckets.today, ...view.buckets.digest].map((c) => cardCategory(c).length))) : 0;
  // Kind (8) and category take their room, the title keeps at least ~30 columns, the reason gets the rest (≤ 56).
  const reasonWidth = catWidth ? Math.max(24, Math.min(56, width - 10 - (catWidth + 1) - 30)) : Math.max(24, Math.min(56, width - 32));

  if (showHelp) {
    return (
      <Box flexDirection="column">
        <Text bold>Dev Inbox · keys</Text>
        {(Object.keys(ACTIONS) as ActionId[]).map((a) => (
          <Text key={a}>
            <Text color={theme.accent}>{(keysFor(keys, a) || '—').padEnd(14)}</Text> {ACTIONS[a]}
          </Text>
        ))}
        {customActions.map((a) => (
          <Text key={a.name}>
            <Text color={theme.accent}>{(keysFor(keys, `action:${a.name}`) || ':').padEnd(14)}</Text> ▸ {a.name}
          </Text>
        ))}
        <Text dimColor>{'\n'}CLI: status · run -- &lt;cmd&gt; · wait · events · jump · doctor · init · demo</Text>
        <Text dimColor>Rebind keys and pick a theme in ~/.dev-inbox/config.json ("keys", "theme"). Any key closes this help.</Text>
      </Box>
    );
  }

  if (guideStep !== undefined) {
    const step = guide[guideStep]!;
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={2} paddingY={1}>
        <Text>
          <Text bold color={theme.accent}>
            {step.title}
          </Text>
          <Text dimColor>
            {'  '}
            {guideStep + 1}/{guide.length}
          </Text>
        </Text>
        <Box flexDirection="column" marginTop={1}>
          {step.lines.map((line, i) => (
            <Text key={i} wrap="truncate-end">
              {line || ' '}
            </Text>
          ))}
        </Box>
        <Text dimColor>
          {'\n'}
          {'●'.repeat(guideStep + 1)}
          {'○'.repeat(guide.length - guideStep - 1)}
          {'   '}Enter next · ← back · s skip{guideStep === guide.length - 1 ? ' · Enter closes' : ''}
        </Text>
      </Box>
    );
  }

  if (menu) {
    const sel = Math.min(menu.sel, menuItems.length - 1);
    return (
      <Box flexDirection="column">
        <Text bold>{menu.title}</Text>
        <Text color={theme.accent}>
          › {menu.query}█ <Text dimColor>type to filter · ↑/↓ · Enter runs · 1–9 picks · Esc closes</Text>
        </Text>
        {menuItems.slice(0, 20).map((item, i) => (
          <Text key={`${item.label}-${i}`} inverse={i === sel} wrap="truncate-end">
            {!menu.query && i < 9 ? `${i + 1} ` : '  '}
            {item.label}
            {item.hint ? <Text dimColor={i !== sel}> · {item.hint}</Text> : null}
          </Text>
        ))}
        {menuItems.length === 0 && <Text dimColor>No match.</Text>}
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text bold>Dev Inbox</Text>
        {synthetic && <Text color={theme.warn}> SYNTHETIC SOURCES</Text>}
        {focus && <Text color={theme.focus} bold> · FOCUS until {clock(focus.until)}</Text>}
        {view.hidden.length > 0 && <Text color={theme.hidden}> · {view.hidden.length} hidden (h)</Text>}
        <Text dimColor>
          {'  '}
          {result.stats.map((s) => `${s.source} ${s.toolCalls}`).join(' · ')} calls · {view.counts.items} items → {view.counts.cards} cards
          {polledAt ? ` · ${clock(polledAt.toISOString())}` : ''}
          {loading ? ' · polling…' : ''}
        </Text>
      </Text>
      {sourceNotice && <Text color={theme.warn} wrap="truncate-end">⚠ {sourceNotice}</Text>}
      {errors.length > 0 && <Text color={theme.error} wrap="truncate-end">⚠ {errors.join('; ')}</Text>}

      {(meetings.length > 0 || liveSessions.length > 0) && (
        <Box flexDirection="column" marginTop={1}>
          {meetings.map((m) => (
            <Text key={m.item.id} wrap="truncate-end" color={m.verdict.bucket === 'now' ? theme.now : undefined}>
              <Text dimColor>{clock(m.item.meeting!.start)}–{clock(m.item.meeting!.end)} </Text>
              {m.item.title}
              <Text dimColor> · {m.item.meeting!.attendees.length} people</Text>
              {m.verdict.bucket === 'now' && <Text> · {m.verdict.reason}</Text>}
              {m.related.length > 0 && <Text color={theme.accent}> · prep: {m.related.map((c) => c.lead.ref ?? c.lead.title).join(', ')}</Text>}
            </Text>
          ))}
          {liveSessions.slice(0, 4).map((s) => (
            <Text key={s.id} wrap="truncate-end">
              <Text color={stateColor(theme)[s.state]}>{STATE_ICON[s.state]} </Text>
              {s.kind === 'job' ? `\`${s.command}\`` : `${toolName(s.tool)} · ${where(s)}`}
              <Text dimColor>
                {' '}
                {s.state}
                {s.waitingFor ? ` for ${s.waitingFor}` : ''} {age(s.since, at)}
                {s.detail ? ` · ${s.detail}` : ''}
              </Text>
            </Text>
          ))}
          {liveSessions.length > 4 && <Text dimColor>  +{liveSessions.length - 4} more · a to see all</Text>}
        </Box>
      )}

      <Box flexDirection="column" marginTop={1}>
        {rows.slice(start, start + height).map((row) => {
          if (row.type === 'header') {
            const color = { now: theme.now, today: theme.today, digest: theme.digest, hidden: theme.hidden, focus: theme.focus }[row.section];
            return (
              <Text key={`h-${row.section}`} bold color={color}>
                {SECTION_LABEL[row.section]} ({row.count}){row.note ? <Text dimColor bold={false}> · {row.note}</Text> : null}
              </Text>
            );
          }
          const { card } = row;
          const isSel = card === current;
          const more = card.items.length - 1;
          const reason = showHidden ? `${whyHidden.get(card.id) ?? ''}: ${card.verdict.reason}` : card.verdict.reason;
          return (
            <Text key={`${row.card.id}`} inverse={isSel} wrap="truncate-end">
              {isSel ? '›' : ' '} {fit(KIND_LABEL[card.lead.kind], 7)} {catWidth ? <Text color={isSel ? undefined : theme.accent}>{fit(cardCategory(card), catWidth)} </Text> : null}
              {view.resurfaced.has(card.id) ? <Text color={theme.focus}>↺ </Text> : null}
              {fit(reason, reasonWidth)} <Text dimColor={!isSel}>{card.title}</Text>
              {more > 0 ? <Text color={theme.accent}> +{more}</Text> : null}
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1} flexDirection="column">
        {current && (
          <>
            <Text dimColor wrap="truncate-end">
              {cardCategory(current)} · {current.lead.ref ?? current.lead.id} · {age(current.lead.waiting?.since ?? current.lead.createdAt, at)} · rule {current.verdict.ruleId} ·{' '}
              {current.lead.url ?? current.lead.session?.detail ?? 'no link'}
            </Text>
            {healthOf(current) && (
              <Text color={healthOf(current)!.state === 'problem' ? theme.error : healthOf(current)!.state === 'ok' ? theme.ok : undefined} wrap="wrap">
                health: {healthOf(current)!.summary}
                {healthOf(current)!.recommendation ? `\n→ ${healthOf(current)!.recommendation}` : ''}
                {healthOf(current)!.ai ? `\nAI hypothesis (${healthOf(current)!.ai!.model}, check it): ${healthOf(current)!.ai!.hypothesis} First check: ${healthOf(current)!.ai!.firstCheck}` : ''}
                {healthOf(current)!.errors.length ? `\n(not read: ${healthOf(current)!.errors.join('; ')})` : ''}
              </Text>
            )}
            {current.items.length > 1 && (
              <Text dimColor wrap="truncate-end">
                linked: {current.items.slice(1).map(({ item }) => `${KIND_LABEL[item.kind]} ${item.source} ${item.ref ?? ''}${item.status ? ` (${item.status})` : ''}`).join(' · ')}
              </Text>
            )}
          </>
        )}
        {(typing || filter) && (
          <Text color={theme.accent}>
            /{filter}
            {typing ? '█' : ''}{' '}
            <Text dimColor>
              {typing && isSlashCommand(slash)
                ? `Enter runs /${slash}: ${SLASH_COMMANDS[slash]}`
                : typing
                  ? `Enter keeps · Esc clears · commands: ${Object.keys(SLASH_COMMANDS).map((c) => `/${c}`).join(' ')}`
                  : 'Esc clears the filter'}
            </Text>
          </Text>
        )}
        {notice && !typing && <Text color={theme.ok} wrap="truncate-end">{notice}</Text>}
        <Text dimColor>
          {showHidden ? 'j/k move · u restore · h back · q quit' : 'o open · g jump · a agents · v reviews · x done · s snooze · f focus · / filter · : more · ? help'}
        </Text>
      </Box>
    </Box>
  );
}
