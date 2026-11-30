'use strict';
// Isolated behavioral tests for the actual watchdog functions, with all I/O stubbed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, 'index.js'), 'utf8');
const start = source.indexOf('  function resetGuardState(reason) {');
const end = source.indexOf('  async function fallbackClients()', start);
assert.ok(start >= 0 && end > start, 'watchdog source boundaries');
const functions = source.slice(start, end);

function harness() {
  const state = { socks: true, bridge: true, egress: true, watch: true, releases: 0, starts: 0, now: 0, gate: null };
  const context = {
    state, Date: class extends Date { static now() { return state.now; } },
    settings: () => ({ socksHost: 's', socksPort: 1, proxyHost: 'b', proxyPort: 2 }),
    shouldWatch: () => state.watch,
    portOpen: async host => { if (state.gate) await state.gate; return host === 's' ? state.socks : state.bridge; },
    confirmEgress: async () => { if (!state.egress) throw Error('egress down'); return '1.2.3.4'; },
    releasePid: async kind => { state.releases++; if (kind === 'ssh') state.socks = false; else state.bridge = false; },
    startSsh: async () => { state.starts++; if (state.failStart) throw Error('start failed'); state.socks = true; },
    startBridge: async () => { state.bridge = true; },
    sleep: async () => {}, appendLog: () => {}, errorOf: e => String(e),
    ctx: { setInterval: fn => { state.tick = fn; return 1; } },
  };
  vm.createContext(context);
  vm.runInContext(`let blocked = false, guardFailures = 0, reconnecting = false, watchdog = null;
    let guardRunning = false, guardPaused = false, guardDone = Promise.resolve(), guardEpoch = 0;
    let blockedRetries = 0, nextBlockedRetryAt = 0;
    const blockedRetryDelay = n => Math.min(300000, 30000 * 2 ** Math.max(0, n - 1));
    async function block() { blocked = true; }
    async function unblock() { blocked = false; guardFailures = 0; }
    ${functions}
    globalThis.api = { guardCheck, startWatchdog, resetGuardState,
      pause: () => { guardPaused = true; resetGuardState(); },
      done: () => guardDone,
      status: () => ({ blocked, guardFailures, nextBlockedRetryAt, blockedRetries }) };`, context);
  return { state, ...context.api };
}

test('missing SOCKS and bridge each rebuild after consecutive failures', async () => {
  for (const key of ['socks', 'bridge']) {
    const h = harness(); h.state[key] = false;
    await h.guardCheck(); await h.guardCheck(); assert.equal(h.state.starts, 0);
    await h.guardCheck(); assert.equal(h.state.starts, 1); assert.equal(h.state.releases, 2);
  }
});

test('sustained egress failure reconnects, blocks, and retries with backoff', async () => {
  const h = harness(); h.state.egress = false; h.state.failStart = true;
  await h.guardCheck(); await h.guardCheck(); await h.guardCheck();
  assert.equal(h.status().blocked, true); assert.equal(h.state.starts, 1);
  await h.guardCheck(); assert.equal(h.state.starts, 1);
  h.state.now = 30000; await h.guardCheck(); assert.equal(h.state.starts, 2);
  assert.equal(h.status().nextBlockedRetryAt, 90000);
  h.state.now = 90000; h.state.failStart = false; h.state.egress = true;
  await h.guardCheck(); assert.equal(h.status().blocked, false); assert.equal(h.state.starts, 3);
});

test('overlapping ticks serialize and invalidated probe cannot reconnect after stop', async () => {
  const h = harness(); h.state.socks = false;
  let release; h.state.gate = new Promise(resolve => { release = resolve; });
  const pending = h.guardCheck(); await h.guardCheck();
  h.state.watch = false; h.pause(); release(); await pending; await h.done();
  assert.equal(h.state.starts, 0); assert.equal(h.status().guardFailures, 0);
});
