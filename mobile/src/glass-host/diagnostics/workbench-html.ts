import type {TraceRun} from "./realtime-trace"

export type WorkbenchHtmlInput = {
  sessions: readonly {id: string; title: string}[]
  selectedSessionId: string | null
  traces: readonly TraceRun[]
  selectedRunId?: string | null
  messages: readonly {role: string; text: string; runId?: string | null}[]
  loading?: boolean
  error?: string | null
  connection?: string
  live?: boolean
  sourceLabel?: string
  accountScope?: string
}

/** Safe JSON for both initial HTML and native incremental updates. */
export function encodeWorkbenchData(input: WorkbenchHtmlInput): string {
  // Copy the public contract explicitly; never serialize an upstream payload or extra properties.
  const data = {
    sessions: input.sessions.map(({id, title}) => ({id, title})),
    selectedSessionId: input.selectedSessionId, accountScope: input.accountScope ?? "",
    selectedRunId: input.selectedRunId ?? null,
    messages: input.messages.map(({role, text, runId}) => ({role, text, runId})),
    loading: !!input.loading, error: input.error ?? null, connection: input.connection ?? "未连接",
    live: !!input.live, sourceLabel: input.sourceLabel ?? "手机开发者会话",
    traces: input.traces.map(run => ({
      key: run.key, runId: run.runId, sessionId: run.sessionId, status: run.status, models: run.models,
      endToEnd: run.endToEnd ? {inputKind: run.endToEnd.inputKind, inputId: run.endToEnd.inputId,
        outputId: run.endToEnd.outputId, start: run.endToEnd.start, end: run.endToEnd.end,
        durationMs: run.endToEnd.durationMs, endpointMs: run.endToEnd.endpointMs,
        basis: run.endToEnd.basis, playback: run.endToEnd.playback} : null,
      firstBodyServerMs: run.firstBodyServerMs, firstBodyAt: run.firstBodyAt, firstAckAt: run.firstAckAt,
      audio: {status: run.audio.status, firstAck: run.audio.firstAck, firstBody: run.audio.firstBody},
      evidence: {complete: run.evidence.complete, missing: run.evidence.missing, warnings: run.evidence.warnings},
      phases: run.phases.map(({id, kind, lane, status, start, end, durationMs, budgetMs, budget, reused, overlap}) =>
        ({id, kind, lane, status, start, end, durationMs, budgetMs, budget, reused, overlap})),
      events: run.events.map(({id, type, sequence, at, invocationId, jobId, summary}) => ({
        id, type, sequence, at, invocationId, jobId,
        summary: Object.fromEntries(Object.entries(summary).filter(([key]) =>
          ["model", "actual_model", "provider", "tool_name", "failure_code", "status", "state", "kind", "lane", "latency_ms", "queue_ms", "overlap_ms", "duration_ms", "reused", "overlap", "stage", "associated"].includes(key))),
      })),
    })),
  }
  return JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")
}

