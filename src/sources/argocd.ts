import type { AppStatus, InboxItem } from '../core/item.js';
import { shaKey } from '../core/item.js';
import type { ArgoApp } from '../synthetic/argocdData.js';
import type { PollContext, SourceAdapter, SourceConfig } from './types.js';

/**
 * Argo CD through the argoproj-labs MCP server. One call per poll: `list_applications`.
 * Each app becomes an `app` item with the SHAs it runs, so `linkDeploys` can match my merges to it.
 * Run the server with MCP_READ_ONLY=true: Dev Inbox never syncs or changes an app.
 */
export interface ArgocdOptions {
  /** Base URL for links to apps in the Argo CD UI. */
  uiUrl?: string;
  /** Only apps whose name contains this, e.g. `-prod`. */
  search?: string;
  /** Your name for this instance when you have more than one ("Test cluster", "Prod"). */
  label?: string;
}

const SHA_LIKE = /^[0-9a-f]{7,40}$/i;

/** SHAs an app runs: the sync revision, plus image tags that look like commit SHAs (GitOps setups). */
export function appShas(app: ArgoApp): string[] {
  const tags = (app.status.summary?.images ?? []).map((img) => img.split('@')[0]!.split(':').pop() ?? '').filter((t) => SHA_LIKE.test(t));
  return [...new Set([app.status.sync?.revision, ...tags].filter((s): s is string => !!s && SHA_LIKE.test(s)))];
}

export function createArgocdAdapter(config: SourceConfig): SourceAdapter {
  const opts = (config.options ?? {}) as ArgocdOptions;
  return {
    id: config.id,
    type: 'argocd',
    async poll(ctx: PollContext): Promise<InboxItem[]> {
      const result = await ctx.call<{ items?: ArgoApp[] } | ArgoApp[]>('list_applications', opts.search ? { search: opts.search } : {});
      if (!result) return [];
      const apps = Array.isArray(result) ? result : (result.items ?? []);
      return apps.map((a) => fromApp(config.id, a, opts.uiUrl, opts.label));
    },
  };
}

export function fromApp(source: string, a: ArgoApp, uiUrl?: string, label?: string): InboxItem {
  const shas = appShas(a);
  const status: AppStatus = {
    name: a.metadata.name,
    health: a.status.health?.status ?? 'Unknown',
    sync: a.status.sync?.status ?? 'Unknown',
    phase: a.status.operationState?.phase,
    syncedAt: a.status.operationState?.finishedAt,
    shas,
    url: uiUrl ? `${uiUrl.replace(/\/$/, '')}/applications/${a.metadata.namespace}/${a.metadata.name}` : undefined,
    ...(label ? { instance: label } : {}),
  };
  return {
    id: `${source}:app:${a.metadata.name}`,
    source,
    kind: 'app',
    title: `${a.metadata.name}: ${status.health}, ${status.sync}`,
    url: status.url,
    project: a.spec.project,
    // An app that never synced has no time: "seen now" keeps sorting and ages sane.
    createdAt: status.syncedAt ?? a.status?.reconciledAt ?? new Date().toISOString(),
    status: status.health,
    ref: a.metadata.name,
    keys: [`app:${a.metadata.name}`, ...shas.map(shaKey)],
    app: status,
  };
}
