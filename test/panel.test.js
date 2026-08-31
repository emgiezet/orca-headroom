// test/panel.test.js
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const PANEL = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');
const SCRIPT_MATCH = PANEL.match(/<script>([\s\S]*?)<\/script>/);
const SCRIPT_FULL = SCRIPT_MATCH ? SCRIPT_MATCH[1] : '';
// Remove the init call to prevent hanging in tests
const SCRIPT = SCRIPT_FULL.replace(/\nloadTerminals\(\);?\s*$/, '');

// Extract call() function for isolated allowlist tests
const callFunctionMatch = SCRIPT.match(/function call\(action, params\) \{[\s\S]*?\n\}/);
const callFunction = callFunctionMatch ? callFunctionMatch[0] : '';

/**
 * Create a sandbox that runs the full panel script with fake DOM and parent bridge.
 * Returns context, nodes, messages, and simulateMessage helper.
 */
function createFullPanelSandbox() {
  const nodes = new Map();
  const messages = [];
  const messageListeners = [];
  
  const mockElement = (id) => {
    if (nodes.has(id)) return nodes.get(id);
    const el = {
      id,
      disabled: false,
      hidden: false,
      textContent: '',
      value: '',
      addEventListener: (type, handler) => {
        if (type === 'click' || type === 'focus') {
          // Store for later if needed
        }
      },
      append: (child) => {
        // Mock append for terminal options
      },
    };
    nodes.set(id, el);
    return el;
  };
  
  const sandbox = {
    document: {
      getElementById: (id) => mockElement(id),
      createElement: (tag) => {
        if (tag === 'option') {
          return {
            value: '',
            textContent: '',
          };
        }
        return {};
      },
    },
    window: {
      addEventListener: (type, handler) => {
        if (type === 'message') {
          messageListeners.push(handler);
        }
      },
    },
    parent: {
      postMessage: (msg, origin) => messages.push(msg),
    },
    Promise,
    Map,
    Set,
    Error,
    Array,
    console,
  };
  
  const ctx = createContext(sandbox);
  
  // Run the full script (without the init call)
  runInContext(SCRIPT, ctx);
  
  // Helper to simulate incoming messages from the host
  const simulateMessage = (data) => {
    for (const handler of messageListeners) {
      handler({ data });
    }
  };
  
  return { ctx, nodes, messages, simulateMessage };
}

test('panel enforces action allowlist — literal unsupported action rejected, no host message', async () => {
  const messages = [];
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
  });
  
  runInContext(callFunction, ctx);
  
  messages.length = 0;
  try {
    await ctx.call('forbidden.action', {});
    assert.fail('should reject unsupported literal action');
  } catch (e) {
    assert.match(e.message, /not panel-callable/);
  }
  
  assert.equal(messages.length, 0, 'forbidden action must not post to parent');
});

test('panel enforces action allowlist — dynamic unsupported value rejected, no host message', async () => {
  const messages = [];
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
  });
  
  runInContext(callFunction, ctx);
  
  const dynamicAction = 'workspace.' + 'badMethod';
  messages.length = 0;
  try {
    await ctx.call(dynamicAction, {});
    assert.fail('should reject dynamic unsupported action');
  } catch (e) {
    assert.match(e.message, /not panel-callable/);
  }
  
  assert.equal(messages.length, 0, 'dynamic unsupported action must not post to parent');
});

test('panel allows workspace.readContext', () => {
  const messages = [];
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
  });
  
  runInContext(callFunction, ctx);
  
  messages.length = 0;
  ctx.call('workspace.readContext', {});
  
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'orca-panel-action');
  assert.equal(messages[0].action, 'workspace.readContext');
  assert.ok(messages[0].requestId);
  assert.match(messages[0].requestId, /^r\d+$/);
});

test('panel allows terminal.sendText with correct params', () => {
  const messages = [];
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
  });
  
  runInContext(callFunction, ctx);
  
  messages.length = 0;
  ctx.call('terminal.sendText', { terminalId: 't1', text: 'cmd' });
  
  assert.equal(messages.length, 1);
  assert.equal(messages[0].action, 'terminal.sendText');
  assert.deepEqual(messages[0].params, { terminalId: 't1', text: 'cmd' });
});

test('panel allows notifications.show', () => {
  const messages = [];
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
  });
  
  runInContext(callFunction, ctx);
  
  messages.length = 0;
  ctx.call('notifications.show', { message: 'test' });
  
  assert.equal(messages.length, 1);
  assert.equal(messages[0].action, 'notifications.show');
});

