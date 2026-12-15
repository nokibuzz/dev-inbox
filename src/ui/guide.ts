/**
 * The first-run guide: what Dev Inbox watches, how it sorts, and the main features, in short steps.
 * Shown once on the first start; `/guide` (or the palette, or `dev-inbox guide`) shows it again. `s` skips.
 */
export interface GuideStep {
  title: string;
  lines: string[];
}

export function guideSteps(synthetic: boolean): GuideStep[] {
  return [
    {
      title: 'Welcome to Dev Inbox',
      lines: [
        'One inbox for three questions:',
        '  1. Who is waiting on me?  Colleagues, and your coding agents.',
        '  2. Did something of mine break?  CI, your merge after main, your deploy, your long commands.',
        '  3. What is my day?  Meetings, with what to read before each one.',
        '',
        synthetic
          ? 'Right now the GitLab, Jira, Argo CD and calendar data is SYNTHETIC (demo). /wizard connects yours.'
          : 'Your sources are connected. `dev-inbox doctor` shows what works and what is off.',
      ],
    },
    {
      title: 'What it watches',
      lines: [
        'GitLab        reviews and approvals for you, your MRs, your pipelines, your merges',
        'Jira          tickets assigned to you, tickets waiting for your approval',
        'Argo CD       the app that runs your merged commit: synced? healthy?',
        'Calendar      today\'s meetings, linked to the MRs and tickets they mention',
        'Claude Code   sessions that work, wait for your permission, or finished',
        'Codex         turns that finished',
        'Your commands `dev-inbox run -- npm test` reports when it fails',
        'After deploys  Grafana and Sentry: errors and latency compared with before (optional)',
        '',
        'Everything is read-only. Dev Inbox never writes to your tools.',
      ],
    },
    {
      title: 'Three groups, one reason each',
      lines: [
        'NEEDS YOU NOW   someone is blocked on you, or something of yours broke',
        'TODAY           do it today: conflicts, ready to merge, a meeting at 14:00',
        'DIGEST          good to know: deployed and healthy, mentions (d shows it)',
        '',
        'Every card says why in one sentence: "Marko P has been waiting 26h for your review".',
        'Related notifications become one card: the MR, its pipeline and the Jira ticket (+2).',
      ],
    },
    {
      title: 'Clear your inbox',
      lines: [
        'j / k        move            Enter   open the link',
        'x            done, until it changes (then it comes back marked ↺)',
        's / S        snooze 2 hours / until tomorrow 09:00',
        'e            snooze until something happens: status changes, it gets urgent, after a meeting',
        'h            what is hidden and why (u restores). Nothing disappears silently.',
        'v            review queue: smallest first, with a time estimate · n copies a nudge for your MR',
      ],
    },
    {
      title: 'Your agents and commands',
      lines: [
        'The lines at the top show your Claude Code and Codex sessions: ● working, ◐ waiting, ✓ done, ✗ failed.',
        'Claude Code sessions show up by themselves. Hooks (/wizard) make it instant and add Codex.',
        'A session that needs your permission is NEEDS YOU NOW, with a desktop notification.',
        'A finished agent shows what it changed: branch, files, +/− lines.',
        'a            all agents and jobs, also the working ones',
        'g            jump to that agent\'s terminal (tmux, iTerm2, WezTerm, kitty, VS Code)',
        '',
        'dev-inbox run -- npm test     runs as usual; a failure becomes a card',
      ],
    },
    {
      title: 'Focus and meetings',
      lines: [
        'f            focus: only NEEDS YOU NOW gets through, until 5 minutes before your next meeting',
        '             afterwards, "arrived while you focused" lists what came in',
        '',
        'The meeting strip shows today\'s meetings. "prep:" links the MRs and tickets they mention.',
      ],
    },
    {
      title: 'Commands, scripts and your own setup',
      lines: [
        ':            command palette: every action and your own commands',
        '/            filter by text. /guide and /wizard run those commands.',
        '?            all keys',
        '',
        'dev-inbox status          one line for tmux or the Claude Code status line',
        'dev-inbox wait agent api  blocks until the agent stops working (for scripts)',
        'dev-inbox events          every change as JSON lines',
        'dev-inbox standup         yesterday, today, blockers (timeline and brief too)',
        'dev-inbox daemon          desktop alerts while the inbox is closed',
        'Themes, keys and commands: ~/.dev-inbox/config.json ("theme", "keys", "actions").',
      ],
    },
    {
      title: 'Set it up',
      lines: [
        '/wizard              connect GitLab, GitHub, Jira, Argo CD and Google Calendar, add tokens, install agent hooks',
        'dev-inbox doctor     ✓ works · ✗ fix this · – off',
        '/guide               this guide again',
        '',
        'Enter closes the guide. Have a quiet inbox.',
      ],
    },
  ];
}

/** Commands typed after "/" in the filter line. */
export const SLASH_COMMANDS = {
  guide: 'show the guide',
  wizard: 'set up sources, tokens and agent hooks',
  help: 'all keys',
} as const;
export type SlashCommand = keyof typeof SLASH_COMMANDS;
export const isSlashCommand = (text: string): text is SlashCommand => Object.hasOwn(SLASH_COMMANDS, text.trim().toLowerCase());
