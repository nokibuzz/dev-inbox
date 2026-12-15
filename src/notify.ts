import { spawn } from 'node:child_process';

/**
 * Desktop notification, best effort. Text goes in as argv, never into a script string,
 * so a ticket title cannot inject AppleScript or shell.
 */
export function desktopNotify(title: string, body: string): void {
  const run = (cmd: string, args: string[]) => {
    try {
      spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch {
      // No notifier on this machine: stay quiet.
    }
  };
  if (process.platform === 'darwin') {
    run('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body]);
  } else if (process.platform === 'linux') {
    run('notify-send', ['--app-name=dev-inbox', title, body]);
  }
}
