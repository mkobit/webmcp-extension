/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';

import { streamText } from 'ai';
import type { ModelMessage } from 'ai';

import { buildSystemInstruction } from '../shared/systemPrompt.ts';
import { describeModel, loadProviders } from './providers.ts';
import { appendTurnMessages, buildTools, hasPendingToolCalls } from './tools.ts';
import type { ToolDeclaration, ToolResponse } from './tools.ts';
import { McpServer } from './mcp/mcpServer.ts';
import { AcpClient } from './acp/acpClient.ts';
import {
  loadDotEnv,
  getEnv,
  ensureAuthToken,
  isAllowedOrigin,
  validateAuthToken,
  authorizeLogsRequest,
  createLogsSession,
  buildLogsSessionCookie,
} from './security.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '../.env');

const env = loadDotEnv(envPath);
export const authToken = ensureAuthToken(env, envPath);
const allowedExtensionId = getEnv(env, 'ALLOWED_EXTENSION_ID');
export const HOST = getEnv(env, 'HOST') || '127.0.0.1';
export const PORT = getEnv(env, 'PORT') || '3000';

export const mcpServer = new McpServer();
const envAcpSocketPath = getEnv(env, 'ACP_SOCKET_PATH');
const envAcpPort = getEnv(env, 'ACP_PORT');

function parseAcpRunnerArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--acp-runner') {
      return argv[i + 1];
    }
    if (arg.startsWith('--acp-runner=')) {
      return arg.slice('--acp-runner='.length);
    }
  }
  return undefined;
}

const acpRunner = parseAcpRunnerArg(process.argv.slice(2)) || getEnv(env, 'ACP_RUNNER');

interface PendingMcpToolCall {
  resolve: (outcome: { result?: unknown; error?: string }) => void;
  timer: NodeJS.Timeout;
}

interface AcpSessionState {
  acpSessionId: string;
  mcpServer: McpServer;
  activeRes: http.ServerResponse | null;
  pendingCalls: Map<string, PendingMcpToolCall>;
  sseClients: Set<http.ServerResponse>;
}

const MCP_TOOL_CALL_TIMEOUT_MS = 120_000;
const acpSessions = new Map<string, AcpSessionState>();
let activeAcpClient: AcpClient | null = null;
let activeAcpTargetKey = '';
let acpConnectPromise: Promise<AcpClient> | null = null;

function clearPendingCalls(session: AcpSessionState, errorMessage: string): void {
  for (const [id, pending] of session.pendingCalls.entries()) {
    clearTimeout(pending.timer);
    pending.resolve({ error: errorMessage });
    session.pendingCalls.delete(id);
  }
}

function closeSessionSseClients(session: AcpSessionState): void {
  for (const clientRes of session.sseClients) {
    try {
      clientRes.end();
    } catch {
      // Ignore already-closed SSE stream
    }
  }
  session.sseClients.clear();
}

function broadcastToolsListChanged(session: AcpSessionState): void {
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/tools/list_changed',
  });
  const eventData = `event: message\ndata: ${payload}\n\n`;
  for (const clientRes of session.sseClients) {
    if (clientRes.writableEnded) {
      session.sseClients.delete(clientRes);
      continue;
    }
    try {
      clientRes.write(eventData);
    } catch {
      session.sseClients.delete(clientRes);
    }
  }
}

export function cleanupAcpState(): void {
  if (activeAcpClient) {
    activeAcpClient.close();
    activeAcpClient = null;
  }
  for (const session of acpSessions.values()) {
    clearPendingCalls(session, 'Server shutting down.');
    closeSessionSseClients(session);
  }
  acpSessions.clear();
}

