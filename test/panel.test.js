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
const SCRIPT = SCRIPT_MATCH ? SCRIPT_MATCH[1] : '';

// Extract functions for isolated testing
const callFunctionMatch = SCRIPT.match(/function call\(action, params\) \{[\s\S]*?\n\}/);
const callFunction = callFunctionMatch ? callFunctionMatch[0] : '';

const loadTerminalsMatch = SCRIPT.match(/async function loadTerminals\(\) \{[\s\S]*?\n\}/);
const loadTerminals = loadTerminalsMatch ? loadTerminalsMatch[0] : '';

const failFunctionMatch = SCRIPT.match(/function fail\(error\) \{[\s\S]*?\n\}/);
const failFunction = failFunctionMatch ? failFunctionMatch[0] : '';

const setStatusMatch = SCRIPT.match(/function setStatus\(message\) \{[\s\S]*?\n\}/);
const setStatusFunction = setStatusMatch ? setStatusMatch[0] : '';

const sendToTerminalMatch = SCRIPT.match(/async function sendToTerminal\(text\) \{[\s\S]*?\n\}/);
const sendToTerminal = sendToTerminalMatch ? sendToTerminalMatch[0] : '';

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

test('loadTerminals handles null context — disables UI', async () => {
  const nodes = new Map();
  const messages = [];
  
  const mockEl = (id, props = {}) => {
    const el = { id, disabled: false, hidden: false, textContent: '', value: '', ...props };
    nodes.set(id, el);
    return el;
  };
  
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    Array,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
    document: {
      getElementById: (id) => nodes.get(id) || mockEl(id),
    },
    window: {
      addEventListener: () => {},
    },
    terminalSelect: mockEl('terminal'),
    openButton: mockEl('open'),
    printButton: mockEl('print'),
    statusLine: mockEl('status'),
    console,
  });
  
  runInContext(`
    ${callFunction}
    ${setStatusFunction}
    ${failFunction}
    ${loadTerminals}
  `, ctx);
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  // Simulate host response with null context
  const req = messages[0];
  runInContext(`
    const entry = pending.get('${req.requestId}');
    if (entry) {
      pending.delete('${req.requestId}');
      entry.resolve(null);
    }
  `, ctx);
  
  await promise;
  
  assert.equal(ctx.openButton.disabled, true);
  assert.equal(ctx.printButton.disabled, true);
  assert.equal(ctx.terminalSelect.disabled, true);
  assert.match(ctx.statusLine.textContent, /Brak otwartego terminala/);
});

test('loadTerminals handles empty terminals array — disables UI', async () => {
  const nodes = new Map();
  const messages = [];
  
  const mockEl = (id) => {
    const el = { id, disabled: false, textContent: '', value: '', append: () => {} };
    nodes.set(id, el);
    return el;
  };
  
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    Array,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
    document: {
      getElementById: (id) => nodes.get(id) || mockEl(id),
    },
    window: { addEventListener: () => {} },
    terminalSelect: mockEl('terminal'),
    openButton: mockEl('open'),
    printButton: mockEl('print'),
    statusLine: mockEl('status'),
    console,
  });
  
  runInContext(`${callFunction}\n${setStatusFunction}\n${failFunction}\n${loadTerminals}`, ctx);
  
  messages.length = 0;
  const promise = ctx.loadTerminals();
  
  const req = messages[0];
  runInContext(`
    const entry = pending.get('${req.requestId}');
    if (entry) {
      pending.delete('${req.requestId}');
      entry.resolve({ terminals: [] });
    }
  `, ctx);
  
  await promise;
  
  assert.equal(ctx.openButton.disabled, true);
  assert.equal(ctx.printButton.disabled, true);
  assert.match(ctx.statusLine.textContent, /Brak otwartego terminala/);
});

test('fail() handles unavailable error — session-lost state', () => {
  const mockEl = (id) => ({ id, disabled: false, textContent: '' });
  
  const ctx = createContext({
    Error,
    openButton: mockEl('open'),
    printButton: mockEl('print'),
    statusLine: mockEl('status'),
  });
  
  runInContext(`${setStatusFunction}\n${failFunction}`, ctx);
  
  runInContext(`fail(new Error('session-lost'))`, ctx);
  
  assert.equal(ctx.openButton.disabled, true);
  assert.equal(ctx.printButton.disabled, true);
  assert.match(ctx.statusLine.textContent, /wygasła/);
  assert.match(ctx.statusLine.textContent, /otwórz panel ponownie/);
});

