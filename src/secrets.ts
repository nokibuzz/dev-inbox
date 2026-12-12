import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { devInboxHome } from './config.js';

/**
 * Tokens live in ~/.dev-inbox/secrets.env (mode 0600), never in config.json.
 * The config refers to them as ${NAME}. A variable already set in the environment wins.
 */
export const secretsPath = () => join(devInboxHome(), 'secrets.env');

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith('#')) continue;
    let value = m[2]!;
    if (/^'.*'$|^".*"$/.test(value)) value = value.slice(1, -1);
    out[m[1]!] = value;
  }
  return out;
}

export function readSecrets(path = secretsPath()): Record<string, string> {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
}

/** Copies secrets into process.env, without overwriting variables that are already set. */
export function loadSecrets(path = secretsPath()): void {
  for (const [k, v] of Object.entries(readSecrets(path))) if (process.env[k] === undefined) process.env[k] = v;
}

export function writeSecrets(values: Record<string, string>, path = secretsPath()): void {
  const merged = { ...readSecrets(path), ...values };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = ['# Dev Inbox secrets. Keep this file private (mode 0600). Do not commit it.', ...Object.entries(merged).map(([k, v]) => `${k}='${v.replace(/'/g, '')}'`), ''].join('\n');
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
}
