// test/dashboard.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const HTML = readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../src/dashboard/app.css', import.meta.url), 'utf8');
const JS = readFileSync(new URL('../src/dashboard/app.js', import.meta.url), 'utf8');

test('dashboard nie ładuje niczego z sieci poza własnym originem', () => {
  // Whitelist: legitimate same-origin relative paths used by dashboard
  const ALLOWED_PATHS = ['api/stats', 'api/stream', 'app.js', 'app.css'];
  
  // Layer 1: Extract resource targets from different contexts (catches direct string literals)
  const extractTargets = {
    // JavaScript: fetch() and EventSource() string arguments
    js: (code) => {
      const targets = [];
      // Match fetch("..."), EventSource("..."), or new WebSocket("...")
      const fetchPattern = /(?:fetch|EventSource|WebSocket)\s*\(\s*['"]([^'"]+)['"]/g;
      for (const match of code.matchAll(fetchPattern)) {
        targets.push(match[1]);
      }
      // Match <script src="..."> in case of dynamic script injection
      const scriptPattern = /<script[^>]+src=["']([^"']+)["']/g;
      for (const match of code.matchAll(scriptPattern)) {
        targets.push(match[1]);
      }
      return targets;
    },
    
    // HTML: src and href attributes (quoted or unquoted)
    html: (code) => {
      const targets = [];
      // Match quoted: src="value" or src='value'
      const quotedPattern = /(?:src|href)=["']([^"']+)["']/g;
      for (const match of code.matchAll(quotedPattern)) {
        targets.push(match[1]);
      }
      // Match unquoted: src=value or src= value
      const unquotedPattern = /(?:src|href)=\s*([^\s"'>]+)/g;
      for (const match of code.matchAll(unquotedPattern)) {
        // Skip if already captured by quoted pattern (avoid duplicates)
        if (!match[1].startsWith('"') && !match[1].startsWith("'")) {
          targets.push(match[1]);
        }
      }
      return targets;
    },
    
    // CSS: url() and @import (but data: URLs are allowed for inline images)
    css: (code) => {
      const targets = [];
      const urlPattern = /(?:@import\s+|url\()\s*["']?([^"')]+)["']?\)?/g;
      for (const match of code.matchAll(urlPattern)) {
        targets.push(match[1]);
      }
      return targets;
    },
  };
  
  // Check if a target is external
  const isExternal = (target, allowDataUrls = false) => {
    // Scheme-relative URLs
    if (target.startsWith('//')) return true;
    // Absolute URLs
    if (/^(?:https?|wss?):\/\//.test(target)) return true;
    // data: URLs (forbidden in JS/HTML, allowed in CSS for inline images)
    if (target.startsWith('data:')) return !allowDataUrls;
    return false;
  };
  
  // Validate targets against allowlist and external URL rules
  const validateTargets = (targets, allowedPaths, allowDataUrls = false, context = '') => {
    const violations = [];
    for (const target of targets) {
      // data: URLs in CSS are allowed (inline images), skip all checks
      if (allowDataUrls && target.startsWith('data:')) {
        continue;
      }
      
      if (isExternal(target, allowDataUrls)) {
        violations.push(`${context}: external URL ${target}`);
      } else if (!allowedPaths.includes(target)) {
        violations.push(`${context}: unlisted path ${target}`);
      }
    }
    return violations;
  };
  
  // Layer 2: Raw source scan for external URLs (catches template literals, variables, property assignments)
  // Limitation: URLs assembled at runtime from fragments (e.g., `base + path`) cannot be detected statically.
  // The JavaScript comment heuristic (skipping `// comment` patterns) applies only to JS context, not HTML/CSS.
  // Unquoted HTML attributes are covered by layer 1 extraction (round 5).
  const scanRawUrls = (code, allowDataUrls = false, context = '') => {
    const violations = [];
    
    // Pattern for absolute HTTP(S)/WS(S) URLs: http://, https://, ws://, wss://
    const absolutePattern = /\b(?:https?|wss?):\/\/[^\s'")<>]+/gi;
    for (const match of code.matchAll(absolutePattern)) {
      violations.push(`${context}: raw absolute URL found: ${match[0]}`);
    }
    
    // Pattern for scheme-relative URLs: //host (but not line comments // in JavaScript)
    // Only match if followed by domain-like character sequence
    const schemeRelativePattern = /\/\/[a-zA-Z0-9][\w.-]+/g;
    for (const match of code.matchAll(schemeRelativePattern)) {
      // Skip if it looks like a JavaScript comment (only in JS context)
      // Comment heuristic: preceded by whitespace, followed by space or / or end
      let isComment = false;
      if (context === 'JS') {
        const before = code[match.index - 1] || '\n';
        const after = code[match.index + match[0].length] || '\n';
        isComment = /[\s\n]/.test(before) && /[\s\n/]/.test(after);
      }
      if (!isComment) {
        violations.push(`${context}: raw scheme-relative URL found: ${match[0]}`);
      }
    }
    
    // Pattern for data: URLs (forbidden in JS/HTML, allowed in CSS)
    if (!allowDataUrls) {
      const dataPattern = /\bdata:[^\s'")<>]+/gi;
      for (const match of code.matchAll(dataPattern)) {
        violations.push(`${context}: raw data: URL found: ${match[0]}`);
      }
    }
    
    return violations;
  };
  
  // Self-check: verify both layers catch forbidden patterns
  const testCases = [
    // Layer 1 (target extraction): existing coverage from round 3
    { code: 'fetch("https://example.com/api")', shouldDetect: true, desc: 'https:// URL (direct)' },
    { code: 'new WebSocket("wss://example.com")', shouldDetect: true, desc: 'wss:// URL (direct)' },
    { code: '<script src="https://cdn.example/evil.js"></script>', shouldDetect: true, desc: 'hosted script src (direct)' },
    { code: 'fetch("//cdn.example/x")', shouldDetect: true, desc: 'scheme-relative URL (direct)' },
    { code: 'fetch("http://127.0.0.1.evil.example/")', shouldDetect: true, desc: 'lookalike host (direct)' },
    { code: 'new WebSocket("ws://example.com")', shouldDetect: true, desc: 'ws:// URL (direct)' },
    { code: 'fetch("data:text/plain,evil")', shouldDetect: true, desc: 'data: URL in JS (direct)' },
    { code: 'fetch("api/stats")', shouldDetect: false, desc: 'allowed relative path api/stats' },
    { code: 'fetch("api/other")', shouldDetect: true, desc: 'unlisted relative path api/other' },
    { css: true, code: 'background: url(data:image/svg+xml,<svg></svg>)', shouldDetect: false, desc: 'data: URL in CSS (allowed)' },
    { code: '<script src="data:text/javascript,alert(1)"></script>', shouldDetect: true, desc: 'data: script src (forbidden)' },
    
    // Layer 2 (raw scan): new coverage for round 4
    { code: 'fetch(`https://example.com`)', shouldDetect: true, desc: 'template literal with https://' },
    { code: 'const endpoint = "https://example.com"; fetch(endpoint);', shouldDetect: true, desc: 'variable indirection with https://' },
    { code: 'el.src = "https://example.com/x.js"', shouldDetect: true, desc: 'property assignment with https://' },
    
    // Round 5: Unquoted HTML attributes and JS comment heuristic preservation
    { code: '<script src= //cdn.example/x.js></script>', shouldDetect: true, desc: 'unquoted scheme-relative with space (HTML bypass)' },
    { code: '<script src=//cdn.example/x.js></script>', shouldDetect: true, desc: 'unquoted scheme-relative no space (HTML bypass)' },
    { js: true, code: '// see api/stats for the shape', shouldDetect: false, desc: 'genuine JS line comment (heuristic preserved)' },
  ];
  
  for (const testCase of testCases) {
    let violations;
    if (testCase.css) {
      const targets = extractTargets.css(testCase.code);
      const layer1 = validateTargets(targets, ALLOWED_PATHS, true, 'CSS');
      const layer2 = scanRawUrls(testCase.code, true, 'CSS');
      violations = [...layer1, ...layer2];
    } else if (testCase.js) {
      const jsTargets = extractTargets.js(testCase.code);
      const layer1 = validateTargets(jsTargets, ALLOWED_PATHS, false, 'JS');
      const layer2 = scanRawUrls(testCase.code, false, 'JS');
      violations = [...layer1, ...layer2];
    } else {
      const jsTargets = extractTargets.js(testCase.code);
      const htmlTargets = extractTargets.html(testCase.code);
      const layer1 = [
        ...validateTargets(jsTargets, ALLOWED_PATHS, false, 'JS'),
        ...validateTargets(htmlTargets, ALLOWED_PATHS, false, 'HTML'),
      ];
      const layer2 = scanRawUrls(testCase.code, false, 'HTML');
      violations = [...layer1, ...layer2];
    }
    
    if (testCase.shouldDetect) {
      assert.equal(violations.length > 0, true, `detector should flag: ${testCase.desc} in "${testCase.code}"`);
    } else {
      assert.equal(violations.length, 0, `detector should allow: ${testCase.desc} in "${testCase.code}", got: ${violations.join('; ')}`);
    }
  }
  
  // Validate actual files with both layers
  // Layer 1: Target extraction and validation
  const jsTargets = extractTargets.js(JS);
  const jsLayer1Violations = validateTargets(jsTargets, ALLOWED_PATHS, false, 'JS');
  
  const htmlTargets = extractTargets.html(HTML);
  const htmlLayer1Violations = validateTargets(htmlTargets, ALLOWED_PATHS, false, 'HTML');
  
  const cssTargets = extractTargets.css(CSS);
  const cssLayer1Violations = validateTargets(cssTargets, ALLOWED_PATHS, true, 'CSS');
  
  // Layer 2: Raw URL scanning
  const jsLayer2Violations = scanRawUrls(JS, false, 'JS');
  const htmlLayer2Violations = scanRawUrls(HTML, false, 'HTML');
  const cssLayer2Violations = scanRawUrls(CSS, true, 'CSS');
  
  // Combine violations from both layers
  const allViolations = [
    ...jsLayer1Violations,
    ...htmlLayer1Violations,
    ...cssLayer1Violations,
    ...jsLayer2Violations,
    ...htmlLayer2Violations,
    ...cssLayer2Violations,
  ];
  
  assert.equal(allViolations.length, 0, `External URL violations: ${allViolations.join('; ')}`);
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
