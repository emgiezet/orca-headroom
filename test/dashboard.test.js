// test/dashboard.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const HTML = readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../src/dashboard/app.css', import.meta.url), 'utf8');
const JS = readFileSync(new URL('../src/dashboard/app.js', import.meta.url), 'utf8');

test('dashboard nie ładuje niczego z sieci poza własnym originem', () => {
  // Check for scheme+authority URLs, excluding line-start comments
  const urlInCode = (text) => {
    // Remove JS comments first
    const withoutComments = text.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    // Check for http://, https://, or // (scheme-relative)
    return /(?:https?:)?\/\//.test(withoutComments);
  };
  
  assert.equal(urlInCode(HTML), false, 'external URL in HTML');
  assert.equal(urlInCode(CSS), false, 'external URL in CSS');
  assert.equal(urlInCode(JS), false, 'external URL in JS');
  
  // Verify HTML src/href are same-origin or relative
  const srcHrefRegex = /(?:src|href)=["']([^"']+)["']/g;
  for (const match of HTML.matchAll(srcHrefRegex)) {
    const url = match[1];
    assert.equal(url.startsWith('http://') || url.startsWith('https://') || url.startsWith('//'), false, `external resource: ${url}`);
  }
  
  // Verify CSS has no @import or url() with external resources
  const cssUrlRegex = /(?:@import|url\()\s*["']?([^"')]+)["']?\)?/g;
  for (const match of CSS.matchAll(cssUrlRegex)) {
    const url = match[1];
    assert.equal(url.startsWith('http://') || url.startsWith('https://') || url.startsWith('//'), false, `external CSS resource: ${url}`);
  }
  
  // No external scripts beyond app.js
  assert.equal(/<script[^>]+src=/.test(HTML.replace('src="app.js"', '')), false, 'external script tag');
});
test('dashboard konsumuje SSE i endpoint statystyk relatywnie', () => {
  assert.match(JS, /EventSource\('api\/stream'\)|EventSource\("api\/stream"\)/);
  assert.match(JS, /['"]api\/stats['"]/);
});

test('gęstość jest pamiętana w localStorage', () => {
  assert.match(JS, /orca-headroom-density/);
});

test('cache jest opisany jako prompt caching providera', () => {
  assert.match(HTML + JS, /prompt caching/i);
});

test('brakujące wartości ukrywają element, nie renderują zera — behavioral', () => {
  const nodes = new Map();
  
  const mockElement = (id) => {
    const el = {
      id,
      hidden: false,
      textContent: '',
      dataset: {},
      addEventListener: () => {},
    };
    nodes.set(id, el);
    return el;
  };
  
  const sandbox = {
    document: {
      getElementById: (id) => nodes.get(id) || mockElement(id),
      documentElement: mockElement('root'),
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    fetch: () => Promise.reject(new Error('no network')),
    EventSource: class {
      addEventListener() {}
    },
    console,
  };
  
  const context = createContext(sandbox);
  runInContext(JS, context);
  
  // Test headline with null tokensRemoved
  const snapshotWithNull = {
    mode: 'proxy',
    warnings: [],
    headline: { tokensRemoved: null, percent: null, liveEvents: 0, liveTokens: null },
    compressionUsd: null,
    session: null,
    cache: null,
    models: [],
    clients: [],
    history: [],
    lastActivityMs: Date.now(),
  };
  
  context.render(snapshotWithNull);
  
  const tokensNode = nodes.get('tokens');
  assert.equal(tokensNode.hidden, true, 'tokens node should be hidden when value is null');
  assert.equal(tokensNode.textContent.includes('null'), false, 'textContent should not contain "null"');
  assert.equal(tokensNode.textContent.includes('undefined'), false, 'textContent should not contain "undefined"');
  assert.equal(tokensNode.textContent.includes('NaN'), false, 'textContent should not contain "NaN"');
  
  const percentNode = nodes.get('percent');
  assert.equal(percentNode.hidden, true, 'percent node should be hidden when value is null');
  
  const compressionNode = nodes.get('compression');
  assert.equal(compressionNode.hidden, true, 'compression node should be hidden when value is null');
});

test('history rendering with invalid points — behavioral', () => {
  const nodes = new Map();
  const canvasCalls = { fillRect: [], clearRect: [] };
  
  const mockElement = (id) => {
    const el = {
      id,
      hidden: false,
      textContent: '',
      dataset: {},
      addEventListener: () => {},
    };
    nodes.set(id, el);
    return el;
  };
  
  const sandbox = {
    document: {
      getElementById: (id) => {
        if (id === 'history') {
          return {
            width: 720,
            height: 120,
            getContext: () => ({
              clearRect: (...args) => {
                canvasCalls.clearRect.push(args);
                args.forEach((val) => assert.equal(Number.isFinite(val), true, `clearRect received non-finite: ${val}`));
              },
              fillRect: (...args) => {
                canvasCalls.fillRect.push(args);
                args.forEach((val) => assert.equal(Number.isFinite(val), true, `fillRect received non-finite: ${val}`));
              },
              set fillStyle(val) {},
            }),
          };
        }
        return nodes.get(id) || mockElement(id);
      },
      documentElement: mockElement('root'),
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    fetch: () => Promise.reject(new Error('no network')),
    EventSource: class {
      addEventListener() {}
    },
    console,
  };
  
  const context = createContext(sandbox);
  runInContext(JS, context);
  
  // Test 1: empty history
  canvasCalls.fillRect = [];
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: [], lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, true, 'history block should be hidden for empty array');
  assert.equal(canvasCalls.fillRect.length, 0, 'no canvas drawing for empty history');
  
  // Test 2: single valid point
  canvasCalls.fillRect = [];
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: [{ ts: 1, tokensRemoved: 50 }], lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, false, 'history block should be visible for valid points');
  assert.equal(canvasCalls.fillRect.length > 0, true, 'canvas should draw bars for valid points');
  
  // Test 3: more points than canvas width
  canvasCalls.fillRect = [];
  const manyPoints = Array.from({ length: 1000 }, (_, i) => ({ ts: i, tokensRemoved: i % 100 }));
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: manyPoints, lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, false, 'history block should be visible');
  assert.equal(canvasCalls.fillRect.length <= 720, true, 'downsampling should limit bars to canvas width');
  
  // Test 4: point with null tokensRemoved
  canvasCalls.fillRect = [];
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: [{ ts: 1, tokensRemoved: null }], lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, true, 'history block should be hidden when all points are null');
  assert.equal(canvasCalls.fillRect.length, 0, 'no canvas drawing for null-only history');
  
  // Test 5: point missing tokensRemoved field
  canvasCalls.fillRect = [];
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: [{ ts: 1 }], lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, true, 'history block should be hidden when points lack tokensRemoved');
  assert.equal(canvasCalls.fillRect.length, 0, 'no canvas drawing for incomplete points');
  
  // Test 6: mixed valid and invalid points
  canvasCalls.fillRect = [];
  context.render({ warnings: [], headline: { tokensRemoved: 100, liveEvents: 0 }, session: null, cache: null, models: [], clients: [], history: [{ ts: 1, tokensRemoved: 50 }, { ts: 2, tokensRemoved: null }, { ts: 3, tokensRemoved: 30 }], lastActivityMs: Date.now() });
  assert.equal(nodes.get('history-block').hidden, false, 'history block should be visible when some points are valid');
  assert.equal(canvasCalls.fillRect.length > 0, true, 'canvas should draw bars for valid points only');
});