test('full script: loadTerminals with terminals array — success path end to end', async () => {
  const { ctx, nodes, messages, simulateMessage } = createFullPanelSandbox();
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  // Verify the outbound action request
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'orca-panel-action');
  assert.equal(messages[0].action, 'workspace.readContext');
  const requestId = messages[0].requestId;
  
  // Simulate host response with terminals
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId,
    ok: true,
    value: { terminals: [{ id: 'term-1' }, { id: 'term-2' }] }
  });
  
  await promise;
  
  // Assert UI state
  const openButton = nodes.get('open');
  const printButton = nodes.get('print');
  const terminalSelect = nodes.get('terminal');
  const status = nodes.get('status');
  
  assert.equal(openButton.disabled, false, 'open button enabled with terminals');
  assert.equal(printButton.disabled, false, 'print button enabled with terminals');
  assert.equal(terminalSelect.disabled, false, 'terminal select enabled');
  assert.equal(status.textContent, '', 'no error status');
});

test('full script: loadTerminals with null context — disables UI', async () => {
  const { ctx, nodes, messages, simulateMessage } = createFullPanelSandbox();
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  const requestId = messages[0].requestId;
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId,
    ok: true,
    value: null
  });
  
  await promise;
  
  assert.equal(nodes.get('open').disabled, true);
  assert.equal(nodes.get('print').disabled, true);
  assert.equal(nodes.get('terminal').disabled, true);
  assert.match(nodes.get('status').textContent, /Brak otwartego terminala/);
});

test('full script: loadTerminals with empty terminals array — disables UI', async () => {
  const { ctx, nodes, messages, simulateMessage } = createFullPanelSandbox();
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId: messages[0].requestId,
    ok: true,
    value: { terminals: [] }
  });
  
  await promise;
  
  assert.equal(nodes.get('open').disabled, true);
  assert.equal(nodes.get('print').disabled, true);
  assert.match(nodes.get('status').textContent, /Brak otwartego terminala/);
});

test('full script: unavailable error through message handler — session-lost state', async () => {
  const { ctx, nodes, messages, simulateMessage } = createFullPanelSandbox();
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  // Simulate host response with unavailable errorCode
  const requestId = messages[0].requestId;
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId,
    ok: false,
    errorCode: 'unavailable'
  });
  
  // loadTerminals catches the error and calls fail(), so the promise resolves
  await promise;
  
  // Assert UI state: buttons permanently disabled, distinct message
  const openButton = nodes.get('open');
  const printButton = nodes.get('print');
  const status = nodes.get('status');
  
  assert.equal(openButton.disabled, true, 'open button permanently disabled');
  assert.equal(printButton.disabled, true, 'print button permanently disabled');
  assert.match(status.textContent, /wygasła/, 'status indicates session expired');
  assert.match(status.textContent, /otwórz panel ponownie/, 'status instructs to reopen panel');
});

test('full script: other error through message handler — does not permanently disable', async () => {
  const { ctx, nodes, messages, simulateMessage } = createFullPanelSandbox();
  
  // First, set up with terminals so buttons are enabled
  messages.length = 0;
  let promise = ctx.loadTerminals();
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId: messages[0].requestId,
    ok: true,
    value: { terminals: [{ id: 't1' }] }
  });
  await promise;
  
  assert.equal(nodes.get('open').disabled, false, 'initially enabled');
  
  // Now trigger a different error
  messages.length = 0;
  promise = ctx.loadTerminals();
  simulateMessage({
    type: 'orca-panel-action-result',
    requestId: messages[0].requestId,
    ok: false,
    errorCode: 'rate_limited',
    error: 'Too many requests'
  });
  
  try {
    await promise;
  } catch (e) {
    // Expected
  }
  
  // Buttons should not be permanently disabled (only unavailable does that)
  assert.equal(nodes.get('open').disabled, false, 'buttons remain enabled');
  assert.match(nodes.get('status').textContent, /Too many requests|Nie udało się/, 'error shown in status');
});

test('full script: sendToTerminal never sends with empty terminalId', async () => {
  const { ctx, nodes, messages } = createFullPanelSandbox();
  
  nodes.get('terminal').value = '';
  
  messages.length = 0;
  await ctx.sendToTerminal('test');
  
  const sends = messages.filter(m => m.action === 'terminal.sendText');
  assert.equal(sends.length, 0, 'no terminal.sendText with empty terminalId');
  assert.match(nodes.get('status').textContent, /Wybierz terminal/);
});

