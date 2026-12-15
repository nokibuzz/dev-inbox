/**
 * Where a session runs: the terminal app and, when the terminal tells us, the exact pane or tab.
 * Captured from the environment of the hook or `run` process (agents inherit it from their terminal).
 * `jumpPlan` turns it into commands that bring that pane to the front. Commands are argv arrays, no shell.
 */
export interface TerminalLocation {
  /** TERM_PROGRAM, e.g. iTerm.app, Apple_Terminal, WezTerm, ghostty, vscode. */
  app?: string;
  tmuxPane?: string;
  tmuxSocket?: string;
  itermSession?: string;
  weztermPane?: string;
  kittyWindow?: string;
  kittySocket?: string;
}

export function captureLocation(env: NodeJS.ProcessEnv): TerminalLocation | undefined {
  const loc: TerminalLocation = {
    app: env.TERM_PROGRAM || undefined,
    tmuxPane: env.TMUX_PANE || undefined,
    tmuxSocket: env.TMUX ? env.TMUX.split(',')[0] : undefined,
    // ITERM_SESSION_ID is "w0t1p0:<uuid>"; AppleScript knows the session by the uuid.
    itermSession: env.ITERM_SESSION_ID?.split(':')[1] || undefined,
    weztermPane: env.WEZTERM_PANE || undefined,
    kittyWindow: env.KITTY_WINDOW_ID || undefined,
    kittySocket: env.KITTY_LISTEN_ON || undefined,
  };
  const clean = Object.fromEntries(Object.entries(loc).filter(([, v]) => v !== undefined)) as TerminalLocation;
  return Object.keys(clean).length ? clean : undefined;
}

/** macOS app names for TERM_PROGRAM values, for `open -a`. */
const MAC_APP: Record<string, string> = {
  'iTerm.app': 'iTerm',
  Apple_Terminal: 'Terminal',
  WezTerm: 'WezTerm',
  ghostty: 'Ghostty',
  WarpTerminal: 'Warp',
  Hyper: 'Hyper',
  kitty: 'kitty',
  vscode: 'Visual Studio Code',
};

const ITERM_SCRIPT = `on run argv
  set target to item 1 of argv
  tell application "iTerm2"
    activate
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if unique id of s is target then
            select w
            tell t to select
            tell s to select
            return
          end if
        end repeat
      end repeat
    end repeat
  end tell
end run`;

export interface JumpPlan {
  /** Run in order; the jump counts as done when the last command succeeds. */
  commands: string[][];
  /** What the user sees: "tmux pane %3 in iTerm". */
  label: string;
}

export function jumpPlan(loc: TerminalLocation | undefined, cwd: string | undefined, platform: NodeJS.Platform = process.platform): JumpPlan | undefined {
  if (!loc) return undefined;
  const commands: string[][] = [];
  const mac = platform === 'darwin';
  const app = loc.app ? MAC_APP[loc.app] : undefined;
  const label: string[] = [];

  if (loc.itermSession && mac) {
    commands.push(['osascript', '-e', ITERM_SCRIPT, loc.itermSession]);
    label.push('iTerm session');
  } else if (loc.weztermPane) {
    if (mac && app) commands.push(['open', '-a', app]);
    commands.push(['wezterm', 'cli', 'activate-pane', '--pane-id', loc.weztermPane]);
    label.push(`WezTerm pane ${loc.weztermPane}`);
  } else if (loc.kittyWindow) {
    if (mac) commands.push(['open', '-a', 'kitty']);
    commands.push(['kitty', '@', ...(loc.kittySocket ? ['--to', loc.kittySocket] : []), 'focus-window', '--match', `id:${loc.kittyWindow}`]);
    label.push(`kitty window ${loc.kittyWindow}`);
  } else if (loc.app === 'vscode' && cwd) {
    commands.push(['code', cwd]);
    label.push('VS Code window');
  } else if (mac && app) {
    commands.push(['open', '-a', app]);
    label.push(app);
  }

  if (loc.tmuxPane) {
    const tmux = (...args: string[]) => ['tmux', ...(loc.tmuxSocket ? ['-S', loc.tmuxSocket] : []), ...args];
    commands.push(tmux('switch-client', '-t', loc.tmuxPane), tmux('select-window', '-t', loc.tmuxPane), tmux('select-pane', '-t', loc.tmuxPane));
    label.unshift(`tmux pane ${loc.tmuxPane}`);
  }
  if (!commands.length) return undefined;
  return { commands, label: label.join(' in ') };
}
