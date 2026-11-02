// `ntr transcript` 离线契约：合成夹具（scripts/fixtures/transcript/），临时 HOME 隔离，0 原生 CLI、不读真实历史。
// 契约要点：stdout 最后一行单行 JSON；user 取出现在用户位置的可读消息（含图片占位、跨 session 消息，不含 isMeta/注入）；
// 同一轮助手文本用空行拼成一条；跳过 thinking / tool_use / tool_result / reasoning / function_call；脱敏；
// 单条 ≤6000（超出保留末尾、开头加 …）；
// --limit 取最后 N 条并给出 total/truncated；找不到 → {"error":"not-found"} 退出 1；只读、不落盘。
// 用法：node scripts/transcript.contracts.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const repo = path.resolve(import.meta.dirname, '..');
const fixtures = path.join(import.meta.dirname, 'fixtures', 'transcript');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ntr-transcript-'));
const env = {
  ...process.env,
  HOME: path.join(root, 'home'),
  NTR_HOME: path.join(root, 'ntr'),
  CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
  CODEX_HOME: path.join(root, 'codex'),
};
fs.mkdirSync(env.HOME, { recursive: true });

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

/** 跑真实 CLI，返回退出码与 stdout 最后一行解析出的 JSON（宿主 runCli 只解析最后一行）。 */
const ntr = (...args) => {
  const r = spawnSync(process.execPath, [path.join(repo, 'src/layers/cli.ts'), 'transcript', ...args], { env, encoding: 'utf8' });
  const last = r.stdout.trim().split('\n').at(-1) ?? '';
  let json = null;
  try {
    json = JSON.parse(last);
  } catch {
    /* 非 JSON 输出 */
  }
  return { code: r.status, stdout: r.stdout, json };
};
const t = (m) => `2026-10-01T10:${String(m).padStart(2, '0')}:00.000Z`;

// ---------- 布置：claude 主会话、侧链目录里的同名文件、codex 普通与 .zst ----------
const SID = 'cccccccc-0000-4000-8000-000000000001';
const projA = path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-work-demo-api');
fs.mkdirSync(path.join(projA, SID, 'subagents'), { recursive: true });
const claudeFile = path.join(projA, `${SID}.jsonl`);
fs.copyFileSync(path.join(fixtures, 'claude-session.jsonl'), claudeFile);
const SUB = 'cccccccc-0000-4000-8000-0000000000aa';
fs.writeFileSync(path.join(projA, SID, 'subagents', `${SUB}.jsonl`), fs.readFileSync(claudeFile));

const TID = '01a00000-0000-7000-8000-0000000000c1';
const ZID = '01a00000-0000-7000-8000-0000000000c2';
const day = path.join(env.CODEX_HOME, 'sessions', '2026', '10', '01');
fs.mkdirSync(day, { recursive: true });
const codexText = fs.readFileSync(path.join(fixtures, 'codex-rollout.jsonl'), 'utf8');
const codexFile = path.join(day, `rollout-2026-10-01T10-00-00-${TID}.jsonl`);
fs.writeFileSync(codexFile, codexText);
const zfile = path.join(day, `rollout-2026-10-01T11-00-00-${ZID}.jsonl.zst`);
fs.writeFileSync(zfile, zlib.zstdCompressSync(Buffer.from(codexText.replaceAll(TID, ZID))));
fs.writeFileSync(path.join(env.CODEX_HOME, 'session_index.jsonl'), JSON.stringify({ id: TID, thread_name: 'dry-run 选项' }) + '\n');

const snapshot = () =>
  [claudeFile, codexFile, zfile].map((f) => {
    const st = fs.statSync(f);
    return [st.size, st.mtimeMs, fs.readFileSync(f).toString('base64').length];
  });
const before = snapshot();

