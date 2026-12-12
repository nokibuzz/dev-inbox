import { localPath, statePath, type AppConfig } from '../config.js';
import type { SqliteStore } from '../store/sqlite.js';

/** node:sqlite is flagged experimental in Node 22. Its one-time warning would land in a TUI or a hook. */
export function quietSqliteWarning(): void {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning instanceof Error ? warning.message : warning).includes('SQLite')) return;
    (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

export async function openLocal(): Promise<SqliteStore> {
  const { SqliteStore } = await import('../store/sqlite.js');
  return new SqliteStore(localPath());
}

export async function openState(config: AppConfig): Promise<SqliteStore> {
  const { SqliteStore } = await import('../store/sqlite.js');
  return new SqliteStore(statePath(config));
}

/** Never negative: a clock pinned for a demo must not show events "in the future". */
export const minutesAgo = (iso: string, now: Date) => Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
