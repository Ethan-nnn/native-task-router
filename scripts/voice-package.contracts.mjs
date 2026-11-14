// Pass a packaged .app; uses its Electron without opening a window or microphone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { verifyVoiceRuntime } = require('../build/verify-voice.cjs');
const app = path.resolve(process.argv[2]);
verifyVoiceRuntime(app);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-voice-package-'));
try {
  const fixture = path.join(temp, 'Fixture.app');
  const macos = path.join(fixture, 'Contents', 'MacOS');
  const modules = path.join(fixture, 'Contents', 'Resources', 'app', 'node_modules');
  fs.mkdirSync(macos, { recursive: true });
  fs.mkdirSync(modules, { recursive: true });
  fs.symlinkSync(path.join(app, 'Contents', 'MacOS', path.basename(app, '.app')), path.join(macos, 'Fixture'));
  const shippedModules = path.join(app, 'Contents', 'Resources', 'app', 'node_modules');
  fs.symlinkSync(path.join(shippedModules, 'sherpa-onnx-node'), path.join(modules, 'sherpa-onnx-node'));
  const failed = spawnSync(process.execPath, ['build/verify-voice.cjs', fixture], { encoding: 'utf8' });
  assert.notEqual(failed.status, 0, 'missing platform package must fail the build');
  assert.match(failed.stderr, /Cannot find module.*sherpa-onnx-darwin-arm64\/sherpa-onnx.node/);
  fs.symlinkSync(path.join(shippedModules, 'sherpa-onnx-darwin-arm64'), path.join(modules, 'sherpa-onnx-darwin-arm64'));
  verifyVoiceRuntime(fixture);
  console.log('PASS packaged voice contracts: shipped runtime, missing platform rejection, complete platform recovery');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