/** Offline document shared by the phone WebView and browser acceptance preview. */
export function buildWorkbenchHtml(input: WorkbenchHtmlInput): string {
  const json = encodeWorkbenchData(input)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=5"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"><title>AIOS · 实时性 Workbench</title><style>${CSS}</style></head><body><div id="app"></div><script>const initial=${json};${SCRIPT}</script></body></html>`
}

const CSS = String.raw`
:root{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1d211f;background:#f4f5f2;--line:#dfe2dc;--muted:#747b76;--accent:#2f6b4f}*{box-sizing:border-box}body{margin:0;font-size:13px}button,input,select{font:inherit;color:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid #2f6b4f;outline-offset:2px}button{border:1px solid var(--line);background:#fff;border-radius:7px;padding:8px 11px}button:hover{background:#eef0eb}small,.muted{color:var(--muted)}.shell{display:grid;grid-template-columns:230px minmax(400px,1fr) 330px;height:100vh;height:100dvh;min-height:500px}.rail,.inspector{background:#f8f9f6;padding:22px 16px;overflow:auto}.rail{border-right:1px solid var(--line)}.inspector{border-left:1px solid var(--line)}.brand{display:flex;gap:10px;align-items:center;margin-bottom:30px}.mark{background:#1d211f;color:white;border-radius:9px;padding:11px;font-size:12px;font-weight:700}.brand strong,.brand small{display:block}.brand small{font-size:10px;letter-spacing:.05em;margin-top:4px}.eyebrow{font-size:10px;letter-spacing:.13em;color:var(--muted);font-weight:700}.section-heading{display:flex;justify-content:space-between;align-items:center;margin:18px 0 10px}h1{font-size:20px;margin:5px 0}h2{font-size:14px;margin:0}h3{font-size:12px;margin:0}.session{display:block;width:100%;border:0;background:transparent;text-align:left;padding:12px 10px;margin:3px 0}.session.selected{background:#e5eae2}.session span,.session small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.session small{font-size:10px;margin-top:5px}.rail-footer{border-top:1px solid var(--line);margin-top:28px;padding-top:14px;line-height:1.7;font-size:11px}.main{min-width:0;overflow:auto;background:#fff}.header{padding:22px 26px;border-bottom:1px solid var(--line)}.header-line,.actions,.title-row{display:flex;align-items:center;justify-content:space-between;gap:10px}.actions{justify-content:flex-end;flex-wrap:wrap}.pill{font-size:10px;border-radius:20px;background:#edf0eb;padding:5px 9px;color:#626e64;display:inline-block}.pill.good,.live{background:#e5efe9;color:#2f6b4f}.pill.bad,.warning{background:#f7e9e6;color:#9b413d}.subline{margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;color:var(--muted);font-size:11px}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:20px}.metric{border:1px solid var(--line);border-radius:8px;padding:13px;background:#fafbf8}.metric label{font-size:10px;color:var(--muted);display:block}.metric strong{font-size:21px;display:block;margin:8px 0}.metric small{font-size:10px;line-height:1.5;display:block}.content{padding:20px 26px 30px}.run-select{width:100%;max-width:280px;padding:8px;border:1px solid var(--line);border-radius:7px;background:white}.message{padding:12px 14px;border:1px solid var(--line);border-radius:9px;margin:10px 0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.65}.message.user{background:#f0f3ed;margin-left:36px}.message.assistant{margin-right:22px}.message small{display:block;font-size:10px;margin-bottom:5px}.empty{border:1px dashed var(--line);padding:22px;border-radius:8px;color:var(--muted);line-height:1.8}.notice{padding:10px 12px;border-radius:6px;font-size:11px;line-height:1.7;margin:12px 0;overflow-wrap:anywhere}.timeline{border:1px solid var(--line);border-radius:8px;margin:12px 0;overflow:hidden}.clock-title{padding:11px 12px;background:#f4f6f1;display:flex;justify-content:space-between;gap:8px;font-size:10px}.lane{display:grid;grid-template-columns:115px minmax(0,1fr);align-items:center;gap:8px;padding:8px 12px;border-top:1px solid #edf0e9;min-height:49px}.lane-name{font-size:10px;overflow-wrap:anywhere}.track{height:29px;position:relative;background:repeating-linear-gradient(90deg,#f4f5f2 0,#f4f5f2 1px,transparent 1px,transparent 25%);min-width:0}.bar{position:absolute;height:26px;top:1px;min-width:4px;background:#d9e7de;border:1px solid #99b9a4;border-radius:4px;padding:3px 5px;font-size:10px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;text-align:left}.bar.tool{background:#e8e6d8;border-color:#c3bd94}.bar.model_queue{background:#ede6d8;border-color:#c9b895}.bar.failed{background:#f2dcd8;border-color:#bd8178}.bar.chosen{outline:2px solid #2f6b4f;outline-offset:1px}.missing-phase{display:block;border:0;width:100%;text-align:left;font-size:11px;color:#9b413d;background:#fbf3f0;border-top:1px solid #eeded9;border-radius:0}.events{width:100%;border-collapse:collapse;font-size:11px}.events td{border-bottom:1px solid #edf0e9;padding:9px 5px;overflow-wrap:anywhere}.event-btn{border:0;background:transparent;padding:0;text-align:left;font-size:11px;color:#2f6b4f;overflow-wrap:anywhere}.count{color:var(--muted);font-size:10px}.detail-title{margin:24px 0 12px;font-size:16px;overflow-wrap:anywhere}.detail{margin:0}.detail dt{font-size:10px;color:var(--muted);margin-top:17px}.detail dd{margin:5px 0 0;line-height:1.7;font-size:12px;overflow-wrap:anywhere;white-space:pre-wrap}.budget{border-top:1px solid var(--line);margin-top:24px;padding-top:18px}.budget input{width:100%;border:1px solid var(--line);padding:9px;border-radius:6px;margin:9px 0}.budget small{display:block;font-size:10px;line-height:1.7}.mobile-nav{display:none}.detail-close{display:none}details{margin-top:12px}summary{cursor:pointer;padding:10px 0;color:#536357;font-size:12px}.error{border:1px solid #e9c5bd}.timestamp{font-family:ui-monospace,monospace;font-size:10px}.loading{color:#2f6b4f}.run-id{overflow-wrap:anywhere}
@media(max-width:1100px) and (min-width:761px){.shell{grid-template-columns:190px minmax(350px,1fr) 260px}.header,.content{padding-left:18px;padding-right:18px}.metric{padding:10px}.metric strong{font-size:18px}}
@media(max-width:760px){.shell{display:block;height:auto;min-height:100dvh;padding-bottom:60px}.rail,.main,.inspector{display:none}.shell[data-mobile="session"] .rail{display:block;min-height:calc(100dvh - 60px);border:0}.shell[data-mobile="run"] .main{display:block;min-height:calc(100dvh - 60px)}.shell[data-mobile="detail"] .inspector{display:block;min-height:calc(100dvh - 60px);border:0}.mobile-nav{position:fixed;bottom:0;left:0;right:0;background:#f8f9f6;border-top:1px solid var(--line);display:flex;gap:8px;padding:8px 14px calc(8px + env(safe-area-inset-bottom));z-index:3}.mobile-nav button{flex:1;border:0;background:transparent}.mobile-nav button.active{background:#e5efe9;color:#2f6b4f}.header,.content{padding:18px 16px}.header-line{align-items:flex-start}.actions{gap:5px}.actions button{font-size:11px;padding:8px}.metrics{gap:6px;margin-top:16px}.metric{padding:10px 8px}.metric strong{font-size:17px}.metric label{font-size:10px}.metric small{font-size:9px}.title-row{align-items:flex-start;flex-wrap:wrap}.lane{grid-template-columns:90px minmax(0,1fr);padding:8px}.lane-name{font-size:9px}.run-select{max-width:100%}.detail-close{display:block}.brand{margin-bottom:24px}.message.user{margin-left:18px}.message.assistant{margin-right:8px}}
`

const SCRIPT = String.raw`
(function(){
'use strict';
const state={...initial,selectedItem:null,mobile:initial.selectedSessionId?'run':'session',budget:'',messagesSessionId:initial.selectedSessionId};
const root=document.getElementById('app');
const esc=v=>String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ms=v=>typeof v==='number'&&Number.isFinite(v)?Math.round(v)+' ms':'未记录';
const labels={unrecorded:'未记录',created:'已创建',queued:'排队中',running:'运行中',waiting:'等待中',completed:'已完成',failed:'失败',cancelled:'已取消',run:'本轮执行',model:'模型调用',model_queue:'模型排队',tool:'工具执行',preparation:'输入准备',connection:'连接',audio:'音频'};
const label=v=>labels[v]||v;
const clockKey=p=>p?p.clock+(p.clock==='server'?'':':'+p.pid+':'+p.generation):'missing';
const clockName=p=>p.clock==='server'?'服务端时钟':(p.clock==='android_monotonic'?'Android 单调时钟':'手机单调时钟')+' · PID '+p.pid+' / 代际 '+p.generation;
const evidenceLabel=key=>({physical_body_audio:'缺少手机正文首段播放记录',run_start:'缺少本轮开始记录',first_body:'缺少公开首正文记录',model:'缺少模型记录',unassociated_events:'存在未关联本轮的事件',server_to_audio_latency_unavailable_across_clocks:'跨时钟：服务端到手机播放延迟未记录'}[key]||(/:boundary$/.test(key)?'部分阶段起止边界缺失':/:invalid_clock_or_order$/.test(key)?'阶段时钟或顺序无法比较':key));
const point=p=>!p?'未记录':p.clock==='server'?new Date(p.at).toISOString():p.at+' ms · '+clockName(p);
function send(action){if(window.ReactNativeWebView&&typeof window.ReactNativeWebView.postMessage==='function')window.ReactNativeWebView.postMessage(JSON.stringify(action));}
function runs(){return state.traces.filter(r=>r.sessionId===state.selectedSessionId)}
function selected(){const rr=runs();return rr.find(r=>r.runId===state.selectedRunId||r.key===state.selectedRunId)||rr[rr.length-1]||null;}
function detail(run){
 const picked=state.selectedItem;const p=picked&&picked.kind==='phase'?run?.phases[picked.index]:null;const e=picked&&picked.kind==='event'?run?.events[picked.index]:null;
 let rows=[];let title='选择阶段或事件';
 if(p){title=label(p.kind);rows=[['阶段编号',p.id],['执行通道',p.lane],['状态',label(p.status)],['开始',point(p.start)],['结束',point(p.end)],['时长',ms(p.durationMs)],['输入复用',p.reused===null?'未记录':p.reused?'已复用':'未复用'],['与模型并发',p.overlap===null?'未记录':p.overlap?'有重叠':'无重叠'],['观测预算',ms(p.budgetMs)],['数据来源',p.start?clockName(p.start):'边界数据缺失']];}
 if(e){title=e.type;rows=[['事件编号',e.id],['序号',e.sequence??'未记录'],['发生时间',point(e.at)],['调用编号',e.invocationId??'未记录'],['任务编号',e.jobId??'未记录'],['失败代码',e.summary.failure_code??'未记录'],['数据来源',e.at?clockName(e.at):'未记录'],...Object.entries(e.summary).map(([k,v])=>[k,String(v)])];}
 const budgetValue=state.budget===''?null:Number(state.budget);const elapsed=p?.durationMs;const over=budgetValue!==null&&elapsed!=null&&elapsed>budgetValue;
 return '<button class="detail-close" data-act="back">← 返回本轮</button><div class="eyebrow">EVENT INSPECTOR</div><h2 class="detail-title">'+esc(title)+'</h2>'+(rows.length?'<dl class="detail">'+rows.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl>':'<div class="empty">点击时间线的阶段或调用事件，核对起止时间、调用编号与失败代码。</div>')+'<div class="budget"><h3>本地观测预算</h3><input id="budget" type="number" min="0" step="1" inputmode="numeric" aria-label="本地观测预算毫秒" placeholder="未设置 · 输入毫秒" value="'+esc(state.budget)+'"><small>仅用于当前页面对照阶段耗时，不修改模型超时或服务端配置。跨时钟不计算总延迟。</small><div id="budget-result" class="notice '+(over?'warning':'')+'">'+(budgetValue===null?'尚未设置观测目标':!p?'选择一个阶段以比较预算':elapsed==null?'阶段边界缺失，无法比较':over?'超出预算 '+ms(elapsed-budgetValue):'在预算内 · 剩余 '+ms(budgetValue-elapsed))+'</div></div>';
}
function timeline(run){
 if(!run.phases.length)return '<div class="empty">尚无阶段边界数据。收到事件后在此显示。</div>';
 const groups=new Map();const missing=[];
 run.phases.forEach((p,i)=>{if(!p.start){missing.push({p,i});return;}const k=clockKey(p.start);if(!groups.has(k))groups.set(k,[]);groups.get(k).push({p,i});});
 let html='';
 groups.forEach(items=>{const times=items.flatMap(({p})=>[p.start.at,...(p.end&&clockKey(p.end)===clockKey(p.start)&&p.end.at>=p.start.at?[p.end.at]:[])]);const lo=Math.min(...times),hi=Math.max(...times),span=Math.max(hi-lo,1);
 html+='<div class="timeline"><div class="clock-title"><span>'+esc(clockName(items[0].p.start))+'</span><span>独立刻度 · '+ms(hi-lo)+'</span></div>';
 items.forEach(({p,i})=>{const valid=p.end&&clockKey(p.start)===clockKey(p.end)&&p.end.at>=p.start.at;const left=(p.start.at-lo)/span*100;const width=valid?Math.max((p.end.at-p.start.at)/span*100,1):1;html+='<div class="lane"><div class="lane-name">'+esc(label(p.kind))+'<br><span class="muted">'+esc(p.lane)+'</span></div><div class="track"><button data-phase="'+i+'" class="bar '+esc(p.kind)+' '+esc(p.status)+(state.selectedItem?.kind==='phase'&&state.selectedItem.index===i?' chosen':'')+'" style="left:'+Math.min(left,98)+'%;width:'+Math.min(width,100-Math.min(left,98))+'%" title="'+esc(label(p.kind)+' · '+ms(p.durationMs))+'">'+esc(valid?ms(p.durationMs):'边界缺失')+'</button></div></div>';});html+='</div>';});
 missing.forEach(({p,i})=>{html+='<button class="missing-phase" data-phase="'+i+'">'+esc(label(p.kind)+' · '+p.lane)+' · 开始时间未记录</button>';});return html;
}
function render(){
 const run=selected(),rr=runs(),sess=state.sessions.find(s=>s.id===state.selectedSessionId);
 const messages=state.selectedSessionId===state.messagesSessionId?state.messages.filter(m=>!run||!m.runId||m.runId===run.runId):[];
 const bad=run?.status==='failed';const code=run?.sessionId.startsWith('code:');const missing=(run?.evidence.missing||[]).filter(key=>!(run?.endToEnd&&key==='physical_body_audio')&&!(code&&['run_start','first_body','model'].includes(key)));
 root.innerHTML='<div class="shell" data-mobile="'+state.mobile+'"><aside class="rail"><div class="brand"><span class="mark">AIOS</span><div><strong>Workbench</strong><small>REALTIME · 开发者会话</small></div></div><div class="section-heading"><span class="eyebrow">SESSIONS / 会话</span><span class="count">'+state.sessions.length+'</span></div>'+state.sessions.map((s,i)=>'<button class="session '+(s.id===state.selectedSessionId?'selected':'')+'" data-session="'+i+'"><span>'+esc(s.title||'未命名会话')+'</span><small>'+esc(s.id)+'</small></button>').join('')+(state.sessions.length?'':'<div class="empty">暂无会话</div>')+'<div class="rail-footer">'+esc(state.sourceLabel)+'<br>只读观测 · 安全事件摘要<br>声学播放与正文产出分别核对</div></aside><main class="main"><header class="header"><div class="header-line"><div><div class="eyebrow">REALTIME WORKBENCH</div><h1>'+esc(sess?.title||'会话实时性')+'</h1></div><div class="actions"><button data-act="live" class="'+(state.live?'live':'')+'">'+(state.live?'● 实时中':'实时已暂停')+'</button><button data-act="refresh">刷新</button></div></div><div class="subline"><span class="pill '+(state.connection==='connected'?'good':'')+'">'+esc(state.connection)+'</span><span>'+esc(state.sourceLabel)+'</span>'+(state.loading?'<span class="loading" role="status">正在读取…</span>':'')+'</div><div class="metrics"><div class="metric"><label>首正文 · 服务端</label><strong>'+ms(run?.firstBodyServerMs)+'</strong><small>本轮开始 → 非占位正文</small></div><div class="metric"><label>端到端 · 手机正文播放</label><strong>'+ms(run?.endToEnd?.durationMs)+'</strong><small>'+(run?.endToEnd?(run.endToEnd.inputKind==='target_frame'?'最早因果帧标记 → 正文播放观察':'末语音块 → 正文播放观察；非耳边实测'):'缺少同一轮输入与播放关联，不估算总延迟')+'</small></div><div class="metric"><label>本轮状态</label><strong style="color:'+(bad?'#9b413d':'#2f6b4f')+'">'+esc(code&&run?.endToEnd?'已观测播放':run?label(run.status):'等待数据')+'</strong><small>'+esc(run?.models.join(' · ')||'模型未记录')+'</small></div></div></header><div class="content">'+(state.error?'<div class="notice warning error" role="alert">读取失败 · '+esc(state.error)+'</div>':'')+'<div class="title-row"><h2>本轮会话</h2><select class="run-select" id="run-select" aria-label="选择本轮">'+rr.map((r,i)=>'<option value="'+i+'" '+(r===run?'selected':'')+'>'+esc((r.runId||'未关联事件')+' · '+label(r.status))+'</option>').join('')+'</select></div>'+(run?'<div class="subline run-id">Run · '+esc(run.runId||'未关联，不能归因到某轮')+'</div>':'')+(messages.length?messages.map(m=>'<article class="message '+(m.role==='user'?'user':'assistant')+'"><small>'+esc(m.role==='user'?'你':m.role==='assistant'?'助手':m.role)+'</small>'+esc(m.text)+'</article>').join(''):'<div class="empty">本轮暂无公开聊天内容。</div>')+'<div class="section-heading"><h2>并发执行时间线</h2><span class="count">'+(run?.phases.length||0)+' 个阶段</span></div><p class="muted" style="font-size:11px;line-height:1.7">同一时钟按共同刻度排列，可观察并发；设备时钟独立分组，不能与服务端相减。</p>'+(run?timeline(run):'<div class="empty">选择会话后查看本轮执行。</div>')+(run?.endToEnd?'<div class="notice"><strong>端到端计时依据</strong><br>输入：'+esc(run.endToEnd.inputId)+'<br>输出：'+esc(run.endToEnd.outputId)+'<br>输入起点：'+esc(point(run.endToEnd.start))+'<br>正文播放观察：'+esc(point(run.endToEnd.end))+'<br>端点检测等待：'+(run.endToEnd.inputKind==='speech_end'?ms(run.endToEnd.endpointMs):'不适用')+'<br>语音起点为最后一个有声块，画面起点为帧回调的原生标记；不包含眼镜到手机的输入传输。终点为手机播放进度观察，包含回调调度延迟，不包含蓝牙到耳边的声学传输。</div>':'')+(run&&(missing.length||run.evidence.warnings.length)?'<div class="notice warning"><strong>数据尚不完整</strong><br>'+esc([...new Set([...missing,...run.evidence.warnings].map(evidenceLabel))].join(' · ')||'部分证据未记录')+'<details><summary>查看数据编码</summary>'+esc([...missing,...run.evidence.warnings].join(' · '))+'</details>'+'</div>':'')+'<details open><summary>调用与工具事件 · '+(run?.events.length||0)+'</summary><table class="events"><tbody>'+(run?.events.map((e,i)=>'<tr><td class="count">'+esc(e.sequence??'—')+'</td><td><button class="event-btn" data-event="'+i+'">'+esc(e.type)+'</button></td><td>'+esc(e.summary.failure_code||e.summary.tool_name||e.summary.model||'')+'</td><td class="timestamp">'+esc(e.at?e.at.clock==='server'?new Date(e.at.at).toISOString().slice(11,23):e.at.at+' ms':'未记录')+'</td></tr>').join('')||'<tr><td class="muted">暂无安全事件摘要</td></tr>')+'</tbody></table></details></div></main><aside class="inspector">'+detail(run)+'</aside><nav class="mobile-nav" aria-label="工作台导航"><button data-act="sessions" class="'+(state.mobile==='session'?'active':'')+'">会话</button><button data-act="run" class="'+(state.mobile!=='session'?'active':'')+'">本轮'+(run?' · '+label(run.status):'')+'</button></nav></div>';
 root.querySelectorAll('[data-session]').forEach(el=>el.onclick=()=>{const s=state.sessions[Number(el.dataset.session)];state.selectedSessionId=s.id;state.selectedRunId=null;state.selectedItem=null;state.mobile='run';state.messages=[];state.messagesSessionId=null;send({type:'select-session',sessionId:s.id});render();});
 root.querySelectorAll('[data-phase]').forEach(el=>el.onclick=()=>{state.selectedRunId=run.runId||run.key;state.selectedItem={kind:'phase',index:Number(el.dataset.phase)};state.mobile='detail';render();});
 root.querySelectorAll('[data-event]').forEach(el=>el.onclick=()=>{state.selectedRunId=run.runId||run.key;state.selectedItem={kind:'event',index:Number(el.dataset.event)};state.mobile='detail';render();});
 const select=root.querySelector('#run-select');if(select)select.onchange=()=>{const r=rr[Number(select.value)];if(!r)return;state.selectedRunId=r.runId||r.key;state.selectedItem=null;send({type:'select-run',runId:state.selectedRunId});render();};
 root.querySelectorAll('[data-act]').forEach(el=>el.onclick=()=>{switch(el.dataset.act){case 'refresh':send({type:'refresh'});break;case 'live':state.live=!state.live;send({type:'toggle-live'});break;case 'sessions':state.mobile='session';break;case 'run':case 'back':state.mobile='run';break;}render();});
 const budget=root.querySelector('#budget');if(budget){budget.oninput=()=>{state.budget=budget.value!==''&&Number.isFinite(Number(budget.value))&&Number(budget.value)>=0?budget.value:'';};budget.onchange=()=>{budget.oninput();render();};}
}
window.__AIOS_REALTIME_UPDATE__=function(next){
 if(!next||!Array.isArray(next.sessions)||!Array.isArray(next.traces)||!Array.isArray(next.messages))return;
 const oldRun=selected(),oldPicked=state.selectedItem;
 const oldDetail=oldPicked?(oldPicked.kind==='phase'?oldRun?.phases[oldPicked.index]:oldRun?.events[oldPicked.index]):null;
 const switched=state.selectedSessionId!==next.selectedSessionId||state.accountScope!==next.accountScope;
 const previousRunId=state.selectedRunId,previousBudget=state.budget,previousMobile=state.mobile;
 Object.assign(state,next,{messagesSessionId:next.selectedSessionId});
 if(switched){state.selectedRunId=next.selectedRunId;state.selectedItem=null;state.budget='';state.mobile=next.selectedSessionId?'run':'session';}
 else{
  const stillExists=runs().some(r=>r.runId===previousRunId||r.key===previousRunId);
  state.selectedRunId=stillExists?previousRunId:next.selectedRunId;
  state.budget=previousBudget;state.mobile=previousMobile;state.selectedItem=null;
  const nextRun=selected();
  if(oldDetail&&oldPicked&&oldRun?.key===nextRun?.key){
   const items=oldPicked.kind==='phase'?nextRun.phases:nextRun.events;
   const index=items.findIndex(item=>item.id===oldDetail.id&&(oldPicked.kind!=='phase'||item.kind===oldDetail.kind));
   if(index>=0)state.selectedItem={kind:oldPicked.kind,index};
  }
  if(state.mobile==='detail'&&!state.selectedItem)state.mobile='run';
 }
 render();
};
render();
})();
`
