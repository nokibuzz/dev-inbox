import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { configPath, devInboxHome } from '../config.js';
import { FEATURES, featureEnv, featureOn, featureSource, isFeature, type FeatureFlags } from '../features.js';

/** `dev-inbox feature` lists flags; `dev-inbox feature <name> on|off` saves one in config.json. */
export function featureCommand(args: string[], path = configPath()): number {
  const config = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { features?: FeatureFlags }) : {};
  const [name, value] = args;
  if (!name) {
    for (const f of Object.keys(FEATURES).filter(isFeature)) {
      console.log(`${featureOn(f, config.features) ? 'on ' : 'off'}  ${f.padEnd(8)} ${FEATURES[f].description}  (${featureSource(f, config.features)})`);
    }
    return 0;
  }
  if (!isFeature(name) || !['on', 'off'].includes(value ?? '')) {
    console.error(`usage: dev-inbox feature [${Object.keys(FEATURES).join('|')}] [on|off]`);
    return 2;
  }
  config.features = { ...config.features, [name]: value === 'on' };
  mkdirSync(devInboxHome(), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`${name} ${value} (saved in ${path}).`);
  if (featureSource(name, config.features) === 'env') console.log(`Note: ${featureEnv(name)} is set and wins over the config.`);
  return 0;
}
