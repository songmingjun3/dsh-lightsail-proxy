'use strict';
// The PAC mode must survive a tunnel restart: restartTunnel() re-renders the PAC
// from the persisted mode, so the parse used to read it back must agree with the
// exact comment line renderPac() writes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const start = source.indexOf('function renderPac(settings, options = {}) {');
const end = source.indexOf('let pacVersion = 1;', start);
assert.ok(start >= 0 && end > start, 'renderPac source boundaries');

const context = {
  settings: {},
  configModule: () => ({ splitRules: value => String(value || '').split(',').map(s => s.trim()).filter(Boolean) }),
};
vm.createContext(context);
vm.runInContext(`${source.slice(start, end)}\nglobalThis.renderPac = renderPac;`, context);
const { renderPac } = context;

// Mirror of the parse in currentMode(); kept literal so a change to either side
// breaks this test instead of silently re-enabling "all traffic via Lightsail".
const targetOf = pac => pac.match(/^\/\/ Other hosts\s*->\s*(.+)$/m)?.[1]?.trim();

const settings = { proxyHost: '127.0.0.1', proxyPort: 8088, fallbackProxyHost: '127.0.0.1', fallbackProxyPort: 7890, claudeDomains: 'claude.ai' };

test('PAC records the enabled mode target', () => {
  assert.equal(targetOf(renderPac(settings, { defaultProxy: '127.0.0.1:8088' })), 'PROXY 127.0.0.1:8088');
});

test('PAC records the fallback mode target', () => {
  assert.equal(targetOf(renderPac(settings, { defaultProxy: '127.0.0.1:7890' })), 'PROXY 127.0.0.1:7890');
});

test('PAC records DIRECT without the invalid PROXY prefix', () => {
  const target = targetOf(renderPac(settings, { defaultProxy: 'DIRECT' }));
  assert.equal(target, 'DIRECT');
  assert.ok(!/PROXY DIRECT/.test(renderPac(settings, { defaultProxy: 'DIRECT' })));
});

test('Claude hosts stay pinned in every mode', () => {
  for (const defaultProxy of ['127.0.0.1:8088', '127.0.0.1:7890', 'DIRECT']) {
    const pac = renderPac(settings, { defaultProxy });
    assert.ok(pac.includes('return "PROXY 127.0.0.1:8088";'), `claude pin missing for ${defaultProxy}`);
  }
});

test('default render (no option) is the enabled mode', () => {
  assert.equal(targetOf(renderPac(settings)), 'PROXY 127.0.0.1:8088');
});