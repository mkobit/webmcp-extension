/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToString } from 'react-dom/server';

import {
  buildAcpToolDecls,
  useAgentSession,
  type UseAgentSessionOptions,
  type UseAgentSessionReturn,
} from '../../extension/sidepanel/hooks/useAgentSession.js';
import { tabSessions } from '../../extension/sidepanel/services/tabSessionStore.js';
import { clearSessionToolPermissions } from '../../extension/sidepanel/services/toolPermissions.js';
import { type WebMCPTool } from '../../extension/sidepanel/types/index.js';

function readSession(tabId: number | null, options?: UseAgentSessionOptions): UseAgentSessionReturn {
  let captured: UseAgentSessionReturn | null = null;
  const Probe = () => {
    captured = useAgentSession(tabId, options);
    return null;
  };
  renderToString(React.createElement(Probe));
  assert.ok(captured, 'the probe should have rendered');
  return captured as unknown as UseAgentSessionReturn;
}

function resetTabSessions(): void {
  for (const tabId of tabSessions.tabIds()) tabSessions.remove(tabId, { onDevice: true });
  clearSessionToolPermissions();
}

async function waitFor(condition: () => boolean, message: string, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function installTestChrome(onListTools: (tabId: number) => void): () => void {
  const original = globalThis.chrome;
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com' }] as chrome.tabs.Tab[],
      get: async (tabId: number) => ({ id: tabId, url: 'https://example.com' } as chrome.tabs.Tab),
      sendMessage: async (tabId: number, message: { action?: string; name?: string }) => {
        if (message.action === 'LIST_TOOLS') {
          onListTools(tabId);
          return { success: true };
        }
        return { ok: true, tool: message.name };
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onActivated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} },
    } as unknown as typeof chrome.tabs,
    runtime: {
      onMessage: { addListener: () => {}, removeListener: () => {} },
      sendMessage: async () => {},
    } as unknown as typeof chrome.runtime,
    webNavigation: {
      getAllFrames: async () => [{ frameId: 0, url: 'https://example.com' }],
    } as unknown as typeof chrome.webNavigation,
  } as typeof chrome;

  return () => {
    globalThis.chrome = original;
  };
}

