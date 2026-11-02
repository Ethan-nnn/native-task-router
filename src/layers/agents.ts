// 可配置 agent：在原生 claude / codex 命令外面套一层用户自己的启动命令（如 `mytool lane-a`，参数透传给 claude）。
//
// 配置在 $NTR_HOME/settings.json：
//   { "agents": [{ "id": "lane-a", "label": "Lane A", "argv": ["mytool", "lane-a"], "basedOn": "claude" }],
//     "defaultAgent": "lane-a" }
// basedOn 决定会话归哪个 Provider（索引、存活映射、续接/分叉都照原生走），argv 只替换命令开头的那个二进制；
// basedOn = 'none' 是与原生会话无关的任意命令：只能新开（argv + 正文），不能续接/分叉。
// 内置 claude / codex 永远在列表最前，等价于直接运行原生命令。
//
// 用某个自定义 agent 新开/分叉出的会话记在 $NTR_HOME/session-agents.json（{ sessionId: agentId }），
// 之后续接这个会话时沿用同一个 agent 的命令；agent 已被删掉就退回原生命令。
import fs from 'node:fs';
import path from 'node:path';
import type { ProviderId } from './types.ts';

export type AgentBase = ProviderId | 'none';

export interface AgentConfig {
  id: string;
  label: string;
  /** 替换基座命令开头那个二进制的启动命令（≥1 个词） */
  argv: string[];
  basedOn: AgentBase;
}

export interface AgentSettings {
  agents: AgentConfig[];
  defaultAgent?: string;
}

export const BUILTIN_AGENTS: readonly ProviderId[] = ['claude', 'codex'];
const builtin = (p: ProviderId): AgentConfig => ({ id: p, label: p, argv: [p], basedOn: p });
const BASES: readonly AgentBase[] = ['claude', 'codex', 'none'];

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 内置在前，其后是用户配置里合法的条目（id 非空且不与已有重复、argv 为非空字符串数组、basedOn 合法）。 */
export function loadAgents(ntrHome: string): AgentSettings {
  const s = readJson(path.join(ntrHome, 'settings.json')) as { agents?: unknown; defaultAgent?: unknown } | null;
  const agents: AgentConfig[] = BUILTIN_AGENTS.map(builtin);
  for (const raw of Array.isArray(s?.agents) ? s.agents : []) {
    const a = raw as Partial<AgentConfig> | null;
    if (!a || typeof a.id !== 'string' || !a.id.trim()) continue;
    const id = a.id.trim();
    if (agents.some((x) => x.id === id)) continue;
    if (!Array.isArray(a.argv) || a.argv.length === 0 || !a.argv.every((w) => typeof w === 'string') || !a.argv[0]!.trim()) continue;
    if (!BASES.includes(a.basedOn as AgentBase)) continue;
    agents.push({ id, label: typeof a.label === 'string' && a.label.trim() ? a.label.trim() : id, argv: [...a.argv], basedOn: a.basedOn as AgentBase });
  }
  const d = typeof s?.defaultAgent === 'string' ? s.defaultAgent : undefined;
  return { agents, ...(d && agents.some((a) => a.id === d) ? { defaultAgent: d } : {}) };
}

/**
 * 用 agent 的命令替换基座 argv 的第一个词（基座二进制），其余参数（-r <id>、resume <id>、正文）原样保留。
 * basedOn = 'none'：只支持新开（agent.argv + 正文，正文为空不追加）；续接/分叉返回 null。
 */
export function applyAgent(agent: AgentConfig, baseArgv: string[], op: 'new' | 'resume' | 'fork' = 'new', prompt = ''): string[] | null {
  if (agent.basedOn === 'none') return op === 'new' ? [...agent.argv, ...(prompt ? [prompt] : [])] : null;
  return [...agent.argv, ...baseArgv.slice(1)];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORDY = /[A-Za-z0-9]/;

/**
 * 句子里点名了哪个自定义 agent（id 或 label，忽略大小写，长度 ≥2）。英文数字边界按整词判断
 * （`lane-a` 不会命中 `lane-ab`、`x/lane-a`），中文边界不设限。点名两个以上或没有点名 → null。
 * 内置 claude / codex 不在这里认（由 router 的 namedProvider 负责）。
 */
export function matchAgentInText(text: string, agents: AgentConfig[]): AgentConfig | null {
  const hits = new Set<AgentConfig>();
  for (const a of agents) {
    if ((BUILTIN_AGENTS as readonly string[]).includes(a.id)) continue;
    for (const name of new Set([a.id, a.label])) {
      if (name.length < 2) continue;
      const before = WORDY.test(name[0]!) ? '(?<![A-Za-z0-9_\\-/.])' : '';
      const after = WORDY.test(name.at(-1)!) ? '(?![A-Za-z0-9_\\-/]|\\.[A-Za-z0-9])' : '';
      if (new RegExp(`${before}${escapeRe(name)}${after}`, 'i').test(text)) hits.add(a);
    }
  }
  return hits.size === 1 ? [...hits][0]! : null;
}

const sessionAgentsFile = (ntrHome: string) => path.join(ntrHome, 'session-agents.json');

function readSessionAgents(ntrHome: string): Record<string, string> {
  const o = readJson(sessionAgentsFile(ntrHome));
  return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, string>) : {};
}

/** 记下会话是哪个自定义 agent 开的；内置 agent 不记（续接时本来就退回原生命令）。写临时文件再 rename，读到的总是完整文件。 */
export function rememberSessionAgent(ntrHome: string, sessionId: string, agentId: string): void {
  if ((BUILTIN_AGENTS as readonly string[]).includes(agentId)) return;
  const file = sessionAgentsFile(ntrHome);
  const next = { ...readSessionAgents(ntrHome), [sessionId]: agentId };
  fs.mkdirSync(ntrHome, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function lookupSessionAgent(ntrHome: string, sessionId: string): string | null {
  const v = readSessionAgents(ntrHome)[sessionId];
  return typeof v === 'string' ? v : null;
}
