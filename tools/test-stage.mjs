/**
 * 排戏台联动离线自检：node tools/test-stage.mjs
 * 只测 lib/stage.js 的 JSON 提取、请求契约、错误分类；不启动排戏台 / ComfyUI。
 * 队列、取图、归档的端到端测试在 tools/test-host.mjs。
 */
import {
  isLoopbackStageUrl,
  normalizeStageBaseUrl,
  parseStageReply,
  stageBlockTitle,
  stageCommand,
  stageRun,
  StageError,
} from '../lib/stage.js';

let pass = 0;
const fails = [];
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; console.log(`  ✔ ${label}`); }
  else { fails.push(label); console.log(`  ✘ ${label}${extra ? `  ${extra}` : ''}`); }
}
function eq(got, want, label) {
  ok(Object.is(got, want), label, Object.is(got, want) ? '' : `(got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`);
}
function section(t) { console.log(`\n--- ${t} ---`); }
const block = (obj) => `<anima>\n${JSON.stringify(obj)}\n</anima>`;
const scene = { v: 1, draw: true, cast: ['甲'], actions: ['递饮料'], scene: '客厅' };

console.log('\n== ComfyRP · 排戏台客户端 ==');

section('本机地址');
{
  ok(isLoopbackStageUrl('http://127.0.0.1:8196'), '允许 127.0.0.1');
  ok(isLoopbackStageUrl('http://localhost:8196'), '允许 localhost');
  ok(isLoopbackStageUrl('http://[::1]:8196'), '允许 ::1');
  ok(!isLoopbackStageUrl('http://192.168.1.5:8196'), '拒绝局域网地址');
  ok(!isLoopbackStageUrl('https://example.com'), '拒绝外站');
  ok(!isLoopbackStageUrl('file:///c:/stage'), '拒绝非 http 协议');
  eq(normalizeStageBaseUrl(''), 'http://127.0.0.1:8196', '空地址回默认');
  eq(normalizeStageBaseUrl('127.0.0.1:8196/'), 'http://127.0.0.1:8196', '补协议并去尾斜杠');
  eq(normalizeStageBaseUrl('http://localhost:8196/'), 'http://127.0.0.1:8196', 'localhost 归一成排戏台实际监听的 127.0.0.1（Host 必须匹配）');
  eq(normalizeStageBaseUrl('http://[::1]:8196'), 'http://127.0.0.1:8196', '::1 也归一成 127.0.0.1');
  eq(normalizeStageBaseUrl('http://127.0.0.1:8196/some/path'), 'http://127.0.0.1:8196', '只保留 origin，不把多余路径拼进路由');
  eq(normalizeStageBaseUrl('http://192.168.1.5:8196'), '', '非本机地址归一为空（配置层会退回默认 / 客户端会拒绝）');
}

section('从导演回复提取 <anima> 画面块');
{
  const r = parseStageReply(`说明在前 ${block(scene)}\n文字夹在中间\n${block({ v: 1, draw: true, update: { 甲: { expression: '浅笑' } } })}`, { maxFrames: 3 });
  eq(r.ok, true, '两个块解析成功');
  eq(r.blocks.length, 2, '两个块保留顺序');
  eq(r.totalBlocks, 2, 'totalBlocks 为 2');
  eq(r.truncated, false, '未超上限不截断');
  eq(r.blocks[0].payload.cast[0], '甲', '第一块字段原样保留');
  eq(r.blocks[1].payload.update.甲.expression, '浅笑', '第二块 update 原样保留');
  eq(r.source, 'anima', '标明来自 anima 标签');

  const t = parseStageReply(block(scene) + block(scene) + block(scene), { maxFrames: 2 });
  eq(t.blocks.length, 2, 'maxFrames 截断到 2 块');
  eq(t.totalBlocks, 3, '仍记得原始块数用于提示');
  eq(t.truncated, true, '截断时 flagged');

  const fence = parseStageReply('```json\n' + JSON.stringify(scene) + '\n```');
  eq(fence.source, 'fence', '无 anima 标签时容错 Markdown JSON 围栏');
  eq(fence.blocks.length, 1, '围栏解析出一张');
  const plain = parseStageReply(JSON.stringify(scene));
  eq(plain.source, 'plain', '整条回复就是 JSON 对象也能解析');
  eq(plain.blocks[0].payload.cast[0], '甲', '纯 JSON 对象内容正确');
  ok(parseStageReply(`  ${block(scene)}\n`).blocks.length === 1, '块外空白不影响');
  ok(parseStageReply(`<ANIMA>${JSON.stringify(scene)}</ANIMA>`).blocks.length === 1, 'anima 标签大小写兼容');

  const errors = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  let e = errors(() => parseStageReply('没有画面块的纯文本'));
  ok(e instanceof StageError && e.code === 'stage-no-block', '没有画面块报 stage-no-block');
  e = errors(() => parseStageReply('<anima>{"cast":["甲"]}</anima>'));
  ok(e instanceof StageError && e.code === 'stage-no-draw', '没有 draw:true 拒绝');
  e = errors(() => parseStageReply('<anima>{"draw":false}</anima>'));
  ok(e instanceof StageError && e.code === 'stage-no-draw', 'draw:false 拒绝（自动出图必须显式 true）');
  e = errors(() => parseStageReply('<anima>{bad json}</anima>'));
  ok(e instanceof StageError && e.code === 'stage-bad-json', '坏 JSON 报 stage-bad-json');
  e = errors(() => parseStageReply('<anima>[1,2]</anima>'));
  ok(e instanceof StageError && e.code === 'stage-bad-json', '数组 / 非对象屏拒');
  e = errors(() => parseStageReply(''));
  ok(e instanceof StageError && e.code === 'stage-no-block', '空回复报没有画面块');
}

