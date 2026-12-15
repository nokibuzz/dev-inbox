import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { configPath } from '../config.js';

interface RawSource {
  id: string;
  enabled?: boolean;
}

/**
 * `dev-inbox source` lists configured sources; `dev-inbox source <id> off|on` turns one off or on in config.json.
 * Use it for a source you cannot get access to (no token): doctor then shows it as off, not as broken.
 */
export function sourceCommand(args: string[], path = configPath()): number {
  if (!existsSync(path)) {
    console.error(`No config at ${path}. Run: dev-inbox wizard`);
    return 1;
  }
  const config = JSON.parse(readFileSync(path, 'utf8')) as { sources?: RawSource[] };
  const sources = config.sources ?? [];
  const [id, value] = args;
  if (!id) {
    if (!sources.length) console.log('No sources configured (the inbox shows synthetic data). Add one: dev-inbox wizard');
    for (const s of sources) console.log(`${s.enabled === false ? 'off' : 'on '}  ${s.id}`);
    return 0;
  }
  if (!['on', 'off'].includes(value ?? '')) {
    console.error('usage: dev-inbox source [id] [on|off]');
    return 2;
  }
  const source = sources.find((s) => s.id === id);
  if (!source) {
    console.error(`No source "${id}" in ${path}. Configured: ${sources.map((s) => s.id).join(', ') || 'none'}`);
    return 1;
  }
  if (value === 'on') delete source.enabled;
  else source.enabled = false;
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`${id} ${value} (saved in ${path}).`);
  return 0;
}
