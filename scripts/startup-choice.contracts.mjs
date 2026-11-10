import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trustScreen, startupChoice, answerStartup } from '../src/layers/startup-choice.ts';
import { namedProvider } from '../src/layers/router/v3.ts';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-startup-test-'));
const log = path.join(home, 'entry-log.jsonl');
const screen = `Accessing workspace:

/tmp/demo

Quick safety check: Is this a project you created or one you trust?
Claude Code'll be able to read, edit, and execute files here.

Security guide

  No, exit
❯ Yes, I trust this folder

Enter to confirm · Esc to cancel`;
let tail = screen;
let view = { surface: 'iterm', viewId: 'iterm:demo', tty: '/dev/ttys999', title: 'demo' };
const keys = [];
const surface = { listViews: async () => [view], screenTail: async () => tail, press: async (id, k) => { keys.push(k); tail = 'Working…'; } };
fs.writeFileSync(log, JSON.stringify({ ts: 1, outcome: { action: 'opened', viewId: view.viewId, provider: 'claude', cwd: '/tmp/demo' } }) + '\n');
try {
  assert.equal(namedProvider('启动 codex cli 帮我给示例项目添加搜索'), 'codex');
  assert.equal(namedProvider('启动 Claude 帮我检查示例'), 'claude');
  assert.equal(namedProvider('对比 codex 与 claude'), null);
  assert.equal(trustScreen(screen).selected, 1);
  assert.equal(trustScreen(screen.replace('Accessing workspace:', 'Example:')), null);
  assert.equal(trustScreen(screen + '\n❯ explain this example'), null);
  assert.equal(trustScreen(screen.replace('❯ Yes', 'Yes')), null);
  let c = await startupChoice(surface, log, view);
  assert.equal(c.cwd, '/tmp/demo');
  tail = screen.replace('/tmp/demo', '/tmp/other');
  assert.equal((await answerStartup(surface, log, view.viewId, c.fingerprint, 2)).action, 'failed');
  assert.equal(keys.length, 0);
  tail = screen;
  view = { ...view, tty: '/dev/ttys998' };
  assert.equal((await answerStartup(surface, log, view.viewId, c.fingerprint, 2)).action, 'failed');
  assert.equal(keys.length, 0);
  c = await startupChoice(surface, log, view);
  const results = await Promise.all([answerStartup(surface, log, view.viewId, c.fingerprint, 1), answerStartup(surface, log, view.viewId, c.fingerprint, 1)]);
  assert.equal(results.filter((r) => r.action === 'startup-answered').length, 1);
  assert.deepEqual(keys, [['up', 'enter']]);
  tail = screen;
  assert.equal((await answerStartup(surface, log, view.viewId, c.fingerprint, 2)).action, 'failed');
  assert.equal(keys.length, 1);
  fs.appendFileSync(log, JSON.stringify({ ts: 2, outcome: { action: 'opened', viewId: view.viewId, provider: 'claude', cwd: '/tmp/demo' } }) + '\n');
  c = await startupChoice(surface, log, view);
  assert.equal((await answerStartup(surface, log, view.viewId, c.fingerprint, 2)).action, 'startup-answered');
  assert.deepEqual(keys.at(-1), ['enter']);
  assert.equal(await startupChoice(surface, log, view), null);
  console.log('PASS startup trust: exact screen, explicit choices, stale screen/tty, duplicate requests, replay, provider intent');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
