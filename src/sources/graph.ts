import { issueKeys, type InboxItem } from '../core/item.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * Microsoft 365 over Microsoft Graph with delegated, read-only scopes (User.Read, Chat.Read, Mail.Read,
 * Calendars.Read): Teams messages that mention me or come in a 1:1 chat, unread Outlook mail, and today's
 * Outlook meetings. Chats are read only when their last message changed since the previous poll
 * (checkpoint per chat), so a quiet day costs one call for all chats.
 */
export interface GraphOptions {
  teams?: {
    enabled?: boolean;
    /**
     * Group chats you watch: chat ids or links copied from Teams (⋯ → Copy link). Every message from someone
     * else counts there, not only mentions. 1:1 chats and mentions elsewhere still count as before.
     */
    chats?: string[];
    /** At most this many active chats are read per poll. Default 15. */
    maxChats?: number;
    /** Every message in a 1:1 chat counts, not only mentions. Default true. */
    directChats?: boolean;
    /** Channel messages need ChannelMessage.Read.All (admin consent). */
    channels?: Array<{ teamId: string; channelId: string; name?: string }>;
  };
  mail?: { enabled?: boolean; focusedOnly?: boolean; max?: number };
  calendar?: { enabled?: boolean };
  /** How far back messages and mail count. Default 48 hours. */
  lookbackHours?: number;
}

interface Me {
  id: string;
  displayName?: string;
}
interface Chat {
  id: string;
  topic?: string | null;
  chatType: 'oneOnOne' | 'group' | 'meeting' | string;
  webUrl?: string;
  lastMessagePreview?: { createdDateTime: string } | null;
}
export interface ChatMessage {
  id: string;
  createdDateTime: string;
  messageType?: string;
  deletedDateTime?: string | null;
  webUrl?: string | null;
  from?: { user?: { id: string; displayName?: string } | null } | null;
  body?: { content?: string; contentType?: string };
  mentions?: Array<{ mentioned?: { user?: { id: string } | null } | null }>;
}
interface Mail {
  id: string;
  subject?: string;
  receivedDateTime: string;
  webLink?: string;
  importance?: 'low' | 'normal' | 'high';
  inferenceClassification?: 'focused' | 'other';
  from?: { emailAddress?: { name?: string; address?: string } };
}
interface Event {
  id: string;
  subject?: string;
  start: { dateTime: string };
  end: { dateTime: string };
  webLink?: string;
  bodyPreview?: string;
  isCancelled?: boolean;
  isAllDay?: boolean;
  attendees?: Array<{ emailAddress?: { address?: string } }>;
}

/**
 * The chat id in a Teams link ("19:…@thread.v2"), or the id itself. Teams links come URL-encoded or not:
 * https://teams.microsoft.com/l/chat/19%3Aabc%40thread.v2/conversations?context=…
 */
