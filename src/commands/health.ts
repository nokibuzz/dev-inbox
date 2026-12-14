import { healthOf, type AppConfig } from '../config.js';
import { judge } from '../health/probes.js';
import { HealthMonitor, loadChecks, type HealthCheck } from '../health/monitor.js';
import { openState } from './common.js';

const ICON: Record<HealthCheck['state'], string> = { watching: '◐', ok: '✓', problem: '▲', unknown: '?' };
const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function formatChecks(checks: HealthCheck[], now: Date): string {
  if (!checks.length) return 'No post-deploy checks yet. They start when a deploy of your change is seen (the inbox, the daemon or `poll` must run).';
  return [...checks]
    .sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt))
    .map((c) => {
      const mins = Math.round(((c.finishedAt ? Date.parse(c.finishedAt) : now.getTime()) - Date.parse(c.deployedAt)) / 60_000);
      const head = `${ICON[c.state]} ${c.target} · ${c.title} · ${c.state === 'watching' ? `watching, ${mins} min in` : `${c.state} after ${mins} min`} (deployed ${clock(c.deployedAt)})`;
      return [head, `  ${c.summary}`, ...(c.recommendation ? [`  → ${c.recommendation}`] : []), ...(c.ai ? [`  AI hypothesis (${c.ai.model}, check it): ${c.ai.hypothesis} First check: ${c.ai.firstCheck}`] : []), ...(c.errors.length ? [`  not read: ${c.errors.join('; ')}`] : [])].join('\n');
    })
    .join('\n\n');
}

/**
 * `dev-inbox health`: recent checks and their verdicts. `dev-inbox health test [service]`: run every probe
 * now (the last 15 minutes against the hour before) to see that the config works, without a deploy.
 */
export async function healthCommand(config: AppConfig, args: string[], now: Date): Promise<number> {
  const cfg = healthOf(config);
  const json = args.includes('--json');
  if (args[0] === 'test') {
    if (!cfg) {
      console.error('No health checks configured. Run `dev-inbox wizard` (step "Health checks") or add "health" to config.json.');
      return 2;
    }
    const name = args.find((a, i) => i > 0 && !a.startsWith('--'));
    const services = cfg.services.filter((s) => !name || s.name === name);
    if (!services.length) {
      console.error(`No service "${name}". Configured: ${cfg.services.map((s) => s.name).join(', ')}`);
      return 2;
    }
    const monitor = new HealthMonitor(cfg, { get: () => undefined, put: () => {} });
    let failed = false;
    try {
      for (const s of services) {
        const errors: string[] = [];
        const split = new Date(now.getTime() - 15 * 60_000);
        const before = await monitor.measure(s, new Date(split.getTime() - 60 * 60_000), split, errors, false);
        const after = await monitor.measure(s, split, now, errors, true);
        const v = judge(before, after, s.thresholds, { units: s.prometheus?.units, missing: errors.map((e) => e.split(':')[0]!) });
        failed ||= errors.length > 0;
        if (json) console.log(JSON.stringify({ service: s.name, verdict: v, errors, before, after }, null, 2));
        else
          console.log(
            [`${s.name}: ${v.verdict === 'unknown' ? 'check needed' : v.verdict} (last 15 min against the hour before)`, ...v.findings.map((f) => `  ${f.severity === 'problem' ? '▲' : '·'} ${f.text}`), ...errors.map((e) => `  ✗ ${e}`)].join('\n'),
          );
      }
    } finally {
      await monitor.close();
    }
    return failed ? 1 : 0;
  }
  const state = await openState(config);
  const checks = loadChecks(state);
  state.close();
  console.log(json ? JSON.stringify(checks, null, 2) : `${config.synthetic ? '[SYNTHETIC] ' : ''}${formatChecks(checks, now)}`);
  if (!cfg && !json) console.error('\nHealth checks are off. Set them up with `dev-inbox wizard`.');
  return 0;
}
