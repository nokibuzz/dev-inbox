import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export type ServerConfig =
  | { transport: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { transport: 'http'; url: string; headers?: Record<string, string> }
  | { transport: 'custom'; create: () => Transport };

export interface McpConnection {
  client: Client;
  /** Calls a tool and returns its text content parsed as JSON, plus the raw size for stats. */
  callJson<T>(name: string, args?: Record<string, unknown>): Promise<{ value: T; bytes: number }>;
  close(): Promise<void>;
}

export async function connect(name: string, config: ServerConfig): Promise<McpConnection> {
  const transport =
    config.transport === 'stdio'
      ? new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: { ...getDefaultEnvironment(), ...config.env },
          stderr: 'ignore',
        })
      : config.transport === 'http'
        ? new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })
        : config.create();

  const client = new Client({ name: `dev-inbox/${name}`, version: '0.0.1' });
  await client.connect(transport);

  return {
    client,
    async callJson<T>(tool: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name: tool, arguments: args });
      const blocks = (result.content ?? []) as Array<{ type: string; text?: string }>;
      const text = blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('');
      if (result.isError) throw new Error(`${tool}: ${text.slice(0, 200)}`);
      return { value: JSON.parse(text) as T, bytes: text.length };
    },
    close: () => client.close(),
  };
}
