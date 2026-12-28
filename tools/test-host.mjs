/**
 * Host 半区离线端到端自检：node tools/test-host.mjs
 *
 * 不启动 DSH、不碰真 ComfyUI：
 *   · 假 webServer / sessionController / session/event
 *   · 假 ComfyUI（/prompt /history /view /system_stats /object_info）
 *   · 真 HTTP 服务器跑插件的真路由
 *
 * 覆盖：健康检查 / 配置 / 工作流保存与启用 / 投递→解析→出图 / 图片落盘与直链 /
 *       收藏·回收·还原 / 捕获去抖 / 规则预览 / 工作流扫描与干跑 / LoRA 面板。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';
import { pruneUnreachable } from '../lib/comfy.js';
import { continuousTarget, withLoraStrength } from '../lib/jobs.js';
import { applyLoraState } from '../lib/lora.js';
import { createStore } from '../lib/store.js';
import { askTarget, looksLikeTimestampOnly, messageOf, openingOnly } from '../lib/session.js';
import { ROUTE_PATH, VERSION } from '../lib/meta.js';
import { cleanBodyText } from '../lib/util.js';
import { moveTimeContextBeforeBridge } from '../lib/inject-order.js';

let pass = 0;
const fails = [];
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log(`  ✔ ${label}`); }
  else { fails.push(label); console.log(`  ✘ ${label}${extra ? `  ${extra}` : ''}`); }
}
function eq(got, want, label) {
  ok(Object.is(got, want), label, Object.is(got, want) ? '' : `(got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}
const section = (t) => console.log(`\n--- ${t} ---`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1cAAAAASUVORK5CYII=',
  'base64',
);
const FENCE = '```';
const TARGET_REPLY = [
  '①测试场景·一',
  'anchor: 她站在窗边，回头看了一眼。',
  'size: 832x1216',
  `${FENCE}text`,
  '1girl, solo, white dress, standing, window',
  '',
  'A girl stands by the window. The light is soft. She looks outside.',
  FENCE,
  '',
  '②测试场景·二',
  'anchor: 她坐到椅子上，把双手交叠放在膝上。',
  'size: 832x1216',
  `${FENCE}text`,
  '1girl, solo, black dress, sitting, chair',
  '',
  'A girl sits on a chair. The room is quiet. She folds her hands.',
  FENCE,
  '',
].join('\n');

/* ------------------------------ 假 ComfyUI ------------------------------ */
function startFakeComfy() {
  let seq = 0;
  const promptIds = [];
  const history = new Map();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const send = (status, data) => {
      const body = Buffer.from(JSON.stringify(data));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length });
      res.end(body);
    };
    if (req.method === 'POST' && url.pathname === '/prompt') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        seq += 1;
        const id = `p${seq}`;
        promptIds.push({ id, body: JSON.parse(raw || '{}') });
        history.set(id, { filename: `ComfyUI_${String(seq).padStart(5, '0')}_.png` });
        send(200, { prompt_id: id, number: seq, node_errors: {} });
      });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/history/')) {
      const id = decodeURIComponent(url.pathname.slice('/history/'.length));
      const hit = history.get(id);
      if (!hit) return send(404, {});
      return send(200, {
        [id]: {
          status: { completed: true, status_str: 'success' },
          outputs: { 9: { images: [{ filename: hit.filename, subfolder: '', type: 'output' }] } },
        },
      });
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG.length });
      res.end(PNG);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/system_stats') {
      return send(200, { system: { os: 'nt', comfyui_version: 'test' }, devices: [] });
    }
    if (req.method === 'POST' && url.pathname === '/interrupt') return send(200, {});
    if (req.method === 'GET' && url.pathname === '/api/lm/loras/list') return send(404, { error: 'no lora manager' });
    if (req.method === 'GET' && url.pathname === '/object_info/LoraLoader') {
      return send(200, { LoraLoader: { input: { required: { lora_name: [['test.safetensors']] } } } });
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      promptIds,
      history,
    }));
  });
}

/* ----------------------------- 假排戏台 ----------------------------- */
function startFakeStage() {
  let seq = 0;
  let hold = false;
  let activeTaskId = '';
  const tasks = new Map();
  const requests = [];
  const busyViolations = [];
  const seenIds = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const send = (status, data) => {
      const body = Buffer.from(JSON.stringify(data));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': body.length });
      res.end(body);
    };
    if (req.method === 'POST' && url.pathname === '/api/ai/command') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch { return send(400, { error: '无效 JSON' }); }
        if (req.headers.authorization !== 'Bearer stage-secret') return send(400, { error: '联动令牌无效' });
        if (body.op === 'menu') {
          return send(200, { ok: true, menu: { current: ['a'], characters: { a: '甲', b: '乙' }, scenes: { s: '客厅' } } });
        }
        if (body.op !== 'run') return send(400, { error: '未知操作' });
        if (activeTaskId) {
          busyViolations.push(String(body.id || ''));
          return send(400, { error: '正在生成，暂时不能切换画面' });
        }
        if (!body.id || seenIds.has(body.id)) return send(400, { error: '本次会话已受理过该 id，请勿重复提交' });
        if (!body.payload || body.payload.draw !== true) return send(400, { error: '自动出图需要 draw:true' });
        seenIds.add(body.id);
        seq += 1;
        const id = `stage-task-${seq}`;
        activeTaskId = id;
        requests.push({ id: body.id, payload: body.payload, at: Date.now() });
        tasks.set(id, { done: false, polls: 0 });
        const cast = Array.isArray(body.payload.cast) ? body.payload.cast : [];
        return send(200, {
          ok: true,
          summary: { cast: cast.map((name) => ({ name })), actions: body.payload.actions || [], scene: body.payload.scene || '' },
          budget: { counts: { main: 12 }, limit: 512, exceeded: [] },
          task: { id, seed: 1000 + seq, job: `/api/job/${id}`, picture: `/api/picture/${id}` },
        });
      });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/job/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/job/'.length));
      const task = tasks.get(id);
      if (!task) return send(400, { error: '当前排戏台没有这条任务记录。' });
      if (hold || task.polls > 0) {
        if (!hold) task.polls -= 1;
        return send(200, { state: 'running' });
      }
      task.done = true;
      if (activeTaskId === id) activeTaskId = '';
      return send(200, { state: 'done' });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/picture/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/picture/'.length));
      const task = tasks.get(id);
      if (!task || !task.done) return send(400, { error: '还没有图片' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG.length });
      res.end(PNG);
      return;
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      requests, busyViolations,
      setHold: (value) => { hold = !!value; },
      active: () => activeTaskId,
    }));
  });
}

/* --------------------------- 假 DSH 会话控制器 --------------------------- */
function createFakeCtx() {
  const listeners = new Set();
  const preStep = [];
  const sessions = new Map();
  const cancelled = [];
  let replyText = TARGET_REPLY;
  let emitUserMessage = true;
  function ensure(sid, title) {
    if (!sessions.has(sid)) {
      sessions.set(sid, { id: sid, title: title || sid, seq: 0, events: [], running: false });
    }
    return sessions.get(sid);
  }
  ensure('s-source', '正文会话');
  ensure('s-target', '桥会话');
  ensure('s-archived', '已归档会话');

  function emit(sid, type, data) {
    const s = ensure(sid);
    s.seq += 1;
    const ev = { type, seq: s.seq, time: Date.now(), data };
    s.events.push(ev);
    for (const fn of [...listeners]) {
      try { fn({ id: sid, sessionId: sid }, ev); } catch { /* ignore */ }
    }
    return ev;
  }

  const sc = {
    async list() {
      return {
        items: [...sessions.values()].map((s) => ({
          sessionId: s.id,
          updatedAt: Date.now(),
          // 真 DSH 的 list 会把投影整份带上（title / titleInput …）；这里也照做。
          projections: s.projections || { values: { title: s.title } },
          running: s.running,
          agentAvailable: true,
        })),
      };
    },
    async projections({ sessionId }) {
      sc.projectionCalls = (sc.projectionCalls || 0) + 1;
      const s = sessions.get(sessionId);
      if (!s) return null;
      return s.projections || { values: { title: s.title } };
    },
    async resolveAgent(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return { error: { code: 'not-found' } };
      return {
        agent: {
          get status() { return s.running ? 'running' : 'idle'; },
          session: {
            get seq() { return s.seq; },
            snapshotEvents: () => s.events.slice(),
          },
        },
      };
    },
    async prompt(request) {
      const s = ensure(request.sessionId);
      sc.lastMode = request.mode;
      s.running = true;
      const text = request.content?.map((c) => c.text || '').join('') || '';
      // 真 DSH 的 user/message 负载就是消息对象本身（content / source / role），
      // 没有 message 包裹；这里按真实形状发，才能测到 getMessage 的兼容。
      if (emitUserMessage) {
        emit(s.id, 'user/message', {
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'user', rpcId: request.requestId || 'airp-test' },
        });
      }
      setTimeout(() => {
        emit(s.id, 'assistant/message', {
          turn: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
        });
        setTimeout(() => {
          emit(s.id, 'turn/end', { turn: 1, reason: 'stop' });
          s.running = false;
        }, 20);
      }, 30);
      return { ok: true };
    },
    async cancel({ sessionId }) {
      cancelled.push(sessionId);
      const s = sessions.get(sessionId);
      if (s) s.running = false;
      return { ok: true };
    },
    // 真 DSH（0.2.2+）的读史接口：{ address:{kind:'session',sessionId}, maxMessages }
    //   → { records:[{type:'event',event}], hasMore, cursor }，按 seq 升序。
    // ★ 这里故意**不提供旧的 inspect()**：线上宿主已经没有它了，
    //   谁再改回 controller.inspect，这条假控制器会立刻让测试红。
    async events(request, _signal) {
      const sid = String(request?.address?.sessionId || '');
      const s = sessions.get(sid);
      if (!s) throw Object.assign(new Error(`session "${sid}" not found`), { code: 'session/not-found' });
      return {
        records: s.events.map((event) => ({ type: 'event', event })),
        hasMore: false,
        cursor: s.seq,
      };
    },
  };

  const webServer = {
    port: 0,
    register(route) {
      webServer.route = route;
      return () => { webServer.route = null; };
    },
    route: null,
  };

  const ctx = {
    get(name) {
      if (name === 'webServer') return webServer;
      if (name === 'sessionController') return sc;
      return null;
    },
    on(name, fn) {
      if (name === 'session/event') listeners.add(fn);
      if (name === 'agent/pre-step') preStep.push(fn);
      return () => {
        listeners.delete(fn);
        const at = preStep.indexOf(fn);
        if (at >= 0) preStep.splice(at, 1);
      };
    },
    effect() {},
  };

  return {
    ctx, webServer, sessions, emit, sc, cancelled, preStep,
    setReplyText: (text) => { replyText = String(text); },
    setEmitUserMessage: (on) => { emitUserMessage = !!on; },
  };
}

const WORKFLOW = {
  3: {
    class_type: 'KSampler',
    inputs: {
      seed: 123456789, steps: 4, cfg: 5, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
      model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
    },
    _meta: { title: '采样器' },
  },
  4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'test.safetensors' }, _meta: { title: '加载模型' } },
  5: { class_type: 'EmptyLatentImage', inputs: { width: '%width%', height: '%height%', batch_size: 1 }, _meta: { title: '空白潜空间' } },
  6: { class_type: 'CLIPTextEncode', inputs: { text: '%prompt%', clip: ['4', 1] }, _meta: { title: '正面提示词' } },
  7: { class_type: 'CLIPTextEncode', inputs: { text: '%negative_prompt%', clip: ['4', 1] }, _meta: { title: '负面提示词' } },
  8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] }, _meta: { title: '解码' } },
  9: { class_type: 'SaveImage', inputs: { filename_prefix: 'test', images: ['8', 0] }, _meta: { title: '保存图片' } },
};

