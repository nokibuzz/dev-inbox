/**
 * Tiny path and template helpers for the declarative adapter.
 * Paths: `a.b.c`, `items`, `attendees[].displayName` (maps over an array). `''` is the root.
 * Templates: `"{a.b}"` returns the raw value (arrays stay arrays); `"x {a} y"` interpolates strings.
 */
export function getPath(value: unknown, path: string): unknown {
  if (path === '' || path === '.') return value;
  const parts = path.split('.');
  let cur: unknown = value;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.endsWith('[]')) {
      const arr = part === '[]' ? cur : getPath(cur, part.slice(0, -2));
      if (!Array.isArray(arr)) return undefined;
      const rest = parts.slice(i + 1).join('.');
      return arr.map((x) => (rest ? getPath(x, rest) : x)).filter((x) => x !== undefined && x !== null);
    }
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

const WHOLE = /^\{([^{}]+)\}$/;

export function renderTemplate(template: string, scope: unknown): unknown {
  const whole = WHOLE.exec(template);
  if (whole) return getPath(scope, whole[1]!.trim());
  return template.replace(/\{([^{}]+)\}/g, (_match, p: string) => {
    const v = getPath(scope, p.trim());
    if (v === undefined || v === null) return '';
    return Array.isArray(v) ? v.join(', ') : String(v);
  });
}

export function renderDeep(spec: unknown, scope: unknown): unknown {
  if (typeof spec === 'string') return renderTemplate(spec, scope);
  if (Array.isArray(spec)) return spec.map((s) => renderDeep(s, scope));
  if (spec && typeof spec === 'object') {
    return Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, renderDeep(v, scope)]));
  }
  return spec;
}
