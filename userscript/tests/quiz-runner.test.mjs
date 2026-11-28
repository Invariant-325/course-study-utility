import test from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from './harness.mjs';

const FILES = [
  '10-log.js',
  '20-config.js',
  '30-selectors.js',
  '35-urls.js',
  '40-dom.js',
  '66-quiz-model.js',
  '67-llm.js',
  '86-quiz-runner.js',
];

const SINGLE_HTML =
  '<div class="ans-videoquiz">' +
  '<div class="tkItem_title">下列哪项属于党的根本宗旨？</div>' +
  '<ul>' +
  '<li><label><input type="radio" name="q1" value="A" /> A. 全心全意为人民服务</label></li>' +
  '<li><label><input type="radio" name="q1" value="B" /> B. 追求利润最大化</label></li>' +
  '<li><label><input type="radio" name="q1" value="C" /> C. 扩大市场份额</label></li>' +
  '</ul>' +
  '<a id="videoquiz-submit">提交</a>' +
  '</div>';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mockGM(answerJson) {
  return function (options) {
    setTimeout(function () {
      options.onload({
        status: 200,
        responseText: JSON.stringify({ content: JSON.stringify(answerJson), usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      });
    }, 0);
  };
}

function env(html, options) {
  return loadEnv(FILES, Object.assign({ html: '<!doctype html><html><body>' + (html || '') + '</body></html>' }, options || {}));
}

function enableLlm(exports) {
  const cfg = {
    llmEnabled: true,
    llmMode: 'proxy',
    llmProxyUrl: 'http://127.0.0.1:8787',
    llmModel: 'deepseek-chat',
    llmMaxRetries: 0,
    quizAutoApply: true,
  };
  for (const key of Object.keys(cfg)) exports.Config.set(key, cfg[key]);
}

test('编排：AI 未开启时转人工，且不调用模型', async () => {
  let calls = 0;
  const { exports } = env(SINGLE_HTML, {
    gm: function () {
      calls++;
    },
  });
  exports.Config.set('llmEnabled', false);

  exports.QuizRunner.start();
  await sleep(80);
  const snap = exports.QuizRunner.snapshot();

  assert.equal(snap.phase, 'manual');
  assert.ok(String(snap.error).indexOf('AI 未开启') !== -1, '实际：' + snap.error);
  assert.equal(calls, 0, 'AI 关闭时不得发请求');
  exports.QuizRunner.stop();
});

test('编排：模型成功 → 给出建议并自动勾选正确选项', async () => {
  const { exports, document } = env(SINGLE_HTML, {
    gm: mockGM({ answer: ['A'], reason: '根本宗旨', confidence: 0.95, uncertain: false }),
  });
  enableLlm(exports);

  exports.QuizRunner.start();
  await sleep(200);
  const snap = exports.QuizRunner.snapshot();

  assert.equal(snap.phase, 'suggested', '实际 phase=' + snap.phase + ' error=' + snap.error);
  assert.equal(snap.suggestion.letters.join(','), 'A');
  assert.equal(snap.applied, true, '应自动勾选建议项');

  assert.equal(document.querySelector('input[value="A"]').checked, true, 'A 必须被勾选');
  assert.equal(document.querySelector('input[value="B"]').checked, false, 'B 不得被勾选');
  assert.equal(document.querySelector('input[value="C"]').checked, false, 'C 不得被勾选');

  exports.QuizRunner.stop();
});

test('编排：自动勾选关闭时只给建议不动 DOM', async () => {
  const { exports, document } = env(SINGLE_HTML, {
    gm: mockGM({ answer: ['B'], confidence: 0.8 }),
  });
  enableLlm(exports);
  exports.Config.set('quizAutoApply', false);

  exports.QuizRunner.start();
  await sleep(200);
  const snap = exports.QuizRunner.snapshot();

  assert.equal(snap.phase, 'suggested');
  assert.equal(snap.applied, false);
  assert.equal(document.querySelector('input[value="B"]').checked, false, '未授权时不得改动勾选');

  exports.QuizRunner.stop();
});

test('编排：submit 点击提交按钮并标记已提交', async () => {
  const { exports, document } = env(SINGLE_HTML, {
    gm: mockGM({ answer: ['A'], confidence: 0.9 }),
  });
  enableLlm(exports);

  let clicks = 0;
  document.getElementById('videoquiz-submit').addEventListener('click', function () {
    clicks++;
  });

  exports.QuizRunner.start();
  await sleep(200);
  const ok = exports.QuizRunner.submit();

  assert.equal(ok, true);
  assert.equal(clicks, 1, '提交按钮应被点击一次');
  assert.equal(exports.QuizRunner.snapshot().submitted, true);

  // 重复提交应被拒绝
  assert.equal(exports.QuizRunner.submit(), false);
  assert.equal(clicks, 1, '不得重复提交');

  exports.QuizRunner.stop();
});

test('编排：同一道题不会重复请求模型', async () => {
  let calls = 0;
  const { exports } = env(SINGLE_HTML, {
    gm: function (options) {
      calls++;
      setTimeout(function () {
        options.onload({
          status: 200,
          responseText: JSON.stringify({ content: JSON.stringify({ answer: ['A'], confidence: 0.9 }) }),
        });
      }, 0);
    },
  });
  enableLlm(exports);

  exports.QuizRunner.start();
  await sleep(200);
  assert.equal(calls, 1);

  // 再次触发检测（模拟 DOM 抖动）：题目未变，不应再请求
  exports.QuizRunner.resolve('noop');
  exports.QuizRunner.start();
  await sleep(200);

  assert.equal(calls, 1, '同一题不得重复请求');
  exports.QuizRunner.stop();
});

test('编排：模型返回非法选项时转人工，且不自动勾选', async () => {
  const { exports, document } = env(SINGLE_HTML, {
    gm: mockGM({ answer: ['Z'], confidence: 0.9 }),
  });
  enableLlm(exports);

  exports.QuizRunner.start();
  await sleep(200);
  const snap = exports.QuizRunner.snapshot();

  assert.equal(snap.phase, 'manual', '越界答案必须转人工');
  assert.ok(String(snap.error).length > 0);
  assert.equal(document.querySelector('input[value="A"]').checked, false);
  assert.equal(document.querySelector('input[value="B"]').checked, false);

  exports.QuizRunner.stop();
});

test('编排：resolve 会触发 onResolved 回调并停止监听', () => {
  const { exports } = env(SINGLE_HTML);
  exports.Config.set('llmEnabled', false);

  let resolvedReason = '';
  exports.QuizRunner.setHooks({
    onResolved: function (reason) {
      resolvedReason = reason;
    },
  });

  exports.QuizRunner.start();
  exports.QuizRunner.resolve('quiz-gone');

  assert.equal(resolvedReason, 'quiz-gone');
  assert.equal(exports.QuizRunner.isRunning(), false);
});

test('编排：无法识别的题目进入 manual 而不是猜测', async () => {
  const { exports } = env('<div class="ans-videoquiz"><div>没有选项的容器</div></div>');
  enableLlm(exports);

  exports.QuizRunner.start();
  await sleep(80);
  const snap = exports.QuizRunner.snapshot();

  assert.equal(snap.phase, 'manual');
  assert.ok(String(snap.error).indexOf('未找到可读选项') !== -1, '实际：' + snap.error);

  exports.QuizRunner.stop();
});

test('在播放器子文档读取弹题，并忽略同一子文档中的隐藏旧弹题', async () => {
  const e = env('<iframe></iframe>');
  const doc=e.document.querySelector('iframe').contentDocument;
  doc.body.innerHTML='<div class="ans-videoquiz" style="display:none"></div>'+SINGLE_HTML;
  for(const root of doc.querySelectorAll('.ans-videoquiz'))root.getBoundingClientRect=()=>({width:300,height:160});
  e.exports.Config.set('llmEnabled',false);
  try {
    assert(e.exports.QuizRunner.start(doc));
    await sleep(30);
    assert.equal(e.exports.QuizRunner.snapshot().phase,'manual');
    assert.match(e.exports.QuizRunner.snapshot().error,/AI 未开启/);
    assert.equal(e.exports.QuizRunner.snapshot().question?.options.length,3);
  } finally {e.exports.QuizRunner.stop();e.window.close()}
});

test('弹题容器先出现、选项晚到时等待并只识别一次', async () => {
  const e=env('<div class="ans-videoquiz"></div>');
  let calls=0;
  e.window.__cxHost={captureQuestion:async()=>({ok:true,dataUrl:'fixture'})};
  e.context.QuizVision={readConfig:()=>({enabled:true}),ask:async()=>{calls++;return {ok:true,answers:['A']}}};
  e.exports.Config.set('quizGateEnabled',true);
  try {
    assert(e.exports.QuizRunner.start());
    assert.equal(e.exports.QuizRunner.snapshot().phase,'detecting');
    const tpl=e.document.createElement('template');tpl.innerHTML=SINGLE_HTML;
    e.document.querySelector('.ans-videoquiz').innerHTML=tpl.content.firstElementChild.innerHTML;
    for(let i=0;i<30&&!calls;i++)await sleep(25);
    assert.equal(calls,1);
    assert.equal(e.exports.QuizRunner.snapshot().phase,'suggested');
  } finally {e.exports.QuizRunner.stop();e.window.close()}
});

for (const autoSubmit of [false,true]) test('桌面视频弹题按提交开关执行，且只提交已验证的选项 '+autoSubmit, async () => {
  const e=env(SINGLE_HTML);
  let submitted=0;
  e.window.__cxHost={captureQuestion:async()=>({ok:true,dataUrl:'fixture'})};
  e.context.QuizVision={readConfig:()=>({enabled:true}),ask:async()=>({ok:true,answers:['A']})};
  e.exports.Config.set('quizGateEnabled',true);
  e.exports.Config.set('quizAutoSubmit',autoSubmit);
  e.document.querySelector('#videoquiz-submit').addEventListener('click',()=>submitted++);
  try {
    assert(e.exports.QuizRunner.start());
    for(let i=0;i<20&&!e.exports.QuizRunner.snapshot().applied;i++) await sleep(20);
    assert.equal(e.document.querySelector('input[value=A]').checked,true);
    assert.equal(submitted,autoSubmit?1:0);
    assert.equal(e.exports.QuizRunner.snapshot().submitted,autoSubmit);
  } finally {e.exports.QuizRunner.stop();e.window.close()}
});

test('无原生 radio 的 A、对 / B、错视觉判断题可识别并校验实际勾选',async()=>{
 const e=env('<div class="ans-videoquiz"><div class="tkItem_title">这是一个足够长的模拟判断题。</div><ul><li role="radio" aria-checked="false">A、对</li><li role="radio" aria-checked="false">B、错</li></ul><a id="videoquiz-submit">提交</a></div>');
 let requests=0,submitted=0;
 for(const item of e.document.querySelectorAll('li'))item.addEventListener('click',()=>{for(const peer of item.parentElement.children)peer.setAttribute('aria-checked',String(peer===item));});
 e.document.querySelector('#videoquiz-submit').addEventListener('click',()=>submitted++);
 e.window.__cxHost={captureQuestion:async()=>({ok:true,dataUrl:'fixture'})};
 e.context.QuizVision={readConfig:()=>({enabled:true}),ask:async(_image,_id,letters)=>{requests++;assert.deepEqual(Array.from(letters),['A','B']);return {ok:true,answers:['A']}}};
 e.exports.Config.set('quizGateEnabled',true);
 e.exports.Config.set('quizAutoSubmit',true);
 try{assert(e.exports.QuizRunner.start());for(let i=0;i<20&&!submitted;i++)await sleep(20);assert.equal(requests,1);assert.equal(submitted,1);assert.equal(e.document.querySelector('li').getAttribute('aria-checked'),'true');}finally{e.exports.QuizRunner.stop();e.window.close()}
});

test('同题干重新挂载时，旧识别结果不会勾选或提交新节点', async () => {
  const e = env(SINGLE_HTML);
  const {QuizRunner, Config} = e.exports;
  let respond, submitted = 0, requests = 0;
  e.window.__cxHost = {captureQuestion:async()=>({ok:true,dataUrl:'fixture'})};
  e.context.QuizVision = {readConfig:()=>({enabled:true}),ask:()=> {
    requests++;
    return new Promise(resolve => { respond = resolve; });
  }};
  Config.set('quizGateEnabled',true);
  Config.set('quizAutoSubmit',true);
  try {
    assert(QuizRunner.start());
    for(let i=0;i<20&&!respond;i++)await sleep(10);
    assert(respond);
    const old = e.document.querySelector('.ans-videoquiz');
    old.outerHTML = SINGLE_HTML;
    const current = e.document.querySelector('.ans-videoquiz');
    current.querySelector('#videoquiz-submit').addEventListener('click',()=>submitted++);
    respond({ok:true,answers:['A']});
    await sleep(20);
    assert.equal(current.querySelector('input').checked,false);
    assert.equal(submitted,0);
    assert.equal(QuizRunner.snapshot().phase,'detecting');
    for(let i=0;i<60&&requests<2;i++)await sleep(10);
    assert.equal(requests,2);
    respond({ok:true,answers:['B']});
    await sleep(20);
    assert.equal(current.querySelector('input[value=B]').checked,true);
    assert.equal(submitted,1);
  } finally {QuizRunner.stop();e.window.close();}
});

function feedbackFixture(type) {
  const inputs = type === 'multiple' ? 'checkbox' : 'radio';
  const labels = type === 'judge' ? ['对','错'] : ['甲','乙','丙','丁'];
  const html = '<div class="ans-videoquiz"><div class="tkItem_title">这是测试平台判错反馈的题目。</div><ul>'+
    labels.map((label,index)=>{
      const letter='ABCD'[index];
      return '<li><label><input name="answer" type="'+inputs+'" value="'+letter+'">'+letter+'、'+label+'</label></li>';
    }).join('')+'</ul><div class="tkTopic_oper">'+
    '<button id="videoquiz-submit">提交</button><span id="videoquiz-submitting" style="display:none">正在提交</span>'+
    '<span id="spanNotBackPoint" style="display:none">回答错误</span><span id="spanHas" style="display:none">回答正确</span>'+
    '<button id="videoquiz-continue" style="display:none">继续学习</button><button id="knowledgeBack" style="display:none">回看</button>'+
    '</div></div>';
  const base=env(html);
  const {QuizRunner,Config}=base.exports;
  let answers=[],requests=[],continued=0,replayed=0,closed=0;
  const show=(node,visible)=>{node.style.display=visible?'':'none';};
  const root=()=>base.document.querySelector('.ans-videoquiz');
  const attach=(judge)=>{
    const target=root(), get=id=>target.querySelector('#'+id);
    get('videoquiz-continue').addEventListener('click',()=>{continued++;target.remove();});
    get('knowledgeBack').addEventListener('click',()=>{replayed++;target.remove();});
    get('videoquiz-submit').addEventListener('click',()=>{
      const answer=[...target.querySelectorAll('input:checked')].map(option=>option.value).join('');
      answers.push(answer);
      show(get('videoquiz-submit'),false);
      show(get('videoquiz-submitting'),true);
      setTimeout(()=>{
        if (!target.isConnected) return;
        show(get('videoquiz-submitting'),false);
        const result=judge(answer,answers.length);
        show(get('spanNotBackPoint'),result!=='correct');
        show(get('spanHas'),result==='correct');
        show(get('knowledgeBack'),result==='replay');
        show(get('videoquiz-continue'),['correct','continue-only'].includes(result));
        show(get('videoquiz-submit'),result==='wrong');
      },25);
    });
  };
  base.window.__cxHost={captureQuestion:async()=>({ok:true,dataUrl:'fixture'})};
  Config.set('quizGateEnabled',true);
  Config.set('quizAutoSubmit',true);
  QuizRunner.setHooks({onResolved:()=>closed++});
  return {
    ...base,QuizRunner,Config,root,answers,requests,attach,
    replace(){base.document.body.innerHTML=html;},
    setModel(choose){base.context.QuizVision={readConfig:()=>({enabled:true}),ask:async(_image,_id,_allowed,rejected)=>{
      requests.push(rejected.map(group=>Array.from(group).join('')).join('|'));
      return {ok:true,answers:choose(requests.length)};
    }};},
    continued:()=>continued,replayed:()=>replayed,closed:()=>closed,
    cleanup(){QuizRunner.stop();base.window.close();}
  };
}

async function until(predicate, timeout=3500) {
  const deadline=Date.now()+timeout;
  while(!predicate()&&Date.now()<deadline) await sleep(25);
  assert(predicate(),'等待平台反馈流程超时');
}

test('判断题答错后尝试另一个选项，判对后通过平台继续按钮恢复播放',async()=>{
  const f=feedbackFixture('judge');
  f.setModel(()=>['A']);
  f.attach(answer=>answer==='B'?'correct':'wrong');
  try {
    assert(f.QuizRunner.start());
    await until(()=>f.closed()===1);
    assert.deepEqual(f.answers,['A','B']);
    assert.equal(f.requests.length,1);
    assert.equal(f.continued(),1);
  } finally {f.cleanup();}
});

test('多选题重答时把上一组判错选项告知模型并取消旧勾选',async()=>{
  const f=feedbackFixture('multiple');
  f.setModel(n=>n===1?['A','B']:['B','C']);
  f.attach(answer=>answer==='BC'?'correct':'wrong');
  try {
    assert(f.QuizRunner.start());
    await until(()=>f.closed()===1);
    assert.deepEqual(f.requests,['','AB']);
    assert.deepEqual(f.answers,['AB','BC']);
  } finally {f.cleanup();}
});

test('多选模型重复返回被平台判错的组合时停止自动提交',async()=>{
  const f=feedbackFixture('multiple');
  f.setModel(()=>['A','B']);
  f.attach(()=> 'wrong');
  try {
    assert(f.QuizRunner.start());
    await until(()=>f.QuizRunner.snapshot().manualReview);
    assert.deepEqual(f.answers,['AB']);
    assert.match(f.QuizRunner.snapshot().error,/仍给出了平台判错/);
  } finally {f.cleanup();}
});

test('答错后平台只允许回看时点击原有回看入口，回到同一道题延续重答',async()=>{
  const f=feedbackFixture('judge');
  f.setModel(()=>['A']);
  f.attach(()=> 'replay');
  try {
    assert(f.QuizRunner.start(f.document,()=>true,'chapter-1'));
    await until(()=>f.closed()===1);
    assert.equal(f.replayed(),1);
    assert.deepEqual(f.answers,['A']);
    f.replace();
    f.attach(answer=>answer==='B'?'correct':'wrong');
    assert(f.QuizRunner.start(f.document,()=>true,'chapter-1'));
    await until(()=>f.closed()===2);
    assert.deepEqual(f.answers,['A','B']);
    assert.equal(f.requests.length,1);
  } finally {f.cleanup();}
});

test('答错且只显示继续时停留在当前题，不自动跳过',async()=>{
  const f=feedbackFixture('judge');
  f.setModel(()=>['A']);
  f.attach(()=> 'continue-only');
  try {
    assert(f.QuizRunner.start());
    await until(()=>f.QuizRunner.snapshot().manualReview);
    assert.deepEqual(f.answers,['A']);
    assert.equal(f.continued(),0);
    assert(f.root());
  } finally {f.cleanup();}
});

test('多次被平台拒绝时自动重答最多两轮',async()=>{
  const f=feedbackFixture('single');
  f.setModel(n=>['ABCD'[n-1]]);
  f.attach(()=> 'wrong');
  try {
    assert(f.QuizRunner.start());
    await until(()=>f.QuizRunner.snapshot().manualReview);
    assert.deepEqual(f.requests,['','A','A|B']);
    assert.deepEqual(f.answers,['A','B','C']);
  } finally {f.cleanup();}
});