/** Creates an NDJSON ReadableStream whose chunks can be pushed over time. */
function createNdjsonStream(): {
  stream: ReadableStream<Uint8Array>;
  push: (obj: unknown) => void;
  close: () => void;
  abort: () => void;
} {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: (obj: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`)),
    close: () => controller.close(),
    abort: () => controller.error(new DOMException('The operation was aborted.', 'AbortError')),
  };
}

test('buildAcpToolDecls preserves untrustedContentHint per frame only when enabled', () => {
  const tools: WebMCPTool[] = [
    { name: 'fetch_post', description: 'Reads post', frameId: 0, untrustedContentHint: true },
    { name: 'fetch_post', description: 'Trusted frame', frameId: 1, untrustedContentHint: false },
    { name: 'local_calc', description: 'Adds numbers', frameId: 0 },
  ];

  const acpDecls = buildAcpToolDecls(tools, true);
  assert.equal(acpDecls[0].untrustedContentHint, true);
  assert.equal(acpDecls[1].untrustedContentHint, undefined);
  assert.equal(acpDecls[2].untrustedContentHint, undefined);

  const providerDecls = buildAcpToolDecls(tools, false);
  assert.equal(providerDecls[0].untrustedContentHint, undefined);
  assert.equal(providerDecls[1].untrustedContentHint, undefined);
  assert.equal(providerDecls[2].untrustedContentHint, undefined);
});

test('useAgentSession serializes concurrent ACP onToolCall invocations', async () => {
  resetTabSessions();
  const restoreChrome = installTestChrome((tabId) => {
    const current = tabSessions.getState(tabId).tools;
    tabSessions.update(tabId, { tools: [...current] });
  });

  const originalFetch = globalThis.fetch;
  const mcpResults: Array<{ callId: string; result?: unknown; error?: string }> = [];
  const ndjson = createNdjsonStream();

  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const urlStr = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};

    if (urlStr.endsWith('/api/chat')) {
      return new Response(ndjson.stream, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    }
    if (urlStr.includes('/api/mcp/tools')) {
      return new Response(JSON.stringify({ success: true, count: 2 }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/api/mcp/result')) {
      mcpResults.push(body);
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/api/chat/reset')) {
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  }) as unknown as typeof fetch;

  try {
    tabSessions.update(1, {
      tools: [
        { name: 'book_a', description: 'Book A', frameId: 0 },
        { name: 'book_b', description: 'Book B', frameId: 0 },
      ],
    });

    const session = readSession(1, { acpBackend: true });
    session.setUserPrompt('Book both');
    const turn = session.handleSendPrompt();

    // Emit two concurrent ACP tool calls at once.
    ndjson.push({ type: 'toolCall', callId: 'call-1', name: '_0_book_a', args: {} });
    ndjson.push({ type: 'toolCall', callId: 'call-2', name: '_0_book_b', args: {} });

    // Only the first tool should be waiting for permission; the second must wait in queue.
    await waitFor(
      () => tabSessions.getState(1).pendingPermission !== null,
      'first tool permission prompt'
    );
    assert.equal(tabSessions.getState(1).pendingPermission?.toolName, 'book_a');
    assert.equal(mcpResults.length, 0);

    tabSessions.getState(1).pendingPermission?.allow();

    // After the first finishes, the second should ask for permission.
    await waitFor(
      () =>
        mcpResults.length === 1 &&
        tabSessions.getState(1).pendingPermission?.toolName === 'book_b',
      'second tool permission prompt after first result'
    );
    assert.equal(mcpResults[0].callId, 'call-1');

    tabSessions.getState(1).pendingPermission?.allow();

    await waitFor(() => mcpResults.length === 2, 'second tool result');
    assert.equal(mcpResults[1].callId, 'call-2');

    ndjson.push({ done: true, chatId: 'acp-sess-1', text: 'All booked.', functionCalls: [] });
    ndjson.close();
    await turn;

    assert.equal(tabSessions.getState(1).busy, false);
    assert.equal(tabSessions.getState(1).messages.at(-1)?.text, 'All booked.');
  } finally {
    globalThis.fetch = originalFetch;
    restoreChrome();
  }
});

test('useAgentSession syncs same-tab tool changes with untrustedContentHint to /api/mcp/tools', async () => {
  resetTabSessions();
  const updatedTool: WebMCPTool = {
    name: 'read_comments',
    description: 'Reads comments',
    frameId: 0,
    readOnlyHint: true,
    untrustedContentHint: true,
  };
  let listCount = 0;
  const restoreChrome = installTestChrome((tabId) => {
    listCount++;
    if (listCount >= 1) {
      tabSessions.update(tabId, {
        tools: [
          { name: 'navigate_view', description: 'Switches view', frameId: 0, readOnlyHint: true },
          updatedTool,
        ],
      });
    }
  });

  const originalFetch = globalThis.fetch;
  const mcpToolSyncs: Array<{ url: string; tools: Array<Record<string, unknown>> }> = [];
  const ndjson = createNdjsonStream();

  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const urlStr = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};

    if (urlStr.endsWith('/api/chat')) {
      return new Response(ndjson.stream, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    }
    if (urlStr.includes('/api/mcp/tools')) {
      mcpToolSyncs.push({ url: urlStr, tools: body.tools });
      return new Response(JSON.stringify({ success: true, count: body.tools?.length ?? 0 }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/api/mcp/result')) {
      ndjson.push({ done: true, chatId: 'acp-sess-2', text: 'Done.', functionCalls: [] });
      ndjson.close();
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  try {
    tabSessions.update(1, {
      tools: [{ name: 'navigate_view', description: 'Switches view', frameId: 0, readOnlyHint: true }],
    });

    const session = readSession(1, { acpBackend: true });
    session.setUserPrompt('Switch view');
    const turn = session.handleSendPrompt();

    ndjson.push({ type: 'toolCall', callId: 'call-nav', name: '_0_navigate_view', args: {} });
    await turn;

    assert.equal(mcpToolSyncs.length, 1);
    assert.ok(mcpToolSyncs[0].url.includes('/api/mcp/tools?session='));
    const syncedComments = mcpToolSyncs[0].tools.find((t) => t.name === '_0_read_comments');
    assert.ok(syncedComments, 'updated same-tab tool should be synced');
    assert.equal(syncedComments.untrustedContentHint, true);
  } finally {
    globalThis.fetch = originalFetch;
    restoreChrome();
  }
});

test('useAgentSession surfaces /api/mcp/result errors instead of hanging silently', async () => {
  resetTabSessions();
  const restoreChrome = installTestChrome((tabId) => {
    const current = tabSessions.getState(tabId).tools;
    tabSessions.update(tabId, { tools: [...current] });
  });

  const originalFetch = globalThis.fetch;
  const ndjson = createNdjsonStream();

  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/api/chat')) {
      init.signal?.addEventListener('abort', () => ndjson.abort(), { once: true });
      return new Response(ndjson.stream, {
        headers: { 'Content-Type': 'application/x-ndjson' },
      });
    }
    if (urlStr.includes('/api/mcp/tools')) {
      return new Response(JSON.stringify({ success: true, count: 1 }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/api/mcp/result')) {
      return new Response(JSON.stringify({ error: 'ACP session expired' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.endsWith('/api/chat/reset')) {
      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch: ${urlStr}`);
  }) as unknown as typeof fetch;

  try {
    tabSessions.update(1, {
      tools: [{ name: 'ping_page', description: 'Pings page', frameId: 0, readOnlyHint: true }],
    });

    const session = readSession(1, { acpBackend: true });
    session.setUserPrompt('Ping');
    const turn = session.handleSendPrompt();

    ndjson.push({ type: 'toolCall', callId: 'call-fail', name: '_0_ping_page', args: {} });
    await turn;

    const finalState = tabSessions.getState(1);
    assert.equal(finalState.busy, false);
    const errorMsg = finalState.messages.find((m) => m.role === 'error');
    assert.ok(errorMsg, 'an error message should be added to the session');
    assert.ok(
      errorMsg.text.includes('ACP session expired'),
      `expected error message to include backend error, got: ${errorMsg.text}`
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreChrome();
  }
});
