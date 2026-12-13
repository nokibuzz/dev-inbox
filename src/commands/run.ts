import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { captureLocation } from '../local/location.js';
import { maskSecrets } from '../mask.js';
import { openLocal } from './common.js';

/**
 * `dev-inbox run [--title "..."] -- <command> [args]`: runs a long command as usual and reports it
 * to the inbox: working while it runs, then done or failed with the exit code and duration.
 * No shell: the command and its arguments are passed as they are.
 */
export async function runCommand(args: string[]): Promise<number> {
  let title: string | undefined;
  let rest = args;
  if (rest[0] === '--title') {
    title = rest[1];
    rest = rest.slice(2);
  }
  if (rest[0] === '--') rest = rest.slice(1);
  const [cmd, ...cmdArgs] = rest;
  if (!cmd) {
    console.error('usage: dev-inbox run [--title "name"] -- <command> [args...]');
    return 2;
  }
  // Stored and shown (inbox, events, MCP): secrets in the command line are masked first.
  const command = maskSecrets([cmd, ...cmdArgs].join(' ')).slice(0, 80);
  const id = `run:${randomUUID()}`;
  const store = await openLocal();
  const base = { location: captureLocation(process.env), id, kind: 'job' as const, tool: 'run', title: title ?? maskSecrets(`${basename(cmd)} ${cmdArgs.join(' ')}`).trim().slice(0, 80), cwd: process.cwd(), command };

  const child = spawn(cmd, cmdArgs, { stdio: 'inherit', shell: false });
  store.upsertSession({ ...base, state: 'working', pid: child.pid }, new Date());

  // Ctrl+C reaches the child too (same process group). The wrapper stays alive to record how it ended.
  const ignore = () => {};
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  const onTerm = forward('SIGTERM');
  const onHup = forward('SIGHUP');
  process.on('SIGINT', ignore);
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onHup);
  const code = await new Promise<number>((resolve) => {
    child.on('error', (err) => {
      console.error(`dev-inbox run: ${err.message}`);
      resolve(127);
    });
    child.on('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
  });
  process.off('SIGINT', ignore);
  process.off('SIGTERM', onTerm);
  process.off('SIGHUP', onHup);
  const interrupted = code === 130;
  store.upsertSession({ ...base, state: code === 0 ? 'done' : 'failed', exitCode: code, detail: interrupted ? 'Interrupted (Ctrl+C)' : undefined }, new Date());
  store.close();
  return code;
}