test('OPEN_SNIPPET uses runtime URL resolution — missing file shows fallback', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'headroom-'));
  
  try {
    const match = SCRIPT_FULL.match(/const OPEN_SNIPPET = '([^']+)'/);
    assert.ok(match, 'OPEN_SNIPPET must be defined');
    const snippet = match[1];
    
    const result = spawnSync('/bin/sh', ['-c', `export XDG_STATE_HOME="${tempDir}"; ${snippet}`], { encoding: 'utf8' });
    
    assert.match(result.stdout + result.stderr, /dashboard nie dziala/, 'must show fallback');
    assert.match(result.stdout + result.stderr, /Headroom: Status/, 'must suggest Status command');
    assert.equal(result.status, 0, 'snippet must not fail');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('OPEN_SNIPPET uses runtime URL resolution — path with spaces', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'headroom-'));
  
  try {
    const stateDir = join(tempDir, 'path with spaces');
    const headroomDir = join(stateDir, 'orca-headroom');
    mkdirSync(headroomDir, { recursive: true });
    const urlFile = join(headroomDir, 'dashboard.url');
    writeFileSync(urlFile, 'http://127.0.0.1:9999/dash');
    
    const match = SCRIPT_FULL.match(/const OPEN_SNIPPET = '([^']+)'/);
    const snippet = match[1];
    
    const result = spawnSync('/bin/sh', ['-c', `export XDG_STATE_HOME="${stateDir}"; ${snippet}`], { encoding: 'utf8' });
    
    // Command may succeed (orca browser goto...) or fail (invalid command), but snippet should contain the right structure
    const output = result.stdout + result.stderr;
    const hasOrcaCommand = /orca.*browser.*goto/.test(output) || /browser.*goto/.test(output);
    const hasFallback = /dashboard nie dziala/.test(output);
    
    // Either the command structure appears, or the fallback runs (or both)
    assert.ok(hasOrcaCommand || hasFallback, 'snippet must attempt orca command or show fallback');
    assert.match(output, /127\.0\.0\.1:9999/, 'must use URL from file');
    assert.equal(/:[0-9]{4,5}/.test(snippet), false, 'snippet must not hardcode port');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('panel forbids all timer APIs — no polling', () => {
  const FORBIDDEN = ['setInterval', 'setTimeout', 'setImmediate', 'requestAnimationFrame', 'requestIdleCallback'];
  
  for (const api of FORBIDDEN) {
    const pattern = new RegExp(`\\b${api}\\s*\\(`);
    assert.equal(pattern.test(SCRIPT_FULL), false, `${api} forbidden — violates 30msg/10s limit`);
  }
});

test('panel forbids all network APIs', () => {
  const PATTERNS = [
    { p: /\bfetch\s*\(/, n: 'fetch with space' },
    { p: /\bfetch\(/, n: 'fetch without space' },
    { p: /\bXMLHttpRequest\b/, n: 'XMLHttpRequest' },
    { p: /\bEventSource\b/, n: 'EventSource' },
    { p: /\bWebSocket\b/, n: 'WebSocket' },
    { p: /navigator\.sendBeacon/, n: 'navigator.sendBeacon' },
  ];
  
  for (const { p, n } of PATTERNS) {
    assert.equal(p.test(SCRIPT_FULL), false, `${n} forbidden — sandbox constraint`);
  }
});

test('panel forbids all storage APIs', () => {
  const FORBIDDEN = ['localStorage', 'sessionStorage', 'indexedDB', 'openDatabase'];
  
  for (const api of FORBIDDEN) {
    const pattern = new RegExp(`\\b${api}\\b`);
    assert.equal(pattern.test(SCRIPT_FULL), false, `${api} forbidden — sandbox constraint`);
  }
});

test('panel has no external resources — data: allowed in img, forbidden in script and fetch', () => {
  // Absolute http/https forbidden everywhere
  assert.equal(/<(script|link|img)[^>]+(src|href)=["']https?:/.test(PANEL), false, 'no http/https');
  // Protocol-relative forbidden everywhere
  assert.equal(/<(script|link|img)[^>]+(src|href)=["']\/\//.test(PANEL), false, 'no protocol-relative');
  
  // Check all src/href attributes
  const srcHrefMatches = [...PANEL.matchAll(/<(script|link|img)[^>]+(?:src|href)=["']([^"']+)["']/g)];
  
  for (const match of srcHrefMatches) {
    const tag = match[1];
    const url = match[2];
    
    // data: allowed in img, forbidden in script/link
    if (url.startsWith('data:')) {
      assert.equal(tag, 'img', `data: URL only allowed in img, found in <${tag}>`);
    } else {
      // Any other URL should be relative and safe (but panel should have none)
      assert.fail(`Unexpected external resource in <${tag}>: ${url}`);
    }
  }
  
  // data: forbidden in fetch/XHR contexts in script
  assert.equal(/fetch\s*\(\s*["']data:/.test(SCRIPT_FULL), false, 'data: forbidden in fetch');
  assert.equal(/XMLHttpRequest[^]*\.open\([^)]*["']data:/.test(SCRIPT_FULL), false, 'data: forbidden in XHR');
});

test('status paragraph has ARIA live region semantics', () => {
  assert.match(PANEL, /role=["']status["']/, 'must have role="status"');
  assert.match(PANEL, /aria-live=["']polite["']/, 'must have aria-live="polite"');
  assert.match(PANEL, /aria-atomic=["']true["']/, 'must have aria-atomic="true"');
});

test('Cache description is complete per spec', () => {
  assert.match(PANEL, /Osobna pozycja w dashboardzie/, 'must start with required sentence');
  assert.match(PANEL, /prompt caching providera/, 'must mention prompt caching');
});