async function main() {
  console.log('\n== ComfyRP · Host 端到端自检 ==');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airp-comfy-test-'));
  const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'airp-dsh-home-'));
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.writeFileSync(path.join(dshHome, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: ['s-archived'] },
  }));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;
  const comfy = await startFakeComfy();
  const { ctx, webServer, sessions, emit, cancelled, preStep, setReplyText, setEmitUserMessage } = createFakeCtx();

  // 预置一条旧版图片记录：没有 anchor / turn，只有 jobId 和 setIndex。
  // store 启动时应从 jobs.json 的 job.sets 回填，省得用户为了切图重生成旧图。
  fs.writeFileSync(path.join(dataDir, 'images.json'), JSON.stringify([{
    id: 'img_legacy_anchor', jobId: 'job_legacy_anchor', sessionId: 's-source',
    setIndex: 0, absPath: '', fileName: 'legacy.png', createdAt: '2026-01-01T00:00:00.000Z',
    anchor: '', turn: null, title: '',
  }, {
    id: 'img_legacy_reparse', jobId: 'job_legacy_reparse', sessionId: 's-source',
    setIndex: 0, absPath: '', fileName: 'legacy2.png', createdAt: '2026-01-01T00:00:00.000Z',
    anchor: '', turn: null, title: '',
  }]));
  const legacyReply = [
    '①旧回复场景', 'anchor: 旧回复里的锚点句子。', 'size: 832x1216',
    '```text', '1girl, solo', '', 'She stands by the door.', '```',
  ].join('\n');
  fs.writeFileSync(path.join(dataDir, 'jobs.json'), JSON.stringify([{
    id: 'job_legacy_anchor', sourceSessionId: 's-source', sourceTurn: 5,
    sets: [{ title: '旧任务标题', anchor: '她推开门，雨声一下子涌进来。', positive: 'legacy', negative: '' }],
    images: [{ id: 'img_legacy_anchor' }], createdAt: '2026-01-01T00:00:00.000Z',
  }, {
    id: 'job_legacy_reparse', sourceSessionId: 's-source', sourceTurn: 6,
    ruleId: 'contract_v2', replyText: legacyReply,
    sets: [{ title: '旧回复场景', anchor: '', positive: 'legacy', negative: '' }],
    images: [{ id: 'img_legacy_reparse' }], createdAt: '2026-01-01T00:00:00.000Z',
  }]));

  let dispose = apply(ctx, { dataDir });
  ok(typeof dispose === 'function', 'apply 返回 disposer');
  ok(!!webServer.route, 'webServer 路由已注册');
  eq(webServer.route.path, ROUTE_PATH, '路由前缀正确');

  // 模拟旧版：会话目录里有一份 _chat.json；第一次取目录索引时应迁到 output 根。
  const legacyDir = path.join(dataDir, 'output', '旧会话');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, '_chat.json'), JSON.stringify({
    sessionId: 's-legacy', sessionTitle: '旧会话', firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', count: 2,
  }));

  const server = http.createServer((req, res) => webServer.route.handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${ROUTE_PATH}`;
  webServer.port = server.address().port;

  async function j(method, p, body) {
    const res = await fetch(base + p, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  }
  async function waitJob(id, ms = 15000) {
    const t0 = Date.now();
    let last = null;
    while (Date.now() - t0 < ms) {
      const r = await j('GET', `/api/jobs/${id}`);
      last = r.data?.job || null;
      if (last && ['done', 'error', 'cancelled'].includes(last.status)) return last;
      await sleep(120);
    }
    throw new Error(`任务 ${id} 等超时，最后状态 ${last?.status} ${last?.error || ''}`);
  }

  section('健康检查与状态');
  {
    const r = await j('GET', '/api/health');
    eq(r.status, 200, 'GET /api/health → 200');
    eq(r.data.version, VERSION, '版本号（跟 lib/meta.js 一致）');
    const s = await j('GET', '/api/state');
    eq(s.status, 200, 'GET /api/state → 200');
    ok(Array.isArray(s.data.workflows), 'state 带工作流列表');
    ok(Array.isArray(s.data.rules) && s.data.rules.length === 3, 'state 带内置 / 全部 / 自定义三套匹配规则');
    ok(!!s.data.runtime.dataDir, 'state 带数据目录');
    ok(!!s.data.runtime.outputDir, 'state 带输出目录');
    ok(!!s.data.runtime.recycleDir && s.data.runtime.recycleDir.includes('_recycle'), 'state 带回收站目录');
  }

  section('酒馆跨源通道（tavern）');
  {
    // 用原始 http 请求：fetch 会把 Origin 这类禁止头丢掉
    const raw = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
      const u = new URL(base + p);
      const req = http.request({
        host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers,
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(text); } catch { data = text; }
          resolve({ status: res.statusCode, headers: res.headers, data });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });

    const pre = await raw('OPTIONS', '/tavern/ask', {
      Origin: 'http://localhost:8080',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-prompt-relay-token',
    });
    eq(pre.status, 204, 'OPTIONS 预检 → 204');
    eq(pre.headers['access-control-allow-origin'], 'http://localhost:8080', '预检回带来源');
    ok(String(pre.headers['access-control-allow-headers'] || '').includes('x-prompt-relay-token'), '预检允许口令头');
    eq(pre.headers['access-control-max-age'], '60', '预检缓存 60 秒（改白名单不用等 10 分钟）');

    const evil = await raw('POST', '/tavern/ask', { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, '{}');
    eq(evil.status, 403, '外站来源 → 403');
    eq(evil.data?.code, 'origin-denied', '外站来源错误码 origin-denied');
    eq(evil.headers['access-control-allow-origin'], undefined, '被拒来源不回 CORS 头');

    // 默认白名单收窄到酒馆默认端口的两个来源，别的本地端口不再放行。
    const otherPort = await raw('GET', '/tavern/ping', { Origin: 'http://localhost:3000' });
    eq(otherPort.status, 403, '默认白名单不再放行任意本地端口');

    const ping = await raw('GET', '/tavern/ping', { Origin: 'http://127.0.0.1:8080' });
    eq(ping.status, 200, 'GET tavern/ping → 200');
    eq(ping.data?.tavern, true, 'ping 标记 tavern:true');
    eq(ping.headers['access-control-allow-origin'], 'http://127.0.0.1:8080', 'ping 也带 CORS 头');
    const pingPost = await raw('POST', '/tavern/ping', { Origin: 'http://localhost:8080' }, '{}');
    eq(pingPost.status, 405, 'ping 只认 GET → POST 405');

    const info = await raw('GET', '/tavern/info', { Origin: 'http://localhost:8080' });
    eq(info.status, 200, 'GET tavern/info → 200');
    ok(!!info.data?.target && !!info.data?.source, 'info 带 target / source 摘要（兼容旧字段）');
    eq(info.data?.routePath, ROUTE_PATH, 'info 带 routePath（酒馆侧拼 URL 用）');
    eq(info.data?.delivery, 'request-session-id', 'info 说明投递会话由请求体 sessionId 决定');
    ok(!!info.data?.defaultTarget && !!info.data?.defaultSource, 'info 带 defaultTarget / defaultSource');
    eq(info.data?.target?.sessionId, info.data?.defaultTarget?.sessionId, '旧字段 target 与 defaultTarget 的会话一致');
    eq(info.data?.target?.title, info.data?.defaultTarget?.title, '旧字段 target 与 defaultTarget 的标题一致');

    const sessions = await raw('GET', '/tavern/sessions', { Origin: 'http://localhost:8080' });
    eq(sessions.status, 200, 'GET tavern/sessions → 200');
    ok(Array.isArray(sessions.data?.sessions), 'sessions 返回数组');
    eq(sessions.data.total, sessions.data.sessions.length, 'total 与列表长度一致');
    ok(sessions.data.sessions.every((s) => s.sessionId && s.displayTitle), '每条都有 sessionId / displayTitle');
    const sessionsLimit = await raw('GET', '/tavern/sessions?limit=3', { Origin: 'http://localhost:8080' });
    eq(sessionsLimit.status, 200, 'sessions 支持 limit');
    ok(sessionsLimit.data.sessions.length <= 3, 'limit 生效');

    const emptyBody = await raw('POST', '/tavern/ask', { Origin: 'http://localhost:8080', 'Content-Type': 'application/json' }, {});
    eq(emptyBody.status, 400, '空参数 → 400（说明确实进了 handleAsk）');

    // 口令闸门：配了口令之后，没过闸门的请求一律先拒（ask 在读 body 之前就拒）
    await j('PUT', '/api/config', { source: { token: 'tavern-secret' } });
    const noToken = await raw('POST', '/tavern/ask', {
      Origin: 'http://localhost:8080', 'Content-Type': 'application/json',
    }, { sessionId: 's-target', text: 'x' });
    eq(noToken.status, 401, '配了口令却没带 → 401');
    const infoNoToken = await raw('GET', '/tavern/info', { Origin: 'http://localhost:8080' });
    eq(infoNoToken.status, 401, 'info 也走口令闸门');
    const sessionsNoToken = await raw('GET', '/tavern/sessions', { Origin: 'http://localhost:8080' });
    eq(sessionsNoToken.status, 401, 'sessions 也走口令闸门');
    const goodToken = await raw('POST', '/tavern/ask', {
      Origin: 'http://localhost:8080', 'Content-Type': 'application/json', 'x-prompt-relay-token': 'tavern-secret',
    }, {});
    eq(goodToken.status, 400, '带对口令后放行到参数校验');
    const infoToken = await raw('GET', '/tavern/info', {
      Origin: 'http://localhost:8080', 'x-prompt-relay-token': 'tavern-secret',
    });
    eq(infoToken.status, 200, '带对口令后 info 正常');
    await j('PUT', '/api/config', { source: { token: '' } });

    // 显式配了 tavern.origin 之后，默认的 8080 不再自动放行；多条用逗号分隔。
    await j('PUT', '/api/config', { tavern: { origin: 'http://localhost:9090' } });
    const custom = await raw('GET', '/tavern/ping', { Origin: 'http://localhost:9090' });
    eq(custom.status, 200, '配置的 origin 放行');
    const oldDefault = await raw('GET', '/tavern/ping', { Origin: 'http://localhost:8080' });
    eq(oldDefault.status, 403, '配置后未列出的来源被拒');
    const multi = await j('PUT', '/api/config', { tavern: { origin: 'http://localhost:9090, http://127.0.0.1:9091' } });
    eq(multi.data?.config?.tavern?.origin, 'http://localhost:9090, http://127.0.0.1:9091', '多条来源按逗号归一化');
    await j('PUT', '/api/config', { tavern: { origin: '' } });
    const restored = await j('GET', '/api/config');
    eq(restored.data?.config?.source?.hasToken, false, '口令已还原（不影响后续用例）');
    eq(restored.data?.config?.tavern?.origin, '', 'tavern.origin 已还原');
  }

  section('旧图回填 anchor / turn');
  {
    const rows = JSON.parse(fs.readFileSync(path.join(dataDir, 'images.json'), 'utf8'));
    const legacy = rows.find((r) => r.id === 'img_legacy_anchor');
    eq(legacy?.anchor, '她推开门，雨声一下子涌进来。', '旧图从 job.sets 回填 anchor');
    eq(legacy?.turn, 5, '旧图从 job.sourceTurn 回填 turn');
    eq(legacy?.title, '旧任务标题', '旧图同时补回标题');
    const reparsed = rows.find((r) => r.id === 'img_legacy_reparse');
    eq(reparsed?.anchor, '旧回复里的锚点句子。', '旧自动任务从 replyText 重解析后回到图片记录');
    eq(reparsed?.turn, 6, '重解析的旧图也回填 turn');
    const jobs = JSON.parse(fs.readFileSync(path.join(dataDir, 'jobs.json'), 'utf8'));
    eq(jobs.find((x) => x.id === 'job_legacy_reparse')?.sets?.[0]?.anchor, '旧回复里的锚点句子。', '旧任务的 job.sets 也补回 anchor');
  }

  section('正文气泡指令清理');
  {
    const raw = '她推开门。@bubble:lin_xiaoman|林小满||[不许关门说。要签可以，当着我签。] 她走了进去。';
    eq(cleanBodyText(raw), '她推开门。|林小满||[不许关门说。要签可以，当着我签。] 她走了进去。', '去掉 @bubble:id，保留 |名字||[台词]');
    eq(cleanBodyText('A@bubble:a|甲||[第一句]B@bubble:b|乙||[第二句]C'), 'A|甲||[第一句]B|乙||[第二句]C', '一行多个气泡只去掉 @bubble:id');
    eq(cleanBodyText('没有指令的正文。'), '没有指令的正文。', '普通正文原样返回');
    eq(cleanBodyText('前面 @bubble:坏 后面'), '前面 后面', '没带竖线的写坏指令也删除');
    eq(cleanBodyText('@bubble:a|甲||[]'), '|甲||[]', '空台词也保留名字和括号');
    eq(cleanBodyText('前文。\n@bubble:a|甲||[台词。]\n后文。'), '前文。\n|甲||[台词。]\n后文。', '独占一行的气泡保留名字 / 台词行');
    eq(cleanBodyText('A@bubble：a|甲||【台词】B'), 'A|甲||【台词】B', '全角冒号 / 方括号也保留名字 / 台词');

    const onlyPreview = await j('POST', '/api/capture', {
      sessionId: 's-source', preview: true, text: '@bubble:坏',
    });
    eq(onlyPreview.data.text, '', '写坏的空气泡预览为空');
    eq(onlyPreview.data.emptied, true, '清理后为空的预览会明确标记');
    const onlyForward = await j('POST', '/api/forward', { text: '@bubble:坏' });
    eq(onlyForward.status, 400, '写坏的空气泡投递被拒绝');
    ok(String(onlyForward.data.error || '').includes('@bubble'), '明确提示是 @bubble 清理后为空');
  }

  section('配置');
  {
    const active = await j('POST', '/api/active-session', { sessionId: 's-source', title: '' });
    eq(active.data.title, '正文会话', 'active-session 空标题会补查会话名');
    const activeState = await j('GET', '/api/state');
    eq(activeState.data.activeSessionTitle, '正文会话', 'state 里的当前会话名已补齐');
    eq(activeState.data.capture.source.title, '正文会话', '正文来源跟着当前会话显示会话名');
    const c0 = await j('GET', '/api/config');
    eq(c0.data.config.source.followActive, true, '正文来源默认勾选「本会话」');
    eq(c0.data.config.capture.clearAfterSend, true, '投递后自动留空默认开');
    eq(c0.data.config.capture.autoGenerate, false, '首次安装自动出图默认关');
    const r = await j('PUT', '/api/config', {
      source: { followActive: false, mode: 'local', sessionId: 's-source', title: '正文会话' },
      target: { mode: 'local', sessionId: 's-target', title: '桥会话' },
      comfy: { baseUrl: comfy.baseUrl, timeoutMs: 20000, pollIntervalMs: 100 },
      capture: { autoForward: false, autoGenerate: true, timeoutMs: 10000 },
    });
    eq(r.status, 200, 'PUT /api/config → 200');
    eq(r.data.config.source.followActive, false, '取消勾选「本会话」写进去了');
    eq(r.data.config.target.sessionId, 's-target', '桥会话写进去了');
    eq(r.data.config.comfy.baseUrl, comfy.baseUrl, 'ComfyUI 地址写进去了');
    eq(r.data.config.capture.autoForward, false, '自动投递先关掉（后面单独测）');
    eq(r.data.config.capture.customTags.title, '</标题>', '带默认自定义闭合标签');
    const blankTarget = await j('PUT', '/api/config', { target: { mode: 'local', sessionId: '', title: '' } });
    eq(blankTarget.data.config.target.sessionId, 's-target', '刷新时 blank sessionId 不会抹掉已保存的提示词来源');
    const onlySrc = await j('POST', '/api/forward-source', { text: '@bubble:坏' });
    eq(onlySrc.status, 400, '正文来源手写是写坏气泡时投递被拒绝');
  }

  section('接口安全');
  {
    // 跨站页面发 no-cors POST 也会带自己的 Origin：必须拒绝。
    const evil = await fetch(base + '/api/active-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ sessionId: 's-evil' }),
    });
    eq(evil.status, 403, '跨站 Origin 的写请求被拒绝');
    const evil2 = await fetch(base + '/api/active-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ sessionId: 's-evil' }),
    });
    eq(evil2.status, 403, 'Sec-Fetch-Site: cross-site 的写请求被拒绝');
    const same = await fetch(base + '/api/active-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
      body: JSON.stringify({ sessionId: 's-source' }),
    });
    eq(same.status, 200, '同源写请求正常');

    emit('s-source', 'assistant/message', {
      turn: 4,
      message: { role: 'assistant', content: [{ type: 'text', text: '安全测试正文。' }] },
    });
    await j('PUT', '/api/config', { source: { token: 'token-abc' } });
    const noToken = await j('GET', '/api/session-text?sessionId=s-source');
    eq(noToken.status, 401, '配了口令后远程读正文不带口令被拒绝');
    const withToken = await fetch(base + '/api/session-text?sessionId=s-source', {
      headers: { 'x-prompt-relay-token': 'token-abc' },
    });
    const withTokenText = await withToken.text();
    eq(withToken.status, 200, '带对共享口令可以读正文 ' + withTokenText.slice(0, 160));
    const noAsk = await fetch(base + '/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-source', text: 'x' }),
    });
    eq(noAsk.status, 401, '配了口令后远程投递不带口令被拒绝');
    await noAsk.text();
    const noStream = await fetch(base + '/api/stream?sessionId=s-source');
    eq(noStream.status, 401, '配了口令后远程 SSE 不带口令被拒绝');
    await noStream.text();

    const health = await j('GET', '/api/health');
    ok(!JSON.stringify(health.data).includes('token-abc'), 'health 不泄露共享口令');
    await j('PUT', '/api/config', { source: { token: '' } });
  }

  section('会话列表');
  {
    const r = await j('GET', '/api/sessions?mode=local');
    eq(r.status, 200, 'GET /api/sessions → 200');
    ok(r.data.sessions.some((s) => s.sessionId === 's-target'), '列到了桥会话');
    ok(r.data.sessions.some((s) => s.displayTitle === '桥会话'), '标题带出来了');
    ok(!r.data.sessions.some((s) => s.sessionId === 's-archived'), 'workspace.json 里的归档会话被排除');
  }

  section('检测：刷新会话列表与名称');
  {
    // 模拟刚开、controller.list() 还没来得及带标题的新会话。
    sessions.set('s-fresh', { id: 's-fresh', title: '新开的对话', seq: 0, events: [], running: false, cwd: '' });
    const r = await j('POST', '/api/sessions/refresh', { sessionId: 's-fresh' });
    eq(r.status, 200, 'POST /api/sessions/refresh → 200');
    eq(r.data.active.title, '新开的对话', '检测读到新会话名称');
    ok(r.data.sessions.some((s) => s.sessionId === 's-fresh' && s.displayTitle === '新开的对话'), '新会话进入可用列表');
    const st = await j('GET', '/api/state');
    eq(st.data.activeSessionTitle, '新开的对话', 'state 里的当前会话名已更新');
    // 恢复原来的当前会话，后面的用例仍按 s-source 走。
    const back = await j('POST', '/api/sessions/refresh', { sessionId: 's-source' });
    eq(back.data.active.title, '正文会话', '切回正文会话也能读到名称');
    ok(!r.data.sessions.some((s) => s.sessionId === 's-archived'), '刷新排除归档会话');

    // 改名后立即刷新：必须重新读 projection，而不是拿 list 里的旧标题。
    sessions.get('s-target').title = '桥会话改名';
    const renamed = await j('POST', '/api/sessions/refresh', {});
    eq((renamed.data.sessions.find((s) => s.sessionId === 's-target') || {}).displayTitle, '桥会话改名', '刷新真正重读未归档会话名称');
    const cfgRenamed = await j('GET', '/api/config');
    eq(cfgRenamed.data.config.target.title, '桥会话改名', '刷新把提示词来源名称也更新了');
    sessions.get('s-target').title = '桥会话';
    await j('POST', '/api/sessions/refresh', {});
  }

  section('工作流保存 / 启用 / 扫描');
  let wfId = '';
  {
    const r = await j('POST', '/api/workflows', { name: '测试工作流', json: WORKFLOW });
    eq(r.status, 200, 'POST /api/workflows → 200');
    wfId = r.data.workflow.id;
    ok(!!wfId, '拿到工作流 id');
    eq(r.data.workflow.outputNodes.length, 1, '保存时默认勾选识别到的输出节点');
    eq(String(r.data.workflow.outputNodes[0]), '9', '默认勾选的是 SaveImage #9');
    eq(r.data.workflow.tokenEmpty, 'blank', '占位符为空时固定替换成空字符串');
    const p = await j('PUT', `/api/workflows/${wfId}`, {
      size: { w: 832, h: 1216 }, sizeMode: 'dsh', outputNodes: ['9'], tokenEmpty: 'keep',
    });
    eq(p.status, 200, 'PUT 工作流（分辨率 / 输出节点）→ 200');
    eq(p.data.workflow.tokenEmpty, 'blank', '旧 tokenEmpty=keep 被忽略，仍替换成空字符串');
    const lp = await j('PUT', `/api/workflows/${wfId}`, { loraState: { stacks: {}, switches: {} } });
    eq(lp.status, 200, 'PUT 工作流（只保存 LoRA 覆盖）→ 200');
    eq(lp.data.workflow.outputNodes.length, 1, '只保存 LoRA 覆盖不会重置输出节点');
    eq(String(lp.data.workflow.outputNodes[0]), '9', '输出节点仍是原来的 SaveImage #9');
    eq(!!lp.data.workflow.loraState, true, 'LoRA 覆盖写进了工作流记录');
    eq(lp.data.workflow.blackRetry, true, '黑图自动替换默认开启');
    const bp = await j('PUT', `/api/workflows/${wfId}`, { blackRetry: false });
    eq(bp.data.workflow.blackRetry, false, '可以关掉黑图自动替换');
    const a = await j('POST', `/api/workflows/${wfId}/activate`);
    eq(a.status, 200, '启用工作流 → 200');
    await j('PUT', `/api/workflows/${wfId}`, { blackRetry: false });
    const stOff2 = await j('GET', '/api/state');
    eq(stOff2.data.activeWorkflow.blackRetry, false, 'state 里带出 activeWorkflow.blackRetry，前端据此跳过检测');
    await j('PUT', `/api/workflows/${wfId}`, { blackRetry: true });
    const scan = await j('POST', '/api/workflows/scan', { workflowId: wfId });
    eq(scan.status, 200, '扫描 → 200');
    ok(scan.data.nodes.length >= 3, '扫到正/负面/分辨率节点');
    eq(scan.data.tokens.positive, 1, '识别到 1 个 %prompt%');
    eq(scan.data.tokens.width, 1, '识别到 1 个 %width%');
    eq(scan.data.outputs.length, 1, '识别到 1 个输出节点');
    eq(scan.data.defaultOutputIds.length, 1, '默认输出节点只给一个');
    eq(String(scan.data.defaultOutputIds[0]), '9', '默认输出节点是 SaveImage #9');
    const multiJson = {
      ...WORKFLOW,
      10: { class_type: 'PreviewImage', inputs: { images: ['8', 0] }, _meta: { title: '预览' } },
    };
    const multiScan = await j('POST', '/api/workflows/scan', { json: multiJson });
    eq(multiScan.data.outputs.length, 2, '多输出工作流识别到两个输出节点');
    eq(multiScan.data.defaultOutputIds.length, 1, '多输出时默认仍只给一个');
    eq(String(multiScan.data.defaultOutputIds[0]), '9', '多输出时优先标准 SaveImage');
    const multiSave = await j('POST', '/api/workflows', { name: '多输出测试', json: multiJson });
    eq(multiSave.data.workflow.outputNodes.length, 1, '保存多输出工作流时默认只勾一个');
    eq(String(multiSave.data.workflow.outputNodes[0]), '9', '保存时默认勾标准 SaveImage');
    await j('DELETE', `/api/workflows/${multiSave.data.workflow.id}`);
    const kindScan = await j('POST', '/api/workflows/scan', {
      json: {
        ...WORKFLOW,
        20: { class_type: 'LoraLoader', inputs: { lora_name: 'a.safetensors' } },
        21: { class_type: 'LoraManager', inputs: { loras: [{ name: 'b.safetensors', active: true }] } },
        22: { class_type: 'StringNode', inputs: { value: 'hello' } },
        23: { class_type: 'CLIPTextEncode', _meta: { title: '负面提示词' }, inputs: { text: 'bad hands' } },
      },
    });
    const byId = Object.fromEntries(kindScan.data.nodes.map((n) => [String(n.id), n]));
    eq(byId['6']?.kind, 'token', '提示词占位符节点分类为 token');
    eq(byId['6']?.label, '占位符%prompt%', '占位符气泡名');
    eq(byId['6']?.hint, '建议映射为正面提示词', '占位符气泡提示');
    eq(byId['7']?.label, '占位符%negative_prompt%', '负面占位符气泡名');
    eq(byId['23']?.kind, 'negative', '负面提示词节点分类');
    eq(byId['23']?.hint, '若想保留原工作流的负面提示词，选择保留原内容', '负面提示词气泡提示');
    eq(byId['5']?.kind, 'size', '分辨率节点分类');
    eq(byId['5']?.hint, '建议映射为分辨率', '分辨率节点提示');
    eq(byId['20']?.kind, 'lora', '单 LoraLoader 分类为 lora');
    eq(byId['21']?.kind, 'loraStack', 'inputs.loras 分类为 lora堆');
    eq(byId['21']?.label, 'lora堆', 'lora堆气泡名');
    eq(byId['21']?.hint, '建议保留原内容', 'lora堆提示保留原内容');
    eq(byId['22']?.kind, 'unknown', '无法识别的文本节点归未知');
    ok(byId['22']?.hint.includes('映射会将整段原有内容替换'), '未知节点提示会整段替换');
    ok(!byId['3'], '不列出 KSampler 这类无关节点');
    // 抄 dsh-tavern-image 的作业：从采样器 positive / negative 连线反推真正写字的节点。
    const graphScan = await j('POST', '/api/workflows/scan', {
      json: {
        ...WORKFLOW,
        26: { class_type: 'KSampler', inputs: { positive: ['24', 0], negative: ['27', 0] } },
        24: { class_type: 'CLIPTextEncode', inputs: { text: ['25', 0] } },
        25: { class_type: 'PrimitiveStringMultiline', inputs: { value: 'a girl, solo' } },
        27: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['28', 0] } },
        28: { class_type: 'PrimitiveStringMultiline', inputs: { value: 'bad stuff' } },
      },
    });
    const graphById = Object.fromEntries(graphScan.data.nodes.map((n) => [String(n.id), n]));
    eq(graphById['25']?.kind, 'positive', '没有标题线索时，顺着采样器 positive 连线认出上游文本节点');
    eq(graphById['25']?.suggestRole, 'positive', '上游文本节点自动建议映射为正面');
    ok(graphById['28']?.kind !== 'negative', 'ConditioningZeroOut 后面的文本不会被误认成负面');
    const dualDry = await j('POST', '/api/workflows/dry-run', {
      json: {
        ...WORKFLOW,
        40: { class_type: 'CLIPTextEncodeSDXL', inputs: { text_g: 'old g', text_l: 'old l' } },
      },
      positive: 'new prompt', includeJson: true, mapping: { 40: 'positive' },
    });
    eq(dualDry.data.json['40'].inputs.text_g, 'new prompt', 'SDXL 双文本节点 text_g 被映射写入');
    eq(dualDry.data.json['40'].inputs.text_l, 'new prompt', 'SDXL 双文本节点 text_l 也一起写入');
    const orphan = pruneUnreachable({
      ...WORKFLOW,
      99: { class_type: 'KSampler', inputs: { seed: 1 } },
    }, ['9']);
    ok(orphan.removed.includes('99'), '提交前裁掉和输出不连通的孤立节点');
    ok(!orphan.workflow['99'], '孤立节点不再进入 /prompt');
    ok(!!orphan.workflow['3'] && !!orphan.workflow['9'], '输出依赖链上的节点都保留');
    const dry = await j('POST', '/api/workflows/dry-run', {
      workflowId: wfId, positive: 'a girl', negative: 'bad', size: { w: 832, h: 1216 },
    });
    eq(dry.status, 200, '干跑 → 200');
    eq(dry.data.report.positiveApplied, true, '干跑：正面已注入');
    ok(dry.data.report.size.applied, '干跑：分辨率已写');
    const sameSize = await j('POST', '/api/workflows/dry-run', {
      workflowId: wfId,
      json: {
        ...WORKFLOW,
        77: { class_type: 'ResolutionPreset', inputs: { resolution_json: '{"version":1,"width":832,"height":1216}' } },
      },
      positive: 'a girl', size: { w: 832, h: 1216 }, mapping: { 77: 'size' },
    });
    eq(sameSize.status, 200, '干跑（分辨率本来就对）→ 200');
    eq(sameSize.data.report.size.writes.length, 0, '干跑：值已经是目标值，没有可写的东西');
    ok(sameSize.data.report.size.matched > 0, '干跑：认出分辨率节点本来就已经是目标尺寸（matched）');
    ok(sameSize.data.report.size.inEffect, '干跑：inEffect 为真，不会误报「没有可用值」');
    const fixedSeed = await j('POST', '/api/workflows/dry-run', {
      json: WORKFLOW, positive: 'a girl', size: { w: 832, h: 1216 }, seed: 4242, includeJson: true,
    });
    eq(fixedSeed.status, 200, '干跑（固定种子）→ 200');
    eq(fixedSeed.data.json['3'].inputs.seed, 4242, '固定种子：采样器的 seed 被写成填的那个数');
    ok((fixedSeed.data.report.seeds || []).some((s) => s.fixed === true && s.after === 4242), '固定种子：报告里标了 fixed');
    const loraJson = {
      ...WORKFLOW,
      12: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'a.safetensors', active: true, strength: 0.8 }] } } },
      13: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'b.safetensors', active: true, strength: 1 }] } } },
      14: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'c.safetensors', active: false, strength: 1 }] } } },
    };
    const loraDry = await j('POST', '/api/workflows/dry-run', {
      workflowId: wfId, json: loraJson, positive: 'a girl', size: { w: 832, h: 1216 },
    });
    eq(loraDry.status, 200, '带 LoRA 的干跑 → 200');
    eq(loraDry.data.loraDetected.stacks, 3, '干跑如实报检测到 3 个 LoRA 堆（没有两堆上限）');
    eq(loraDry.data.loraDetected.entries, 3, '干跑如实报 3 个 LoRA 条目');
  }

  section('投递 → 解析 → 出图');
  let jobId = '';
  let job1 = null;
  {
    const r = await j('POST', '/api/forward', { text: '她站在窗边，回头看了一眼。', sourceTurn: 3 });
    eq(r.status, 200, 'POST /api/forward → 200');
    jobId = r.data.job.id;
    job1 = await waitJob(jobId);
    eq(job1.status, 'done', `任务完成（${job1.status}）`, job1.error || '');
    eq(job1.sets.length, 2, '契约切出 2 套');
    eq(job1.sets[0].anchor, '她站在窗边，回头看了一眼。', '自动投递的 job.sets 保留原文锚点');
    eq(job1.images.length, 2, '出了 2 张图');
    eq(job1.images[0].anchor, '她站在窗边，回头看了一眼。', '生成的图片记录带原文锚点');
    eq(job1.images[0].turn, 3, '生成的图片记录带来源 turn');
    ok(job1.images.every((im) => fs.existsSync(im.path)), '图片文件都在磁盘上');
    ok(job1.images.every((im) => im.seed !== null), '种子记录下来了');
    ok(job1.images[0].title.includes('测试场景'), '标题跟图一起存');
    eq(job1.sawOwnPrompt, true, '确认是自己的投递');
    eq(comfy.promptIds.length, 2, 'ComfyUI 收到 2 次提交');
    const promptText = JSON.stringify(comfy.promptIds[0].body);
    ok(promptText.includes('white dress'), '第一套提示词进了工作流');
    const w = comfy.promptIds[0].body.prompt['6'].inputs.text;
    ok(w.includes('A girl stands'), '正面 = tag + NL');
    eq(comfy.promptIds[0].body.prompt['5'].inputs.width, 832, 'width 写成数字 832');
    eq(comfy.promptIds[0].body.prompt['5'].inputs.height, 1216, 'height 写成数字 1216');
  }

  section('正文 @bubble 指令不会投给提示词会话');
  {
    const raw = '她推开门。@bubble:lin_xiaoman|林小满||[不许关门说。要签可以，当着我签。] 她走了进去。';
    const r = await j('POST', '/api/forward', {
      text: raw, ownerSessionId: 's-bubble', ownerSessionTitle: '气泡测试',
    });
    eq(r.status, 200, '气泡正文投递 → 200');
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '气泡正文任务完成', done.error || '');
    eq(done.text, '她推开门。|林小满||[不许关门说。要签可以，当着我签。] 她走了进去。', 'job.text 只去掉 @bubble:id，保留名字 / 台词');
    ok(!String(done.outgoingText).includes('@bubble'), '投给提示词会话的正文没有 @bubble');
    ok(String(done.outgoingText).includes('林小满') && String(done.outgoingText).includes('不许关门说'), '名字和台词仍会投给提示词会话');
    eq(done.images.length, 2, '气泡正文照常出图');

    emit('s-source', 'assistant/message', {
      turn: 5,
      message: { role: 'assistant', content: [{ type: 'text', text: '正文。@bubble:a|甲||[台词。] 结束。' }] },
    });
    const p = await j('POST', '/api/capture', { sessionId: 's-source', preview: true });
    eq(p.data.text, '正文。|甲||[台词。] 结束。', '捕获 / 预览正文也保留气泡名字 / 台词');
  }

  section('宿主不上报用户消息时不误报');
  {
    setEmitUserMessage(false);
    const r = await j('POST', '/api/forward', { text: '程序化投递，宿主没有用户消息事件，但回复是这一轮的。' });
    const job = await waitJob(r.data.job.id);
    eq(job.status, 'done', '没有 user/message 也能完成', job.error || '');
    eq(job.sawOwnPrompt, null, '没有用户消息时确认状态是未知，不是 false');
    ok(!String(job.warn || '').includes('没法确认'), '不再弹「没法确认是这次投递」');
    setEmitUserMessage(true);
  }

  section('提示词来源正文');
  {
    const r = await j('POST', '/api/prompt-source/text');
    eq(r.status, 200, 'POST /api/prompt-source/text → 200');
    ok(String(r.data.text || '').includes('①测试场景'), '提示词来源返回最新助手正文');
    eq(r.data.mode, 'local', '提示词来源标成本进程');
    const direct = await j('GET', '/api/session-text?sessionId=s-target');
    eq(direct.status, 200, 'GET /api/session-text → 200');
    ok(String(direct.data.text || '').includes('①测试场景'), '会话正文接口按 id 读取');
    const origin = new URL(base).origin;
    await j('PUT', '/api/config', {
      target: { mode: 'remote', baseUrl: origin, routePath: ROUTE_PATH, sessionId: 's-target', title: '桥会话' },
    });
    const remote = await j('POST', '/api/prompt-source/text');
    eq(remote.status, 200, '远程提示词来源正文 → 200');
    eq(remote.data.mode, 'remote', '远程提示词来源标记正确');
    ok(String(remote.data.text || '').includes('①测试场景'), '远程会话正文接口能读到最新助手回复');
    await j('PUT', '/api/config', { target: { mode: 'local', baseUrl: '', sessionId: 's-target', title: '桥会话' } });
  }

  section('附加消息（最上面 / 最下面 / 空不启用）');
  {
    const target = sessions.get('s-target');
    const userTexts = () => target.events
      .filter((e) => e.type === 'user/message')
      .map((e) => (messageOf(e)?.content || []).map((x) => x.text || '').join(''));
    const topMarker = '（附加消息·最上面）';
    await j('PUT', '/api/config', { capture: { extraMessage: topMarker, extraPosition: 'top' } });
    const r = await j('POST', '/api/forward', { text: '附加消息最上面正文' });
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '附加消息置顶任务完成', done.error || '');
    const sentTop = userTexts().at(-1) || '';
    ok(sentTop.startsWith('【基础消息】'), '基础消息永远在第一条');
    ok(sentTop.indexOf(topMarker) < sentTop.indexOf('【正文】'), '侧边栏附加消息原样放在正文前面');
    ok(sentTop.includes('【正文】') && sentTop.includes('附加消息最上面正文') && sentTop.includes('【/正文】'), '正文被【正文】简单包裹');
    ok(sentTop.includes('【基础消息】') && sentTop.includes('生成 3 套提示词'), '每次投递都有基础消息，并写明生成几套');
    ok(sentTop.includes('Time sampled') && sentTop.includes('不是用户输入'), '桥消息里写明「时间注入不是用户输入」');

    const bottomMarker = '（附加消息·最下面）';
    await j('PUT', '/api/config', { capture: { extraMessage: bottomMarker, extraPosition: 'bottom' } });
    const r2 = await j('POST', '/api/forward', { text: '附加消息最下面正文' });
    const done2 = await waitJob(r2.data.job.id);
    eq(done2.status, 'done', '附加消息置底任务完成', done2.error || '');
    const sentBottom = userTexts().at(-1) || '';
    ok(sentBottom.endsWith('\n\n' + bottomMarker), '侧边栏附加消息原样放在最下面');
    ok(sentBottom.includes('【正文】') && sentBottom.includes('附加消息最下面正文') && sentBottom.includes('【/正文】'), '置底时正文仍被【正文】包裹');
    ok(sentBottom.indexOf('【/正文】') < sentBottom.indexOf(bottomMarker), '置底时附加消息在正文包裹之后');
    ok(sentBottom.indexOf('Time sampled') < sentBottom.indexOf(bottomMarker), '时间注入说明在用户附加消息之前（附加消息仍是最下面）');

    const before = userTexts().length;
    await j('PUT', '/api/config', { capture: { extraMessage: '   ', extraPosition: 'top' } });
    const r3 = await j('POST', '/api/forward', { text: '空附加消息正文' });
    const done3 = await waitJob(r3.data.job.id);
    eq(done3.status, 'done', '空附加消息任务完成', done3.error || '');
    ok(userTexts().length > before, '空附加消息仍然正常投递');
    const sentEmpty = userTexts().at(-1) || '';
    ok(sentEmpty.includes('【基础消息】'), '没有附加消息时基础消息仍存在');
    ok(sentEmpty.includes('【正文】') && sentEmpty.includes('空附加消息正文') && sentEmpty.includes('【/正文】'), '空白附加消息不启用，正文仍被包裹');
    await j('PUT', '/api/config', { capture: { extraMessage: '', extraPosition: 'top' } });
  }

  section('图片列表 / 直链');
  let imgId = '';
  {
    const r = await j('GET', '/api/images?page=1&size=24');
    eq(r.status, 200, 'GET /api/images → 200');
    ok(r.data.total >= 2, '列表里有图');
    imgId = r.data.items[0].id;
    const raw = await fetch(`${base}/img/${imgId}`);
    eq(raw.status, 200, 'GET /img/<id> → 200');
    const buf = Buffer.from(await raw.arrayBuffer());
    ok(buf[0] === 0x89 && buf[1] === 0x50, '返回的是真 PNG');
    eq(raw.headers.get('cache-control'), 'private, max-age=604800, immutable', '图片有 immutable 浏览器缓存');
    ok(!!raw.headers.get('last-modified'), '图片返回 Last-Modified');
    const etag = raw.headers.get('etag');
    const notMod = await fetch(`${base}/img/${imgId}`, { headers: { 'If-None-Match': etag } });
    eq(notMod.status, 304, 'ETag 命中返回 304');
    const rec = await j('GET', `/api/images/${imgId}`);
    ok(rec.data.image.positive.includes('white dress') || rec.data.image.positive.includes('black dress'), '单张记录带提示词');
  }

  section('收藏 / 取消收藏');
  {
    const f = await j('POST', `/api/images/${imgId}/favorite`);
    eq(f.status, 200, '收藏 → 200');
    const favRoot = path.join(dataDir, 'output', '_favorites');
    eq(path.dirname(f.data.to), favRoot, '收藏副本直接放在 _favorites 根目录，不再按会话分文件夹');
    const list = await j('GET', '/api/favorites');
    ok(list.data.total >= 1, '收藏夹里有 1 张');
    // 收藏副本被外部删掉：收藏夹同步应清掉失效收藏记录，原图不动。
    fs.unlinkSync(f.data.to);
    const sync = await j('POST', '/api/images/sync', { apply: true, favorites: true });
    eq(sync.status, 200, '收藏夹同步 → 200');
    eq(sync.data.favorites.removed, 1, '收藏夹同步清掉 1 条失效收藏');
    const listAfterSync = await j('GET', '/api/favorites');
    eq(listAfterSync.data.total, 0, '同步后收藏夹不再有黑图记录');
    const u = await j('POST', `/api/images/${imgId}/unfavorite`);
    eq(u.status, 200, '取消收藏 → 200');
    const list2 = await j('GET', '/api/favorites');
    eq(list2.data.total, 0, '收藏夹清空');
  }

  section('回收站 / 还原');
  {
    const r = await j('POST', `/api/images/${imgId}/recycle`);
    eq(r.status, 200, '回收 → 200');
    ok(r.data.to.includes('_recycle'), '搬进 _recycle');
    const again = await j('POST', `/api/images/${imgId}/recycle`);
    eq(again.status, 200, '重复回收仍返回 200');
    eq(again.data.already, true, '重复回收被识别为 already');
    const bin = await j('GET', '/api/recycle');
    ok(bin.data.total >= 1, '回收站里有 1 张');
    const list = await j('GET', '/api/images?page=1&size=24');
    ok(!list.data.items.some((i) => i.id === imgId), '列表里不再显示');
    const back = await j('POST', `/api/images/${imgId}/restore`);
    eq(back.status, 200, '还原 → 200');
    const list2 = await j('GET', '/api/images?page=1&size=24');
    ok(list2.data.items.some((i) => i.id === imgId), '列表里又出现了');
  }

  section('规则预览');
  {
    const r = await j('GET', '/api/rules');
    eq(r.data.rules.length, 3, '三套规则');
    const p = await j('POST', '/api/rule/preview', { text: TARGET_REPLY });
    eq(p.data.sets.length, 2, '预览切出 2 套');
    eq(p.data.sets[0].title, '测试场景·一', '标题正确');
    eq(p.data.sets[0].size.w, 832, 'size 正确');
    const anchored = [
      '①锚点场景', 'anchor: 她推开门，雨声一下子涌进来。', 'size: 832x1216',
      `${FENCE}text`, '1girl, solo, standing, doorway', '', 'She opens the door. Rain pours in.', FENCE,
    ].join('\n');
    const pa = await j('POST', '/api/rule/preview', { text: anchored });
    eq(pa.data.sets.length, 1, '带 anchor 的预览切出 1 套');
    eq(pa.data.sets[0].anchor, '她推开门，雨声一下子涌进来。', '规则预览接口把 anchor 返回给工作台');
    eq(pa.data.sets[0].title, '锚点场景', '带 anchor 的预览仍保留标题');
    const chat = await j('POST', '/api/rule/preview', { text: '这是一段闲聊，没有标题也没有围栏。' });
    eq(chat.data.nonDelivery, true, '闲聊判为非交付');

    const all = await j('POST', '/api/rule/preview', { ruleId: 'all_text', text: 'one girl\n\nstanding by the window.' });
    eq(all.data.sets.length, 1, '全部匹配只出 1 套');
    ok(all.data.sets[0].positive.includes('standing by the window'), '全部匹配保留整条正文');

    const tags = { title: '[[/T]]', size: '[[/S]]', positive: '[[/P]]', negative: '[[/N]]' };
    const customText = [
      '[[T]]一[[/T]]', '[[S]]832x1216[[/S]]', '[[P]]a, b[[/P]]', '[[N]]blur[[/N]]',
      '[[T]]二[[/T]]', '[[S]]1024x1024[[/S]]', '[[P]]c, d[[/P]]', '[[N]][[/N]]',
    ].join('\n');
    const custom = await j('POST', '/api/rule/preview', { ruleId: 'custom_tags', text: customText, customTags: tags });
    eq(custom.data.sets.length, 2, '自定义预览切出 2 套');
    eq(custom.data.sets[1].title, '二', '自定义标题正确');
    eq(custom.data.sets[0].negative, 'blur', '自定义负面正确');

    await j('PUT', '/api/config', { capture: { matchRule: 'custom_tags', customTags: tags } });
    const viaCfg = await j('POST', '/api/rule/preview', { text: customText });
    eq(viaCfg.data.sets.length, 2, '配置里的自定义标签会被预览使用');
    await j('PUT', '/api/config', { capture: { matchRule: 'contract_v2' } });
  }

  section('捕获（自动投递）');
  {
    await j('PUT', '/api/config', { capture: { autoForward: true, autoGenerate: true, timeoutMs: 10000 } });
    await sleep(300); // 等 capture 重建
    const text = '第二段正文：她坐到椅子上，把双手交叠放在膝上，房间很安静。';
    emit('s-source', 'assistant/message', {
      turn: 9,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    // 去抖 900ms + 投递 + 出图
    let found = null;
    for (let i = 0; i < 60 && !found; i += 1) {
      await sleep(250);
      const list = await j('GET', '/api/jobs?limit=8');
      found = (list.data.jobs || []).find((x) => x.source === 'capture' && x.sourceSessionId === 's-source');
    }
    ok(!!found, '捕获产生了一条任务');
    const done = found ? await waitJob(found.id) : null;
    eq(done?.status, 'done', '捕获任务出图完成', done?.error || '');
    eq(done?.images.length, 2, '捕获任务也是 2 张');

    // 自动投递和手动投递是同一套组装：侧边栏附加消息也必须带上。
    const capTarget = sessions.get('s-target');
    const capUserTexts = () => capTarget.events
      .filter((e) => e.type === 'user/message')
      .map((e) => (messageOf(e)?.content || []).map((x) => x.text || '').join(''));
    const capMarker = '（自动投递附加消息）';
    await j('PUT', '/api/config', { capture: { extraMessage: capMarker, extraPosition: 'top', clearAfterSend: false } });
    const capBody = '自动投递要带附加消息的正文。';
    emit('s-source', 'assistant/message', {
      turn: 11,
      message: { role: 'assistant', content: [{ type: 'text', text: capBody }] },
    });
    let capJob = null;
    for (let i = 0; i < 60 && !capJob; i += 1) {
      await sleep(250);
      const list = await j('GET', '/api/jobs?limit=8');
      capJob = (list.data.jobs || []).find((x) => x.source === 'capture' && x.sourceSessionId === 's-source'
        && Number(x.sourceTurn) === 11);
    }
    ok(!!capJob, '自动投递产生了第二条任务');
    const capDone = capJob ? await waitJob(capJob.id) : null;
    eq(capDone?.status, 'done', '自动投递任务完成', capDone?.error || '');
    const capSent = capUserTexts().at(-1) || '';
    ok(capSent.includes(capMarker), '自动投递也带上侧边栏附加消息', capSent);
    ok(capSent.includes('【正文】') && capSent.includes(capBody), '自动投递正文仍在【正文】里');
    await j('PUT', '/api/config', { capture: { extraMessage: '', extraPosition: 'top', clearAfterSend: true } });

    // Tavern 开局：会话里只有人物卡开场（一条助手消息，前面没有真人消息）。
    // 这种「正文」不能投出去 —— 之前会把开场白当成最新正文。
    sessions.set('s-greeting', {
      id: 's-greeting', title: '沐白形象管理', seq: 1, running: false,
      events: [
        { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '开始。请从人物卡给定的开场继续。' }], source: { kind: 'plugin:dsh-tavern' } } },
      ],
    });
    await j('PUT', '/api/config', {
      source: { followActive: false, mode: 'local', sessionId: 's-greeting', title: '沐白形象管理' },
    });
    await sleep(400); // 等 capture 重建
    emit('s-greeting', 'assistant/message', {
      turn: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '还是这间接待区，只是楚琪已经换了个人。她身边的杨小欣却还是老样子。' }] },
    });
    await sleep(1800);
    const ghost = await j('GET', '/api/jobs?limit=8');
    ok(!(ghost.data.jobs || []).some((x) => x.sourceSessionId === 's-greeting'),
      '只有人物卡开场的会话不会产生投递任务');

    // 同一条会话真的写出第二段正文（turn 2）时照常投递，别把正常捕获一起拦掉。
    emit('s-greeting', 'assistant/message', {
      turn: 2,
      message: { role: 'assistant', content: [{ type: 'text', text: '真正文来了：她把窗推开一条缝，雨声和凉气一起涌进来。' }] },
    });
    let realJob = null;
    for (let i = 0; i < 30 && !realJob; i += 1) {
      await sleep(200);
      const list = await j('GET', '/api/jobs?limit=8');
      realJob = (list.data.jobs || []).find((x) => x.sourceSessionId === 's-greeting');
    }
    ok(!!realJob, '有正文的回复照常投递');
    if (realJob) await waitJob(realJob.id);
    sessions.delete('s-greeting');
    await j('PUT', '/api/config', {
      source: { followActive: false, mode: 'local', sessionId: 's-source', title: '正文会话' },
    });
    await sleep(400);
  }

  section('悬浮球手动抓当前会话');
  {
    emit('s-source', 'assistant/message', {
      turn: 10,
      message: { role: 'assistant', content: [{ type: 'text', text: '第三段正文：她推开门，外面的雨声涌了进来。' }] },
    });
    const p = await j('POST', '/api/capture', { sessionId: 's-source', forward: false });
    eq(p.status, 200, '预览当前会话正文 → 200');
    ok(p.data.text.includes('第三段正文'), '抓到的是最后一条助手回复');
  }

  section('手动投递按正文来源（不是当前会话）');
  {
    await j('PUT', '/api/config', {
      source: { followActive: false, mode: 'local', sessionId: 's-source', title: '正文会话' },
      target: { mode: 'local', sessionId: 's-target', title: '桥会话' },
    });
    await j('POST', '/api/active-session', { sessionId: 's-target', title: '桥会话' });
    const target = sessions.get('s-target');
    const usersBefore = target.events.filter((e) => e.type === 'user/message').length;
    const r = await j('POST', '/api/forward-source', { autoGenerate: true });
    eq(r.status, 200, 'POST /api/forward-source → 200');
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '正文来源手动投递任务完成', done.error || '');
    eq(done.sourceSessionId, 's-source', '手动投递的来源是正文来源会话');
    eq(done.ownerSessionId, 's-target', '图片归属仍是当前会话');
    const users = target.events.filter((e) => e.type === 'user/message');
    ok(users.length > usersBefore, '桥会话收到了一次手动投递');
    const sent = (messageOf(users.at(-1))?.content || []).map((x) => x.text || '').join('');
    ok(sent.includes('第三段正文'), '手动抓的是正文来源的最后一条助手回复');
  }

  section('概览正文框：预览与手写正文');
  {
    const target = sessions.get('s-target');
    const jobsBefore = (await j('GET', '/api/jobs?limit=80')).data.jobs.length;
    const usersBeforePreview = target.events.filter((e) => e.type === 'user/message').length;
    const p = await j('POST', '/api/body-source/preview');
    eq(p.status, 200, '预览正文来源最新回复 → 200');
    ok(String(p.data.text || '').includes('第三段正文'), '正文框能读到正文来源最新回复');
    eq(p.data.sessionId, 's-source', '预览带上正文来源会话');
    eq(p.data.turn, 10, '预览带上正文来源轮次');
    eq((await j('GET', '/api/jobs?limit=80')).data.jobs.length, jobsBefore, '预览只读，不创建投递任务');
    eq(target.events.filter((e) => e.type === 'user/message').length, usersBeforePreview, '预览只读，不往桥会话发消息');

    const custom = '手写正文：她把窗推开，雨声一下子涌进来。';
    const before = target.events.filter((e) => e.type === 'user/message').length;
    const r = await j('POST', '/api/forward-source', { autoGenerate: true, text: custom, sourceTurn: 10 });
    eq(r.status, 200, '手写正文投递 → 200');
    eq(r.data.text, custom, '投递结果回显手写正文');
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '手写正文任务完成', done.error || '');
    eq(done.sourceSessionId, 's-source', '手写正文仍记录正文来源会话');
    eq(done.sourceTurn, 10, '手写正文保留来源轮次');
    const users = target.events.filter((e) => e.type === 'user/message');
    ok(users.length > before, '桥会话收到手写正文');
    const sent = (messageOf(users.at(-1))?.content || []).map((x) => x.text || '').join('');
    ok(sent.includes(custom), '手写正文原样投递');
    ok(!sent.includes('第三段正文'), '手写正文时不再塞入最新回复');
  }

  section('正文来源跟随本会话');
  {
    await j('PUT', '/api/config', {
      source: { followActive: true, mode: 'local', sessionId: 's-target', title: '桥会话' },
      target: { mode: 'local', sessionId: 's-target', title: '桥会话' },
    });
    await j('POST', '/api/active-session', { sessionId: 's-source', title: '正文会话' });
    const st = await j('GET', '/api/state');
    eq(st.data.capture.source.sessionId, 's-source', 'state 里的正文来源已换成当前会话');
    await sleep(300);
    const unique = '跟随本会话自动捕获：她关上门，靠在门板上听外面的雨。';
    emit('s-source', 'assistant/message', {
      turn: 21,
      message: { role: 'assistant', content: [{ type: 'text', text: unique }] },
    });
    let captured = null;
    for (let i = 0; i < 60 && !captured; i += 1) {
      await sleep(250);
      const list = await j('GET', '/api/jobs?limit=10');
      captured = (list.data.jobs || []).find((x) => x.source === 'capture'
        && x.sourceSessionId === 's-source' && String(x.textPreview || '').includes('跟随本会话自动捕获'));
    }
    ok(!!captured, '勾选本会话后自动捕获当前会话');
    const capturedDone = captured ? await waitJob(captured.id) : null;
    eq(capturedDone?.status, 'done', '跟随本会话的自动捕获任务完成', capturedDone?.error || '');
    const r = await j('POST', '/api/forward-source', { autoGenerate: true });
    eq(r.status, 200, '跟随本会话投递 → 200');
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '跟随本会话投递完成', done.error || '');
    eq(done.sourceSessionId, 's-source', '跟随本会话时抓的是当前会话');
    eq(done.ownerSessionId, 's-source', '跟随本会话时归属当前会话');
    await j('PUT', '/api/config', {
      source: { followActive: false, mode: 'local', sessionId: 's-source', title: '正文会话' },
    });
  }

  section('中止（投递中）');
  {
    // 让会话永远不结束：临时把 prompt 换成不落 turn/end
    const origPrompt = ctx.get('sessionController').prompt;
    ctx.get('sessionController').prompt = async (request) => {
      const s = sessions.get(request.sessionId);
      s.running = true;
      return { ok: true };
    };
    const r = await j('POST', '/api/forward', { text: '这一条会卡住' });
    const id = r.data.job.id;
    await sleep(200);
    const a = await j('POST', `/api/jobs/${id}/abort`);
    eq(a.status, 200, '中止 → 200');
    eq(a.data.job.status, 'cancelled', '任务变成 cancelled');
    ok(cancelled.includes('s-target'), '通知宿主取消了那一轮');
    ctx.get('sessionController').prompt = origPrompt;
  }

  section('投递模式：空闲 queue / 忙时 steer');
  {
    setReplyText('【正文】ok');
    sessions.set('s-mode', { id: 's-mode', title: 'mode', running: false, seq: 0, events: [] });
    const scLocal = ctx.get('sessionController');
    scLocal.lastMode = '';
    const got = await askTarget({ mode: 'local', ctx, sc: scLocal, sessionId: 's-mode', text: 'hello queue mode', timeoutMs: 5000 });
    eq(scLocal.lastMode, 'queue', '目标空闲时用 queue 投递');
    eq(got.deliveryMode, 'queue', '结果里带 deliveryMode，便于排查');
    const sessionSrc = fs.readFileSync(new URL('../lib/session.js', import.meta.url), 'utf8');
    ok(/IDLE_WAIT_MS = 15000/.test(sessionSrc), '先最多等 15 秒让目标会话空闲');
    ok(/deliveryMode = busyBefore \? 'steer' : 'queue'/.test(sessionSrc), '目标还忙就改用 steer，正文不会被排到下一轮（只看到时间戳）');
  }

  section('自定义匹配 → 正常注入工作流');
  {
    const tags = { title: '[[/T]]', size: '[[/S]]', positive: '[[/P]]', negative: '[[/N]]' };
    setReplyText([
      '[[T]]自定义一[[/T]]',
      '[[S]]1024x768[[/S]]',
      '[[P]]1girl, solo, custom one[[/P]]',
      '[[N]]bad hands[[/N]]',
      '',
      '[[T]]自定义二[[/T]]',
      '[[S]]832x1216[[/S]]',
      '[[P]]1boy, solo, custom two[[/P]]',
      '[[N]][[/N]]',
    ].join('\n'));
    await j('PUT', '/api/config', { capture: { matchRule: 'custom_tags', customTags: tags, timeoutMs: 10000 } });
    const r = await j('POST', '/api/forward', { text: '自定义标签测试正文' });
    eq(r.status, 200, '自定义匹配投递 → 200');
    const done = await waitJob(r.data.job.id);
    eq(done.status, 'done', '自定义匹配任务完成', done.error || '');
    eq(done.sets.length, 2, '自定义标签切出 2 套');
    eq(done.sets[0].title, '自定义一', '自定义标题进入任务');
    eq(done.sets[0].positive, '1girl, solo, custom one', '自定义正面进入工作流');
    eq(done.images.length, 2, '自定义两套都出了图');
    const sent = JSON.stringify(comfy.promptIds[comfy.promptIds.length - 2].body);
    ok(sent.includes('custom one'), '自定义正面注入 ComfyUI');
    await j('PUT', '/api/config', { capture: { matchRule: 'contract_v2' } });
    setReplyText(TARGET_REPLY);
  }

  section('最多匹配几套 / 无标题无 size / 图片归当前聊天');
  {
    await j('PUT', '/api/config', { capture: { matchRule: 'contract_v2', maxSets: 1 } });
    setReplyText(TARGET_REPLY);
    const capped = await j('POST', '/api/forward', { text: '最多匹配测试正文' });
    const cappedJob = await waitJob(capped.data.job.id);
    eq(cappedJob.status, 'done', '最多匹配 1 套任务完成', cappedJob.error || '');
    eq(cappedJob.sets.length, 1, 'maxSets=1 时只取第一套');
    ok((cappedJob.warn || '').includes('最多匹配 1 套提示词'), '超过上限时提示按最多匹配套数截断');

    await j('PUT', '/api/config', { capture: { maxSets: 3 } });
    await j('POST', '/api/active-session', { sessionId: 's-source', title: '正文会话' });
    const r = await j('POST', '/api/generate', {
      sessionId: 's-source', sourceSessionId: 's-source', sourceTurn: 7,
      // 工作台出图靠正文判断落位：锚点就在这份正文里 → 插进会话夹。
      text: '前面还有两句话。手动工作台里粘的最后一句。',
      sets: [{ title: '', anchor: '手动工作台里粘的最后一句。', size: null, positive: '1girl, solo, no title, no size', negative: '' }],
    });
    const job = await waitJob(r.data.job.id);
    eq(job.status, 'done', '无标题无 size 的手动 sets 能出图', job.error || '');
    eq(job.sets[0].title, '', '标题可以为空');
    eq(job.sets[0].size, null, 'size 可以为空');
    eq(job.sets[0].anchor, '手动工作台里粘的最后一句。', '手动 sets 保留 anchor');
    eq(job.images[0].anchor, '手动工作台里粘的最后一句。', '手动出图也把 anchor 写进图片记录');
    eq(job.images[0].turn, 7, '手动出图也把 sourceTurn 写进图片记录');
    eq(job.ownerSessionId, 's-source', '任务记录当前聊天会话');
    eq(job.ownerSessionTitle, '正文会话', '任务记录当前聊天标题');
    eq(job.images.length, 1, '无标题无 size 也出了 1 张');
    const img = await j('GET', `/api/images/${job.images[0].id}`);
    eq(img.data.image.sessionId, 's-source', '图片归当前聊天，而不是正文来源');
    ok(img.data.image.absPath.includes('正文会话'), '图片目录使用会话名');
    ok(!/[\\/]\d{4}-\d{2}-\d{2}[\\/]/.test(img.data.image.absPath), '图片目录不再按日期细分');
    const folder = await j('POST', '/api/open-folder', { scope: 'session', sessionId: 's-source', sessionTitle: '正文会话', dry: true });
    eq(folder.status, 200, '打开会话位置（预演）→ 200');
    ok(folder.data.path.includes('正文会话'), '当前会话位置指向会话名目录');
    eq(folder.data.path, path.dirname(img.data.image.absPath), '打开位置使用图片实际所在目录，不靠可能缺失的标题');
    eq(folder.data.noImages, false, '有图时会话位置可打开');
    const unnamed = await j('POST', '/api/open-folder', { scope: 'session', sessionId: 's-noimages', sessionTitle: '', dry: true });
    ok(!unnamed.data.path.includes('s-noimages'), '没有标题时也不用 sessionId 当文件夹名');
    eq(unnamed.data.noImages, true, '没图时只报告 noImages，不创建文件夹');
    const noOpen = await j('POST', '/api/open-folder', { scope: 'session', sessionId: 's-noimages', sessionTitle: '' });
    eq(noOpen.data.noImages, true, '没图时实际点击也只返回提示，不打开空目录');
    ok(!fs.existsSync(path.join(dataDir, 'output', '未命名会话')), '没图时没有创建空会话文件夹');
    const chatIndexFile = path.join(dataDir, 'output', '_chat.json');
    ok(fs.existsSync(chatIndexFile), '会话索引写在 output 根目录');
    const chatIndex = JSON.parse(fs.readFileSync(chatIndexFile, 'utf8'));
    eq(chatIndex.folders['正文会话']?.sessionId, 's-source', '根索引记录会话 id');
    eq(chatIndex.folders['旧会话']?.sessionId, 's-legacy', '旧版每目录 _chat.json 已迁到根索引');
    ok(!fs.existsSync(path.join(legacyDir, '_chat.json')), '迁移后旧版目录内 _chat.json 已删除');
    ok(!fs.existsSync(path.join(path.dirname(img.data.image.absPath), '_chat.json')), '会话图片目录里不再写 _chat.json');
    const favFolder = await j('POST', '/api/open-folder', { scope: 'favorites', dry: true });
    eq(favFolder.data.path, path.join(dataDir, 'output', '_favorites'), '收藏夹打开位置就是 _favorites 根目录');
    ok(!fs.existsSync(path.join(dataDir, 'output', '_chat-folders.json')), '不再生成 _chat-folders.json 兼容映射');
    const allFolder = await j('POST', '/api/open-folder', { scope: 'all', dry: true });
    eq(allFolder.status, 200, '打开全部位置（预演）→ 200');
    ok(allFolder.data.path === dataDir || allFolder.data.path.endsWith('output'), '全部位置指向图片根目录');
    const recycleFolder = await j('POST', '/api/open-folder', { scope: 'recycle', dry: true });
    eq(recycleFolder.status, 200, '打开回收站位置（预演）→ 200');
    ok(recycleFolder.data.path.includes('_recycle'), '回收站位置指向 _recycle 文件夹');
  }

  section('同一个会话既是正文来源又是提示词来源');
  {
    // 工作台直接拿提取好的提示词出图，不往会话里投任何东西：
    // 即使提示词来源 = 正文来源，也不该被「防回环」误拦。
    const cfg = await j('PUT', '/api/config', {
      target: { mode: 'local', sessionId: 's-source', title: '正文会话' },
    });
    eq(cfg.data.config.target.sessionId, 's-source', '提示词来源可以和正文来源是同一个会话');
    const src = sessions.get('s-source');
    const usersBefore = src.events.filter((e) => e.type === 'user/message').length;
    const r = await j('POST', '/api/generate', {
      sessionId: 's-source', sessionTitle: '正文会话',
      sourceSessionId: 's-source', sourceSessionTitle: '正文会话',
      text: '前面还有一句话。同一会话里提取的最后一句。',
      sets: [{ title: '同会话', anchor: '同一会话里提取的最后一句。', size: null, positive: '1girl, same session manual', negative: '' }],
    });
    eq(r.status, 200, '同会话手动生图 → 200');
    const job = await waitJob(r.data.job.id);
    eq(job.status, 'done', '同会话手动生图完成', job.error || '');
    eq(job.images.length, 1, '同会话手动生图正常出 1 张');
    eq(job.sets[0].anchor, '同一会话里提取的最后一句。', '同会话手动生图保留锚点');
    eq(src.events.filter((e) => e.type === 'user/message').length, usersBefore, '工作台生图不往会话里投递正文');
    const img = await j('GET', `/api/images/${job.images[0].id}`);
    eq(img.data.image.sessionId, 's-source', '同会话手动生图仍归当前聊天');
    await j('PUT', '/api/config', { target: { mode: 'local', sessionId: 's-target', title: '桥会话' } });
  }

  section('图片替换：重新生成当前图 / 请求生成替换旧图');
  {
    const sid = 's-replace';
    const title = '替换测试';
    // 用同一条正文做两次请求生成，验证「同一正文只保留最新一组」。
    const replaceBody = '替换测试正文。';
    // 重新生成现在强制读正文来源的最新正文，这里把来源会话的最新回复对齐成同一条。
    emit('s-source', 'assistant/message', {
      turn: 77,
      message: { role: 'assistant', content: [{ type: 'text', text: replaceBody }] },
    });
    const g = await j('POST', '/api/forward', {
      text: replaceBody, ownerSessionId: sid, ownerSessionTitle: title,
    });
    const base = await waitJob(g.data.job.id);
    eq(base.status, 'done', '替换测试基础任务完成', base.error || '');
    eq(base.images.length, 2, '基础任务出 2 张');
    const oldId = base.images[0].id;
    const oldFileName = base.images[0].fileName;
    const beforeRegen = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    const oldIndex = beforeRegen.data.items.findIndex((i) => i.id === oldId);

    const rg = await j('POST', '/api/regenerate', {
      imageId: oldId, jobId: base.id, setIndex: base.images[0].setIndex,
      sessionId: sid, sessionTitle: title,
      // 图片框「服装错位」快捷按钮就是这条：单张重新生成 + 固定要求。
      extra: '服装错位（角色互串服装）',
    });
    const rjob = await waitJob(rg.data.job.id);
    eq(rjob.status, 'done', '重新生成当前图完成', rjob.error || '');
    eq(rjob.sets.length, 1, '重新生成只针对当前图片对应的一套提示词');
    eq(rjob.images.length, 1, '重新生成只出一张');
    eq(rjob.images[0].id, oldId, '重新生成原地复用同一图片 id');
    eq(rjob.images[0].setIndex, 0, '新图保留当前 setIndex');
    eq(rjob.regenMode, 'single', '仅此图重生成标记为 single');
    ok(String(rjob.images[0].url || '').includes('?v='), '原地替换后 URL 带版本号，绕过 immutable 缓存');
    ok(String(rjob.text) === replaceBody, 'job.text 保留正文原文，不再混入指令');
    ok(String(rjob.outgoingText).includes('【基础消息】') && String(rjob.outgoingText).includes('重新生成「') && String(rjob.outgoingText).includes('这张图的提示词（1 套）'), '仅此图投递带基础消息（用标题认人）');
    // 跟酒馆版一致：重新生成不带正文（省 token），玩家要求进【重新生成要求】。
    ok(!String(rjob.outgoingText).includes('【正文】'), '重新生成不重发正文');
    ok(!String(rjob.outgoingText).includes('第 1 张') && !String(rjob.outgoingText).includes('第1张'), '重新生成不再报「第 N 张」');
    ok(String(rjob.outgoingText).includes('【重新生成要求】')
      && String(rjob.outgoingText).includes('服装错位（角色互串服装）')
      && String(rjob.outgoingText).includes('【/重新生成要求】'), '服装错位快捷要求进【重新生成要求】（和仅此图同一条消息）');
    const afterRegen = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(afterRegen.data.total, 2, '重新生成后图片数量不变');
    eq(afterRegen.data.items.findIndex((i) => i.id === oldId), oldIndex, '重新生成保留原图片位置，不排到最新');
    ok(afterRegen.data.items.some((i) => i.id === oldId && i.fileName !== oldFileName), '原图片记录换成新文件');
    const bin1 = await j('GET', '/api/recycle');
    ok(bin1.data.items.some((i) => i.id !== oldId && i.fileName === oldFileName), '旧文件作为独立回收站记录保留');

    // 第二张也走「仅此图」：setIndex 原本是 1，替换后要归 0，
    // 否则下一次重新生成会拿 1 去单套任务里找不到。
    const other = base.images[1];
    const otherIndex = afterRegen.data.items.findIndex((i) => i.id === other.id);
    const rg2 = await j('POST', '/api/regenerate', {
      imageId: other.id, jobId: base.id, setIndex: other.setIndex,
      sessionId: sid, sessionTitle: title,
    });
    const rjob2 = await waitJob(rg2.data.job.id);
    eq(rjob2.status, 'done', '第二张原地重生成完成', rjob2.error || '');
    eq(rjob2.images[0].id, other.id, '第二张也复用原图片 id');
    eq(rjob2.images[0].setIndex, 0, '单套任务替换后 setIndex 归 0');
    const afterRegen2 = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(afterRegen2.data.total, 2, '第二张替换后图片数量仍不变');
    eq(afterRegen2.data.items.findIndex((i) => i.id === other.id), otherIndex, '第二张替换后也保留原位置');

    await j('PUT', '/api/config', { capture: { extraMessage: '投递后应留空', clearAfterSend: true } });
    const beforeReplace = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    const oldIds = beforeReplace.data.items.map((i) => i.id);
    const f = await j('POST', '/api/forward', {
      text: replaceBody, ownerSessionId: sid, ownerSessionTitle: title, replaceOld: true,
    });
    const fj = await waitJob(f.data.job.id);
    eq(fj.status, 'done', '请求生成替换任务完成', fj.error || '');
    eq(fj.images.length, 2, '请求生成重新出一整套图');
    const afterReplace = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(afterReplace.data.total, 2, '请求生成后当前会话只剩新图');
    ok(afterReplace.data.items.every((i) => !oldIds.includes(i.id)), '请求生成前已有的旧图全部被替换');
    const bin2 = await j('GET', '/api/recycle');
    ok(oldIds.every((id) => bin2.data.items.some((i) => i.id === id)), '请求生成替换的旧图都进了回收站');

    const autoBefore = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    const autoImage = autoBefore.data.items[0];
    const autoR = await j('POST', '/api/regenerate', {
      imageId: autoImage.id, jobId: autoImage.jobId, setIndex: autoImage.setIndex,
      sessionId: sid, sessionTitle: title, mode: 'auto',
    });
    const autoJob = await waitJob(autoR.data.job.id);
    eq(autoJob.status, 'done', '黑图复用模式重生成完成', autoJob.error || '');
    eq(autoJob.regenMode, 'auto', '黑图复用模式标记为 auto');
    eq(autoJob.internal, true, '黑图补图标记为内部任务，不当作新一轮“本次出图”');
    eq(autoJob.images.length, 1, '黑图复用模式只替换一张');
    eq(autoJob.images[0].id, autoImage.id, '黑图补图复用同一图片 id，不新增排序项');
    ok(String(autoJob.images[0].url || '').includes('?v='), '黑图原地替换后 URL 带版本号，绕过 immutable 缓存');
    const autoAfter = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(autoAfter.data.total, 2, '黑图补图后图片数量不变');
    ok(autoAfter.data.items.some((i) => i.id === autoImage.id), '黑图补图后原图片位置仍在');
    ok(!String(autoJob.outgoingText || '').includes('重新生成第'), '黑图复用模式不会多发会话指令');
    const blackLog = await j('POST', '/api/black-check', {
      imageId: 'img_probe', fileName: 'probe.png', bytes: 25468, black: true,
      darkRatio: 1, meanLum: 0, brightRatio: 0, coverage: 1,
    });
    eq(blackLog.status, 200, '黑图判定可以写进 Host 日志');
    const logsNow = await j('GET', '/api/logs');
    ok((logsNow.data.logs || []).some((l) => /黑图检测/.test(l.message)), '日志里能看到黑图判定的统计');

    const allBefore = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    const allOldIds = allBefore.data.items.map((i) => i.id);
    const allImage = allBefore.data.items[0];
    const all = await j('POST', '/api/regenerate', {
      imageId: allImage.id, jobId: allImage.jobId, setIndex: allImage.setIndex,
      sessionId: sid, sessionTitle: title, mode: 'all', extra: '保持人物不变',
    });
    const allJob = await waitJob(all.data.job.id);
    eq(allJob.status, 'done', '全部重生成完成', allJob.error || '');
    eq(allJob.regenMode, 'all', '全部重生成标记为 all');
    eq(allJob.images.length, 2, '全部重生成仍出本轮的两张');
    ok(String(allJob.outgoingText).includes('【基础消息】') && String(allJob.outgoingText).includes('重新生成本轮这 2 张图的提示词（2 套）'), '全部重生成投递带基础消息和套数');
    ok(!String(allJob.outgoingText).includes('【正文】'), '全部重生成也不重发正文');
    ok(String(allJob.outgoingText).includes('【重新生成要求】') && String(allJob.outgoingText).includes('保持人物不变') && String(allJob.outgoingText).includes('【/重新生成要求】'), '玩家要求进【重新生成要求】（跟酒馆版同一个块名）');
    ok(!String(allJob.outgoingText).includes('【额外要求】'), '不再有【额外要求】这一块');
    const afterAll = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(afterAll.data.total, 2, '全部重生成后同一正文只保留最新一组');
    ok(allOldIds.every((id) => !afterAll.data.items.some((i) => i.id === id)), '全部重生成的旧图全部离开当前列表');
    const bin3 = await j('GET', '/api/recycle');
    ok(allOldIds.every((id) => bin3.data.items.some((i) => i.id === id)), '全部重生成的旧图都进了回收站');
    const cfgAfter = await j('GET', '/api/config');
    eq(cfgAfter.data.config.capture.extraMessage, '', '投递成功后附加消息自动留空');
  }

  section('同一正文替换不误伤其它正文');
  {
    const sid = 's-replace-body';
    const title = '同正文替换';
    const a1 = await j('POST', '/api/forward', { text: '正文 A。', ownerSessionId: sid, ownerSessionTitle: title });
    const a1Job = await waitJob(a1.data.job.id);
    // 正文 B 换成另一段锚点：同锚点就是同一个位置（T7），两段正文用同一批锚点
    // 本来就会互相替换，那不是「误伤」，是设计如此。
    const B_REPLY = TARGET_REPLY
      .replace('她站在窗边，回头看了一眼。', '她靠在门框上，手里拿着一封信。')
      .replace('她坐到椅子上，把双手交叠放在膝上。', '风吹过窗帘，把桌上的纸吹散了一地。');
    setReplyText(B_REPLY);
    const b1 = await j('POST', '/api/forward', { text: '正文 B。', ownerSessionId: sid, ownerSessionTitle: title });
    const b1Job = await waitJob(b1.data.job.id);
    const favId = a1Job.images[0].id;
    await j('POST', `/api/images/${favId}/favorite`);
    setReplyText(TARGET_REPLY);
    const a2 = await j('POST', '/api/forward', {
      text: '正文 A。', ownerSessionId: sid, ownerSessionTitle: title, replaceOld: true,
    });
    const a2Job = await waitJob(a2.data.job.id);
    eq(a1Job.status, 'done', '正文 A 首轮完成');
    eq(b1Job.status, 'done', '正文 B 首轮完成');
    eq(a2Job.status, 'done', '正文 A 再生成完成');
    const list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.total, 4, '正文 A 替换后：A 新 2 张 + B 的 2 张');
    ok(a1Job.images.every((i) => !list.data.items.some((x) => x.id === i.id)), '正文 A 的旧图被回收');
    ok(b1Job.images.every((i) => list.data.items.some((x) => x.id === i.id)), '正文 B 的图不受影响');
    ok(a2Job.images.every((i) => list.data.items.some((x) => x.id === i.id)), '正文 A 的新图保留');
    const favs = await j('GET', '/api/favorites');
    ok(favs.data.items.some((i) => i.id === favId), '被替换的收藏图仍留在收藏夹');
  }

  section('同会话改标题：目录复用');
  {
    const output = path.join(dataDir, 'output');
    const r1 = await j('POST', '/api/generate', {
      sessionId: 's-rename',
      sessionTitle: '第一次标题',
      text: '重命名测试正文。换标题不该换目录。',
      sets: [{ title: '', anchor: '换标题不该换目录。', size: null, positive: '1girl, solo, rename one', negative: '' }],
    });
    const job1 = await waitJob(r1.data.job.id);
    eq(job1.status, 'done', '同会话改标题后仍能出图', job1.error || '');
    const img1 = await j('GET', `/api/images/${job1.images[0].id}`);
    const dir1 = path.dirname(img1.data.image.absPath);
    ok(dir1.includes('第一次标题'), '第一次出图按会话标题建目录');

    const r2 = await j('POST', '/api/generate', {
      sessionId: 's-rename',
      sessionTitle: '第二次标题',
      text: '重命名测试正文。换标题不该换目录。',
      sets: [{ title: '', anchor: '换标题不该换目录。', size: null, positive: '1girl, solo, rename two', negative: '' }],
    });
    const job2 = await waitJob(r2.data.job.id);
    eq(job2.status, 'done', '同会话再次改标题仍能出图', job2.error || '');
    const img2 = await j('GET', `/api/images/${job2.images[0].id}`);
    eq(path.dirname(img2.data.image.absPath), dir1, '同一会话始终复用第一次的目录');
    ok(!fs.existsSync(path.join(output, '第二次标题')), '改标题不会再建新目录');
    const chatIndex = JSON.parse(fs.readFileSync(path.join(output, '_chat.json'), 'utf8'));
    const folders = Object.entries(chatIndex.folders).filter(([, meta]) => meta.sessionId === 's-rename');
    eq(folders.length, 1, '同一会话在索引里只剩一个目录');
    const folder = await j('POST', '/api/open-folder', {
      scope: 'session', sessionId: 's-rename', sessionTitle: '第三次标题', dry: true,
    });
    eq(folder.data.path, dir1, '打开位置也复用同一个目录，不跟新标题走');
  }

  section('目录合并会同步图片记录路径');
  {
    const mergeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airp-chat-merge-'));
    const output = path.join(mergeDir, 'output');
    const oldDir = path.join(output, '合并旧');
    const newDir = path.join(output, '合并新');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });
    const oldImg = path.join(oldDir, 'a.png');
    const newImg = path.join(newDir, 'a.png');
    fs.writeFileSync(oldImg, PNG);
    fs.writeFileSync(newImg, PNG);
    fs.writeFileSync(path.join(output, '_chat.json'), JSON.stringify({
      version: 1,
      folders: {
        合并旧: { sessionId: 's-merge-rec', sessionTitle: '合并旧', firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', count: 1 },
        合并新: { sessionId: 's-merge-rec', sessionTitle: '合并新', firstSeen: '2026-01-02T00:00:00.000Z', lastSeen: '2026-01-02T00:00:00.000Z', count: 3 },
      },
    }));
    fs.writeFileSync(path.join(mergeDir, 'images.json'), JSON.stringify([{
      id: 'img_merge', createdAt: '2026-01-01T00:00:00.000Z', sessionId: 's-merge-rec', sessionTitle: '合并旧',
      fileName: 'a.png', absPath: oldImg,
    }, {
      id: 'img_target', createdAt: '2026-01-02T00:00:00.000Z', sessionId: 's-merge-rec', sessionTitle: '合并新',
      fileName: 'a.png', absPath: newImg,
    }]));
    const st = createStore(mergeDir);
    st.loadAll();
    const name = st.chatFolderName('s-merge-rec', '随便什么新标题');
    eq(name, '合并新', '合并时沿用已有目录名');
    ok(!fs.existsSync(oldDir), '合并后旧目录不留下');
    ok(fs.existsSync(path.join(newDir, 'a_1.png')), '重名图片搬过去时自动加 _1，不覆盖目标目录里的同名图');
    eq(st.getImage('img_merge').absPath, path.join(newDir, 'a_1.png'), '图片记录路径同步到合并后的目录');
    eq(st.getImage('img_merge').fileName, 'a_1.png', '图片记录文件名同步成改名后的文件');
    eq(st.getImage('img_target').absPath, newImg, '目标目录原有图片记录不变');
    eq(st.chatFolderName('s-merge-rec', '再改标题'), '合并新', '之后改标题继续复用同一目录');
    try { fs.rmSync(mergeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  section('LoRA 面板');
  {
    const r = await j('POST', '/api/loras', { workflowId: wfId });
    eq(r.status, 200, 'POST /api/loras → 200');
    ok(Array.isArray(r.data.stacks), '返回 stacks');
    ok(r.data.catalog.count >= 1, '退回 /object_info 拿到了 LoRA 清单');

    const loraJson = {
      ...WORKFLOW,
      30: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'single.safetensors', strength_model: 0.7 } },
      31: { class_type: 'Power Lora Loader (rgthree)', inputs: { lora_1: { on: true, lora: 'power.safetensors', strength: 0.6, strengthTwo: 0.4 } } },
      32: { class_type: 'LoraStacker', inputs: { lora_name_1: 'stack.safetensors', model_weight_1: 0.5, clip_weight_1: 0.3 } },
      33: { class_type: 'LoraTagLoader', inputs: { text: '<lora:tag.safetensors:0.8>' } },
      34: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'manager.safetensors', active: true }] } } },
    };
    const panel = await j('POST', '/api/loras', { workflowId: wfId, json: loraJson });
    eq(panel.data.stacks.length, 5, 'LoRA 面板认出单 LoRA / Power / Stacker / Tag / 堆五种节点');
    const panelById = Object.fromEntries(panel.data.stacks.map((s) => [String(s.nodeId), s]));
    eq(panelById['30']?.kind, 'single', 'LoraLoaderModelOnly 归类为单 LoRA');
    eq(panelById['30']?.group, 'loose', '单 LoRA 归入普通节点组');
    eq(panelById['34']?.kind, 'manager', 'inputs.loras 归类为 LoRA 堆');
    eq(panelById['34']?.group, 'stack', 'LoraManager 堆归入堆组');
    eq(panelById['31']?.kind, 'power', 'Power Lora Loader 归类为 power');
    eq(panelById['32']?.kind, 'stacker', 'Lora Stacker 归类为 stacker');
    eq(panelById['33']?.kind, 'tags', 'Lora Tag Loader 归类为 tags');
    eq(panelById['30']?.entries[0]?.name, 'single.safetensors', '单 LoRA 名字读出来了');
    eq(panelById['31']?.entries[0]?.strength, 0.6, 'Power LoRA 强度读出来了');
    eq(panelById['32']?.entries[0]?.clipStrength, 0.3, 'Stacker 的 clip 强度读出来了');
    eq(panelById['33']?.entries[0]?.name, 'tag.safetensors', 'Tag LoRA 名字读出来了');
    const baseEntry = panelById['34']?.entries[0] || {};
    ok(!!baseEntry.labelDefault, 'LoRA 条目带默认显示名');
    eq(baseEntry.labelCustom, false, '没改名前不是自定义名');

    const customLabel = '我的堆 LoRA';
    await j('POST', '/api/loras/apply', {
      workflowId: wfId,
      loraState: { stacks: { 34: [{ name: 'manager.safetensors', on: true, strength: 1, label: customLabel }] }, switches: {} },
    });
    const labeled = await j('POST', '/api/loras', { workflowId: wfId, json: loraJson });
    const labeledEntry = (labeled.data.stacks.find((s) => String(s.nodeId) === '34')?.entries || [])[0] || {};
    eq(labeledEntry.label, customLabel, '运行时覆盖能显示自定义 LoRA 名');
    eq(labeledEntry.labelCustom, true, '自定义 LoRA 名标记为可保存');

    const savedLabelState = { stacks: { 34: [{ name: 'manager.safetensors', on: true, strength: 1, label: customLabel }] }, switches: {} };
    await j('PUT', `/api/workflows/${wfId}`, { loraState: savedLabelState });
    await j('POST', '/api/loras/apply', { workflowId: wfId });
    const savedLabel = await j('POST', '/api/loras', { workflowId: wfId, json: loraJson });
    const savedLabelEntry = (savedLabel.data.stacks.find((s) => String(s.nodeId) === '34')?.entries || [])[0] || {};
    eq(savedLabelEntry.label, customLabel, '保存到工作流后仍显示自定义 LoRA 名');

    await j('POST', '/api/loras/reset', { workflowId: wfId });
    const resetLabel = await j('POST', '/api/loras', { workflowId: wfId, json: loraJson });
    const resetLabelEntry = (resetLabel.data.stacks.find((s) => String(s.nodeId) === '34')?.entries || [])[0] || {};
    eq(resetLabelEntry.label, baseEntry.labelDefault, '重置后 LoRA 名恢复默认');
    eq(resetLabelEntry.labelCustom, false, '重置后不再是自定义名');

    const loraApply = await j('POST', '/api/workflows/dry-run', {
      workflowId: wfId, json: loraJson, positive: 'x', includeJson: true,
      loraState: {
        stacks: {
          30: [{ name: 'single.safetensors', on: false }],
          31: [{ name: 'power.safetensors', on: false }],
          32: [{ name: 'stack.safetensors', on: false }],
          33: [{ name: 'tag.safetensors', on: true, strength: 0.4 }],
        },
      },
    });
    eq(loraApply.status, 200, '散装 LoRA 干跑 → 200');
    eq(loraApply.data.json['30'].inputs.strength_model, 0, '关闭单 LoRA 会把强度写 0（不删节点）');
    eq(loraApply.data.json['31'].inputs.lora_1.on, false, '关闭 Power LoRA 写 on=false');
    eq(loraApply.data.json['32'].inputs.model_weight_1, 0, '关闭 Stacker 会写 0 强度');
    eq(loraApply.data.json['33'].inputs.text, '<lora:tag.safetensors:0.40>', 'Tag LoRA 的标签强度被改写');

    const chainJson = {
      ...WORKFLOW,
      40: { class_type: 'LoraLoader', inputs: { model: ['41', 0], clip: ['41', 1], lora_name: 'a.safetensors', strength_model: 1, strength_clip: 1 } },
      41: { class_type: 'LoraLoader', inputs: { model: ['42', 0], clip: ['42', 1], lora_name: 'b.safetensors', strength_model: 1, strength_clip: 1 } },
      42: { class_type: 'LoraLoader', inputs: { model: ['43', 0], clip: ['43', 1], lora_name: 'c.safetensors', strength_model: 1, strength_clip: 1 } },
      43: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'test.safetensors' } },
    };
    const chainPanel = await j('POST', '/api/loras', { workflowId: wfId, json: chainJson });
    const chainById = Object.fromEntries(chainPanel.data.stacks.map((s) => [String(s.nodeId), s]));
    eq(chainById['42']?.order, 0, '连续 LoRA 链：最上游节点排第一');
    eq(chainById['41']?.order, 1, '连续 LoRA 链：中间节点排第二');
    eq(chainById['40']?.order, 2, '连续 LoRA 链：最下游节点排第三');
    eq(chainById['40']?.group, 'loose', '连续 LoraLoader 仍归入普通节点组（不冒充堆）');

    const switchJson = {
      ...WORKFLOW,
      30: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'single.safetensors', strength_model: 0.7 } },
      35: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'a.safetensors', active: true }] } } },
      36: { class_type: 'LoraLoader', inputs: { loras: { __value__: [{ name: 'b.safetensors', active: true }] } } },
      37: { class_type: 'PrimitiveBoolean', inputs: { value: true } },
      34: { class_type: 'ComfySwitchNode', inputs: { on_true: ['35', 0], on_false: ['36', 0], switch: ['37', 0] } },
    };
    const swPanel = await j('POST', '/api/loras', { workflowId: wfId, json: switchJson });
    const swById = Object.fromEntries(swPanel.data.stacks.map((s) => [String(s.nodeId), s]));
    eq(swById['30']?.active, true, '有开关时，不受开关控制的单 LoRA 仍标记为生效');
    eq(swById['35']?.active, true, '开关选中的 LoRA 堆标记为生效');
    eq(swById['36']?.active, false, '开关没选中的 LoRA 堆标记为不生效');
  }

  section('连续图：非 LoRA 堆节点');
  {
    const cfgFor = (lora) => ({ generation: { continuous: { on: true, lora, strengths: [0.35, 0.85] } } });
    const shot = (nodeId, name, strength = 0.35) => ({ nodeId: String(nodeId), name, strength });

    const singleWf = { json: { '1': { class_type: 'LoraLoader', inputs: { lora_name: 'single.safetensors', strength_model: 0.9, strength_clip: 0.9 } } } };
    const singlePlan = continuousTarget(singleWf, cfgFor('1::single.safetensors'));
    eq(singlePlan.count, 2, '单 LoRA 节点也能被连续图选中');
    const singleState = withLoraStrength(singleWf, null, shot('1', 'single.safetensors'));
    const singleApplied = applyLoraState(singleWf.json, singleState).workflow;
    eq(singleApplied['1'].inputs.strength_model, 0.35, '单 LoRA 连续图写入 model 强度');
    eq(singleApplied['1'].inputs.strength_clip, 0.35, '单 LoRA 连续图写入 clip 强度');
    const negState = withLoraStrength(singleWf, null, shot('1', 'single.safetensors', -0.75));
    const negApplied = applyLoraState(singleWf.json, negState).workflow;
    eq(negApplied['1'].inputs.strength_model, -0.75, '连续图档位支持负数（model 强度原样写入）');
    eq(negApplied['1'].inputs.strength_clip, -0.75, '连续图档位支持负数（clip 强度原样写入）');

    const powerWf = { json: { '2': { class_type: 'Power Lora Loader (rgthree)', inputs: { lora_1: { on: true, lora: 'power.safetensors', strength: 0.9, strengthTwo: 0.8 } } } } };
    const powerPlan = continuousTarget(powerWf, cfgFor('2::power.safetensors'));
    eq(powerPlan.count, 2, 'Power LoRA 节点也能被连续图选中');
    const powerState = withLoraStrength(powerWf, null, shot('2', 'power.safetensors'));
    const powerApplied = applyLoraState(powerWf.json, powerState).workflow;
    eq(powerApplied['2'].inputs.lora_1.strength, 0.35, 'Power LoRA 连续图写入 model 强度');
    eq(powerApplied['2'].inputs.lora_1.strengthTwo, 0.35, 'Power LoRA 连续图写入 clip 强度');

    const stackerWf = { json: { '3': { class_type: 'Lora Stacker', inputs: { lora_name_1: 'stacker.safetensors', model_weight_1: 0.9, clip_weight_1: 0.8 } } } };
    const stackerPlan = continuousTarget(stackerWf, cfgFor('3::stacker.safetensors'));
    eq(stackerPlan.count, 2, 'Lora Stacker 节点也能被连续图选中');
    const stackerState = withLoraStrength(stackerWf, null, shot('3', 'stacker.safetensors'));
    const stackerApplied = applyLoraState(stackerWf.json, stackerState).workflow;
    eq(stackerApplied['3'].inputs.model_weight_1, 0.35, 'Lora Stacker 连续图写入 model 强度');
    eq(stackerApplied['3'].inputs.clip_weight_1, 0.35, 'Lora Stacker 连续图写入 clip 强度');

    const tagWf = { json: { '4': { class_type: 'Lora Tag Loader', inputs: { text: '<lora:tag.safetensors:0.9:0.8>' } } } };
    const tagPlan = continuousTarget(tagWf, cfgFor('4::tag.safetensors'));
    eq(tagPlan.count, 2, 'Lora Tag Loader 节点也能被连续图选中');
    const tagState = withLoraStrength(tagWf, null, shot('4', 'tag.safetensors'));
    const tagApplied = applyLoraState(tagWf.json, tagState).workflow;
    ok(String(tagApplied['4'].inputs.text).includes('<lora:tag.safetensors:0.35>'), 'Lora Tag Loader 连续图改写标签强度');
  }

  section('连续图整组替换');
  {
    const sid = 's-continuous';
    const title = '连续测试';
    const strengths = [0.3, 0.5, 0.7];
    const sets = strengths.map((strength, i) => ({
      title: `连续测试 ${i + 1}`,
      anchor: '连续测试锚点。',
      size: null,
      positive: '1girl, solo, continuous test',
      negative: '',
      continuousShot: { nodeId: '4', name: 'test.safetensors', strength, index: i + 1, total: 3 },
    }));
    const g = await j('POST', '/api/generate', {
      sets, text: '连续测试正文。连续测试锚点。就在中间这句。', sessionId: sid, sessionTitle: title,
      sourceSessionId: sid, sourceSessionTitle: title, sourceTurn: 5,
    });
    const base = await waitJob(g.data.job.id);
    eq(base.status, 'done', '连续图基础任务完成', base.error || '');
    eq(base.images.length, 3, '连续图基础任务出 3 张');
    const before = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    const clicked = before.data.items.find((i) => i.setIndex === 1);
    const clickedAt = before.data.items.findIndex((i) => i.id === clicked.id);
    eq(clicked?.continuousShot?.total, 3, '图片记录带连续图强度信息');

    // 提示词来源为空时必须明确报错，不能悄悄拿旧提示词直接出图。
    await j('PUT', '/api/config', { target: { mode: 'remote', sessionId: '', title: '' } });
    const noTarget = await j('POST', '/api/regenerate', {
      imageId: clicked.id, jobId: base.id, setIndex: clicked.setIndex,
      sessionId: sid, sessionTitle: title, mode: 'single',
    });
    eq(noTarget.status, 400, '提示词来源为空时重新生成被拒绝');
    ok(String(noTarget.data.error || '').includes('提示词来源会话'), '明确提示先选提示词来源，不回退旧提示词');
    await j('PUT', '/api/config', { target: { mode: 'local', sessionId: 's-target', title: '桥会话' } });

    const r = await j('POST', '/api/regenerate', {
      imageId: clicked.id, jobId: base.id, setIndex: clicked.setIndex,
      sessionId: sid, sessionTitle: title, mode: 'single',
    });
    const rjob = await waitJob(r.data.job.id);
    eq(rjob.status, 'done', '连续图整组替换完成', rjob.error || '');
    eq(rjob.regenMode, 'continuous', '连续图仅此图标记为 continuous');
    ok(String(rjob.outgoingText).includes('这一组连续图的提示词（1 套）') && !String(rjob.outgoingText).includes('连续测试正文'), '连续图整组替换发给了桥会话（不带正文）');
    ok(!/连续 \d+\/\d+/.test(String(rjob.outgoingText)), '连续图重生成：标题去掉「连续 k/N · 强度」尾巴');
    eq(rjob.images.length, 3, '连续图整组替换仍然 3 张');
    eq(JSON.stringify(rjob.sets.map((s) => s.continuousShot && s.continuousShot.strength)), JSON.stringify(strengths), '连续图整组替换保留各档强度');
    eq(JSON.stringify(rjob.images.map((i) => i.setIndex)), JSON.stringify([0, 1, 2]), '连续图整组替换重排 setIndex');
    ok(rjob.images.every((i) => String(i.url || '').includes('?v=')), '连续图整组替换都带版本号');

    const after = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(after.data.total, 3, '连续图整组替换后图片数量不变，不会多');
    eq(after.data.items.findIndex((i) => i.id === clicked.id), clickedAt, '连续图整组替换保留原位置');
    ok(rjob.images.every((i) => before.data.items.some((old) => old.id === i.id)), '连续图整组替换复用原图片 id');

    // 组里少一张时只替换剩下的，不会把删掉的旧图复活、也不会多出图片。
    const dropId = after.data.items[0].id;
    const keep = after.data.items[1];
    await j('POST', `/api/images/${dropId}/recycle`);
    const r2 = await j('POST', '/api/regenerate', {
      imageId: keep.id, jobId: keep.jobId, setIndex: keep.setIndex,
      sessionId: sid, sessionTitle: title, mode: 'single',
    });
    const rjob2 = await waitJob(r2.data.job.id);
    eq(rjob2.status, 'done', '连续图缺一张时整组替换完成', rjob2.error || '');
    eq(rjob2.images.length, 2, '连续图缺一张时只替换剩下的 2 张');
    const after2 = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(after2.data.total, 2, '连续图缺一张时列表只会少不会多');
    ok(!after2.data.items.some((i) => i.id === dropId), '连续图缺一张时不会复活已删的旧图');
  }

  section('输出节点默认勾选迁移');
  {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airp-store-legacy-'));
    const legacyJson = {
      ...WORKFLOW,
      10: { class_type: 'PreviewImage', inputs: { images: ['8', 0] }, _meta: { title: '预览' } },
    };
    fs.writeFileSync(path.join(legacyDir, 'workflows.json'), JSON.stringify([{
      id: 'wf_legacy', name: '旧工作流', json: legacyJson, mapping: {},
      outputNodes: ['9', '10'], tokenEmpty: 'blank', size: null, sizeMode: 'manual',
      randomSeed: true, pruneOutputs: true, onlyFirst: false, loraState: null,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }]));
    const legacyStore = createStore(legacyDir);
    legacyStore.loadAll();
    const migrated = legacyStore.getWorkflow('wf_legacy');
    eq(migrated.outputNodes.length, 1, '旧版全勾的输出节点迁移成一个');
    eq(String(migrated.outputNodes[0]), '9', '迁移时保留标准 SaveImage');
    eq(migrated.outputSelectionVersion, 2, '迁移后写入输出勾选版本');
    legacyStore.patchWorkflow('wf_legacy', { outputNodes: ['9', '10'] });
    const reloadedStore = createStore(legacyDir);
    reloadedStore.loadAll();
    eq(reloadedStore.getWorkflow('wf_legacy').outputNodes.length, 2, '用户之后自己勾两个，重启不再被改回一个');
    try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  section('重新生成强制使用正文来源最新正文');
  {
    setReplyText(TARGET_REPLY);
    const oldBody = '旧正文：这一轮的旧内容。';
    const newBody = '最新正文：她推开门，外面的雨声一下子涌了进来。';
    const g = await j('POST', '/api/forward', {
      text: oldBody, ownerSessionId: 's-latest-body', ownerSessionTitle: '最新正文测试',
    });
    const base = await waitJob(g.data.job.id);
    eq(base.status, 'done', '最新正文测试基础任务完成', base.error || '');
    emit('s-source', 'assistant/message', {
      turn: 88,
      message: { role: 'assistant', content: [{ type: 'text', text: newBody }] },
    });
    const rg = await j('POST', '/api/regenerate', {
      imageId: base.images[0].id, jobId: base.id, setIndex: base.images[0].setIndex,
      sessionId: 's-latest-body', sessionTitle: '最新正文测试',
    });
    const rjob = await waitJob(rg.data.job.id);
    eq(rjob.status, 'done', '重新生成最新正文任务完成', rjob.error || '');
    eq(rjob.text, newBody, '重新生成使用正文来源的最新正文，而不是图片旧任务的正文');
    eq(rjob.sourceTurn, 88, '重新生成把最新正文的 turn 一起带过去');
    // 重新生成不带正文（省 token）：正文来源的最新正文只用来匹配旧图 / 记录图片资料。
    ok(!String(rjob.outgoingText).includes(newBody), '重新生成的桥消息不重发正文');
    ok(String(rjob.outgoingText).includes('重新生成「'), '重新生成仍然说清楚要重出哪一张');
    ok(!String(rjob.outgoingText).includes(oldBody), '旧任务正文没有混进桥消息');
  }

  section('清空定位只影响当前会话');
  {
    const before = await j('GET', '/api/images?page=1&size=200&check=0');
    const anchored = before.data.items.filter((i) => i.anchor && i.sessionId);
    ok(anchored.length >= 2, '清空前有锚点可清');
    const targetSid = anchored[0].sessionId;
    const other = anchored.find((i) => i.sessionId !== targetSid);
    ok(!!other, '另一个会话的锚点留作对照');
    const r = await j('POST', '/api/follow/clear-anchors', { sessionId: targetSid });
    eq(r.status, 200, 'POST /api/follow/clear-anchors → 200');
    eq(r.data.sessionId, targetSid, '清空接口回显目标会话');
    ok(Number(r.data.images) > 0, '清空接口报告目标会话的图片数量');
    const after = await j('GET', '/api/images?page=1&size=200&check=0');
    ok(after.data.items.filter((i) => i.sessionId === targetSid).every((i) => !i.anchor), '目标会话的 anchor 已清空');
    ok(after.data.items.some((i) => i.sessionId === other.sessionId && i.anchor), '其它会话的 anchor 保留');
    const jobs = await j('GET', '/api/jobs?limit=100&full=1');
    const rows = jobs.data.jobs || [];
    ok(rows.filter((job) => String(job.ownerSessionId || '') === targetSid)
      .every((job) => (job.sets || []).every((s) => !s.anchor)), '目标会话任务 sets 的锚点清空');
    ok(rows.some((job) => String(job.ownerSessionId || '') !== targetSid
      && (job.sets || []).some((s) => s.anchor)), '其它会话任务 sets 的锚点保留');
  }

  section('时间注入排序 / 开场白识别（纯函数）');
  {
    const time = { source: { kind: 'time-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 42, step 1: ...' }] };
    const bridge = { source: { kind: 'user', rpcId: 'airp-abc123-mw6rtvn7' }, content: [{ type: 'text', text: '【基础消息】…' }] };
    const human = { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '我写的' }] };
    const moved = moveTimeContextBeforeBridge([bridge, time]);
    ok(moved && moved[0] === time && moved[1] === bridge, '时间注入被挪到正文前面，正文变成最后一条用户消息');
    eq(moveTimeContextBeforeBridge([time, bridge]), null, '时间注入本来就在前面时不动');
    eq(moveTimeContextBeforeBridge([human, time]), null, '没有桥消息时不动（不影响用户自己的对话）');
    eq(moveTimeContextBeforeBridge([bridge]), null, '只有正文时不动');
    eq(moveTimeContextBeforeBridge([]), null, '空列表不动');
    const multi = moveTimeContextBeforeBridge([bridge, time, human, time]);
    ok(multi && multi[0] === time && multi[1] === time && multi[2] === bridge && multi[3] === human, '多条时间注入一起挪到正文前');

    const ev = (type, data) => ({ type, seq: 0, time: Date.now(), data });
    const greeting = ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '还是这间接待区，只是楚琪已经换了个人。' }] } });
    ok(openingOnly([ev('user/message', { source: { kind: 'plugin:dsh-tavern' }, content: [{ type: 'text', text: '开始。' }] }), greeting]) === true,
      '只有一条助手消息、前面没有真人消息 = 只有人物卡开场');
    ok(openingOnly([ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] }), greeting]) === false,
      '前面有真人用户消息就不算开场');
    ok(openingOnly([greeting, ev('assistant/message', { turn: 2, step: 1, message: { content: [{ type: 'text', text: '真正文' }] } })]) === false,
      '有第二条助手消息就不算开场');

    const userEv = { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '正文在 payload 本身' }], source: { kind: 'user' } } };
    eq(messageOf(userEv).content[0].text, '正文在 payload 本身', 'user/message 的 payload 本身就是消息对象');
    const asstEv = { type: 'assistant/message', seq: 2, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] } } };
    eq(messageOf(asstEv).content[0].text, '回复', 'assistant/message 在 payload.message 下');
    ok(looksLikeTimestampOnly('这条又只有时间戳：' + String.fromCharCode(10) + 'Time sampled while preparing turn 42, step 1: ...' + String.fromCharCode(10) + '你那段正文我这边没有收到。'), 
      '「只收到时间戳」的回复能被识别');
    ok(!looksLikeTimestampOnly('①场景' + String.fromCharCode(10) + '原文：她站在窗边' + String.fromCharCode(10) + '1girl, solo'), '正常提示词回复不误判');
    ok(!looksLikeTimestampOnly('Time sampled while preparing turn 1, step 1: ...' + '长'.repeat(800)), '太长的回复不误判');
  }

  section('agent/pre-step 时间注入处理');
  {
    ok(preStep.length > 0, 'Host 注册了 agent/pre-step');
    const time = { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 3' }] };
    const bridge = { source: { kind: 'user', rpcId: 'airp-x-y' }, content: [{ type: 'text', text: '正文内容' }] };
    const decision = { kind: 'enter', messages: [bridge, time] };
    const got = await preStep[0]({ turn: 3, step: 1 }, async () => decision);
    eq(got.messages.length, 1, '时间注入折进正文，不再单独占一条 user 消息');
    ok(got.messages[0].content[0].text.startsWith('正文内容'), '正文还在最前面');
    ok(got.messages[0].content[0].text.includes('Time sampled'), '时间行折进同一条消息');
    ok(got.messages[0].content[0].text.includes('不是用户输入'), '折进去的时间行带说明');
    ok(!got.messages.some((m) => m.source && m.source.kind === 'time-context'), '数组里没有独立的时间消息');
    ok(got.messages[0].source && got.messages[0].source.rpcId === 'airp-x-y', '折叠后仍是桥消息（来源不变）');

    const plain = { kind: 'enter', messages: [{ source: { kind: 'user', rpcId: 'rpc-x' } }, time] };
    eq(await preStep[0]({}, async () => plain), plain, '没有桥消息时原样返回（不影响用户自己的对话）');

    // 只有时间、没有正文可折：退回「挪到正文前」，至少不动用户的消息。
    const bridgeOnly = { kind: 'enter', messages: [bridge] };
    eq(await preStep[0]({ turn: 4, step: 1 }, async () => bridgeOnly), bridgeOnly, '没有时间注入时原样返回');
  }

  section('同名会话（Tavern 人物卡目录）能区分');
  {
    sessions.set('s-card-1', {
      id: 's-card-1', title: '沐白形象管理', seq: 0, events: [], running: false,
      projections: { values: { title: '沐白形象管理', titleInput: { first: { seq: 22, text: '“小欣，别紧张，吃点零食。”' }, count: 83 } } },
    });
    sessions.set('s-card-2', {
      id: 's-card-2', title: '沐白形象管理', seq: 0, events: [], running: false,
      projections: { values: { title: '沐白形象管理', titleInput: { first: { seq: 9, text: '“……你真的要这么做？”' }, count: 2 } } },
    });
    sessions.set('s-dup-plain-1', { id: 's-dup-plain-1', title: '同名对话', seq: 0, events: [], running: false });
    sessions.set('s-dup-plain-2', {
      id: 's-dup-plain-2', title: '同名对话', seq: 0, events: [], running: false,
      projections: { values: { title: '同名对话', titleInput: { first: { seq: 5, text: '我坐在窗边' }, count: 7 } } },
    });
    const controller = ctx.get('sessionController');
    const callsBefore = controller.projectionCalls || 0;
    const r = await j('GET', '/api/sessions?mode=local&limit=100');
    const cardA = r.data.sessions.find((x) => x.sessionId === 's-card-1');
    const cardB = r.data.sessions.find((x) => x.sessionId === 's-card-2');
    ok(/小欣/.test(cardA.firstText) && cardA.userCount === 83, '同名会话带上首条用户消息和条数');
    ok(/真的/.test(cardB.firstText) && cardB.userCount === 2, '另一条同名会话的首条消息不一样（能区分）');
    eq((controller.projectionCalls || 0) - callsBefore, 1, '只有拿不到首条消息的那个同名会话才多问一次 projection');
    sessions.delete('s-card-1'); sessions.delete('s-card-2');
    sessions.delete('s-dup-plain-1'); sessions.delete('s-dup-plain-2');
  }

  section('只有人物卡开场的会话不能当正文来源');
  {
    sessions.set('s-opening', {
      id: 's-opening', title: '沐白形象管理', seq: 3, running: false,
      events: [
        { type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', content: [{ type: 'text', text: '开始。请从人物卡给定的开场继续。' }], source: { kind: 'plugin:dsh-tavern' } } },
        { type: 'assistant/message', seq: 2, time: Date.now(), data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '还是这间接待区，只是楚琪已经换了个人。' }] } } },
      ],
    });
    const st = await j('GET', '/api/session-text?sessionId=s-opening');
    eq(st.data.opening, true, '会话正文接口带上「只有开场」标记');
    const cap = await j('POST', '/api/capture', { sessionId: 's-opening' });
    eq(cap.status, 409, '投递只有开场白的会话被拦下');
    eq(cap.data.code, 'opening-only', '拦下时给出可读的错误码');
    ok(/人物卡开场/.test(cap.data.error || ''), '错误里说明是人物卡开场');
    const forced = await j('POST', '/api/capture', { sessionId: 's-opening', text: '我手动贴的开场', forward: false });
    eq(forced.status, 200, '手写 / 预览不受影响');
    await j('PUT', '/api/config', { source: { followActive: false, mode: 'local', sessionId: 's-opening', title: '沐白形象管理' } });
    const preview = await j('POST', '/api/body-source/preview', {});
    eq(preview.data.opening, true, '概览正文预览带上「只有开场」提示');
    await j('PUT', '/api/config', { source: { followActive: true, mode: 'local', sessionId: 's-source', title: '正文会话' } });
    sessions.delete('s-opening');
  }

  section('重复投递保护');
  {
    setReplyText('①去重测试交付\n原文：她站在窗边\nsize: 960x1440\n````text\n1girl, solo\n````');
    const ask = (text) => fetch(base + '/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-target', text, timeoutMs: 5000 }),
    }).then(async (r) => ({ status: r.status, data: await r.json() }));

    const first = await ask('同一段正文用于去重测试');
    eq(first.status, 200, '第一次投递成功');
    ok(first.data.ok === true && !first.data.duplicate, '第一次不带 duplicate 标记');

    const second = await ask('同一段正文用于去重测试');
    eq(second.status, 200, '十秒内同一段正文重复投递 → 直接返回上次结果');
    eq(second.data.duplicate, true, '第二次带 duplicate:true');
    eq(second.data.text, first.data.text, '返回的提示词与第一次相同，没有再次注入');

    const other = await ask('另一段不同的正文用于去重测试');
    eq(other.status, 200, '换一段正文正常投递');
    ok(!other.data.duplicate, '不同正文不带 duplicate');
  }

  section('落位：同锚点替换 / 新场景插入 / 散图夹');
  {
    const sid = 's-place';
    const title = '落位测试';
    const body1 = '第一处锚点。中间一句话。第三处锚点。';
    const mk = (anchor, positive) => ({ title: '', anchor, size: null, positive, negative: '' });

    // ① 两个新场景：排在最新（列表最前）
    const r1 = await j('POST', '/api/generate', {
      sessionId: sid, sessionTitle: title, text: body1,
      sets: [mk('第一处锚点。', '1girl, first'), mk('第三处锚点。', '1girl, third')],
    });
    const job1 = await waitJob(r1.data.job.id);
    eq(job1.status, 'done', '落位：首轮出图完成', job1.error || '');
    let list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.total, 2, '落位：首轮两张都在会话夹');
    eq(list.data.items[0].anchor, '第三处锚点。', '落位：新图在前（排位从大到小）');

    // ② 新场景插回正文中间
    const body2 = '第一处锚点。第二处锚点。中间一句话。第三处锚点。';
    const r2 = await j('POST', '/api/generate', {
      sessionId: sid, sessionTitle: title, text: body2,
      sets: [mk('第二处锚点。', '1girl, second')],
    });
    const job2 = await waitJob(r2.data.job.id);
    eq(job2.status, 'done', '落位：新场景出图完成', job2.error || '');
    list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.items.map((i) => i.anchor).join('|'), '第三处锚点。|第二处锚点。|第一处锚点。',
      '落位：新场景按正文先后插到两张中间');

    // ③ 同锚点 = 同一个位置：旧的进回收站，新图继承排位
    const oldFirst = list.data.items.find((i) => i.anchor === '第一处锚点。');
    const r3 = await j('POST', '/api/generate', {
      sessionId: sid, sessionTitle: title, text: body2,
      sets: [mk('第一处锚点。', '1girl, first again')],
    });
    const job3 = await waitJob(r3.data.job.id);
    eq(job3.status, 'done', '落位：同锚点重出完成', job3.error || '');
    list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.total, 3, '落位：同锚点只留一张（旧的进回收站）');
    ok(!list.data.items.some((i) => i.id === oldFirst.id), '落位：同锚点的旧图被回收');
    eq(list.data.items[list.data.items.length - 1].anchor, '第一处锚点。', '落位：新图继承旧图的排位');
    const bin = await j('GET', '/api/recycle');
    ok(bin.data.items.some((i) => i.id === oldFirst.id), '落位：旧图在回收站里（可还原）');

    // ③b 同一组多张用同一个锚点（连续图）：每张各自认领一张旧图，别只回收一张
    const groupSets = [0, 1, 2].map((i) => mk('第一处锚点。', `1girl, group ${i}`));
    const r3b = await j('POST', '/api/generate', {
      sessionId: sid, sessionTitle: title, text: body2, sets: groupSets,
    });
    const job3b = await waitJob(r3b.data.job.id);
    eq(job3b.status, 'done', '同锚点一组三张出图完成', job3b.error || '');
    list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.items.filter((i) => i.anchor === '第一处锚点。').length, 3, '同锚点一组三张：只保留最新那一组（3 张）');
    eq(list.data.total, 5, '同锚点一组三张：旧的那张被回收，剩下 5 张');

    // ④ 认不出位置 → 散图夹，只在图库「全部」出现
    const r4 = await j('POST', '/api/generate', {
      sessionId: sid, sessionTitle: title, text: body2,
      sets: [mk('这句根本不在正文里。', '1girl, loose')],
    });
    const job4 = await waitJob(r4.data.job.id);
    eq(job4.status, 'done', '散图：出图完成', job4.error || '');
    const loose = await j('GET', `/api/images/${job4.images[0].id}`);
    eq(loose.data.image.scope, 'loose', '散图：记录标记为 loose');
    ok(loose.data.image.absPath.includes('散图'), '散图：文件落在散图夹');
    eq(loose.data.image.sessionId, '', '散图：不属于任何会话');
    const sessionList = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    ok(!sessionList.data.items.some((i) => i.id === loose.data.image.id), '散图：不出现在会话图库');
    const allList = await j('GET', '/api/images?page=1&size=50&check=0');
    ok(allList.data.items.some((i) => i.id === loose.data.image.id), '散图：在图库「全部」里能看到');
    await j('POST', '/api/active-session', { sessionId: sid, title });
    const stateNow = await j('GET', '/api/state');
    ok(!stateNow.data.images.some((i) => i.id === loose.data.image.id), '散图：图片框不显示');

    // ⑤ 完全没开会话：能出图，但只能进散图夹
    await j('POST', '/api/active-session', { sessionId: '' });
    const r5 = await j('POST', '/api/generate', {
      sets: [mk('', '1girl, no session at all')],
    });
    const job5 = await waitJob(r5.data.job.id);
    eq(job5.status, 'done', '散图：没开会话也能出图', job5.error || '');
    const noSess = await j('GET', `/api/images/${job5.images[0].id}`);
    eq(noSess.data.image.scope, 'loose', '散图：没开会话的图进散图夹');
    eq(noSess.data.image.sessionId, '', '散图：没开会话时没有归属');
    const emptyState = await j('GET', '/api/state');
    ok(!emptyState.data.images.some((i) => i.id === noSess.data.image.id), '散图：没开会话时图片框也不显示');
    await j('POST', '/api/active-session', { sessionId: sid, title });
  }

  section('会话读史接口兼容（新宿主已经没有 inspect）');
  {
    const sc = ctx.get('sessionController');
    ok(typeof sc.inspect !== 'function', '假控制器和线上一致：没有 controller.inspect');
    const s = sessions.get('s-source');
    const originalEvents = sc.events;
    // 只有 page() 的旧宿主：也要能读正文（不同 DSH 版本的接口名不一样）。
    sc.events = undefined;
    sc.page = async (request) => ({
      records: (s.events || []).map((event) => ({ type: 'event', event })),
      hasMore: false,
      cursor: s.seq,
    });
    const viaPage = await j('GET', '/api/session-text?sessionId=s-source');
    eq(viaPage.status, 200, '只有 page() 的宿主也能读正文');
    ok(String(viaPage.data.text || '').length > 0, 'page() 路径读到了正文');
    sc.page = undefined;
    sc.events = originalEvents;
    const viaEvents = await j('GET', '/api/session-text?sessionId=s-source');
    eq(viaEvents.status, 200, 'events() 路径照常工作');
  }

  section('捕获路径也按锚点替换（同锚点 = 同一个位置）');
  {
    const sid = 's-anchor-capture';
    const title = '锚点捕获';
    setReplyText(TARGET_REPLY);
    const a = await j('POST', '/api/forward', { text: '第一段正文。', ownerSessionId: sid, ownerSessionTitle: title });
    const aJob = await waitJob(a.data.job.id);
    eq(aJob.status, 'done', '捕获路径：第一段出图完成', aJob.error || '');
    const firstIds = aJob.images.map((i) => i.id);
    const b = await j('POST', '/api/forward', { text: '第二段正文。', ownerSessionId: sid, ownerSessionTitle: title });
    const bJob = await waitJob(b.data.job.id);
    eq(bJob.status, 'done', '捕获路径：第二段出图完成', bJob.error || '');
    const list = await j('GET', `/api/images?page=1&size=50&sessionId=${sid}&check=0`);
    eq(list.data.total, 2, '捕获路径：同锚点的新图替换旧图，仍然只有 2 张');
    ok(firstIds.every((id) => !list.data.items.some((i) => i.id === id)), '捕获路径：旧图离开会话列表');
    const bin = await j('GET', '/api/recycle');
    ok(firstIds.every((id) => bin.data.items.some((i) => i.id === id)), '捕获路径：旧图进回收站（可还原）');
  }

  section('黑图自动替换：原位、原张数、原提示词');
  {
    const sid = 's-black';
    const title = '黑图测试';
    setReplyText(TARGET_REPLY);
    // 一轮两张（两套不同锚点），拿第二张（列表里更旧的位置）做黑图替换。
    const g = await j('POST', '/api/forward', {
      text: '黑图测试正文。她站在窗边，回头看了一眼。她坐到椅子上，把双手交叠放在膝上。',
      ownerSessionId: sid, ownerSessionTitle: title, sourceTurn: 42,
    });
    const base = await waitJob(g.data.job.id);
    eq(base.status, 'done', '黑图测试：基础任务完成', base.error || '');
    eq(base.images.length, 2, '黑图测试：一轮两张');
    const before = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(before.data.total, 2, '黑图测试：替换前两张');
    const target = before.data.items.find((i) => i.setIndex === 1);
    eq(!!target, true, '黑图测试：找得到 setIndex=1 那张');
    const beforeIdx = before.data.items.findIndex((i) => i.id === target.id);
    const beforeOrder = target.order;
    const beforeAnchor = target.anchor;
    const beforeTurn = target.turn;
    const otherId = before.data.items.find((i) => i.id !== target.id).id;

    const r = await j('POST', '/api/regenerate', {
      imageId: target.id, jobId: target.jobId, setIndex: target.setIndex,
      // 故意传成别的会话：补图必须留在图片自己的会话里，不能跟着“当前窗口”跑。
      sessionId: 's-other-session', sessionTitle: '别的会话', mode: 'auto',
    });
    const job = await waitJob(r.data.job.id);
    eq(job.status, 'done', '黑图测试：替换任务完成', job.error || '');
    eq(job.regenMode, 'auto', '黑图测试：标记 auto');
    eq(job.ownerSessionId, sid, '黑图测试：补图任务留在图片自己的会话里');
    eq(job.images.length, 1, '黑图测试：只重出一张');
    eq(job.images[0].id, target.id, '黑图测试：仍用同一个图片 id');
    eq(job.images[0].setIndex, target.setIndex, '黑图测试：用的是那一套提示词（setIndex 对得上）');
    const after = await j('GET', `/api/images?page=1&size=24&sessionId=${sid}&check=0`);
    eq(after.data.total, 2, '黑图测试：替换后张数仍是 2');
    eq(after.data.items.findIndex((i) => i.id === target.id), beforeIdx, '黑图测试：替换后位置不变');
    const now = after.data.items.find((i) => i.id === target.id);
    eq(now.order, beforeOrder, '黑图测试：排位（order）不变');
    eq(now.anchor, beforeAnchor, '黑图测试：锚点不变');
    eq(now.turn, beforeTurn, '黑图测试：楼层不变');
    ok(now.absPath.includes(title), '黑图测试：新文件仍在这个会话的目录里');
    ok(after.data.items.some((i) => i.id === otherId), '黑图测试：另一张没被牵连');
    const bin = await j('GET', '/api/recycle');
    ok(bin.data.items.some((i) => i.id !== target.id && i.fileName && String(i.sessionId || '') === sid), '黑图测试：旧文件进了回收站');
    // 内部任务只用于补图复检，不能顶掉“当前这轮”的任务。
    await j('POST', '/api/active-session', { sessionId: sid, title });
    const st = await j('GET', '/api/state');
    ok(st.data.jobs.some((x) => x.internal === true), '黑图测试：补图任务仍在状态列表里（复检要用）');
    ok(st.data.jobs[0] && st.data.jobs[0].internal !== true, '黑图测试：正常任务排在补图任务前面');
  }

  section('排戏台模式：多画面 JSON → 全局串行队列 → 取图归档');
  {
    const stage = await startFakeStage();
    const waitFor = async (fn, label, ms = 15000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await fn()) return true;
        await sleep(60);
      }
      throw new Error(`等待超时：${label}`);
    };
    const stageBlock = (obj) => `<anima>${JSON.stringify(obj)}</anima>`;
    try {
      await j('PUT', '/api/config', {
        generation: { mode: 'animastage' },
        stage: { baseUrl: stage.baseUrl, token: 'stage-secret', pollIntervalMs: 250, timeoutMs: 60000 },
        capture: { autoForward: false, autoGenerate: true, extraMessage: '【导演偏好】多画一点表情变化', extraPosition: 'bottom' },
        target: { mode: 'local', sessionId: 's-target', title: '桥会话' },
      });
      const cfgNow = await j('GET', '/api/config');
      eq(cfgNow.data.config.generation.mode, 'animastage', '配置能切到排戏台模式');
      eq(cfgNow.data.config.stage.token, '', '排戏台临时令牌不回传前端');
      eq(cfgNow.data.config.stage.hasToken, true, '只回传 hasToken 标记');
      const probe = await j('POST', '/api/stage/test', {});
      eq(probe.status, 200, '测试联动走 menu 指令');
      eq(probe.data.characters, 2, '测试联动返回角色数');

      const replyTwo = [
        '先排这一场：',
        '<anima>\n' + JSON.stringify({
          v: 1, draw: true, cast: ['美咲', '夏月'], actions: ['递饮料'], from: '美咲',
          face: { 美咲: '开朗', 夏月: '害羞' }, scene: '客厅', frame: '大腿以上',
        }) + '\n</anima>',
        '再看下一幕：',
        '<anima>' + JSON.stringify({ v: 1, draw: true, update: { 夏月: { expression: '浅笑' } } }) + '</anima>',
      ].join('\n');
      setReplyText(replyTwo);
      stage.setHold(true);
      const baseReq = {
        ownerSessionId: 's-stage', ownerSessionTitle: '排戏台测试', sourceTurn: 7,
        text: '美咲从冰箱拿出汽水递给夏月，夏月害羞地接过。', autoGenerate: true,
      };
      const f1 = await j('POST', '/api/forward', baseReq);
      eq(f1.status, 200, '排戏台模式仍走原有正文投递入口');
      const job1Id = f1.data.job.id;
      await waitFor(() => stage.requests.length === 1 && stage.active(), '第一个画面已提交排戏台');
      eq(stage.requests[0].payload.cast[0], '美咲', '第一个 <anima> 原样转为排戏台 payload');
      eq(stage.requests[0].payload.actions[0], '递饮料', 'payload 动作没被提示词解析器改坏');
      eq(stage.requests[0].id, `airp-${job1Id}-f1`, '请求 id 由任务 + 帧序号生成');
      const full1 = await j('GET', `/api/jobs/${job1Id}`);
      ok(String(full1.data.job.outgoingText).includes('<anima>')
        && String(full1.data.job.outgoingText).includes('draw'), '发给导演的基础消息改为要求 <anima> 画面块');
      ok(!String(full1.data.job.outgoingText).includes('套提示词'), '排戏台模式不发送旧的提示词基础消息');
      ok(String(full1.data.job.outgoingText).includes('多画一点表情变化'), '附加消息仍然带着');
      ok(String(full1.data.job.outgoingText).indexOf('【正文】') < String(full1.data.job.outgoingText).indexOf('多画一点表情变化'),
        '附加消息按底部位置放在正文后');
      eq(full1.data.job.backend, 'animastage', '任务在建立时记住排戏台后端');
      ok(Array.isArray(full1.data.job.stageFrames) && full1.data.job.stageFrames.length === 2, '两个 <anima> 块拆成两帧');
      const st1 = await j('GET', '/api/state');
      eq(st1.data.stageQueue.active?.jobId, job1Id, 'state 带排戏台队列当前任务');
      eq(st1.data.stageQueue.active?.total, 2, '当前任务共两帧');
      eq(st1.data.stageQueue.active?.number, 1, '当前正在第一帧');

      setReplyText('<anima>' + JSON.stringify({
        v: 1, draw: true, cast: ['林雪'], actions: [], scene: '走廊', size: '1024x1024',
      }) + '</anima>');
      const f2 = await j('POST', '/api/forward', { ...baseReq, text: '林雪走过走廊。', sourceTurn: 8 });
      await waitFor(async () => {
        const rr = await j('GET', `/api/jobs/${f2.data.job.id}`);
        return rr.data.job.stageFrames && rr.data.job.stageFrames.length === 1;
      }, '第二个任务已解析并入队');
      const queued2 = await j('GET', `/api/jobs/${f2.data.job.id}`);
      eq(queued2.data.job.status, 'queued', '排戏台忙碌时新任务留在排队状态');
      eq(queued2.data.job.images.length, 0, '排队期间尚未出图');
      await sleep(500);
      eq(stage.requests.length, 1, '第一张没完成前，第二个任务的画面不会提交');
      eq(stage.busyViolations.length, 0, '没有并发打到排戏台');

      stage.setHold(false);
      const done1 = await waitJob(job1Id, 30000);
      eq(done1.status, 'done', '第一个排戏台任务完成', done1.error || '');
      eq(done1.images.length, 2, '第一轮两张图都归档');
      ok(done1.stageFrames.every((f) => f.status === 'done'), '两个帧都完成');
      await waitFor(() => stage.requests.length === 3, '第一轮完成后，排队任务的画面开始提交');
      eq(stage.requests.length, 3, '两轮共三帧依次提交');
      eq(new Set(stage.requests.map((r) => r.id)).size, 3, '三次 run 的请求 id 都不同');
      eq(stage.requests[1].id, `airp-${job1Id}-f2`, '同轮第二帧按顺序发送');
      eq(stage.requests[1].payload.update['夏月'].expression, '浅笑', '第二帧的相对更新原样送到排戏台');
      eq(stage.requests[2].payload.cast[0], '林雪', '第二轮在第一轮完成后才发送');
      eq(stage.busyViolations.length, 0, '全流程串行，排戏台一次只收到一条 run');
      ok(done1.images.every((im) => im.path && fs.existsSync(im.path) && fs.readFileSync(im.path).equals(PNG)),
        '排戏台返回的 PNG 写进了本会话目录');
      ok(String(done1.images[0].title).includes('美咲') && String(done1.images[0].title).includes('递饮料'),
        '图片标题取排戏台 summary');
      eq(done1.images[0].turn, 7, '图片保留来源回合');
      const done2 = await waitJob(f2.data.job.id, 30000);
      eq(done2.status, 'done', '排队中的第二个任务也完成', done2.error || '');
      eq(done2.images.length, 1, '第二个任务出一张');
      const imgs = await j('GET', '/api/images?page=1&size=24&sessionId=s-stage&check=0');
      eq(imgs.data.total, 3, '三张图都进了 s-stage 的图库');
      const st2 = await j('GET', '/api/state');
      eq(st2.data.stageQueue.active, null, '队列清空后 active 为空');
      eq(st2.data.stageQueue.waitingJobs, 0, '没有遗留排队任务');

      const beforeBad = stage.requests.length;
      setReplyText('这一轮只解释，没有画面块。');
      const bad = await j('POST', '/api/forward', { ...baseReq, text: '错误回复测试。' });
      const badJob = await waitJob(bad.data.job.id);
      eq(badJob.status, 'error', '没有 <anima> 的回复判错');
      ok(/没有找到 <anima>/.test(badJob.error || ''), '错误说明指出缺少画面块');
      eq(stage.requests.length, beforeBad, '没有画面块就不会调排戏台');

      setReplyText('<anima>' + JSON.stringify({
        v: 1, draw: true, cast: ['夏月'], actions: [], scene: '卧室',
      }) + '</anima>');
      const manual = await j('POST', '/api/forward', { ...baseReq, text: '手动发送测试。', autoGenerate: false });
      await waitFor(async () => {
        const rr = await j('GET', `/api/jobs/${manual.data.job.id}`);
        return rr.data.job.status === 'prompt_ready' && rr.data.job.stageFrames.length === 1;
      }, '关闭自动出图时停在等待发送');
      const mj = await j('GET', `/api/jobs/${manual.data.job.id}`);
      eq(mj.data.job.stageFrames[0].status, 'queued', '等待手动发送时帧保持 queued');
      eq(stage.requests.length, beforeBad, '等待发送时不会调排戏台');
      const started = await j('POST', `/api/jobs/${manual.data.job.id}/stage-run`, {});
      eq(started.status, 200, '手动发去排戏台接口可用');
      const mDone = await waitJob(manual.data.job.id, 30000);
      eq(mDone.status, 'done', '手动发送后完成', mDone.error || '');
      eq(mDone.images.length, 1, '手动发送也归档图片');
      eq(stage.requests.length, beforeBad + 1, '手动发送只提交一次');

      const blocked = await j('POST', '/api/generate', { sets: [{ positive: 'x' }] });
      eq(blocked.status, 400, '排戏台模式拒绝提示词工作台直接出图');
      eq(blocked.data.code, 'stage-mode', '错误码标明当前模式');
      const regenBlocked = await j('POST', '/api/regenerate', { imageId: mDone.images[0].id, mode: 'single' });
      eq(regenBlocked.status, 400, '排戏台模式暂不提供提示词重新生成');

      // 持久化恢复：第一轮第一帧还在排戏台生成、第二轮已在插件队列里，模拟 DSH 重启。
      stage.setHold(true);
      setReplyText(stageBlock({
        v: 1, draw: true, cast: ['美咲'], actions: [], scene: '客厅',
      }) + '\n' + stageBlock({
        v: 1, draw: true, update: { 美咲: { expression: '浅笑' } },
      }));
      const requestsBeforeRestart = stage.requests.length;
      const restartA = await j('POST', '/api/forward', {
        ...baseReq, text: '重启恢复测试：第一轮。', sourceTurn: 21,
      });
      const restartAId = restartA.data.job.id;
      await waitFor(() => stage.requests.length === requestsBeforeRestart + 1 && stage.active(), '重启前第一帧已被排戏台受理');
      setReplyText(stageBlock({ v: 1, draw: true, cast: ['林雪'], actions: [], scene: '走廊' }));
      const restartB = await j('POST', '/api/forward', {
        ...baseReq, text: '重启恢复测试：排队的第二轮。', sourceTurn: 22,
      });
      await waitFor(async () => {
        const rr = await j('GET', `/api/jobs/${restartB.data.job.id}`);
        return rr.data.job.stageFrames.length === 1 && rr.data.job.status === 'queued';
      }, '重启前第二轮已在队列里等待');
      eq(stage.requests.length, requestsBeforeRestart + 1, '重启前排队任务没有被提交');
      dispose();
      await sleep(180);
      dispose = apply(ctx, { dataDir });
      await sleep(500);
      eq(stage.requests.length, requestsBeforeRestart + 1, '重启恢复不会重发已受理的第一帧');
      const recovering = await j('GET', `/api/jobs/${restartAId}`);
      ok(recovering.status === 200 && recovering.data.job.status === 'running', '重启后原任务仍处于进行中（不是被启动清扫作废）');
      eq(recovering.data.job.stageFrames[0].status, 'running', '已拿到 task 的帧保存了续查状态');
      stage.setHold(false);
      const recoveredA = await waitJob(restartAId, 40000);
      eq(recoveredA.status, 'done', '重启后任务 A 续完两帧', recoveredA.error || '');
      eq(recoveredA.images.length, 2, '重启后续跑仍归档两张，不重复、不丢');
      ok(recoveredA.stageFrames.every((f) => f.status === 'done'), '重启后任务 A 两帧完成');
      const recoveredB = await waitJob(restartB.data.job.id, 40000);
      eq(recoveredB.status, 'done', '重启前排队任务 B 之后也完成', recoveredB.error || '');
      eq(recoveredB.images.length, 1, '排队任务 B 出一张');
      eq(stage.requests.length, requestsBeforeRestart + 3, '重启后只续跑 A 的第二帧 + B 的第一帧，没重发已受理帧');
      eq(stage.requests[requestsBeforeRestart + 1].id, `airp-${restartAId}-f2`, '恢复后按原帧序继续');
      eq(stage.requests[requestsBeforeRestart + 2].payload.cast[0], '林雪', '恢复后原排队任务接在后面');
      eq(stage.busyViolations.length, 0, '重启恢复也没有撞上排戏台忙碌');

      // 终止语义：排戏台没有取消已提交任务的接口，当前这张完成后仍保留，未发送的帧立即取消。
      stage.setHold(true);
      setReplyText([
        stageBlock({ v: 1, draw: true, cast: ['美咲'], actions: [], scene: '客厅' }),
        stageBlock({ v: 1, draw: true, update: { 美咲: { expression: '浅笑' } } }),
        stageBlock({ v: 1, draw: true, update: { 美咲: { expression: '开心' } } }),
      ].join('\n'));
      const beforeCancel = stage.requests.length;
      const cancelReq = await j('POST', '/api/forward', { ...baseReq, text: '取消测试正文。', sourceTurn: 23 });
      const cancelId = cancelReq.data.job.id;
      await waitFor(() => stage.requests.length === beforeCancel + 1 && stage.active(), '取消测试的第一帧已提交');
      const abortRes = await j('POST', `/api/jobs/${cancelId}/abort`, {});
      eq(abortRes.status, 200, '终止接口返回 200');
      eq(abortRes.data.job.stageCancelRequested, true, '运行中的排戏台任务标出终止请求');
      const midCancel = await j('GET', `/api/jobs/${cancelId}`);
      eq(midCancel.data.job.status, 'running', '已提交的那张不被打断，仍等待排戏台');
      eq(midCancel.data.job.stageFrames[1].status, 'cancelled', '尚未发送的后续帧立即取消');
      eq(midCancel.data.job.stageFrames[2].status, 'cancelled', '再后面的帧也取消');
      stage.setHold(false);
      const cancelled = await waitJob(cancelId, 30000);
      eq(cancelled.status, 'cancelled', '当前张完成后任务标为已取消');
      eq(cancelled.images.length, 1, '已提交的那张仍归档保留');
      eq(stage.requests.length, beforeCancel + 1, '取消后未发送的帧没有再打排戏台');
      setReplyText(stageBlock({ v: 1, draw: true, cast: ['美咲'], actions: [], scene: '客厅' }));
      const afterCancel = await j('POST', '/api/forward', { ...baseReq, text: '取消测试之后的下一轮。', sourceTurn: 24 });
      const afterCancelDone = await waitJob(afterCancel.data.job.id, 30000);
      eq(afterCancelDone.status, 'done', '取消后队列继续处理下一轮', afterCancelDone.error || '');
      eq(stage.requests.length, beforeCancel + 2, '下一轮正常提交一次');
      eq(stage.busyViolations.length, 0, '取消后下一轮没有撞上排戏台忙碌');
    } finally {
      stage.server.close();
      await j('PUT', '/api/config', {
        generation: { mode: 'prompt' },
        capture: { extraMessage: '' },
      }).catch(() => {});
    }
  }

  section('清理');
  {
    await fetch(`${base}/api/recycle/purge`, { method: 'POST' }).catch(() => {});
    dispose();
    server.close();
    comfy.server.close();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(dshHome, { recursive: true, force: true }); } catch { /* ignore */ }
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
  }

  console.log(`\n== ${pass} ✔ / ${fails.length} ✘ ==`);
  if (fails.length) {
    console.log('失败：');
    for (const f of fails) console.log(` - ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('\n[test-host] 崩溃：', e);
  process.exit(1);
});
