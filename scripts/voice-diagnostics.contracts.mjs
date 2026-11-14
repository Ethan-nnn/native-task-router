import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const script = fs.readFileSync(new URL('../entry/mic.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
async function capture(enabled) {
  const reports = [], intervals = [];
  const track = { readyState: 'live', muted: false, enabled: true };
  let context, processor, forwarded;
  const sandbox = {
    window: { ntr: {
      micDiagnosticsEnabled: async () => enabled,
      micDiagnostic: (data) => reports.push(data),
      micData: (data) => { forwarded = data; },
      micError: () => assert.fail('unexpected microphone error'),
    } },
    navigator: { mediaDevices: { getUserMedia: async () => ({ getAudioTracks: () => [track] }) } },
    AudioContext: class {
      constructor() { context = this; this.state = 'running'; this.sampleRate = 16000; this.destination = {}; }
      createMediaStreamSource() { return { connect() {} }; }
      createScriptProcessor() { processor = { connect() {} }; return processor; }
    },
    setInterval: (cb) => intervals.push(cb), Int16Array, Math,
  };
  await vm.runInNewContext(script, sandbox);
  const feed = (values) => processor.onaudioprocess({ inputBuffer: { getChannelData: () => values } });
  feed(new Float32Array([0, 0, 0, 0]));
  assert.equal(forwarded.byteLength, 8);
  if (!enabled) { assert.equal(intervals.length, 0); assert.equal(reports.length, 0); return; }
  intervals[0]();
  assert.equal(reports.at(-1).peak, 0);
  assert.equal(reports.at(-1).chunks, 1);
  feed(new Float32Array([0.5, -0.5])); intervals[0]();
  assert.equal(reports.at(-1).peak, 0.5); assert.equal(reports.at(-1).rms, 0.5);
  context.state = 'suspended'; track.muted = true; intervals[0]();
  assert.equal(reports.at(-1).context, 'suspended'); assert.equal(reports.at(-1).chunks, 0);
  track.readyState = 'ended'; intervals[0](); assert.equal(reports.at(-1).track, 'ended');
  const allowed = ['context','track','muted','enabled','rate','chunks','samples','peak','rms'];
  for (const report of reports) assert.ok(Object.keys(report).every((k) => allowed.includes(k)));
}
const os = await import('node:os');
const path = await import('node:path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-voice-diagnostics-'));
try {
  const main = fs.readFileSync(new URL('../entry/main.cjs', import.meta.url), 'utf8');
  const section = main.slice(main.indexOf('const voiceDiagnostics ='), main.indexOf('// 唤醒词：3～6'));
  for (const enabled of [false, true]) {
    const handlers = {}, sender = {};
    vm.runInNewContext(section, { process: { env: { NTR_VOICE_DIAGNOSTICS: enabled ? '1' : '0' } }, fs, path, NTR_HOME: temp, micWin: { webContents: sender }, ipcMain: { handle() {}, on: (name, cb) => { handlers[name] = cb; } } });
    handlers['mic-diagnostic']({ sender }, { context: 'running', chunks: 2, samples: 4096, peak: 0.1, rms: 0.02, text: 'must not persist', token: 'must not persist' });
    const file = path.join(temp, 'cache', 'voice-diagnostic.jsonl');
    assert.equal(fs.existsSync(file), enabled);
    if (enabled) {
      const record = JSON.parse(fs.readFileSync(file, 'utf8').trim());
      assert.equal(record.phase, 'capture'); assert.equal(record.chunks, 2);
      assert.equal(record.text, undefined); assert.equal(record.token, undefined);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  }
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
{
  const source = fs.readFileSync(new URL('../entry/main.cjs', import.meta.url), 'utf8');
  const beforeQuit = source.match(/app.on\('before-quit', (.*)\);/)[1];
  const exit = source.match(/child.on\('exit', (.*)\);/)[1];
  for (const intentional of [false, true]) {
    let failures = 0;
    const child = {}, scope = { voice: 'on', listener: child, child, stderr: '', trace() {}, voiceDiagnostic() {}, voiceFailed: () => failures++ };
    if (intentional) vm.runInNewContext(`(${beforeQuit})()`, scope);
    vm.runInNewContext(`(${exit})(0)`, scope);
    assert.equal(failures, intentional ? 0 : 1, 'only unexpected worker exits disable voice wake');
  }
}
await capture(false);
await capture(true);
console.log('PASS voice diagnostics: disabled default, silent/active PCM, suspended context, ended track, numeric/status fields only');
// Optional real worker check; the supplied Electron runs in Node mode, without opening a window.
if (process.argv[2]) {
  const { spawn } = await import('node:child_process');
  const path = await import('node:path');
  const child = spawn(path.resolve(process.argv[2]), [new URL('../satellite/listen.mjs', import.meta.url).pathname, '--stdin', '--events'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NTR_VOICE_DIAGNOSTICS: '1', NTR_VOICE_DEBUG: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => {
      let out = '', received = false;
      const timer = setTimeout(() => reject(new Error('Worker diagnostics timed out')), 15000);
      child.on('error', reject);
      child.stdout.on('data', (b) => {
        out += b;
        while (out.includes('\n')) {
          const end = out.indexOf('\n'), line = out.slice(0, end); out = out.slice(end + 1);
          const event = JSON.parse(line);
          if (event.ev !== 'diagnostic') return reject(new Error('Synthetic silence must not produce wake events'));
          if (event.samples > 0) {
            try { assert.equal(event.samples, 32000); assert.ok(event.chunks > 0); assert.equal(event.peak, 0); }
            catch (e) { reject(e); return; }
            received = true; child.stdin.end();
          }
        }
      });
      child.stderr.resume(); // Never persist recognition logs.
      child.on('exit', (code) => { clearTimeout(timer); if (received && code === 0) resolve(); else reject(new Error(`Worker exited ${code} without input diagnostics`)); });
      child.stdin.write(Buffer.alloc(64000));
    });
    console.log('PASS actual worker: 32000 silent samples received, no recognition text or wake events');
  } finally { child.kill(); }
}
