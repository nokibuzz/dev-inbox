#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSyntheticGitlabServer } from './gitlabServer.js';

// Stdio entry for the SYNTHETIC GitLab MCP server. Seed and clock are fixed by env for reproducible runs.
const seed = Number(process.env.DEV_INBOX_SEED ?? 42);
const now = process.env.DEV_INBOX_NOW ? new Date(process.env.DEV_INBOX_NOW) : new Date();
await createSyntheticGitlabServer({ seed, now }).connect(new StdioServerTransport());
