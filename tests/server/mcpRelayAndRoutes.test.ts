/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

function resolveRelayPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../../server/mcp-relay.js', '../../server/mcp-relay.js']) {
    const candidate = path.resolve(here, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(process.cwd(), 'server/mcp-relay.js');
}

test('mcp-relay.js - emits JSON-RPC 2.0 error on non-2xx HTTP responses', async () => {
  const mockServer = http.createServer((_req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown ACP session.' }));
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const address = mockServer.address() as net.AddressInfo;
  const relayPath = resolveRelayPath();

  const relay = spawn(process.execPath, [relayPath, `http://127.0.0.1:${address.port}/api/mcp`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  relay.stdout.setEncoding('utf-8');
  const lines: string[] = [];
  let buffer = '';
  relay.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      if (part.trim()) lines.push(part.trim());
    }
  });

  try {
    relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list', params: {} }) + '\n');
    relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Timed out waiting for relay output. Got: ${lines.join(', ')}`)), 5000);
      const check = () => {
        if (lines.length >= 2) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(check, 15);
        }
      };
      check();
    });

    const first = JSON.parse(lines[0]);
    assert.equal(first.jsonrpc, '2.0');
    assert.equal(first.id, 42);
    assert.equal(first.error.code, -32603);
    assert.match(first.error.message, /HTTP 404/);

    const second = JSON.parse(lines[1]);
    assert.equal(second.jsonrpc, '2.0');
    assert.equal(second.id, null);
    assert.equal(second.error.code, -32603);
    assert.match(second.error.message, /HTTP 404/);
  } finally {
    relay.kill();
    await once(relay, 'exit').catch(() => {});
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test('server routes - /api/mcp requires valid session, broadcasts tools/list_changed over SSE, and cancels/cleans up turns', async () => {
  process.env.WEBMCP_AUTH_TOKEN = process.env.WEBMCP_AUTH_TOKEN || 'test-acp-routes-token';
  const { server, authToken, cleanupAcpState } = await import('../../server/server.ts');

  assert.equal(server.listening, false, 'importing server.ts must not start listening');

  const receivedAcpMethods: string[] = [];
  let holdPromptResolve: (() => void) | null = null;
  let promptMode: 'hold' | 'fail-after-tool' = 'hold';
  let baseUrl = '';

  const mockAcpServer = net.createServer((socket) => {
    let buf = '';
    socket.setEncoding('utf-8');
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: number | string; method: string; params?: Record<string, unknown> };
        receivedAcpMethods.push(msg.method);

        if (msg.method === 'initialize') {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
        } else if (msg.method === 'session/new') {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } }) + '\n');
        } else if (msg.method === 'session/prompt') {
          if (promptMode === 'fail-after-tool') {
            // Trigger a tool call via /api/mcp so pendingCalls has an active timer, then fail the prompt.
            fetch(`${baseUrl}/api/mcp?session=chat-fail-1`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-WebMCP-Auth': authToken,
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 99,
                method: 'tools/call',
                params: { name: 't1', arguments: {} },
              }),
            }).catch(() => {});

            setTimeout(() => {
              socket.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: 'Agent crashed mid-turn' },
                }) + '\n'
              );
            }, 50);
          } else {
            new Promise<void>((resolve) => {
              holdPromptResolve = resolve;
            }).then(() => {
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } }) + '\n');
              }
            });
          }
        } else if (msg.method === 'session/cancel') {
          holdPromptResolve?.();
          holdPromptResolve = null;
        }
      }
    });
  });

  await new Promise<void>((resolve) => mockAcpServer.listen(0, '127.0.0.1', resolve));
  const acpPort = (mockAcpServer.address() as net.AddressInfo).port;

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const serverPort = (server.address() as net.AddressInfo).port;
  baseUrl = `http://127.0.0.1:${serverPort}`;

  const authHeaders = {
    Origin: 'chrome-extension://test-ext-id',
    'X-WebMCP-Auth': authToken,
    'Content-Type': 'application/json',
  };

  try {
    // 1. /api/mcp without ?session= must return 404 (not silently succeed on global mcpServer)
    const missingGet = await fetch(`${baseUrl}/api/mcp`, { headers: authHeaders });
    assert.equal(missingGet.status, 404);

    const missingPost = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(missingPost.status, 404);

    const unknownTools = await fetch(`${baseUrl}/api/mcp/tools?session=nonexistent`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tools: [] }),
    });
    assert.equal(unknownTools.status, 404);

    // 2. Start an ACP turn so session 'chat-sse-1' is registered, then test SSE + tools update + abort -> session/cancel
    const turnAbort = new AbortController();
    const chatFetchPromise = fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: authHeaders,
      signal: turnAbort.signal,
      body: JSON.stringify({
        chatId: 'chat-sse-1',
        message: 'wait',
        backend: 'companion-acp',
        acpPort,
        tools: [{ name: 'initialTool', description: 'init', inputSchema: { type: 'object' } }],
      }),
    });

    // Wait until session/prompt reaches mock ACP server
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for session/prompt')), 5000);
      const poll = () => {
        if (receivedAcpMethods.includes('session/prompt')) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(poll, 15);
        }
      };
      poll();
    });

    // Connect SSE client to /api/mcp?session=chat-sse-1
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/mcp?session=chat-sse-1`, {
      headers: {
        Origin: 'chrome-extension://test-ext-id',
        'X-WebMCP-Auth': authToken,
      },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';

    // Read initial comment
    const firstChunk = await sseReader.read();
    sseText += decoder.decode(firstChunk.value, { stream: true });
    assert.match(sseText, /: mcp-sse-connected/);

    // Update tools via POST /api/mcp/tools?session=chat-sse-1
    const updateToolsRes = await fetch(`${baseUrl}/api/mcp/tools?session=chat-sse-1`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tools: [{ name: 'updatedTool', description: 'updated', inputSchema: { type: 'object' } }],
      }),
    });
    assert.equal(updateToolsRes.status, 200);

    // Verify notifications/tools/list_changed arrives on SSE
    const nextChunk = await sseReader.read();
    sseText += decoder.decode(nextChunk.value, { stream: true });
    assert.match(sseText, /notifications\/tools\/list_changed/);

    sseController.abort();

    // Abort the HTTP turn and verify session/cancel is sent to ACP server
    turnAbort.abort();
    await chatFetchPromise.catch(() => {});

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Timed out waiting for session/cancel')), 5000);
      const poll = () => {
        if (receivedAcpMethods.includes('session/cancel')) {
          clearTimeout(deadline);
          resolve();
        } else {
          setTimeout(poll, 15);
        }
      };
      poll();
    });

    // 3. Prompt failure after tool call clears pending call timers cleanly
    promptMode = 'fail-after-tool';
    const failRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        chatId: 'chat-fail-1',
        message: 'trigger tool then fail',
        backend: 'companion-acp',
        acpPort,
        tools: [{ name: 't1', description: 'tool', inputSchema: { type: 'object' } }],
      }),
    });
    const failBody = await failRes.text();
    assert.match(failBody, /Agent crashed mid-turn/);
  } finally {
    cleanupAcpState();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => mockAcpServer.close(() => resolve()));
  }
});
