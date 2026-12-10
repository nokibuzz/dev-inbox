import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ServerConfig } from './mcp/connect.js';

export interface AppConfig {
  pollSeconds: number;
  /** True while any source is the synthetic server; the UI labels the data. */
  synthetic: boolean;
  sources: { gitlab?: ServerConfig };
}

/** Default: the SYNTHETIC GitLab MCP server over stdio, with a fixed seed. */
export function defaultConfig(): AppConfig {
  // Works from src/ (tsx: .ts + tsx loader in execArgv) and from dist/ (.js).
  const serverPath = fileURLToPath(new URL(`./synthetic/server${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url));
  return {
    pollSeconds: 60,
    synthetic: true,
    sources: {
      gitlab: {
        transport: 'stdio',
        command: process.execPath,
        args: [...process.execArgv, serverPath],
        env: { DEV_INBOX_SEED: process.env.DEV_INBOX_SEED ?? '42', ...(process.env.DEV_INBOX_NOW ? { DEV_INBOX_NOW: process.env.DEV_INBOX_NOW } : {}) },
      },
    },
  };
}

/**
 * Optional JSON config file. Example for the real GitLab MCP server (not yet tried, see ADR 0001):
 * { "synthetic": false, "sources": { "gitlab": { "transport": "http", "url": "https://gitlab.com/api/v4/mcp",
 *   "headers": { "Authorization": "Bearer <fine-grained PAT>" } } } }
 * Secrets: prefer `${ENV_VAR}` placeholders; they are expanded from the environment.
 */
export async function loadConfig(path?: string): Promise<AppConfig> {
  const base = defaultConfig();
  if (!path) return base;
  const raw = (await readFile(path, 'utf8')).replace(/\$\{(\w+)\}/g, (_, name: string) => process.env[name] ?? '');
  const file = JSON.parse(raw) as Partial<AppConfig>;
  return { ...base, ...file, sources: { ...base.sources, ...file.sources } };
}
