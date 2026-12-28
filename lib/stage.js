/**
 * 排戏台（AnimaStage）本机联动客户端。
 *
 * 排戏台侧只负责一次一条指令、一个画面一张图；ComfyRP 负责把导演会话回复里的
 * 多个 <anima> 块拆开、排队，并把出好的 PNG 取回本地图库。
 * 临时令牌只在这里放进 Authorization 请求头，不写日志、不回传前端。
 */
export class StageError extends Error {
  constructor(message, code = 'stage-error', extra = {}) {
    super(message);
    this.name = 'StageError';
    this.code = code;
    this.status = extra.httpStatus || 502;
    Object.assign(this, extra);
  }
}

const DEFAULT_STAGE_URL = 'http://127.0.0.1:8196';
const MAX_REPLY_CHARS = 256 * 1024;
const MAX_BLOCKS = 12;

/** 排戏台只监听 / 接受本机地址；避免把临时令牌发给外部主机。 */
export function isLoopbackStageUrl(value) {
  let u;
  try { u = new URL(String(value || '')); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const h = String(u.hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function normalizeStageBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return DEFAULT_STAGE_URL;
  const withProto = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const u = new URL(withProto);
    if (!isLoopbackStageUrl(u.href)) return '';
    // AnimaStage 只监听 127.0.0.1，并且校验请求 Host 必须精确匹配它自己；
    // localhost / ::1 会被解析成别的 Host 或连到 IPv6，统一归一成实际监听的地址。
    if (u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]') u.hostname = '127.0.0.1';
    return u.origin;
  } catch { return ''; }
}

/**
 * 从导演会话的回复里提取画面块。
 *
 * 约定一本书：一个 <anima>JSON</anima> 块 = 一张图。为了容错，没有 anima 标签时
 * 也接受一个 / 多个 ```json 围栏，或整条回复就是一个 JSON 对象。
 * 字段校验交给排戏台；这里只要求“是普通对象、带 draw:true、能解析”。
 */
export function parseStageReply(text, { maxFrames = 3 } = {}) {
  const src = String(text ?? '').trim();
  if (!src) throw new StageError('导演会话回复是空的，没有画面 JSON。', 'stage-no-block', { httpStatus: 502 });
  if (src.length > MAX_REPLY_CHARS) {
    throw new StageError(`导演会话回复太长（${src.length} 字，超过 ${MAX_REPLY_CHARS} 字），没有转发给排戏台。`, 'stage-reply-too-long', { httpStatus: 502 });
  }
  let rawBlocks = [];
  let source = 'anima';
  const anima = [...src.matchAll(/<anima\b[^>]*>([\s\S]*?)<\/anima\s*>/gi)];
  if (anima.length) {
    rawBlocks = anima.map((m) => String(m[1] || '').trim());
  } else {
    const fences = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
      .map((m) => String(m[1] || '').trim())
      .filter((s) => s.startsWith('{') || s.startsWith('['));
    if (fences.length) {
      rawBlocks = fences;
      source = 'fence';
    } else if (/^[\s]*\{[\s\S]*\}[\s]*$/.test(src)) {
      rawBlocks = [src];
      source = 'plain';
    }
  }
  if (!rawBlocks.length) {
    const left = src.replace(/\s+/g, ' ').slice(0, 80);
    throw new StageError(`回复里没有找到 <anima>…</anima> 画面块。回复开头：${left}`, 'stage-no-block', { httpStatus: 502 });
  }
  if (rawBlocks.length > MAX_BLOCKS) {
    throw new StageError(`回复里有 ${rawBlocks.length} 个画面块，超过可处理的 ${MAX_BLOCKS} 个。`, 'stage-too-many-blocks', { httpStatus: 502 });
  }
  const blocks = rawBlocks.map((raw, i) => {
    if (!raw) throw new StageError(`第 ${i + 1} 个画面块是空的。`, 'stage-bad-json', { httpStatus: 502 });
    let payload;
    try { payload = JSON.parse(raw); } catch (e) {
      throw new StageError(`第 ${i + 1} 个画面块的 JSON 解析失败：${e?.message || e}`, 'stage-bad-json', { httpStatus: 502 });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new StageError(`第 ${i + 1} 个画面块必须是一个 JSON 对象。`, 'stage-bad-json', { httpStatus: 502 });
    }
    if (payload.draw !== true) {
      throw new StageError(`第 ${i + 1} 个画面块没有 "draw": true；排戏台自动出图必须明确写 draw:true。`, 'stage-no-draw', { httpStatus: 502 });
    }
    return { index: i, payload, raw };
  });
  const limit = Math.max(1, Math.min(64, Number(maxFrames) || 3));
  const kept = blocks.slice(0, limit);
  return {
    ok: true,
    source,
    blocks: kept,
    totalBlocks: blocks.length,
    truncated: blocks.length > kept.length,
  };
}

export function stageBlockTitle(summary, index = 0, total = 1) {
  const s = summary && typeof summary === 'object' ? summary : {};
  const names = Array.isArray(s.cast) ? s.cast.map((c) => String(c?.name || '')).filter(Boolean) : [];
  const acts = Array.isArray(s.actions) ? s.actions.map((x) => String(x || '')).filter(Boolean) : [];
  const bits = [];
  if (names.length) bits.push(names.join(' × '));
  if (acts.length) bits.push(acts.join('、'));
  if (s.scene) bits.push(String(s.scene));
  if (bits.length) return bits.join(' · ').slice(0, 120);
  return total > 1 ? `排戏台 · 第 ${index + 1}/${total} 张` : '排戏台';
}

/** 给 fetch 加超时，并跟随调用方的 AbortSignal；超时和取消都通过同一个 signal 传出。 */
function linkedSignal(parent, timeoutMs) {
  const ac = new AbortController();
  let timedOut = false;
  let timer = null;
  const onAbort = () => { cleanup(); ac.abort(parent?.reason || new Error('aborted')); };
  const cleanup = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    try { parent?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
  };
  if (parent?.aborted) onAbort();
  else {
    try { parent?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* ignore */ }
    if (timeoutMs > 0) {
      timer = setTimeout(() => { timedOut = true; cleanup(); ac.abort(new Error('timeout')); }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  }
  return { signal: ac.signal, timedOut: () => timedOut, cleanup };
}

function errorText(e) {
  return String(e?.cause?.code || e?.code || e?.message || e || '未知错误');
}

async function fetchWithTimeout(fetchImpl, url, opts, timeoutMs, signal, kind) {
  const ct = linkedSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(url, { ...opts, signal: ct.signal });
    let text;
    try { text = await res.text(); }
    catch (e) {
      if (ct.timedOut()) throw new StageError(`排戏台 ${kind}超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'stage-timeout', { network: true, timeout: true });
      if (signal?.aborted) throw new StageError('已取消', 'stage-cancelled', { aborted: true });
      throw new StageError(`读取排戏台 ${kind}响应失败：${errorText(e)}`, 'stage-network', { network: true });
    }
    return { res, text };
  } catch (e) {
    if (e instanceof StageError) throw e;
    if (signal?.aborted) throw new StageError('已取消', 'stage-cancelled', { aborted: true });
    if (ct.timedOut()) throw new StageError(`排戏台 ${kind}超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'stage-timeout', { network: true, timeout: true });
    throw new StageError(`没有连上排戏台（${url}）：${errorText(e)}。确认排戏台窗口已打开并开启「AI 联动」。`, 'stage-network', { network: true, cause: e });
  } finally { ct.cleanup(); }
}

function parseStageJson(res, text, kind) {
  let data = null;
  try { data = JSON.parse(text); } catch { /* fall through */ }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && data.error ? String(data.error) : String(text || '').slice(0, 300);
    // 4xx 是页面 / 服务端明确拒绝，可以确定没有受理；5xx 结果未知，宁可报“不确定”也不自动重放。
    const uncertain = res.status >= 500 || res.status === 408 || res.status === 429;
    throw new StageError(`排戏台拒绝${kind}（HTTP ${res.status}）：${msg || '未返回错误信息'}`, 'stage-rejected', {
      httpStatus: res.status, ambiguous: uncertain,
    });
  }
  if (!data || typeof data !== 'object') {
    throw new StageError(`排戏台 ${kind}返回异常：不是 JSON 对象。`, 'stage-bad-response', { network: true, ambiguous: true });
  }
  return data;
}

function requireLocalBase(baseUrl) {
  const base = normalizeStageBaseUrl(baseUrl);
  if (!base) throw new StageError('排戏台地址必须是以 http://127.0.0.1 / localhost / [::1] 开头的本机地址。', 'stage-bad-url', { httpStatus: 400 });
  return base;
}

function requireToken(token) {
  const t = String(token || '').trim();
  if (!t) throw new StageError('还没有填写排戏台临时令牌。请在排戏台「AI 排戏 → 本机插件联动」复制临时令牌填到 ComfyRP 设置里。', 'stage-token', { httpStatus: 400 });
  if (!/^[\x21-\x7e]+$/.test(t)) throw new StageError('排戏台临时令牌格式不对（只应是复制得到的 ASCII 字符，不含空白或换行）。请重新复制。', 'stage-token', { httpStatus: 400 });
  return t;
}

/**
 * POST /api/ai/command。
 * 返回排戏台原始响应（run 时包含 task）；错误带 ambiguous 标记：
 *   ambiguous=false：明确拒绝，未受理；true：可能已受理，禁止自动重发 run。
 */
export async function stageCommand({ baseUrl, token, op = 'run', payload, id, timeoutMs = 30000, signal, fetchImpl = globalThis.fetch } = {}) {
  const base = requireLocalBase(baseUrl);
  const auth = requireToken(token);
  if (typeof fetchImpl !== 'function') throw new StageError('当前 Node 没有 fetch，无法连接排戏台。', 'stage-runtime', { httpStatus: 500 });
  const body = { op };
  if (payload !== undefined) body.payload = payload;
  if (id !== undefined && id !== null && id !== '') body.id = String(id);
  let out;
  try {
    out = await fetchWithTimeout(fetchImpl, `${base}/api/ai/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify(body),
    }, timeoutMs, signal, '指令');
  } catch (e) {
    if (e instanceof StageError) {
      if (e.code === 'stage-network' || e.code === 'stage-timeout') e.ambiguous = true;
      throw e;
    }
    throw new StageError(`调用排戏台失败：${errorText(e)}`, 'stage-network', { network: true, ambiguous: true });
  }
  let data;
  try { data = parseStageJson(out.res, out.text, '指令'); }
  catch (e) { throw e; }
  if (data.ok === false) {
    throw new StageError(`排戏台拒绝指令：${data.error || '未说明原因'}`, 'stage-rejected', { httpStatus: 400, ambiguous: false });
  }
  if (data.ok !== true && data.error) {
    throw new StageError(`排戏台拒绝指令：${data.error}`, 'stage-rejected', { httpStatus: 400, ambiguous: false });
  }
  return data;
}

/** run：校验排戏台回应带 task 句柄，然后把 task 解析成绝对路径。 */
export async function stageRun({ baseUrl, token, payload, id, timeoutMs = 30000, signal, fetchImpl = globalThis.fetch } = {}) {
  const data = await stageCommand({ baseUrl, token, op: 'run', payload, id, timeoutMs, signal, fetchImpl });
  const t = data && data.task;
  if (!t || typeof t !== 'object' || !t.id || !t.job || !t.picture) {
    throw new StageError('排戏台已回应，但没有返回任务句柄（task.id / task.job / task.picture）。结果未知，请先检查排戏台，不要重复提交。', 'stage-no-task', { httpStatus: 502, ambiguous: true });
  }
  const base = normalizeStageBaseUrl(baseUrl);
  const jobPath = String(t.job).startsWith('/') ? String(t.job) : `/${String(t.job)}`;
  const picturePath = String(t.picture).startsWith('/') ? String(t.picture) : `/${String(t.picture)}`;
  return {
    ok: true,
    summary: data.summary || null,
    budget: data.budget || null,
    task: { id: String(t.id), seed: t.seed ?? null, job: jobPath, picture: picturePath },
  };
}

function stagePathUrl(base, p) {
  const b = requireLocalBase(base);
  let u;
  try { u = new URL(String(p || ''), b + '/'); } catch { throw new StageError('排戏台返回的任务路径不合法。', 'stage-bad-path'); }
  if (u.origin !== new URL(b).origin) throw new StageError('排戏台返回的图片路径不在同一本机地址下，已拒绝。', 'stage-bad-path');
  return u.href;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new StageError('已取消', 'stage-cancelled', { aborted: true }));
    let timer = null;
    const onAbort = () => { clearTimeout(timer); reject(new StageError('已取消', 'stage-cancelled', { aborted: true })); };
    timer = setTimeout(() => { try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ } resolve(); }, Math.max(1, ms));
    if (typeof timer.unref === 'function') timer.unref();
    try { signal?.addEventListener?.('abort', onAbort, { once: true }); } catch { /* ignore */ }
  });
}

function jobStateLabel(state) {
  return ({ pending: '排队中', running: '生成中', checking: '确认任务', done: '已完成' })[state] || String(state || '未知');
}

/**
 * 轮询 task.job 直到 state=done。任务由排戏台页面持有，重启页面后可能查不到。
 * 不重试 POST，仅对 GET 轮询；超时 / 失败会抛 StageError，由上层把任务标为失败。
 */
export async function waitStageTask({ baseUrl, jobPath, timeoutMs = 1200000, pollIntervalMs = 1000, signal, fetchImpl = globalThis.fetch, onState } = {}) {
  const url = stagePathUrl(baseUrl, jobPath);
  const started = Date.now();
  let last = '';
  for (;;) {
    if (signal?.aborted) throw new StageError('已取消', 'stage-cancelled', { aborted: true });
    let out;
    try {
      out = await fetchWithTimeout(fetchImpl, url, { method: 'GET', headers: { Accept: 'application/json' } }, 30000, signal, '任务');
    } catch (e) {
      if (e instanceof StageError && (e.code === 'stage-cancelled' || e.code === 'stage-network' || e.code === 'stage-timeout')) {
        if (e.code === 'stage-cancelled') throw e;
        throw new StageError(`查询排戏台任务状态失败（任务已提交，请不要重复生成）：${e.message}`, 'stage-poll-failed', { httpStatus: 502, cause: e });
      }
      throw e;
    }
    const data = parseStageJson(out.res, out.text, '任务状态');
    const state = String(data.state || '');
    if (state && state !== last) { last = state; try { onState?.(state, data); } catch { /* ignore */ } }
    if (state === 'done') return data;
    if (state !== 'pending' && state !== 'running' && state !== 'checking') {
      throw new StageError(`排戏台任务状态异常：${state || '未知'}`, 'stage-bad-state', { httpStatus: 502 });
    }
    if (Date.now() - started >= timeoutMs) {
      throw new StageError(`等待排戏台出图超时（${Math.round(timeoutMs / 1000)} 秒）。任务已提交，请到排戏台 / ComfyUI 查看，不要直接重复提交。`, 'stage-timeout', { httpStatus: 504 });
    }
    await sleep(pollIntervalMs, signal);
  }
}

/** GET task.picture → PNG bytes。 */
export async function fetchStagePicture({ baseUrl, picturePath, timeoutMs = 60000, signal, fetchImpl = globalThis.fetch } = {}) {
  const url = stagePathUrl(baseUrl, picturePath);
  const ct = linkedSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: ct.signal });
    if (!res.ok) {
      let text = '';
      try { text = await res.text(); } catch { /* ignore */ }
      let msg = text;
      try { msg = JSON.parse(text).error || text; } catch { /* ignore */ }
      throw new StageError(`取回排戏台图片失败（HTTP ${res.status}）：${msg || '未返回错误信息'}`, 'stage-picture-failed', { httpStatus: 502 });
    }
    let buf;
    try { buf = Buffer.from(await res.arrayBuffer()); }
    catch (e) {
      if (ct.timedOut()) throw new StageError(`下载排戏台图片超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'stage-timeout', { httpStatus: 504 });
      throw new StageError(`读取排戏台图片失败：${errorText(e)}`, 'stage-picture-failed', { httpStatus: 502 });
    }
    if (!buf.length) throw new StageError('排戏台返回的图片是空的。', 'stage-picture-empty', { httpStatus: 502 });
    return { buffer: buf, contentType: String(res.headers?.get?.('content-type') || '') };
  } catch (e) {
    if (e instanceof StageError) throw e;
    if (signal?.aborted) throw new StageError('已取消', 'stage-cancelled', { aborted: true });
    if (ct.timedOut()) throw new StageError(`下载排戏台图片超时（${Math.round(timeoutMs / 1000)} 秒）。`, 'stage-timeout', { httpStatus: 504 });
    throw new StageError(`取回排戏台图片失败：${errorText(e)}`, 'stage-picture-failed', { httpStatus: 502 });
  } finally { ct.cleanup(); }
}

/** 设置页的「测试联动」：调用只读菜单指令，不提交图片。 */
export async function stageProbe({ baseUrl, token, timeoutMs = 30000, signal, fetchImpl = globalThis.fetch } = {}) {
  const data = await stageCommand({ baseUrl, token, op: 'menu', timeoutMs, signal, fetchImpl });
  const menu = data && data.menu && typeof data.menu === 'object' ? data.menu : {};
  const chars = menu.characters && typeof menu.characters === 'object' ? Object.keys(menu.characters).length : 0;
  const scenes = menu.scenes && typeof menu.scenes === 'object' ? Object.keys(menu.scenes).length : 0;
  return { ok: true, characters: chars, scenes, current: menu.current || null };
}

export const STAGE_LABELS = {
  pending: '排队中',
  running: '生成中',
  checking: '确认任务',
  done: '已完成',
};

export function stageStateText(state) { return jobStateLabel(state); }