// ---------- claude ----------
const c = ntr(`claude:${SID}`, '--json');
check('claude：退出码 0，stdout 只有一行 JSON', [c.code, c.stdout.trim().split('\n').length], [0, 1]);
check('claude：字段齐全且没有约定外字段', Object.keys(c.json ?? {}).sort(), ['cwd', 'messages', 'provider', 'sessionId', 'title', 'total', 'truncated']);
check('claude：provider / sessionId / cwd / 标题（custom 优先于 ai）', [c.json?.provider, c.json?.sessionId, c.json?.cwd, c.json?.title], ['claude', SID, '/work/demo-api', '导出分页改造']);
check('claude：多轮对话旧→新；注入、isMeta、斜杠内置命令、工具结果、thinking、侧链、其他会话全部排除；纯工具回合不产生助手消息；图片与跨 session 消息收录', c.json?.messages.map((m) => [m.role, m.text]), [
  ['user', '给订单导出接口加分页，每页 50 条'],
  ['assistant', '先看一下现有的导出实现。\n\n已改成按游标分页，测试通过。'],
  ['user', '顺便检查日志里有没有泄露 [credential omitted]'],
  ['assistant', '配置里写着 TOKEN=[credential omitted]; 请求头是 Authorization: Bearer [credential omitted]，两处都已删掉。'],
  ['user', '跑一下全部测试'],
  ['user', '最后总结一下改动'],
  ['assistant', '改动一：分页参数\n\n改动二：游标编码'],
  ['user', '[图片] 按截图里的样式调整导出按钮'],
  ['assistant', '按钮样式已调整。'],
  ['user', '[来自另一个会话]\n导出接口的分页已合并，可以开始写文档'],
  ['assistant', '收到，开始写文档。'],
  ['user', '[图片]'],
]);
{
  const texts = c.json?.messages.map((m) => m.text) ?? [];
  check('claude：以 [Image #N] 开头的人话（text+image 块）收录，引用换成 [图片] 且图片块不重复占位', texts.includes('[图片] 按截图里的样式调整导出按钮'), true);
  check('claude：没有 origin / promptSource 的跨 session 字符串消息收录并拆掉包裹标签', texts.some((x) => x.startsWith('[来自另一个会话]') && !x.includes('teammate-message')), true);
  check('claude：isMeta 条目（图片来源说明、普通文字）都不收录', texts.some((x) => x.includes('继续执行上一步的计划') || x.includes('demo-shot')), false);
  check('claude：只有图片块的用户消息显示为 [图片]；/compact 内置命令不收录', [texts.at(-1), texts.includes('/compact')], ['[图片]', false]);
}
check('claude：at 取该条第一个条目的时间（助手取本轮第一个有文本的条目）', c.json?.messages.map((m) => m.at), [t(0), t(2), t(10), t(11), t(14), t(18), t(19), t(20), t(22), t(23), t(24), t(25)]);
check('claude：未截断时 total = messages.length，truncated=false', [c.json?.total, c.json?.truncated], [12, false]);

const lim = ntr(`claude:${SID}`, '--json', '--limit', '3');
check('--limit 3：取最后 3 条，total 是截断前总数，truncated=true', [lim.code, lim.json?.messages.map((m) => m.text.slice(0, 6)), lim.json?.total, lim.json?.truncated], [0, ['[来自另一个', '收到，开始写', '[图片]'], 12, true]);
check('--limit 12（恰好等于总数）→ truncated=false', [ntr(`claude:${SID}`, '--json', '--limit', '12').json?.truncated], [false]);
for (const bad of ['0', '401', 'abc', '2.5']) {
  const r = ntr(`claude:${SID}`, '--json', '--limit', bad);
  check(`--limit ${bad} 越界 → {"error":"bad-limit"} 退出 1`, [r.code, r.json], [1, { error: 'bad-limit' }]);
}
check('不带 --json：可读文本，退出 0', [ntr(`claude:${SID}`).code, ntr(`claude:${SID}`).stdout.includes('改动二：游标编码')], [0, true]);

// ---------- not-found 与非法目标 ----------
for (const [label, target] of [
  ['不存在的 claude 会话', 'claude:cccccccc-0000-4000-8000-00000000ffff'],
  ['subagents/ 里的侧链文件不算会话（只找一层）', `claude:${SUB}`],
  ['路径穿越形态的 id', 'claude:../../etc/passwd'],
  ['不存在的 codex 线程', 'codex:01a00000-0000-7000-8000-00000000ffff'],
]) {
  const r = ntr(target, '--json');
  check(`not-found：${label} → stdout {"error":"not-found"}，退出 1`, [r.code, r.json], [1, { error: 'not-found' }]);
}
for (const target of ['gemini:x', 'claude', 'claude:']) check(`非法目标 ${target} → bad-target`, [ntr(target, '--json').json], [{ error: 'bad-target' }]);

