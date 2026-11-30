'use strict';
// Behavioral tests for PID identity checks: a stale/reused PID must never be
// mistaken for our tunnel, and an unrelated bridge from another install must
// not be adopted or killed just because it shares a script filename.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const BRIDGE_SCRIPT = path.join(__dirname, 'lib', 'http-socks-bridge.cjs').replace(/\\/g, '/').toLowerCase();
const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const start = source.indexOf('function normalizeCommandLine(command) {');
const end = source.indexOf('async function commandLineOf(pid) {', start);
assert.ok(start >= 0 && end > start, 'pid identity source boundaries');
const functions = source.slice(start, end);

const context = {
  BRIDGE_SCRIPT: path.join(__dirname, 'lib', 'http-socks-bridge.cjs'),
  String, RegExp,
};
vm.createContext(context);
vm.runInContext(`${functions}\nglobalThis.api = { normalizeCommandLine, isOurCommandLine };`, context);
const { normalizeCommandLine, isOurCommandLine } = context.api;

const settings = {
  socksHost: '127.0.0.1',
  socksPort: 1080,
  keyPath: 'C:\\Users\\example\\.ssh\\lightsail.pem',
  ec2Host: '203.0.113.10',
};
const sshCmd = `C:\\Windows\\System32\\OpenSSH\\ssh.EXE -N -D 127.0.0.1:1080 -i C:\\Users\\example\\.ssh\\lightsail.pem -o BatchMode=yes ubuntu@203.0.113.10`;
const bridgeCmd = `C:\\node\\node.exe ${path.join(__dirname, 'lib', 'http-socks-bridge.cjs')}`;

test('normalizeCommandLine canonicalizes quotes and separators', () => {
  assert.equal(normalizeCommandLine('"C:\\A\\B.EXE" -x'), 'c:/a/b.exe -x');
});

test('our ssh command is recognized across quoting and case', () => {
  assert.equal(isOurCommandLine('ssh', sshCmd, settings), true);
  assert.equal(isOurCommandLine('ssh', sshCmd.replace('ssh.EXE', 'ssh.exe').replace(/-D/g, '-d'), settings), true);
});

test('unrelated ssh command with same reused pid is rejected', () => {
  const foreign = `C:\\Windows\\System32\\OpenSSH\\ssh.EXE -T -v -o ServerAliveInterval=15 myserver "sh -c codex"`;
  assert.equal(isOurCommandLine('ssh', foreign, settings), false);
  // Same -D port but different host/key must also be rejected.
  const wrongTarget = sshCmd.replace('203.0.113.10', '1.2.3.4');
  assert.equal(isOurCommandLine('ssh', wrongTarget, settings), false);
  const wrongKey = sshCmd.replace('lightsail.pem', 'other.pem');
  assert.equal(isOurCommandLine('ssh', wrongKey, settings), false);
});

test('bridge from another install sharing the filename is rejected', () => {
  assert.equal(isOurCommandLine('bridge', bridgeCmd, settings), true);
  const foreign = `C:\\node\\node.exe E:\\OtherPlugin\\lib\\http-socks-bridge.cjs`;
  assert.equal(isOurCommandLine('bridge', foreign, settings), false);
  // Process that merely mentions the filename in an argument is not ours.
  assert.equal(isOurCommandLine('bridge', `more http-socks-bridge.cjs`, settings), false);
});

test('empty or unavailable command line fails safe', () => {
  assert.equal(isOurCommandLine('ssh', '', settings), false);
  assert.equal(isOurCommandLine('bridge', undefined, settings), false);
});
