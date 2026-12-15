import { shaKey, type InboxItem } from './item.js';

/**
 * Tier-0 deploy follow-through: joins my merged changes (from GitLab) with deployed apps (from Argo CD)
 * by commit SHA. GitOps setups rarely deploy the app commit itself, so a match is either the sync
 * revision or an image tag that starts with the commit SHA.
 */
export function linkDeploys(items: InboxItem[]): InboxItem[] {
  const apps = items.filter((i) => i.kind === 'app' && i.app);
  if (apps.length === 0) return items;
  const linked = new Set<string>();
  const out = items.map((i) => {
    if (i.kind !== 'deploy' || !i.deploy) return i;
    const key = shaKey(i.deploy.sha);
    const match = apps.find((a) => a.app!.shas.some((s) => shaKey(s) === key));
    if (!match) return i;
    linked.add(match.id);
    return { ...i, deploy: { ...i.deploy, app: match.app } };
  });
  // Apps are context for my deploys. A healthy, synced app that runs none of my changes is not news.
  return out.filter((i) => i.kind !== 'app' || linked.has(i.id) || i.app?.health !== 'Healthy' || i.app.sync !== 'Synced');
}
