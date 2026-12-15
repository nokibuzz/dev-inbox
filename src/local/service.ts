import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Keeps `dev-inbox daemon` running in the background: a launchd agent on macOS, a systemd user unit on
 * Linux. The files only start the daemon; the wizard writes them after an explicit yes.
 */
export const LAUNCHD_LABEL = 'dev.inbox.daemon';

export const launchdPath = (home = homedir()) => join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
export const systemdPath = (home = homedir()) => join(home, '.config', 'systemd', 'user', 'dev-inbox.service');

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function launchdPlist(argv: string[], opts: { logPath: string; env?: Record<string, string> }): string {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin', ...opts.env };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[...argv, 'daemon', '--quiet'].map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
  .join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardErrorPath</key><string>${xml(opts.logPath)}</string>
  <key>StandardOutPath</key><string>${xml(opts.logPath)}</string>
</dict>
</plist>
`;
}

const shellQuote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`);

export function systemdUnit(argv: string[], opts: { env?: Record<string, string> } = {}): string {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', ...opts.env };
  return `[Unit]
Description=Dev Inbox daemon (alerts and polling without the window)

[Service]
ExecStart=${[...argv, 'daemon', '--quiet'].map(shellQuote).join(' ')}
${Object.entries(env)
  .map(([k, v]) => `Environment=${shellQuote(`${k}=${v}`)}`)
  .join('\n')}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

/** The commands that load the service after the file is written. */
export function startCommands(platform = process.platform, uid = process.getuid?.() ?? 501, home = homedir()): string[][] {
  if (platform === 'darwin') return [['launchctl', 'bootout', `gui/${uid}/${LAUNCHD_LABEL}`], ['launchctl', 'bootstrap', `gui/${uid}`, launchdPath(home)]];
  if (platform === 'linux') return [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'dev-inbox.service']];
  return [];
}