async function getConnectedAcpClient(requestedPort?: number): Promise<AcpClient> {
  const port = requestedPort ?? (envAcpPort ? Number(envAcpPort) : undefined);
  const socketPath = requestedPort ? undefined : envAcpSocketPath;
  const useRunner = !socketPath && !port && Boolean(acpRunner?.trim());

  if (!useRunner && !socketPath && (!port || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw httpError(
      400,
      'ACP backend requires ACP_PORT, ACP_SOCKET_PATH, or --acp-runner "<command>".'
    );
  }

  const targetKey = useRunner
    ? `runner:${acpRunner!.trim()}`
    : socketPath
      ? `unix:${socketPath}`
      : `tcp:${port}`;
  if (activeAcpClient?.connected && activeAcpTargetKey === targetKey) {
    return activeAcpClient;
  }

  if (acpConnectPromise && activeAcpTargetKey === targetKey) {
    return acpConnectPromise;
  }

  if (activeAcpClient) {
    activeAcpClient.close();
    activeAcpClient = null;
  }

  activeAcpTargetKey = targetKey;
  acpConnectPromise = (async () => {
    let client: AcpClient;
    if (useRunner) {
      const parts = acpRunner!.trim().split(/\s+/);
      client = new AcpClient({
        command: parts[0],
        args: parts.slice(1),
        onStderr: (line) => {
          console.error(`[acp-runner] ${line}`);
          recordServerLog({
            method: 'ACP',
            path: 'acp-runner/stderr',
            statusCode: 0,
            error: line,
          });
        },
      });
    } else {
      client = new AcpClient({
        socketPath: socketPath || undefined,
        port: socketPath ? undefined : port,
      });
    }
    await client.connect();
    await client.initialize();
    activeAcpClient = client;
    return client;
  })();

  try {
    return await acpConnectPromise;
  } finally {
    acpConnectPromise = null;
  }
}

/**
 * Which provider and model answer a turn is settled here, from `.env`, and is
 * never taken from the side panel. Set `MODEL=openai:gpt-4o`,
 * `MODEL=anthropic:claude-sonnet-4-5` or `MODEL=google:gemini-3.6-flash`; a
 * bare model name is read as Google's, so older `.env` files still work.
 */
const providerConfig = loadProviders(env);
const activeModel = describeModel(providerConfig);
const languageModel = providerConfig.model;

if (providerConfig.problem) {
  console.error(`⚠️  ${providerConfig.problem}`);
} else {
  console.log(`🤖 Answering with ${activeModel}`);
}

const MAX_CHAT_SESSIONS = 100;
/**
 * Each chat's conversation. Map order is insertion order, so the first key is
 * the least recently used chat, the one to evict.
 */
const chatSessions = new Map<string, ModelMessage[]>();
const logs: Array<Record<string, unknown>> = [];
/** Open log dashboard streams. */
const logClients = new Set<http.ServerResponse>();

// Log entries contain full prompts and scraped page content. The dashboard is
// authenticated, but set WEBMCP_LOG_REDACT_BODIES=1 to keep bodies out of the
// in-memory buffer altogether (useful when screen-sharing or recording demos).
const redactLogBodies = /^(1|true|yes)$/i.test(getEnv(env, 'WEBMCP_LOG_REDACT_BODIES') ?? '');

const REDACTED_NOTICE = '[redacted: WEBMCP_LOG_REDACT_BODIES is enabled]';

interface ServerLogEntry {
  startTime?: number;
  [key: string]: unknown;
}

/**
 * Keeps a request in the log buffer and sends it to open dashboards.
 */
function recordServerLog(logEntry: ServerLogEntry): Record<string, unknown> {
  const { startTime, ...rest } = logEntry;
  const durationMs = startTime ? Math.round(performance.now() - startTime) : 0;
  const entry: Record<string, unknown> = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    durationMs,
    ...rest,
  };

  if (redactLogBodies) {
    if (entry.requestPayload !== undefined && entry.requestPayload !== null) {
      entry.requestPayload = REDACTED_NOTICE;
    }
    if (entry.responsePayload !== undefined && entry.responsePayload !== null) {
      entry.responsePayload = REDACTED_NOTICE;
    }
  }

  logs.push(entry);
  if (logs.length > 500) {
    logs.shift();
  }
  const eventData = `data: ${JSON.stringify({ type: 'log', log: entry })}\n\n`;
  for (const clientRes of logClients) {
    try {
      clientRes.write(eventData);
    } catch {
      logClients.delete(clientRes);
    }
  }
  return entry;
}

