// Explicit user answers for a recognized native startup trust screen, including before a session ID exists.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { OpenSurface } from './open.ts';
import type { KeyPress, SurfaceView } from './types.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export function trustScreen(text: string) {
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim());
  const start = lines.lastIndexOf('Accessing workspace:');
  if (start < 0) return null;
  const body = lines.slice(start).filter(Boolean);
  const cwd = body[1];
  if (!cwd?.startsWith('/') || !body.some((l) => /Claude Code.ll be able to read, edit, and execute files here\./.test(l))
      || !/^Enter to confirm\s*[·•]\s*Esc to cancel$/.test(body.at(-1) ?? '')) return null;
  const option = /^([❯›>])?\s*(?:[12]\.\s*)?(No, exit|Yes, I trust this folder)$/;
  const rows = body.map((line) => line.match(option)).filter((m) => m !== null);
  if (rows.length !== 2 || new Set(rows.map((m) => m[2])).size !== 2 || rows.filter((m) => m[1]).length !== 1) return null;
  // Nothing except the two choices may appear between the first choice and the footer.
  const first = body.findIndex((l) => option.test(l));
  if (body.slice(first, -1).some((l) => !option.test(l))) return null;
  return { cwd, selected: rows.findIndex((m) => m[1]), labels: rows.map((m) => m[2]!), screen: body.join('\n') };
}

async function observed(surface: OpenSurface, logPath: string, view: SurfaceView) {
  if (!view.tty) return null;
  let rows: string[];
  try { rows = fs.readFileSync(logPath, 'utf8').trim().split('\n').slice(-100); } catch { return null; }
  let owner: { line: string; outcome: { provider: string; cwd: string } } | null = null;
  for (const line of rows) {
    try { const o = JSON.parse(line).outcome; if (o?.action === 'opened' && o.viewId === view.viewId) owner = { line, outcome: o }; } catch { /* malformed history */ }
  }
  if (!owner || owner.outcome.provider !== 'claude') return null;
  const prompt = trustScreen(await surface.screenTail(view.viewId, 80));
  if (!prompt || prompt.cwd !== owner.outcome.cwd) return null;
  return { ...prompt, fingerprint: hash(JSON.stringify([owner.line, view.viewId, view.tty, prompt.screen])) };
}

export async function startupChoice(surface: OpenSurface, logPath: string, view: SurfaceView) {
  const o = await observed(surface, logPath, view);
  return o ? { fingerprint: o.fingerprint, cwd: o.cwd, options: o.labels.map((label) => ({ label })) } : null;
}

export async function answerStartup(surface: OpenSurface, logPath: string, viewId: string, fingerprint: string, choice: number) {
  const failed = (why: string) => ({ action: 'failed', why, line: why });
  if (!/^[a-f0-9]{64}$/.test(fingerprint) || !Number.isInteger(choice) || choice < 1 || choice > 2) return failed('无效的目录信任选择');
  const cache = path.join(path.dirname(logPath), 'cache', 'startup-choices');
  fs.mkdirSync(cache, { recursive: true });
  const lock = path.join(cache, hash(viewId) + '.lock');
  let fd: number;
  try { fd = fs.openSync(lock, 'wx'); } catch { return failed('该确认正在处理，请刷新状态后再试'); }
  try {
    const view = (await surface.listViews()).find((v) => v.viewId === viewId);
    const current = view && await observed(surface, logPath, view);
    if (!current || current.fingerprint !== fingerprint) return failed('确认页面已变化，请刷新后重新选择');
    const used = path.join(cache, fingerprint + '.used');
    try { fs.closeSync(fs.openSync(used, 'wx')); } catch { return failed('此选择已提交，请刷新状态，不要重复确认'); }
    // Re-read immediately before sending keys. Never focus, paste text, or confirm an unknown menu.
    const freshView = (await surface.listViews()).find((v) => v.viewId === viewId && v.tty === view!.tty);
    const fresh = freshView && await observed(surface, logPath, freshView);
    if (!fresh || fresh.fingerprint !== fingerprint) return failed('确认页面已变化，请刷新后重新选择');
    const delta = choice - 1 - fresh.selected;
    const keys: KeyPress[] = delta === 0 ? ['enter'] : [delta > 0 ? 'down' : 'up', 'enter'];
    await surface.press(viewId, keys);
    return { action: 'startup-answered', viewId, line: '已提交你的选择，正在检查终端状态；尚未确认任务开始执行。' };
  } catch { return failed('无法确认操作结果，请刷新终端状态；不要盲目重试'); }
  finally { fs.closeSync(fd); fs.unlinkSync(lock); }
}
