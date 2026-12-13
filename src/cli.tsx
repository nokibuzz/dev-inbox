#!/usr/bin/env node
import { quietSqliteWarning } from './commands/common.js';

/**
 * Entry point. Commands load lazily: `hook` runs on every agent action and must not pay for React and Ink.
 */
const USAGE = `dev-inbox: who is waiting on me, what of mine broke, what is my day.

usage:
  dev-inbox [--config file] [--demo] [--once] [--interval s]  the inbox (TUI), or one JSON poll with --once
  dev-inbox wizard (or init)                                step-by-step setup: sources, tokens, agent hooks
  dev-inbox guide                                           the inbox with the guide open (also /guide inside)
  dev-inbox doctor [--offline] [--json]                     what works, what is off, what to fix
  dev-inbox demo                                            1-minute preview with fake agents and jobs
  dev-inbox login <source> | logout <source>                OAuth sign-in (e.g. Google Calendar), opens a browser
  dev-inbox feature [name] [on|off]                         list or switch feature flags (oauth)
  dev-inbox status [--json] [--config file]                 one line for tmux, starship or Claude Code
  dev-inbox run [--title name] -- <command> [args]          run a command and report it to the inbox
  dev-inbox wait <agent|job|card> [match] [--timeout 30m]   block until it happens; for scripts: wait agent api && say done
  dev-inbox events [--text] [--local] [--initial]           stream changes as JSON lines (or text)
  dev-inbox jump [match] [--dry-run]                        bring the waiting agent's terminal to the front
  dev-inbox poll [--config file]                            one headless poll that saves a snapshot (cron)
  dev-inbox mcp [--config file]                             MCP server: agents ask what needs you
  dev-inbox focus [minutes|off]                             start or stop a focus block
  dev-inbox hook <claude|codex> [json]                      called by agent hooks; prints nothing
  dev-inbox setup <claude|codex|mcp|statusline|tmux>        print the snippet to add (edits nothing)

Config: --config file, else ~/.dev-inbox/config.json (from init). Without one, or with --demo,
all sources are SYNTHETIC (demo data). Local agents and jobs are always real.
`;

quietSqliteWarning();
const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'tui';
const rest = command === 'tui' ? argv : argv.slice(1);
const clock = () => (process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : new Date());

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

switch (command) {
  case 'hook': {
    const { hookCommand } = await import('./commands/hook.js');
    await hookCommand(rest);
    process.exit(0);
  }
  // falls through (process.exit)
  case 'run': {
    const { runCommand } = await import('./commands/run.js');
    process.exit(await runCommand(rest));
  }
  // falls through (process.exit)
  case 'status': {
    const { statusCommand } = await import('./commands/status.js');
    await statusCommand(rest, option(rest, '--config'));
    break;
  }
  case 'setup': {
    const { setupText } = await import('./commands/setup.js');
    console.log(setupText(rest[0]));
    break;
  }
  case 'focus': {
    const { openLocal } = await import('./commands/common.js');
    const local = await openLocal();
    const now = clock();
    if (rest[0] === 'off') {
      local.setFocus(undefined);
      console.log('Focus stopped.');
    } else {
      const minutes = Number(rest[0] ?? 50);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        console.error('usage: dev-inbox focus [minutes|off]');
        process.exit(2);
      }
      const until = new Date(now.getTime() + minutes * 60_000);
      local.setFocus({ startedAt: now.toISOString(), until: until.toISOString() });
      console.log(`Focus until ${until.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.`);
    }
    local.close();
    break;
  }
  case 'poll': {
    const { loadConfig } = await import('./config.js');
    const { refreshSnapshot } = await import('./commands/poll.js');
    const snapshot = await refreshSnapshot(await loadConfig(option(rest, '--config')), clock());
    console.log(`${snapshot.counts.now} now · ${snapshot.counts.today} today · ${snapshot.counts.digest} digest${snapshot.errors.length ? ` · ${snapshot.errors.length} errors` : ''}`);
    break;
  }
  case 'mcp': {
    const { loadConfig } = await import('./config.js');
    const { mcpCommand } = await import('./commands/mcp.js');
    const { openLocal, openState } = await import('./commands/common.js');
    const config = await loadConfig(option(rest, '--config'));
    await mcpCommand(config, await openLocal(), await openState(config));
    break;
  }
  case 'wizard':
  case 'init': {
    const { initCommand } = await import('./commands/init.js');
    process.exit(await initCommand(rest));
  }
  // falls through (process.exit)
  case 'doctor': {
    const { doctorCommand } = await import('./commands/doctor.js');
    process.exit(await doctorCommand(rest, option(rest, '--config')));
  }
  // falls through (process.exit)
  case 'wait':
  case 'events': {
    const { loadConfig } = await import('./config.js');
    const { waitCommand, eventsCommand } = await import('./commands/watch.js');
    const config = await loadConfig(option(rest, '--config'), { demo: rest.includes('--demo') });
    process.exit(command === 'wait' ? await waitCommand(config, rest, clock) : await eventsCommand(config, rest, clock));
  }
  // falls through (process.exit)
  case 'jump': {
    const { jumpCommand } = await import('./commands/jump.js');
    process.exit(await jumpCommand(rest, clock()));
  }
  // falls through (process.exit)
  case 'login': {
    const { loginCommand } = await import('./commands/login.js');
    process.exit(await loginCommand(rest, option(rest, '--config')));
  }
  // falls through (process.exit)
  case 'logout': {
    const { logoutCommand } = await import('./commands/login.js');
    process.exit(logoutCommand(rest));
  }
  // falls through (process.exit)
  case 'feature':
  case 'features': {
    const { featureCommand } = await import('./commands/feature.js');
    process.exit(featureCommand(rest));
  }
  // falls through (process.exit)
  case 'demo': {
    const { demoCommand } = await import('./commands/demo.js');
    await demoCommand();
    break;
  }
  case 'guide': {
    const { loadConfig } = await import('./config.js');
    const { tuiCommand } = await import('./commands/tui.js');
    await tuiCommand(await loadConfig(option(rest, '--config'), { demo: rest.includes('--demo') }), { once: false, now: clock, guide: 'always' });
    break;
  }
  case 'help':
  case '--help':
  case '-h':
    console.log(USAGE);
    break;
  case 'tui': {
    const { loadConfig } = await import('./config.js');
    const { tuiCommand } = await import('./commands/tui.js');
    const config = await loadConfig(option(rest, '--config') ?? option(rest, '-c'), { demo: rest.includes('--demo') });
    const interval = option(rest, '--interval');
    if (interval) {
      const { parseDuration } = await import('./commands/watch.js');
      const { safePollSeconds, MIN_POLL_SECONDS } = await import('./config.js');
      const ms = parseDuration(interval);
      if (ms === undefined) {
        console.error(`--interval: "${interval}" is not a duration. Use 30, 30s, 2m.`);
        process.exit(2);
      }
      config.pollSeconds = safePollSeconds(ms / 1000);
      if (ms / 1000 < MIN_POLL_SECONDS) console.error(`--interval: using the minimum, ${MIN_POLL_SECONDS}s.`);
    }
    await tuiCommand(config, { once: rest.includes('--once'), now: clock, guide: rest.includes('--no-guide') ? 'never' : 'auto' });
    break;
  }
  default:
    console.error(`unknown command "${command}"\n\n${USAGE}`);
    process.exit(2);
}
