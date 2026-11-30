const test=require('node:test');
const assert=require('node:assert/strict');
const {JSDOM}=require('../userscript/node_modules/jsdom');
const {createCourseCheck}=require('../desktop/course-check.cjs');
const {courseCheckEntry,readCourseCheckClock}=require('../desktop/course-check-entry.cjs');

function fixture(t,{restricted='',ask}={}) {
  const url='https://unit.chaoxing.com/course/check';
  const {window}=new JSDOM('<form data-practice>'+restricted+'<article></article>'+
    '<button type="button" data-course-check-next>下一题</button><button type="submit">提交</button></form>',
  {url,runScripts:'outside-only'});
  t.after(()=>window.close());
  window.HTMLElement.prototype.getClientRects=()=>[{}];
  const document=window.document;
  const next=document.querySelector('[data-course-check-next]');
  let index=1, submissions=0;
  document.querySelector('form').addEventListener('submit',event=>{event.preventDefault();submissions++});
  function render() {
    const type=index===1?'radio':'checkbox';
    document.querySelector('article').innerHTML='<fieldset data-question-id="'+index+'">'+
      '<legend>合成题 '+index+'</legend>'+
      ['A','B','C'].map(letter=>'<label><input type="'+type+'" name="answer" data-option="'+letter+'">'+letter+'</label>').join('')+'</fieldset>';
    next.hidden=index===2;
  }
  next.addEventListener('click',()=>{index++;render()});
  render();
  const frame={url,frames:[],executeJavaScript:async code=>window.eval(code)};
  const browser={view:{webContents:{mainFrame:frame}}};
  let calls=0;
  const controller=createCourseCheck({
    browser,sleep:async()=>{},captureQuestion:async()=> ({ok:true,dataUrl:'test-image'}),
    askVision:async request=>{
      calls++;
      return ask ? ask(request) : {ok:true,questionId:request.questionId,type:index===1?'single':'multiple',
        answers:index===1?['B']:['A','C']};
    },
  });
  return {controller,document,calls:()=>calls,submissions:()=>submissions,index:()=>index};
}

test('fills single and multiple choices, advances using Next, and leaves submission to the user',async t=>{
  const f=fixture(t);
  assert.deepEqual(await f.controller.run(),{ok:true,filled:2,skipped:0});
  assert.equal(f.calls(),2);
  assert.equal(f.submissions(),0);
  assert.deepEqual([...f.document.querySelectorAll(':checked')].map(node=>node.dataset.option),['A','C']);
});

test('preserves an existing answer',async t=>{
  const f=fixture(t);
  f.document.querySelector('[data-option=A]').checked=true;
  assert.deepEqual(await f.controller.run(),{ok:true,filled:1,skipped:1});
  assert.equal(f.calls(),1);
});

test('independent-work and security prompts block before the first model call',async t=>{
  for (const restricted of ['<p data-course-check-rules>必须独立作答</p>','<div data-security-challenge>验证</div>','<span data-watermark>个人信息</span>']) {
    const f=fixture(t,{restricted});
    assert.equal((await f.controller.run()).ok,false);
    assert.equal(f.calls(),0);
  }
});

test('cancellation while awaiting the model leaves the question untouched',async t=>{
  let signal, finish;
  const requested=new Promise(resolve=>{signal=resolve});
  const f=fixture(t,{ask:request=>new Promise(resolve=>{
    finish=()=>resolve({ok:true,questionId:request.questionId,type:'single',answers:['B']});
    signal();
  })});
  const result=f.controller.run();
  await requested;
  f.controller.stop();
  finish();
  assert.equal((await result).filled,0);
  assert.equal(f.document.querySelector(':checked'),null);
  assert.equal(f.index(),1);
});

test('opens an explicit practice entry, foregrounds the slider, and resumes only after manual verification',async t=>{
  const url='https://unit.chaoxing.com/mycourse/stu';
  const {window}=new JSDOM('<button type="button" data-course-check-enter>作答</button>',{url,runScripts:'outside-only'});
  t.after(()=>window.close());
  window.HTMLElement.prototype.getClientRects=()=>[{}];
  const {document}=window;
  const phases=[];
  let sliderClicks=0,foreground=0,models=0;
  document.querySelector('button').onclick=()=>{
    document.body.innerHTML='<div role="dialog"><h3>请完成安全验证</h3><button>向右拖动滑块</button></div>';
    document.querySelector('button').onclick=()=>sliderClicks++;
  };
  const frame={url,frames:[],executeJavaScript:async code=>window.eval(code)};
  const controller=createCourseCheck({
    browser:{view:{webContents:{mainFrame:frame}}},onStage:stage=>phases.push(stage),showPage:()=>foreground++,
    sleep:async()=>{
      if(phases.at(-1)!=='verification')return;
      assert.equal(models,0);
      assert.equal(sliderClicks,0);
      // Only the fixture simulates the result after the user finishes verification.
      document.body.innerHTML='<form data-practice><fieldset data-question-id="1"><legend>练习</legend>'+
        '<label><input type="radio" name="q" data-option="A">甲</label><label><input type="radio" name="q" data-option="B">乙</label></fieldset></form>';
    },
    captureQuestion:async()=> ({ok:true,dataUrl:'image'}),askVision:async ({questionId})=>{
      models++;return {ok:true,questionId,type:'single',answers:['B']};
    },
  });
  assert.deepEqual(await controller.run(),{ok:true,filled:1,skipped:0});
  assert.deepEqual(phases,['opening','verification','filling']);
  assert.equal(foreground,1);
  assert.equal(sliderClicks,0);
});

test('requires the original page for timed entry and reads the actual exam countdown',t=>{
  const {window}=new JSDOM('<button>进入考试</button><p>进入考试后开始计时</p>',{
    url:'https://unit.chaoxing.com/exam/notice',runScripts:'outside-only',
  });
  t.after(()=>window.close());
  window.HTMLElement.prototype.getClientRects=()=>[{}];
  const {document}=window;
  document.querySelector('button').onclick=()=>assert.fail('timed enter must be manual');
  assert.equal(window.eval('('+courseCheckEntry.toString()+')("stale")').kind,'confirmation');
  document.body.innerHTML='<button>整卷预览</button><span>57′24″</span>';
  assert.equal(window.eval('('+readCourseCheckClock.toString()+')()'),3444);
  document.body.innerHTML='<span>57′24″</span>';
  assert.equal(window.eval('('+readCourseCheckClock.toString()+')()'),null);
});