test('fail() handles other errors — does not permanently disable', () => {
  const mockEl = (id) => ({ id, disabled: false, textContent: '' });
  
  const ctx = createContext({
    Error,
    openButton: mockEl('open'),
    printButton: mockEl('print'),
    statusLine: mockEl('status'),
  });
  
  runInContext(`${setStatusFunction}\n${failFunction}`, ctx);
  runInContext(`fail(new Error('something went wrong'))`, ctx);
  
  assert.equal(ctx.openButton.disabled, false, 'buttons not permanently disabled');
  assert.equal(ctx.statusLine.textContent, 'something went wrong', 'shows error message');
});

test('fail() with no error shows default message', () => {
  const mockEl = (id) => ({ id, disabled: false, textContent: '' });
  
  const ctx = createContext({
    Error,
    openButton: mockEl('open'),
    printButton: mockEl('print'),
    statusLine: mockEl('status'),
  });
  
  runInContext(`${setStatusFunction}\n${failFunction}`, ctx);
  
  runInContext(`fail()`, ctx);
  
  assert.equal(ctx.openButton.disabled, false);
  assert.match(ctx.statusLine.textContent, /Nie udało się/);
});
test('sendToTerminal never sends with empty terminalId', async () => {
  const messages = [];
  const mockEl = (id) => ({ id, value: '', textContent: '' });
  
  const ctx = createContext({
    Promise,
    Map,
    Set,
    Error,
    parent: { postMessage: (msg) => messages.push(msg) },
    pending: new Map(),
    nextRequestId: 1,
    terminalSelect: mockEl('terminal'),
    statusLine: mockEl('status'),
  });
  
  runInContext(`${callFunction}\n${setStatusFunction}\n${failFunction}\n${sendToTerminal}`, ctx);
  
  ctx.terminalSelect.value = '';
  
  messages.length = 0;
  await ctx.sendToTerminal('test');
  
  const sends = messages.filter(m => m.action === 'terminal.sendText');
  assert.equal(sends.length, 0, 'must not send with empty terminalId');
  assert.match(ctx.statusLine.textContent, /Wybierz terminal/);
});

test('OPEN_SNIPPET uses runtime URL resolution — missing file shows fallback', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'headroom-'));
  
  try {
    const match = SCRIPT.match(/const OPEN_SNIPPET = '([^']+)'/);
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
    
    const match = SCRIPT.match(/const OPEN_SNIPPET = '([^']+)'/);
    const snippet = match[1];
    
    const result = spawnSync('/bin/sh', ['-c', `export XDG_STATE_HOME="${stateDir}"; ${snippet}`], { encoding: 'utf8' });
    
    // Command may succeed (orca browser goto...) or fail (invalid command), but snippet should contain the right structure
    const output = result.stdout + result.stderr;
    const hasOrcaCommand = /orca.*browser.*goto/.test(output) || /browser.*goto/.test(output);
    const hasFallback = /dashboard nie dziala/.test(output);
    
    // Either the command structure appears, or the fallback runs (or both)
    assert.ok(hasOrcaCommand || hasFallback, 'snippet must attempt orca command or show fallback');
    assert.match(output, /127\.0\.0\.1:9999/, 'must use URL from file');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('panel forbids all timer APIs — no polling', () => {
  const FORBIDDEN = ['setInterval', 'setTimeout', 'setImmediate', 'requestAnimationFrame', 'requestIdleCallback'];
  
  for (const api of FORBIDDEN) {
    const pattern = new RegExp(`\\b${api}\\s*\\(`);
    assert.equal(pattern.test(SCRIPT), false, `${api} forbidden — violates 30msg/10s limit`);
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
    assert.equal(p.test(SCRIPT), false, `${n} forbidden — sandbox constraint`);
  }
});

test('panel forbids all storage APIs', () => {
  const FORBIDDEN = ['localStorage', 'sessionStorage', 'indexedDB', 'openDatabase'];
  
  for (const api of FORBIDDEN) {
    const pattern = new RegExp(`\\b${api}\\b`);
    assert.equal(pattern.test(SCRIPT), false, `${api} forbidden — sandbox constraint`);
  }
});

test('panel has no external resources — all inline', () => {
  assert.equal(/<(script|link|img)[^>]+(src|href)=["']https?:/.test(PANEL), false, 'no http/https');
  assert.equal(/<(script|link|img)[^>]+(src|href)=["']\/\//.test(PANEL), false, 'no protocol-relative');
  
  const matches = [...PANEL.matchAll(/<(?:script|link|img)[^>]+(?:src|href)=["']([^"']+)["']/g)];
  assert.equal(matches.length, 0, 'no external resources');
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
