import { copyText } from '../actions.js';
import { eveningSummary, formatTimeline, morningBrief, previousWorkday, standupText, startOfDay, type Activity } from '../core/activity.js';
import type { AppConfig } from '../config.js';
import type { Snapshot } from '../store/snapshot.js';
import { openLocal, openState } from './common.js';
import { refreshSnapshot } from './poll.js';

/**
 * Daily-flow commands (wave 4): `timeline`, `standup`, `brief` and `reviews`. They read the activity log
 * and the saved snapshot. When the snapshot is older than 10 minutes (no inbox or daemon running),
 * they poll once first, so the text is never built from stale data without saying so.
 */
const FRESH_MS = 10 * 60_000;

async function inputs(config: AppConfig, now: Date): Promise<{ snapshot?: Snapshot; activity: (from: Date, to?: Date) => Activity[]; close: () => void }> {
  const [local, state] = await Promise.all([openLocal(), openState(config)]);
  let snapshot = state.snapshot();
  if (!snapshot || now.getTime() - Date.parse(snapshot.at) > FRESH_MS) {
    try {
      snapshot = await refreshSnapshot(config, now, { health: false });
    } catch (err) {
      console.error(`Could not refresh the inbox (${err instanceof Error ? err.message : String(err)}); using the last saved data.`);
    }
  }
  return {
    snapshot,
    activity: (from, to) => [...state.activity(from, to), ...local.activity(from, to)],
    close: () => {
      local.close();
      state.close();
    },
  };
}

const humanDay = (d: Date) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

export async function dailyCommand(command: string, args: string[], config: AppConfig, now: Date): Promise<number> {
  const json = args.includes('--json');
  const copy = args.includes('--copy');
  const io = await inputs(config, now);
  try {
    const out = (text: string, data: unknown) => {
      if (json) console.log(JSON.stringify(data, null, 2));
      else console.log(text);
      if (copy && !json) console.error(copyText(text) ? 'Copied.' : 'Could not copy: no clipboard tool found.');
    };
    switch (command) {
      case 'timeline': {
        const which = args.find((a) => !a.startsWith('--')) ?? 'today';
        const range = which === 'yesterday' ? previousWorkday(now) : { from: startOfDay(now), to: now };
        const rows = io.activity(range.from, range.to);
        const label = `${io.snapshot?.synthetic ? '[SYNTHETIC] ' : ''}${which === 'yesterday' ? 'Last workday' : 'Today'} (${humanDay(range.from)})`;
        out(formatTimeline(rows, which === 'yesterday' ? range.to : now, label), rows);
        return 0;
      }
      case 'standup': {
        const { from, to } = previousWorkday(now);
        const yesterday = io.activity(from, to);
        out(standupText({ yesterday, snapshot: io.snapshot, now }), { yesterday, snapshot: io.snapshot?.at });
        return 0;
      }
      case 'brief': {
        const evening = (args.find((a) => !a.startsWith('--')) ?? (now.getHours() >= 15 ? 'evening' : 'morning')) === 'evening';
        const b = evening
          ? eveningSummary({ today: io.activity(startOfDay(now)), snapshot: io.snapshot, now })
          : morningBrief({ since: io.activity(new Date(startOfDay(now).getTime() - 6 * 3_600_000)), snapshot: io.snapshot, now });
        out(`${b.title}\n${b.body}`, b);
        return 0;
      }
      case 'reviews': {
        const cards = (io.snapshot?.cards ?? []).filter((c) => c.kind === 'review' || (c.kind === 'approval' && c.mr));
        const sorted = [...cards].sort(
          (a, b) => Number(a.mr?.ci === 'failed') - Number(b.mr?.ci === 'failed') || (a.mr?.minutes ?? 15) - (b.mr?.minutes ?? 15),
        );
        const total = sorted.reduce((n, c) => n + (c.mr?.minutes ?? 15), 0);
        const text = sorted.length
          ? [
              `${io.snapshot?.synthetic ? '[SYNTHETIC] ' : ''}${sorted.length} review${sorted.length === 1 ? '' : 's'} · about ${total} min`,
              ...sorted.map((c) => `~${String(c.mr?.minutes ?? 15).padStart(2)}m  ${c.ref ?? ''}  ${c.title}${c.mr?.agent ? ` (by ${c.mr.agent})` : ''}${c.mr?.ci === 'failed' ? ' · CI failed' : ''}\n      ${c.url ?? ''}`),
            ].join('\n')
          : 'No reviews waiting for you.';
        out(text, sorted);
        return 0;
      }
      default:
        console.error(`unknown command: ${command}`);
        return 2;
    }
  } finally {
    io.close();
  }
}
