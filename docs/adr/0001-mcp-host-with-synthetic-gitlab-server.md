# ADR 0001: MCP host from day one, against a synthetic GitLab MCP server

Date: 2026-12-09 · Status: accepted

## Context

Dev Inbox must be an MCP *host*: it uses the official servers, not its own REST connectors. For now
there is no real data source we may use. Company GitLab and Jira instances need a policy check first.

What the official servers offer (checked 2026-12-09):

- **GitLab MCP server** (`/api/v4/mcp`, GA since GitLab 19.5, Free tier): HTTP transport, or stdio via
  `mcp-remote`. Auth is OAuth 2.0 with dynamic client registration, or a fine-grained PAT. It has no
  notification feed. The closest tools are `list_todos`, `list_merge_requests` (`scope: review_requested |
  assigned_to_me | created_by_me`) and `list_pipelines`.
- **Atlassian Rovo MCP server** (`https://mcp.atlassian.com/v2/mcp`): OAuth 2.1, or an API token if an
  admin enables it. It has no notification feed either. Jira comes from `searchJiraIssuesUsingJql`;
  per-item history comes from `listJiraIssueComments` and `listJiraIssueChangelogs`.

Neither server pushes events, so ingest is **polling**. Polling is also the simplest model for a local CLI.

## Decision

- Dev Inbox talks MCP from milestone 1. The default source is a **synthetic MCP server** in this repo.
  It uses the official GitLab tool names, so switching to the real server is a config change
  (`transport: http`, `url`, auth header).
- Synthetic data is seeded and has a fixed clock (`DEV_INBOX_SEED`, `DEV_INBOX_NOW`). Every run is
  reproducible, and evals can reset state between runs. The UI labels it `SYNTHETIC DATA`.
- Each poll is one round of parallel tool calls, decided in code (Tier 0). Tool calls, bytes and
  latency are recorded per poll from the start.

## Consequences

- Argument and result shapes in the synthetic server are a guess based on the GitLab REST API. The
  first contact with the real server must verify the mapping in `src/sources/gitlab.ts`. Until then,
  numbers measured on synthetic data say nothing about real GitLab.
- The eval in milestone 5 still needs real, privately labeled notifications. Synthetic data is only
  for demos, tests and pipeline-cost measurements.
