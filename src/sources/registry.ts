import { createArgocdAdapter } from './argocd.js';
import { createDeclarativeAdapter } from './declarative.js';
import { createGitlabAdapter } from './gitlab.js';
import { createJiraAdapter } from './jira.js';
import { createJiraRestAdapter } from './jiraRest.js';
import { createGitlabRestAdapter } from './gitlabRest.js';
import { createGraphAdapter } from './graph.js';
import { createIcsAdapter } from './ics.js';
import type { SourceAdapter, SourceConfig } from './types.js';

/**
 * Built-in adapter types. To add a source with code, write a factory and register it here.
 * To add one without code, use `type: "declarative"` in the config.
 */
const FACTORIES: Record<string, (config: SourceConfig) => SourceAdapter> = {
  gitlab: createGitlabAdapter,
  jira: createJiraAdapter,
  'jira-rest': createJiraRestAdapter,
  'gitlab-rest': createGitlabRestAdapter,
  graph: createGraphAdapter,
  ics: createIcsAdapter,
  argocd: createArgocdAdapter,
  declarative: createDeclarativeAdapter,
};

export function createAdapter(config: SourceConfig): SourceAdapter {
  const factory = FACTORIES[config.type];
  if (!factory) throw new Error(`unknown source type "${config.type}" (known: ${Object.keys(FACTORIES).join(', ')})`);
  return factory(config);
}
