// 可配置 agent（src/layers/agents.ts）离线契约：只读写临时 NTR_HOME，不启动任何原生 CLI、终端或模型。
// 用法：node scripts/layers-agents.contracts.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-agents-'));
process.env.NTR_HOME = path.join(root, 'ntr');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');

const { loadAgents, applyAgent, matchAgentInText, rememberSessionAgent, lookupSessionAgent } = await import('../src/layers/agents.ts');
const { claude } = await import('../src/layers/providers/claude.ts');
const { codex } = await import('../src/layers/providers/codex.ts');

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name} :: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
  }
};
const home = (name, settings) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (settings !== undefined) fs.writeFileSync(path.join(dir, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  return dir;
};
const ids = (r) => r.agents.map((a) => a.id);

// ---------- loadAgents：内置置前、丢弃非法与重复 ----------
const BUILTINS = [
  { id: 'claude', label: 'claude', argv: ['claude'], basedOn: 'claude' },
  { id: 'codex', label: 'codex', argv: ['codex'], basedOn: 'codex' },
];
check('无 settings.json → 只有内置两个', loadAgents(home('empty')), { agents: BUILTINS });
check('settings.json 损坏 → 只有内置两个', loadAgents(home('broken', '{oops')), { agents: BUILTINS });
const LANE = { id: 'lane-a', label: 'Lane A', argv: ['mytool', 'lane-a'], basedOn: 'claude' };
const SCRIBE = { id: 'scribe', label: 'Scribe', argv: ['scribe-cli', '--fast'], basedOn: 'none' };
const cfg = home('cfg', {
  hotkey: 'Control+Alt+Space',
  agents: [
    { id: 'claude', label: '冒名的 claude', argv: ['other'], basedOn: 'claude' },
    LANE,
    { id: 'empty-argv', label: 'x', argv: [], basedOn: 'claude' },
    { id: 'blank-bin', label: 'x', argv: [' '], basedOn: 'claude' },
    { id: 'bad-base', label: 'x', argv: ['tool'], basedOn: 'gemini' },
    { id: 'lane-a', label: '重复', argv: ['dup'], basedOn: 'codex' },
    { id: 'no-label', argv: ['tool2'], basedOn: 'codex' },
    SCRIBE,
  ],
  defaultAgent: 'lane-a',
});
const loaded = loadAgents(cfg);
check('内置置前，与内置冲突/argv 为空/basedOn 非法/重复的条目被丢弃', ids(loaded), ['claude', 'codex', 'lane-a', 'no-label', 'scribe']);
check('内置 claude 不被用户条目覆盖', loaded.agents[0], BUILTINS[0]);
check('自定义条目原样保留', loaded.agents[2], LANE);
check('缺 label 时用 id', loaded.agents[3].label, 'no-label');
check('defaultAgent 指向存在的 agent 时返回', loaded.defaultAgent, 'lane-a');
check('defaultAgent 指向不存在的 agent → 不返回', loadAgents(home('bad-default', { agents: [LANE], defaultAgent: 'gone' })).defaultAgent, undefined);
check('defaultAgent 可以是内置', loadAgents(home('builtin-default', { defaultAgent: 'codex' })).defaultAgent, 'codex');

// ---------- applyAgent：只换开头的二进制，其余（含 -r / resume）原样保留 ----------
const body = '修一下 "引号" $HOME\n第二行 --flag';
const claudeAgent = BUILTINS[0];
const codexLane = { id: 'cx', label: 'cx', argv: ['mywrap', 'codex-lane'], basedOn: 'codex' };
check('内置 agent：argv 与原生完全一致', applyAgent(claudeAgent, claude.newArgv(body)), claude.newArgv(body));
check('claude 新建', applyAgent(LANE, claude.newArgv(body), 'new', body), ['mytool', 'lane-a', body]);
check('claude 续接保留 -r <id>', applyAgent(LANE, claude.resumeArgv('S1', body), 'resume'), ['mytool', 'lane-a', '-r', 'S1', body]);
check('claude 分叉保留 -r <id> --fork-session', applyAgent(LANE, claude.forkArgv('S1', body), 'fork'), ['mytool', 'lane-a', '-r', 'S1', '--fork-session', body]);
check('codex 新建', applyAgent(codexLane, codex.newArgv(body), 'new', body), ['mywrap', 'codex-lane', body]);
check('codex 续接保留 resume <id>', applyAgent(codexLane, codex.resumeArgv('T1', body), 'resume'), ['mywrap', 'codex-lane', 'resume', 'T1', body]);
check('codex 分叉保留 -c 与 fork <id>', applyAgent(codexLane, codex.forkArgv('T1', body), 'fork'), ['mywrap', 'codex-lane', '-c', 'check_for_update_on_startup=false', 'fork', 'T1', body]);
check('basedOn none 新建：agent.argv + 正文', applyAgent(SCRIBE, [], 'new', body), ['scribe-cli', '--fast', body]);
check('basedOn none 新建且正文为空：不追加空参数', applyAgent(SCRIBE, [], 'new', ''), ['scribe-cli', '--fast']);
check('basedOn none 拒绝续接', applyAgent(SCRIBE, claude.resumeArgv('S1', body), 'resume'), null);
check('basedOn none 拒绝分叉', applyAgent(SCRIBE, claude.forkArgv('S1', body), 'fork'), null);

// ---------- matchAgentInText：整词、忽略大小写、不误伤 ----------
const all = loaded.agents;
const m = (t) => matchAgentInText(t, all)?.id ?? null;
check('按 id 命中', m('用 lane-a 修一下登录页'), 'lane-a');
check('按 label 命中（忽略大小写）', m('let lane a handle the parser'), 'lane-a');
check('中文紧挨着也命中', m('让scribe写个周报'), 'scribe');
check('句末标点不挡', m('交给 Scribe.'), 'scribe');
check('不命中更长的词', m('scribes are busy'), null);
check('不命中带连字符的变体', m('看下 lane-ab 的日志'), null);
check('不命中路径/文件名里的片段', m('打开 docs/scribe 和 scribe.ts'), null);
check('没有点名 → null', m('修一下登录页的样式'), null);
check('内置 claude/codex 不在这里认', m('用 codex 跑一下测试'), null);
check('同时点名两个自定义 agent → null', m('lane-a 和 scribe 都看看'), null);
const short = [...BUILTINS, { id: 'q', label: 'Q', argv: ['q'], basedOn: 'claude' }];
check('长度 <2 的名字不参与匹配', matchAgentInText('q 看一下', short), null);

// ---------- session-agents.json：读写、缺失回退、内置不写 ----------
{
  const h = home('sessions');
  check('文件不存在 → null', lookupSessionAgent(h, 'S1'), null);
  rememberSessionAgent(h, 'S1', 'lane-a');
  rememberSessionAgent(h, 'T1', 'cx');
  check('写入后读回', [lookupSessionAgent(h, 'S1'), lookupSessionAgent(h, 'T1')], ['lane-a', 'cx']);
  rememberSessionAgent(h, 'S2', 'claude');
  check('内置 agent 不写', lookupSessionAgent(h, 'S2'), null);
  check('文件内容就是 { sessionId: agentId }', JSON.parse(fs.readFileSync(path.join(h, 'session-agents.json'), 'utf8')), { S1: 'lane-a', T1: 'cx' });
  check('原子写入：不留临时文件', fs.readdirSync(h).filter((f) => f.endsWith('.tmp')), []);
  check('未记录的会话 → null', lookupSessionAgent(h, 'NOPE'), null);
  fs.writeFileSync(path.join(h, 'session-agents.json'), '{broken');
  check('文件损坏 → null，不抛错', lookupSessionAgent(h, 'S1'), null);
  rememberSessionAgent(h, 'S3', 'scribe');
  check('文件损坏后再写 → 重新开始记录', lookupSessionAgent(h, 'S3'), 'scribe');
  const fresh = path.join(root, 'not-yet', 'ntr');
  rememberSessionAgent(fresh, 'S9', 'lane-a');
  check('NTR_HOME 目录不存在时自动创建', lookupSessionAgent(fresh, 'S9'), 'lane-a');
}

// ---------- cli agents --json ----------
{
  const cli = path.join(import.meta.dirname, '..', 'src', 'layers', 'cli.ts');
  const run = (ntrHome, extra = []) => execFileSync(process.execPath, [cli, 'agents', ...extra], { env: { ...process.env, NTR_HOME: ntrHome }, encoding: 'utf8' });
  check('cli agents --json 输出 loadAgents 结果', JSON.parse(run(cfg, ['--json']).trim()), loaded);
  check('cli agents --json 无配置 → 只有内置', JSON.parse(run(home('cli-empty'), ['--json']).trim()), { agents: BUILTINS });
  check('cli agents（文本）默认 agent 带 *', run(cfg).split('\n').find((l) => l.startsWith('*')), '* lane-a\tLane A\tclaude\tmytool lane-a');
}

console.log(`\n${pass} PASS / ${fail} FAIL`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