export function chatIdOf(linkOrId: string): string | undefined {
  let s = linkOrId.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    // not encoded
  }
  return /(19:[^/?#\s"]+@thread\.(?:v2|tacv2|skype))/i.exec(s)?.[1];
}

/** The tenant id in a Teams link (tenantId=… or "tid" in its context), so nobody has to look it up. */
export function tenantOf(link: string): string | undefined {
  let s = link.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    // not encoded
  }
  return /(?:tenantId=|"tid"\s*:\s*")([0-9a-f-]{36})/i.exec(s)?.[1];
}

/** Plain text of a Teams message body (HTML), short. Only shown locally. */
export function plainText(html: string | undefined, n = 120): string {
  return (html ?? '')
    .replace(/<at[^>]*>(.*?)<\/at>/gi, '@$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
}

/**
 * Messages in one chat that wait on me: from someone else, after the lookback start, that mention me
 * (or any message in a 1:1 chat), and with no message from me after them (then I already answered).
 */
export function waitingMessages(messages: ChatMessage[], meId: string, chat: Pick<Chat, 'chatType'>, since: string, direct = true, watched = false): ChatMessage[] {
  const real = messages.filter((m) => (m.messageType ?? 'message') === 'message' && !m.deletedDateTime).sort((a, b) => a.createdDateTime.localeCompare(b.createdDateTime));
  const lastMine = real.filter((m) => m.from?.user?.id === meId).pop()?.createdDateTime ?? '';
  return real.filter(
    (m) =>
      m.from?.user?.id &&
      m.from.user.id !== meId &&
      m.createdDateTime >= since &&
      m.createdDateTime > lastMine &&
      (watched || (direct && chat.chatType === 'oneOnOne') || (m.mentions ?? []).some((x) => x.mentioned?.user?.id === meId)),
  );
}

const utc = (s: string) => (/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(/\.\d+$/, '')}Z`);

export function createGraphAdapter(config: SourceConfig): SourceAdapter {
  const id = config.id;
  const opts = (config.options ?? {}) as GraphOptions;
  const teamsOn = opts.teams?.enabled !== false;
  const mailOn = opts.mail?.enabled !== false;
  const calendarOn = opts.calendar?.enabled !== false;
  /** Checkpoint per chat: the last message time seen, and the items it gave. */
  const seen = new Map<string, { at: string; items: InboxItem[] }>();

  async function chatItems(ctx: PollContext, me: Me, since: string): Promise<InboxItem[]> {
    const list = await ctx.call<{ value: Chat[] }>('GET /me/chats', { $expand: 'lastMessagePreview', $orderby: 'lastMessagePreview/createdDateTime desc', $top: 50 });
    if (!list) return [...seen.values()].flatMap((s) => s.items);
    const watched = new Set((opts.teams?.chats ?? []).map(chatIdOf).filter((x): x is string => !!x));
    // Watched group chats first, so the per-poll limit never drops one of them.
    const recent = list.value.filter((c) => c.lastMessagePreview && c.lastMessagePreview.createdDateTime >= since);
    const active = [...recent.filter((c) => watched.has(c.id)), ...recent.filter((c) => !watched.has(c.id)).slice(0, opts.teams?.maxChats ?? 15)];
    const changed = active.filter((c) => seen.get(c.id)?.at !== c.lastMessagePreview!.createdDateTime);
    const pages = await Promise.all(changed.map((c) => ctx.call<{ value: ChatMessage[] }>(`GET /me/chats/${encodeURIComponent(c.id)}/messages`, { $top: 30 })));
    changed.forEach((c, i) => {
      const page = pages[i];
      if (!page) return; // keep the old checkpoint: try again next poll
      const isWatched = watched.has(c.id);
      const items = waitingMessages(page.value, me.id, c, since, opts.teams?.directChats !== false, isWatched).map((m): InboxItem => {
        const who = m.from?.user?.displayName ?? 'Someone';
        const text = plainText(m.body?.content);
        return {
          id: `${id}:chat:${c.id}:${m.id}`,
          source: id,
          kind: 'mention',
          title: text || `${who} wrote to you`,
          url: m.webUrl ?? c.webUrl,
          project: c.topic ?? (c.chatType === 'oneOnOne' ? 'Teams chat' : 'Teams group'),
          author: who,
          createdAt: m.createdDateTime,
          status: c.chatType === 'oneOnOne' ? 'direct' : isWatched ? 'watched chat' : 'mention',
          waiting: { who, since: m.createdDateTime, for: 'answer' },
          labels: ['chat'],
          keys: [`chat:${c.id}:${m.id}`, ...issueKeys(text)],
        };
      });
      seen.set(c.id, { at: c.lastMessagePreview!.createdDateTime, items });
    });
    const activeIds = new Set(active.map((c) => c.id));
    for (const key of [...seen.keys()]) if (!activeIds.has(key)) seen.delete(key);
    ctx.note?.(`Teams: ${active.length} active chats, ${changed.length} read`);
    return [...seen.values()].flatMap((s) => s.items);
  }

  async function channelItems(ctx: PollContext, me: Me, since: string): Promise<InboxItem[]> {
    const chans = opts.teams?.channels ?? [];
    const pages = await Promise.all(chans.map((ch) => ctx.call<{ value: ChatMessage[] }>(`GET /teams/${encodeURIComponent(ch.teamId)}/channels/${encodeURIComponent(ch.channelId)}/messages`, { $top: 30 })));
    return chans.flatMap((ch, i) =>
      waitingMessages(pages[i]?.value ?? [], me.id, { chatType: 'channel' }, since, false).map((m): InboxItem => {
        const who = m.from?.user?.displayName ?? 'Someone';
        const text = plainText(m.body?.content);
        return { id: `${id}:channel:${ch.channelId}:${m.id}`, source: id, kind: 'mention', title: text || `${who} mentioned you`, url: m.webUrl ?? undefined, project: ch.name ?? 'Teams channel', author: who, createdAt: m.createdDateTime, status: 'mention', waiting: { who, since: m.createdDateTime, for: 'answer' }, labels: ['chat'], keys: [`chat:${ch.channelId}:${m.id}`, ...issueKeys(text)] };
      }),
    );
  }

  async function mailItems(ctx: PollContext, since: string): Promise<InboxItem[]> {
    const r = await ctx.call<{ value: Mail[] }>('GET /me/mailFolders/inbox/messages', {
      $filter: `receivedDateTime ge ${since} and isRead eq false`,
      $orderby: 'receivedDateTime desc',
      $top: opts.mail?.max ?? 20,
      $select: 'id,subject,from,receivedDateTime,webLink,importance,inferenceClassification',
    });
    const mails = (r?.value ?? []).filter((m) => opts.mail?.focusedOnly === false || m.inferenceClassification !== 'other');
    ctx.note?.(`Outlook: ${mails.length} unread`);
    return mails.map((m): InboxItem => ({
      id: `${id}:mail:${m.id}`,
      source: id,
      kind: 'mention',
      title: m.subject || '(no subject)',
      url: m.webLink,
      project: 'Outlook',
      author: m.from?.emailAddress?.name ?? m.from?.emailAddress?.address,
      createdAt: m.receivedDateTime,
      priority: m.importance === 'high' ? 'high' : undefined,
      status: 'unread',
      labels: ['mail'],
      keys: [`mail:${m.id}`, ...issueKeys(m.subject)],
    }));
  }

  async function meetingItems(ctx: PollContext): Promise<InboxItem[]> {
    const start = new Date(ctx.now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start.getTime() + 86_400_000);
    const r = await ctx.call<{ value: Event[] }>('GET /me/calendarView', {
      startDateTime: start.toISOString(),
      endDateTime: end.toISOString(),
      $select: 'id,subject,start,end,attendees,webLink,bodyPreview,isCancelled,isAllDay',
      $orderby: 'start/dateTime',
      $top: 50,
      $headers: { Prefer: 'outlook.timezone="UTC"' },
    });
    return (r?.value ?? [])
      .filter((e) => !e.isCancelled && !e.isAllDay)
      .map((e): InboxItem => ({
        id: `${id}:meeting:${e.id}`,
        source: id,
        kind: 'meeting',
        title: e.subject || '(no title)',
        url: e.webLink,
        createdAt: utc(e.start.dateTime),
        meeting: { start: utc(e.start.dateTime), end: utc(e.end.dateTime), attendees: (e.attendees ?? []).map((a) => a.emailAddress?.address ?? '').filter(Boolean), agenda: e.bodyPreview },
        labels: ['calendar'],
        keys: [`meeting:${e.id}`, ...issueKeys(e.subject, e.bodyPreview)],
      }));
  }

  return {
    id,
    type: 'graph',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const me = await ctx.call<Me>('GET /me', { $select: 'id,displayName' });
      if (!me) return [];
      ctx.note?.(`signed in as ${me.displayName ?? 'you'}`);
      const since = new Date(ctx.now.getTime() - (opts.lookbackHours ?? 48) * 3_600_000).toISOString();
      const parts = await Promise.all([
        teamsOn ? chatItems(ctx, me, since) : [],
        teamsOn && opts.teams?.channels?.length ? channelItems(ctx, me, since) : [],
        mailOn ? mailItems(ctx, since) : [],
        calendarOn ? meetingItems(ctx) : [],
      ]);
      return parts.flat();
    },
  };
}