section('图片标题');
{
  const title = stageBlockTitle({ cast: [{ name: '美咲' }, { name: '夏月' }], actions: ['递饮料'], scene: '客厅' }, 0, 2);
  ok(title.includes('美咲') && title.includes('夏月') && title.includes('递饮料') && title.includes('客厅'), '标题包含人物 / 动作 / 场景');
  ok(stageBlockTitle(null, 1, 3).includes('第 2/3 张'), '无 summary 时用序号兜底');
  ok(stageBlockTitle({}, 0, 1) === '排戏台', '单张无 summary 标题为排戏台');
}

section('HTTP 请求契约与错误分类');
{
  const calls = [];
  const fetchOk = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body || '{}') });
    return new Response(JSON.stringify({
      ok: true, summary: { scene: '客厅' }, budget: { counts: { main: 1 } },
      task: { id: 't1', seed: 42, job: '/api/job/t1', picture: '/api/picture/t1' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const r = await stageRun({ baseUrl: 'http://127.0.0.1:8196', token: 'tok-secret', payload: scene, id: 'req-1', fetchImpl: fetchOk });
  eq(calls.length, 1, 'stageRun 发了一次 HTTP');
  eq(calls[0].url, 'http://127.0.0.1:8196/api/ai/command', '调用排戏台 /api/ai/command');
  eq(calls[0].init.method, 'POST', '指令用 POST');
  eq(calls[0].init.headers.Authorization, 'Bearer tok-secret', '令牌只在 Authorization 头');
  eq(calls[0].init.headers['Content-Type'], 'application/json', 'Content-Type 为 JSON');
  eq(calls[0].body.op, 'run', 'op=run');
  eq(calls[0].body.id, 'req-1', 'id 原样传给排戏台');
  eq(calls[0].body.payload.draw, true, 'payload=画面 JSON（不是整段聊天回复）');
  eq(r.task.id, 't1', 'task.id 解析');
  eq(r.task.job, '/api/job/t1', 'task.job 保留相对路径');
  eq(r.task.picture, '/api/picture/t1', 'task.picture 保留相对路径');
  eq(r.task.seed, 42, 'task.seed 保留');
  eq(r.summary.scene, '客厅', 'summary 保留');
  ok(!JSON.stringify(r).includes('tok-secret'), '返回结果不包含令牌');

  let e;
  try { await stageCommand({ baseUrl: calls[0].url, token: '', op: 'run', payload: scene, fetchImpl: fetchOk }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.code === 'stage-token' && calls.length === 1, '空令牌在发请求前就报错');
  e = null;
  try { await stageCommand({ baseUrl: 'http://127.0.0.1:8196', token: '令牌 带空格', op: 'run', payload: scene, fetchImpl: fetchOk }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.code === 'stage-token' && calls.length === 1, '格式不对的令牌在发请求前报 stage-token');
  e = null;
  try { await stageCommand({ baseUrl: 'http://example.com', token: 'tok', op: 'run', payload: scene, fetchImpl: fetchOk }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.code === 'stage-bad-url', '外站地址发请求前拒绝');
  e = null;
  const fetchReject = async () => new Response(JSON.stringify({ error: '联动令牌无效' }), { status: 400 });
  try { await stageRun({ baseUrl: 'http://127.0.0.1:8196', token: 'bad', payload: scene, id: 'req-2', fetchImpl: fetchReject }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.httpStatus === 400 && e.ambiguous === false, '排戏台明确 400 拒绝 → 未受理，不是结果未知');
  ok(String(e.message).includes('联动令牌无效'), '400 响应里的错误原因带给用户');

  e = null;
  const fetchNet = async () => { throw new TypeError('fetch failed'); };
  try { await stageRun({ baseUrl: 'http://127.0.0.1:8196', token: 'tok', payload: scene, id: 'req-3', fetchImpl: fetchNet }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.ambiguous === true, '网络错误保守标为结果未知（不自动重发 run）');

  e = null;
  const fetchNoTask = async () => new Response(JSON.stringify({ ok: true, summary: {} }), { status: 200 });
  try { await stageRun({ baseUrl: 'http://127.0.0.1:8196', token: 'tok', payload: scene, id: 'req-4', fetchImpl: fetchNoTask }); }
  catch (err) { e = err; }
  ok(e instanceof StageError && e.code === 'stage-no-task' && e.ambiguous === true, '200 但没 task 句柄 → 结果未知而不是重试');
}

console.log(`\n== ${pass} ✔ / ${fails.length} ✘ ==`);
if (fails.length) {
  console.log('失败：');
  for (const f of fails) console.log(` - ${f}`);
  process.exit(1);
}
