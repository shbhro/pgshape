import * as readline from 'node:readline';
import type { PgQueryClient } from './collector.js';
import { explainDualPass } from './explainer.js';
import type { PgShapeV1 } from './schema.js';
import { findBestVerifiedIndex } from './synthesizer.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

export interface McpDeps {
  client: PgQueryClient;
  shape: PgShapeV1;
}

const MCP_TOOLS = [
  {
    name: 'explain_query',
    description:
      'Run a production-scale Dual-Pass EXPLAIN on a 0-row shadow Postgres database loaded with Zero-PII .pgshape statistics.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'PostgreSQL query to evaluate.' },
        mode: {
          type: 'string',
          enum: ['typical', 'hot_tenant'],
          description: 'Evaluation mode: typical tenant (Pass 1) or top-1 hot tenant (Pass 2).',
        },
      },
      required: ['sql'],
    },
  },
  {
    name: 'suggest_verified_index',
    description:
      'Synthesize 1-2 column B-tree index candidates and verify the best CREATE INDEX CONCURRENTLY fix via HypoPG on 0-row shadow Postgres.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'PostgreSQL query needing index optimization.' },
      },
      required: ['sql'],
    },
  },
];

export async function handleMcpRequest(
  req: JsonRpcRequest,
  deps: McpDeps
): Promise<JsonRpcResponse | null> {
  // Notifications without an id do not expect a JSON-RPC response
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (req.method === 'notifications/initialized') {
    return null;
  }

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'pgshape', version: '0.1.0' },
      },
    };
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {};
    const toolName = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;

    if (toolName === 'explain_query') {
      const sql = String(args.sql ?? '').trim();
      if (!sql) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Missing required argument "sql".' },
        };
      }
      const mode = args.mode === 'hot_tenant' ? 'hot_tenant' : 'typical';
      const dual = await explainDualPass(deps.client, sql, deps.shape, { mode });
      const payload = {
        confidence: dual.parameterized.confidence,
        referencedTables: dual.parameterized.referencedTables,
        pass1Sql: dual.parameterized.pass1Sql,
        pass1: {
          primaryScanClass: dual.pass1.primaryScanClass,
          primaryJoinClass: dual.pass1.primaryJoinClass,
          totalCost: dual.pass1.totalCost,
          planRows: dual.pass1.planRows,
        },
        pass2: dual.pass2
          ? {
              primaryScanClass: dual.pass2.primaryScanClass,
              primaryJoinClass: dual.pass2.primaryJoinClass,
              totalCost: dual.pass2.totalCost,
              planRows: dual.pass2.planRows,
            }
          : null,
        pass2Error: dual.pass2Error,
        hotTenantFlip: dual.hotTenantFlip,
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        },
      };
    }

    if (toolName === 'suggest_verified_index') {
      const sql = String(args.sql ?? '').trim();
      if (!sql) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Missing required argument "sql".' },
        };
      }
      const winner = await findBestVerifiedIndex(deps.client, sql, deps.shape);
      const payload = winner
        ? {
            verified: true,
            ddl: winner.candidate.ddl,
            columns: winner.candidate.columns,
            rationale: winner.candidate.rationale,
            beforeCost: winner.result.before.totalCost,
            afterCost: winner.result.after.totalCost,
            costReductionPct: Number(winner.result.costReductionPct.toFixed(2)),
            estimatedIndexBytes: winner.result.hypopgSizeBytes,
          }
        : {
            verified: false,
            reason: 'No 1-2 column B-tree candidate produced a verified >=25% cost reduction.',
          };

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown tool "${toolName}".` },
    };
  }

  if (isNotification) {
    return null;
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export async function runMcpStdioServer(deps: McpDeps): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n'
      );
      continue;
    }

    try {
      const res = await handleMcpRequest(parsed, deps);
      if (res) {
        process.stdout.write(JSON.stringify(res) + '\n');
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id ?? null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : String(err),
          },
        }) + '\n'
      );
    }
  }
}
