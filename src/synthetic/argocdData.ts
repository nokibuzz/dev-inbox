import { fakeSha } from './gitlabData.js';

/**
 * SYNTHETIC Argo CD Applications, shaped like the Argo CD API (`metadata`, `spec`, `status`).
 * GitOps style: the sync revision is a commit in a config repo; the app commit shows up as the image tag.
 * Image tags use the same fake SHAs as the synthetic GitLab merges, so follow-through can be shown.
 */
export interface ArgoApp {
  metadata: { name: string; namespace: string };
  spec: { project: string; source: { repoURL: string; path: string; targetRevision: string }; destination: { namespace: string } };
  status: {
    sync: { status: 'Synced' | 'OutOfSync' | 'Unknown'; revision: string };
    health: { status: 'Healthy' | 'Progressing' | 'Degraded' | 'Missing' | 'Suspended' | 'Unknown'; message?: string };
    operationState?: { phase: 'Succeeded' | 'Failed' | 'Error' | 'Running'; finishedAt?: string; message?: string };
    summary: { images: string[] };
    reconciledAt: string;
  };
}

const short = (sha: string) => sha.slice(0, 8);

export function generateArgocd(now: Date): ArgoApp[] {
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const app = (
    name: string,
    image: string,
    health: ArgoApp['status']['health']['status'],
    sync: ArgoApp['status']['sync']['status'],
    syncedMinutesAgo: number,
    phase: 'Succeeded' | 'Failed' = 'Succeeded',
  ): ArgoApp => ({
    metadata: { name, namespace: 'argocd' },
    spec: {
      project: 'default',
      source: { repoURL: 'https://gitlab.example.com/acme/gitops.git', path: `apps/${name}`, targetRevision: 'main' },
      destination: { namespace: name.replace(/-prod$/, '') },
    },
    status: {
      sync: { status: sync, revision: fakeSha(`gitops-${name}`) },
      health: { status: health, ...(health === 'Degraded' ? { message: 'Deployment has 2/3 unavailable replicas' } : {}) },
      operationState: { phase, finishedAt: ago(syncedMinutesAgo) },
      summary: { images: [image] },
      reconciledAt: ago(1),
    },
  });
  return [
    // My PAY-99 merge is running and unhealthy.
    app('payments-api-prod', `registry.example.com/acme/payments-api:${short(fakeSha('merge-acme/payments-api-18'))}`, 'Degraded', 'Synced', 30),
    // My WEB-200 squash merge is running and healthy.
    app('web-app-prod', `registry.example.com/acme/web-app:${short(fakeSha('merge-acme/web-app-19'))}`, 'Healthy', 'Synced', 2.5 * 60),
    // My AUTH-30 merge passed CI an hour ago, but this app still runs an older image.
    app('auth-service-prod', `registry.example.com/platform/auth-service:${short(fakeSha('old-auth'))}`, 'Healthy', 'Synced', 5 * 60),
    // My PAY-112 merge: Synced and Healthy 6 minutes ago. Grafana and Sentry (synthetic) show the problem.
    app('payments-worker-prod', `registry.example.com/acme/payments-worker:${short(fakeSha('merge-acme/payments-api-24'))}`, 'Healthy', 'Synced', 6),
    // Not mine: someone else's app drifted.
    app('infra-workers-prod', `registry.example.com/acme/infra-workers:${short(fakeSha('workers'))}`, 'Healthy', 'OutOfSync', 20 * 60),
  ];
}