// ---------- codex ----------
const x = ntr(`codex:${TID}`, '--json');
check('codex：cwd / 标题取自 session_index', [x.code, x.json?.cwd, x.json?.title], [0, '/work/demo-cli', 'dry-run 选项']);
const codexWant = [
  ['user', '给命令行工具加 --dry-run 选项'],
  ['assistant', '先读一下参数解析。\n\n已加上 --dry-run，只打印将执行的操作。'],
  ['user', '再补一个测试'],
  ['user', '写进 README'],
  ['assistant', 'README 已更新'],
  ['user', '[图片] 终端里这行报错怎么修'],
  ['assistant', '缺少环境变量，已在示例配置里补上。'],
  ['user', '顺便看看这张\n[图片]'],
  ['user', '[图片]'],
  ['assistant', '两张截图都看过了。'],
];
check('codex：开场注入、developer、reasoning、function_call(_output)、turn_aborted、<image> 包裹标签排除；同一轮 commentary 与 final_answer 拼接；[Image #N] 开头的人话、无引用的图片、只有图片的消息都收录', x.json?.messages.map((m) => [m.role, m.text]), codexWant);
check('codex：at 与 total', [x.json?.messages.map((m) => m.at), x.json?.total, x.json?.truncated], [[t(2), t(3), t(8), t(10), t(11), t(12), t(13), t(14), t(15), t(16)], 10, false]);
const z = ntr(`codex:${ZID}`, '--json');
check('codex：只有 .jsonl.zst 也能读出同样的对话；没有索引标题 → null', [z.code, z.json?.messages.map((m) => [m.role, m.text]), z.json?.title], [0, codexWant, null]);

// ---------- 6000 截断（按码点，超出保留末尾、开头加 …） ----------
const LID = 'cccccccc-0000-4000-8000-000000000002';
const row = (type, ts, content) =>
  JSON.stringify(type === 'user'
    ? { type, sessionId: LID, cwd: '/work/demo-api', entrypoint: 'cli', timestamp: ts, message: { role: 'user', content } }
    : { message: { role: 'assistant', content }, type, sessionId: LID, cwd: '/work/demo-api', entrypoint: 'cli', timestamp: ts });
fs.writeFileSync(path.join(projA, `${LID}.jsonl`), [
  row('user', t(0), '头'.repeat(200) + 'あ'.repeat(5900) + '尾'),
  row('assistant', t(1), [{ type: 'text', text: 'x'.repeat(4000) }]),
  row('assistant', t(2), [{ type: 'text', text: 'y'.repeat(4000) }]),
  row('user', t(3), '😀'.repeat(5999) + '尾'),
].join('\n') + '\n');
const long = ntr(`claude:${LID}`, '--json').json?.messages ?? [];
check('6000 截断：user 超长 → … + 末尾 6000 字符（开头被截、结尾保留）', [[...long[0].text].length, long[0].text.startsWith('…头'), long[0].text.endsWith('あ尾'), [...long[0].text].filter((ch) => ch === '头').length], [6001, true, true, 99]);
check('6000 截断：同一轮两段助手文本先拼接再保留末尾（最后的结论完整）', [[...long[1].text].length, long[1].text === '…' + 'x'.repeat(1998) + '\n\n' + 'y'.repeat(4000)], [6001, true]);
check('6000 截断：恰好 6000 个码点（含 emoji）不截断、不劈开代理对', [[...long[2].text].length, long[2].text.endsWith('😀尾')], [6000, true]);

// ---------- 只读、不落盘 ----------
check('只读：会话文件内容与 mtime 不变', snapshot(), before);
check('不落盘：NTR_HOME 未被创建（不写缓存、不写解压副本）', fs.existsSync(env.NTR_HOME), false);
check('不落盘：.zst 旁边没有解压出的 .jsonl', fs.readdirSync(day).sort(), [path.basename(codexFile), path.basename(zfile)].sort());

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
