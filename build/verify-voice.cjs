const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

// Exercise the shipped runtime, without development checkout lookup paths.
function verifyVoiceRuntime(app) {
  const resources = path.join(app, 'Contents', 'Resources', 'app');
  const executable = path.join(app, 'Contents', 'MacOS', path.basename(app, '.app'));
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  for (const key of Object.keys(env)) {
    if (/^(?:DYLD_|LD_LIBRARY_PATH$|NODE_PATH$|NODE_OPTIONS$|PWD$)/.test(key)) delete env[key];
  }
  const probe = `
    const path = require('node:path');
    const root = process.argv[1];
    // Load directly first: upstream's wrapper suppresses the useful dlopen error.
    require(path.join(root, 'node_modules', 'sherpa-onnx-' + process.platform + '-' + process.arch, 'sherpa-onnx.node'));
    const sherpa = require(path.join(root, 'node_modules', 'sherpa-onnx-node'));
    const result = new sherpa.LinearResampler(16000, 8000).flush(new Float32Array(1600));
    if (!result.length) throw new Error('Packaged speech resampler produced no samples');
    console.log('PASS packaged speech runtime: ' + result.length + ' samples');
  `;
  execFileSync(executable, ['-e', probe, resources], { cwd: os.tmpdir(), env, stdio: 'inherit', timeout: 30000 });
}
module.exports = { verifyVoiceRuntime };
if (require.main === module) verifyVoiceRuntime(path.resolve(process.argv[2]));
