/**
 * Colors by meaning, not by name: a theme says what "needs you now" looks like.
 * Config: "theme": "ocean", or { "base": "ocean", "now": "#ff5555" }. NO_COLOR forces "mono".
 * Values are Ink colors: names (red, cyan) or hex (#rrggbb). Undefined means the terminal's default.
 */
export interface Theme {
  now?: string;
  today?: string;
  digest?: string;
  hidden?: string;
  focus?: string;
  accent?: string;
  ok?: string;
  warn?: string;
  error?: string;
}

export const THEMES: Record<string, Theme> = {
  default: { now: 'red', today: 'yellow', digest: 'gray', hidden: 'blue', focus: 'magenta', accent: 'cyan', ok: 'green', warn: 'yellow', error: 'red' },
  ocean: { now: '#ff6b6b', today: '#ffd166', digest: '#8d99ae', hidden: '#4cc9f0', focus: '#c77dff', accent: '#4cc9f0', ok: '#06d6a0', warn: '#ffd166', error: '#ef476f' },
  solarized: { now: '#dc322f', today: '#b58900', digest: '#839496', hidden: '#268bd2', focus: '#d33682', accent: '#2aa198', ok: '#859900', warn: '#cb4b16', error: '#dc322f' },
  dracula: { now: '#ff5555', today: '#f1fa8c', digest: '#6272a4', hidden: '#8be9fd', focus: '#ff79c6', accent: '#bd93f9', ok: '#50fa7b', warn: '#ffb86c', error: '#ff5555' },
  mono: {},
};

export type ThemeConfig = string | ({ base?: string } & Theme);

export function resolveTheme(config: ThemeConfig | undefined, env: NodeJS.ProcessEnv = process.env): { theme: Theme; error?: string } {
  if (env.NO_COLOR) return { theme: THEMES.mono! };
  if (!config) return { theme: THEMES.default! };
  const { base = 'default', ...overrides } = typeof config === 'string' ? { base: config } : config;
  const known = THEMES[base];
  const theme = { ...(known ?? THEMES.default), ...overrides };
  return known ? { theme } : { theme, error: `unknown theme "${base}" (known: ${Object.keys(THEMES).join(', ')})` };
}
