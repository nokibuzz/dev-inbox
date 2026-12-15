import { spawn } from 'node:child_process';
import { z } from 'zod';
import type { Llm } from '../../src/ai/claude.js';

/**
 * The eval's model condition through the local Claude Code CLI (`claude -p`), so it runs on the
 * developer's own Claude login with no API key. Same model, system prompt, schema and effort as the
 * product's SDK path (src/ai/claude.ts); only the transport differs. No tools, no user settings or
 * hooks, no MCP servers, no saved session. `lastCost` holds the CLI's reported cost of the last call.
 */
export function claudeCodeLlm(opts: { bin?: string; timeoutMs?: number } = {}): Llm & { lastCost?: number } {
  const llm: Llm & { lastCost?: number } = {
    async parse({ model, system, user, schema, effort }) {
      const started = Date.now();
      const args = [
        '-p',
        user,
        '--model',
        model,
        '--effort',
        effort,
        '--system-prompt',
        system,
        '--json-schema',
        JSON.stringify({ ...z.toJSONSchema(schema), $schema: undefined }), // the CLI rejects the draft URL
        '--tools',
        '',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--output-format',
        'json',
      ];
      const out = await new Promise<string>((ok, fail) => {
        const p = spawn(opts.bin ?? 'claude', args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: process.env.TMPDIR ?? '/tmp' });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => p.kill('SIGTERM'), opts.timeoutMs ?? 180_000);
        p.stdout.on('data', (d) => (stdout += d));
        p.stderr.on('data', (d) => (stderr += d));
        p.on('error', fail);
        p.on('close', (code) => {
          clearTimeout(timer);
          code === 0 ? ok(stdout) : fail(new Error(`claude exited ${code}: ${stderr.slice(0, 200) || stdout.slice(0, 200)}`));
        });
      });
      const r = JSON.parse(out) as {
        is_error?: boolean;
        subtype?: string;
        structured_output?: unknown;
        total_cost_usd?: number;
        usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
      };
      llm.lastCost = r.total_cost_usd;
      const parsed = !r.is_error && r.subtype === 'success' ? schema.safeParse(r.structured_output) : undefined;
      const u = r.usage ?? {};
      return {
        value: parsed?.success ? parsed.data : undefined,
        usage: { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), output: u.output_tokens ?? 0 },
        ms: Date.now() - started,
      };
    },
  };
  return llm;
}