/**
 * Untrusted tool results reach this server Base64-encoded by the side panel
 * (see applySpotlighting in extension/sidepanel/services/toolResults.ts).
 */
const SPOTLIGHTING = {
  format: 'Base64-encoded',
  howToRead: 'Decode the base64 data',
};

/** Largest accepted JSON request body, in bytes. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Builds an Error the request handler can turn into a specific status code.
 */
function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * The body of a chat request. It comes from the network, so every field is
 * checked before use.
 */
interface ChatRequestBody {
  chatId?: string;
  message?: unknown;
  toolResponses?: ToolResponse[];
  tools?: ToolDeclaration[];
  backend?: string;
  acpPort?: number;
}

function parseJsonBody<T = ChatRequestBody>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      // Stop reading, but leave the socket open so the handler can still
      // write a response instead of the client seeing a connection reset.
      req.pause();
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail(httpError(413, `Request body exceeds the ${MAX_BODY_BYTES} byte limit.`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => fail(httpError(400, 'Could not read the request body.')));

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = Buffer.concat(chunks).toString('utf-8');
      try {
        resolve(body ? JSON.parse(body) : ({} as T));
      } catch {
        reject(httpError(400, 'Request body is not valid JSON.'));
      }
    });
  });
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const origin = req.headers.origin;
  const isAllowed = isAllowedOrigin(origin, url.pathname, allowedExtensionId);

  if (isAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-WebMCP-Auth, Authorization');
  }

  if (req.method === 'OPTIONS') {
    if (!isAllowed) {
      console.warn(`  🚫 Blocked CORS preflight from unauthorized origin: "${origin || 'none'}" to ${url.pathname}`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden: Origin is not authorized' }));
      return;
    }
    res.writeHead(204);
    res.end();
    return;
  }

  console.log(`\n📥 [${req.method}] ${url.pathname} (origin: ${origin || 'none'})`);

  // Declared before the try so the catch block can always read it; when this
  // lived inside the try, an early throw made the error handler itself throw.
  const startTime = performance.now();

  try {
    if (url.pathname.startsWith('/api/')) {
      // 1. Origin verification
      if (!isAllowed) {
        console.warn(`  🚫 Blocked API request from unauthorized origin: "${origin || 'none'}"`);
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 403,
          error: `Forbidden: Origin "${origin || 'none'}" is not an authorized Chrome extension.`,
        });
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: Request origin is not an authorized Chrome extension.' }));
        return;
      }

      // 2. Auth token verification
      if (!validateAuthToken(req.headers, authToken)) {
        // Deliberately does not echo the rejected value: it is attacker
        // supplied, and these logs get screen-shared and pasted into issues.
        console.warn('  🔒 Unauthorized API request: missing or invalid WebMCP auth token.');
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 401,
          error: 'Unauthorized: Missing or invalid WebMCP auth token.',
        });
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized: Missing or invalid WebMCP auth token.' }));
        return;
      }
    }

    if (url.pathname === '/logs' && req.method === 'GET') {
      if (!isAllowed) {
        console.warn(`  🚫 Blocked /logs request from unauthorized origin: "${origin || 'none'}"`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden: Origin is not authorized to access logs.' }));
        return;
      }

      // An absent Origin header is trivially forged by any local process, so the
      // origin check above is not sufficient on its own. Require a token or an
      // established dashboard session.
      const queryToken = url.searchParams.get('token');
      const { authorized, viaSession } = authorizeLogsRequest(
        { headers: req.headers, queryToken },
        authToken
      );

      if (!authorized) {
        console.warn('  🔒 Blocked unauthenticated /logs request.');
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            error:
              'Unauthorized: the log dashboard requires an auth token. Open the URL printed by the server on startup, or append ?token=<WEBMCP_AUTH_TOKEN>.',
          })
        );
        return;
      }

      // Exchange a valid token for an HttpOnly session cookie so the token stops
      // travelling in URLs (and out of browser history / referrers).
      if (!viaSession) {
        res.setHeader('Set-Cookie', buildLogsSessionCookie(createLogsSession()));
      }

      if (queryToken) {
        const cleanUrl = new URL(url);
        cleanUrl.searchParams.delete('token');
        res.writeHead(302, {
          Location: `${cleanUrl.pathname}${cleanUrl.search}`,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        });
        res.end();
        return;
      }

      const noStoreHeaders = {
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      };

      if (url.searchParams.get('stream') === 'true') {
        res.writeHead(200, {
          ...noStoreHeaders,
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.socket?.setNoDelay(true);
        res.write(`data: ${JSON.stringify({ type: 'init', logs })}\n\n`);
        logClients.add(res);
        req.on('close', () => {
          logClients.delete(res);
        });
        return;
      }

      if (url.searchParams.get('json') === 'true') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...noStoreHeaders });
        res.end(JSON.stringify({ logs }));
        return;
      }

      // Log payloads are attacker-controlled (tool names and results come from
      // arbitrary pages). A nonce-based CSP means that even if an escaping bug
      // slipped through, injected markup could not execute or phone home.
      const nonce = randomBytes(16).toString('base64');
      const html = fs
        .readFileSync(path.join(__dirname, 'logs.html'), 'utf-8')
        .replaceAll('__CSP_NONCE__', nonce);

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': [
          "default-src 'none'",
          `script-src 'nonce-${nonce}'`,
          "style-src 'unsafe-inline'",
          "connect-src 'self'",
          "img-src 'none'",
          "form-action 'none'",
          "frame-ancestors 'none'",
          "base-uri 'none'",
        ].join('; '),
        ...noStoreHeaders,
      });
      res.end(html);
      return;
    }

    if (url.pathname === '/api/mcp' && req.method === 'GET') {
      const sessionParam = url.searchParams.get('session');
      const targetSession = sessionParam ? acpSessions.get(sessionParam) : undefined;
      if (!targetSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: sessionParam ? 'Unknown ACP session.' : 'Missing ACP session parameter.' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.socket?.setNoDelay(true);
      res.write(': mcp-sse-connected\n\n');
      targetSession.sseClients.add(res);
      req.on('close', () => {
        targetSession.sseClients.delete(res);
      });
      return;
    }

    if (url.pathname === '/api/mcp' && req.method === 'POST') {
      const sessionParam = url.searchParams.get('session');
      const targetSession = sessionParam ? acpSessions.get(sessionParam) : undefined;
      if (!targetSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: sessionParam ? 'Unknown ACP session.' : 'Missing ACP session parameter.' }));
        return;
      }
      const body = (await parseJsonBody(req)) as import('./acp/types.ts').JsonRpcRequest;
      const rpcResponse = await targetSession.mcpServer.handleJsonRpc(body);
      if (rpcResponse) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(rpcResponse));
      } else {
        res.writeHead(204);
        res.end();
      }
      return;
    }

    if (url.pathname === '/api/mcp/tools' && req.method === 'POST') {
      const sessionParam = url.searchParams.get('session');
      const targetSession = sessionParam ? acpSessions.get(sessionParam) : undefined;
      if (!targetSession) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: sessionParam ? 'Unknown ACP session.' : 'Missing ACP session parameter.' }));
        return;
      }
      const { tools } = await parseJsonBody<{ tools?: ToolDeclaration[] }>(req);
      if (Array.isArray(tools)) {
        targetSession.mcpServer.setTools(tools as import('./mcp/mcpServer.ts').WebMcpToolEntry[]);
        broadcastToolsListChanged(targetSession);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, count: targetSession.mcpServer.getTools().length }));
      return;
    }

    if (url.pathname === '/api/mcp/result' && req.method === 'POST') {
      const { callId, sessionId, result, error } = await parseJsonBody<{
        callId?: string;
        sessionId?: string;
        result?: unknown;
        error?: string;
      }>(req);

      if (!callId || typeof callId !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'callId is required.' }));
        return;
      }

      let settled = false;
      const candidates = sessionId
        ? [acpSessions.get(sessionId)].filter((s): s is AcpSessionState => Boolean(s))
        : Array.from(acpSessions.values());

      for (const session of candidates) {
        const pending = session.pendingCalls.get(callId);
        if (pending) {
          clearTimeout(pending.timer);
          session.pendingCalls.delete(callId);
          pending.resolve({ result, error });
          settled = true;
          break;
        }
      }

      if (!settled) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown or expired tool call ID.' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    if (url.pathname === '/api/chat/reset' && req.method === 'POST') {
      const { chatId } = await parseJsonBody(req);
      if (chatId) {
        chatSessions.delete(chatId);
        const acpSession = acpSessions.get(chatId);
        if (acpSession) {
          clearPendingCalls(acpSession, 'Chat session reset.');
          closeSessionSseClients(acpSession);
          acpSessions.delete(chatId);
        }
      } else {
        chatSessions.clear();
        for (const acpSession of acpSessions.values()) {
          clearPendingCalls(acpSession, 'Chat sessions reset.');
          closeSessionSseClients(acpSession);
        }
        acpSessions.clear();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const { message, toolResponses, tools, chatId, backend, acpPort: reqAcpPort } = await parseJsonBody(req);

      const isAcp = backend === 'companion-acp' || (getEnv(env, 'BACKEND') === 'acp' && backend !== 'provider');

      if (isAcp) {
        const currentChatId = chatId || randomUUID();
        const requestedPort =
          typeof reqAcpPort === 'number' && Number.isInteger(reqAcpPort) && reqAcpPort >= 1 && reqAcpPort <= 65535
            ? reqAcpPort
            : undefined;

        const client = await getConnectedAcpClient(requestedPort);

        let sessionState = acpSessions.get(currentChatId);
        if (!sessionState) {
          const sessionMcpUrl = `http://${HOST}:${PORT}/api/mcp?session=${encodeURIComponent(currentChatId)}`;
          const relayPath = path.resolve(__dirname, 'mcp-relay.js');
          const pendingCalls = new Map<string, PendingMcpToolCall>();

          const sessionMcpServer = new McpServer({
            executor: async (name, args) => {
              const current = acpSessions.get(currentChatId);
              if (!current?.activeRes || current.activeRes.writableEnded) {
                return { error: 'No active side-panel turn to execute this tool.' };
              }

              const callId = randomUUID();
              return new Promise<{ result?: unknown; error?: string }>((resolve) => {
                const timer = setTimeout(() => {
                  current.pendingCalls.delete(callId);
                  resolve({ error: `Tool execution "${name}" timed out after ${MCP_TOOL_CALL_TIMEOUT_MS / 1000}s.` });
                }, MCP_TOOL_CALL_TIMEOUT_MS);

                current.pendingCalls.set(callId, { resolve, timer });
                current.activeRes!.write(
                  JSON.stringify({ type: 'toolCall', callId, name, args }) + '\n'
                );
              });
            },
          });

          const newSessionRes = await client.newSession({
            cwd: process.cwd(),
            mcpServers: [
              {
                name: 'webmcp',
                command: 'node',
                args: [relayPath, sessionMcpUrl],
                env: {
                  WEBMCP_MCP_URL: sessionMcpUrl,
                  WEBMCP_AUTH_TOKEN: authToken,
                },
              },
            ],
          });

          sessionState = {
            acpSessionId: newSessionRes.sessionId,
            mcpServer: sessionMcpServer,
            activeRes: null,
            pendingCalls,
            sseClients: new Set(),
          };
          acpSessions.set(currentChatId, sessionState);
        }

        if (tools && Array.isArray(tools)) {
          sessionState.mcpServer.setTools(tools as import('./mcp/mcpServer.ts').WebMcpToolEntry[]);
          broadcastToolsListChanged(sessionState);
        }

        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.socket?.setNoDelay(true);
        sessionState.activeRes = res;

        const clientGone = new AbortController();
        let aborted = false;
        res.on('close', () => {
          if (res.writableEnded) return;
          aborted = true;
          clientGone.abort();
          if (sessionState && sessionState.activeRes === res) {
            sessionState.activeRes = null;
          }
          clearPendingCalls(sessionState, 'Turn aborted by user.');
        });

        try {
          let fullText = '';
          await client.prompt(
            String(message ?? ''),
            (update) => {
              if (aborted || res.writableEnded) return;
              const chunkText = update.delta || update.content;
              if (chunkText) {
                fullText += chunkText;
                res.write(JSON.stringify({ delta: chunkText }) + '\n');
              }
            },
            sessionState.acpSessionId,
            clientGone.signal
          );

          if (!aborted && !res.writableEnded) {
            res.write(JSON.stringify({ done: true, chatId: currentChatId, text: fullText, functionCalls: [] }) + '\n');
            res.end();
          }
          recordServerLog({
            method: req.method,
            path: url.pathname,
            statusCode: 200,
            startTime,
            requestPayload: { chatId: currentChatId, backend: 'companion-acp', message, tools },
            responsePayload: { text: fullText },
          });
        } catch (err: unknown) {
          acpSessions.delete(currentChatId);
          const errMsg = err instanceof Error ? err.message : String(err);
          recordServerLog({
            method: req.method,
            path: url.pathname,
            statusCode: 500,
            startTime,
            requestPayload: { chatId: currentChatId, backend: 'companion-acp', message, tools },
            error: errMsg,
          });
          if (!aborted && !res.writableEnded) {
            res.write(JSON.stringify({ error: errMsg }) + '\n');
            res.end();
          }
        } finally {
          clearPendingCalls(sessionState, 'ACP turn ended before tool call completed.');
          if (sessionState.activeRes === res) {
            sessionState.activeRes = null;
          }
        }
        return;
      }

      if (!languageModel) {
        const problem = providerConfig.problem || 'No model is configured on the backend server.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 400,
          startTime,
          error: problem,
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem }));
        return;
      }

      if (message === undefined && (!Array.isArray(toolResponses) || toolResponses.length === 0)) {
        const problem = 'A chat turn needs either a `message` or `toolResponses`.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 400,
          startTime,
          error: problem,
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem }));
        return;
      }

      const currentChatId = chatId || randomUUID();
      let baseHistory = chatSessions.get(currentChatId);

      if (message === undefined && !hasPendingToolCalls(baseHistory)) {
        // Tool results with no call to answer: the server restarted or the
        // chat was evicted. Say so, rather than let the provider reject it.
        const problem = 'This chat is no longer on the server. Start a new chat.';
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 409,
          startTime,
          error: problem,
        });
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: problem }));
        return;
      }

      if (!baseHistory) {
        if (chatSessions.size >= MAX_CHAT_SESSIONS) {
          const oldestKey = chatSessions.keys().next().value;
          if (oldestKey !== undefined) chatSessions.delete(oldestKey);
        }
        baseHistory = [];
      }

      const nextHistory = appendTurnMessages(baseHistory, { message, toolResponses });
      chatSessions.delete(currentChatId);
      chatSessions.set(currentChatId, nextHistory);

      if (tools && tools.length > 0) {
        console.log(`  Tools provided (${tools.length}):`, tools.map((t) => t.name).join(', '));
      }
      console.log(`  Answering a turn of ${nextHistory.length} message(s) with "${activeModel}"`);

      const clientGone = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) clientGone.abort();
      });

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      res.socket?.setNoDelay(true);

      let fullText = '';
      try {
        const result = streamText({
          model: languageModel,
          system: buildSystemInstruction(SPOTLIGHTING),
          messages: nextHistory,
          tools: buildTools(tools),
          abortSignal: clientGone.signal,
        });

        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            // Only the new text goes out; the side panel joins the pieces.
            fullText += part.text;
            res.write(`${JSON.stringify({ delta: part.text })}\n`);
          } else if (part.type === 'error') {
            throw part.error;
          }
        }

        const [response, rawToolCalls] = await Promise.all([result.response, result.toolCalls]);
        const functionCalls = rawToolCalls.map((call) => ({
          id: call.toolCallId,
          name: call.toolName,
          args: call.input ?? {},
        }));

        if (!clientGone.signal.aborted && chatSessions.get(currentChatId) === nextHistory) {
          chatSessions.delete(currentChatId);
          chatSessions.set(currentChatId, [...nextHistory, ...response.messages]);
        }

        const finalPayload = {
          done: true,
          chatId: currentChatId,
          text: fullText,
          functionCalls,
        };
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 200,
          startTime,
          requestPayload: { chatId: currentChatId, message, toolResponses, tools },
          responsePayload: finalPayload,
        });
        res.end(`${JSON.stringify(finalPayload)}\n`);
      } catch (err) {
        if (chatSessions.get(currentChatId) === nextHistory) {
          const partial = fullText.trim();
          if (clientGone.signal.aborted && partial) {
            chatSessions.set(currentChatId, [
              ...nextHistory,
              { role: 'assistant', content: [{ type: 'text', text: partial }] },
            ]);
          } else if (baseHistory.length === 0) {
            chatSessions.delete(currentChatId);
          } else {
            chatSessions.set(currentChatId, baseHistory);
          }
        }
        if (clientGone.signal.aborted) {
          console.log('  Stopped: the side panel closed the connection.');
          res.end();
          return;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        console.error('  Streaming error:', errMsg);
        recordServerLog({
          method: req.method,
          path: url.pathname,
          statusCode: 500,
          startTime,
          requestPayload: { chatId: currentChatId, message, toolResponses, tools },
          error: errMsg,
        });
        res.end(
          `${JSON.stringify({
            error: 'Something went wrong while processing your request. The error details have been logged.',
          })}\n`
        );
      }
      return;
    }

    console.warn(`  404 Not Found: ${url.pathname}`);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (error) {
    const detail = (error instanceof Error && error.message) || String(error);
    // Only errors this file created with httpError() carry a status code, and
    // it is validated here because an out-of-range value would make writeHead
    // throw inside the catch, which would take the process down.
    const tagged = (error as { statusCode?: unknown } | null)?.statusCode;
    const statusCode =
      typeof tagged === 'number' && Number.isInteger(tagged) && tagged >= 400 && tagged <= 499 ? tagged : 500;

    // A 4xx is the caller's own malformed request, so echoing the reason is
    // useful and safe. A 5xx stays generic: it can carry upstream API text or
    // filesystem paths.
    const clientMessage =
      statusCode >= 500 ? 'Internal server error. Check the server console for details.' : detail;

    if (statusCode >= 500) {
      console.error('  Server error:', detail);
    } else {
      console.warn(`  ${statusCode} Bad request: ${detail}`);
    }

    recordServerLog({
      method: req.method,
      path: url.pathname,
      statusCode,
      startTime,
      error: detail,
    });
    if (!res.headersSent) {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    }
    res.end(JSON.stringify({ error: clientMessage }));
  }
});

const entryBasename = process.argv[1] ? path.basename(process.argv[1]) : '';
const isMain = Boolean(
  process.argv[1] &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) &&
    /^server\.(ts|js|mjs|cjs)$/.test(entryBasename)
);

if (isMain) {
  let shuttingDown = false;
  const handleShutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    cleanupAcpState();
    for (const clientRes of logClients) {
      try {
        clientRes.end();
      } catch {
        // Ignore already-closed log stream
      }
    }
    logClients.clear();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  // loadDotEnv preserves keys verbatim, so these match the uppercase names the
  // README documents. Do not add lowercase fallbacks: scripts/build.ts reads the
  // uppercase keys, so accepting both here would let the server and the bundled
  // side panel disagree about the port with nothing to signal it.
  server.listen(Number(PORT), HOST, () => {
    console.log(`🚀 Backend model server listening on http://${HOST}:${PORT}`);
    console.log(
      `📊 Log dashboard: http://${HOST}:${PORT}/logs?token=${encodeURIComponent(authToken)}`
    );
    console.log('   (the token is exchanged for a session cookie and stripped from the URL)');
    if (redactLogBodies) {
      console.log('   WEBMCP_LOG_REDACT_BODIES is on — request/response bodies will not be logged.');
    }
  });
}
