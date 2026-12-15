/**
 * Feature flags: switch a whole feature off without code changes when it misbehaves.
 * Order: environment (DEV_INBOX_FEATURE_<NAME>=on|off), then "features" in config.json, then the default.
 * `dev-inbox feature <name> on|off` writes the config value.
 */
export const FEATURES = {
  oauth: { default: true, description: 'OAuth sign-in for MCP servers (Google Calendar; later Outlook, Teams)' },
  discover: { default: true, description: 'Find Claude Code sessions with `claude agents --json` (no hooks needed)' },
  ai: { default: false, description: 'Claude explains cards and suggests a cause for health problems (sends card summaries to the Anthropic API)' },
} as const;

export type Feature = keyof typeof FEATURES;
export type FeatureFlags = Partial<Record<Feature, boolean>>;

const envName = (f: Feature) => `DEV_INBOX_FEATURE_${f.toUpperCase()}`;

function parseFlag(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  if (/^(1|on|true|yes)$/i.test(v.trim())) return true;
  if (/^(0|off|false|no)$/i.test(v.trim())) return false;
  return undefined;
}

export function featureOn(name: Feature, flags?: FeatureFlags): boolean {
  return parseFlag(process.env[envName(name)]) ?? flags?.[name] ?? FEATURES[name].default;
}

/** Where the current value comes from, for `doctor` and `feature`. */
export function featureSource(name: Feature, flags?: FeatureFlags): 'env' | 'config' | 'default' {
  if (parseFlag(process.env[envName(name)]) !== undefined) return 'env';
  return flags?.[name] !== undefined ? 'config' : 'default';
}

export const isFeature = (name: string): name is Feature => Object.hasOwn(FEATURES, name);
export const featureEnv = envName;
