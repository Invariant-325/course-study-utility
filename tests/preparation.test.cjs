const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const {createCoursePortal} = require('../desktop/course-portal.cjs');
const {createPlaybackController} = require('../desktop/playback-controller.cjs');

function fixture() {
  const url = 'https://unit.chaoxing.com/mycourse/studentstudy?courseId=42';
  let mounted = false, starts = false, face = false;
  let currentUrl = url, loading = false;
  const frame = {url, frames:[], async executeJavaScript(code) {
    if (code.includes('function readCourseLinks')) return [{url,name:'测试课程'}];
    if (code.includes('function readChallenge')) return face ? {kind:'face',image:'fixture'} : null;
    if (code.includes('mounted:')) return {mounted,state:'idle'};
    if (code.includes('runner.start()')) return starts;
    return null;
  }};
  const browser = {view:{webContents:{isDestroyed:()=>false,mainFrame:frame}},goto:async()=>({ok:true}),
    info:()=>({url:currentUrl,loading})};
  const portal = createCoursePortal({browser,interval:10000,preparationTimeoutMs:40});
  return {browser,portal,mount(value){mounted=true;starts=value},face(value){face=value},
    at(url, isLoading=false){currentUrl=url;loading=isLoading}};
}

test('preparation timeout clears pending and exposes error; a later retry starts', async () => {
  const f=fixture();
  try {
    const list=await f.portal.list(); await f.portal.open(list.courses[0].id);
    assert.equal((await f.portal.start()).pending,true);
    await sleep(55);
    assert.equal(f.portal.status().pendingStart,false);
    const playback=createPlaybackController({browser:f.browser,portal:f.portal});
    assert.equal((await playback.status()).mode,'review');
    assert.match((await playback.status()).reason,/准备课程超时/);
    f.mount(true); await f.portal.start(); await sleep(5);
    assert.equal(f.portal.status().pendingStart,false);
    assert.equal(f.portal.status().phase,'running');
  } finally {f.portal.close()}
});

test('runner returning false is not accepted as successful start', async () => {
  const f=fixture();
  try {
    const {courses}=await f.portal.list(); await f.portal.open(courses[0].id);
    f.mount(false); await f.portal.start(); await sleep(5);
    assert.equal(f.portal.status().pendingStart,false);
    assert.match(f.portal.status().error,/播放器未能启动/);
  } finally {f.portal.close()}
});

test('identity verification presents a waiting state rather than preparing', async () => {
  const f=fixture();
  try {
    const {courses}=await f.portal.list(); await f.portal.open(courses[0].id);
    f.face(true); await f.portal.start(); await sleep(55);
    const playback=createPlaybackController({browser:f.browser,portal:f.portal});
    assert.equal((await playback.status()).mode,'waiting');
    assert.match((await playback.status()).reason,/人脸/);
  } finally {f.portal.close()}
});

test('reopening the same course preserves the existing face prompt and pending start', async () => {
  const f=fixture();
  try {
    const {courses:[course]}=await f.portal.list();
    f.face(true);
    await f.portal.open(course.id);
    await f.portal.start();
    await f.portal.tick();
    const reused=f.portal.reuseCurrent(course.id);
    assert.equal(reused.reused,true);
    assert.equal(reused.state.verification.image,'fixture');
    assert.equal(f.portal.status().pendingStart,true);
    f.at('https://unit.chaoxing.com/mycourse/studentstudy?courseId=42&clazzid=2');
    assert.equal(f.portal.reuseCurrent(course.id),null);
    f.at('https://unit.chaoxing.com/mycourse/studentstudy?courseId=43');
    assert.equal(f.portal.reuseCurrent(course.id),null);
    f.at('https://unit.chaoxing.com/mycourse/studentstudy?courseId=42',true);
    assert.equal(f.portal.reuseCurrent(course.id),null);
  } finally {f.portal.close()}
});

test('switching pages invalidates the old runner before opening and excludes a concurrent start', async () => {
  let stopOld, signalStop;
  const stopped = new Promise(resolve => { stopOld = resolve; });
  const stopping = new Promise(resolve => { signalStop = resolve; });
  const events = [];
  const frame = {
    url:'https://unit.chaoxing.com/mycourse/studentstudy', frames:[],
    async executeJavaScript(code) {
      assert.match(code,/runner.stop/);
      signalStop();
      await stopped;
      events.push('stop-old');
      return true;
    }
  };
  const playback = createPlaybackController({
    browser:{view:{webContents:{mainFrame:frame}}},
    portal:{cancelStart(){events.push('cancel-pending');},start(){throw Error('concurrent start');}}
  });
  const switched = playback.switchPage(async()=>{events.push('open-new');return {ok:true};});
  await stopping;
  assert.equal((await playback.command('start')).ok,false);
  assert.deepEqual(events,['cancel-pending']);
  stopOld();
  assert.deepEqual(await switched,{ok:true});
  assert.deepEqual(events,['cancel-pending','stop-old','open-new']);
});

test('an active player takes precedence over a stopped frame with a stale title', async () => {
  const active={runner:{state:'playing',running:true,video:{paused:false,ended:false,currentTime:25}},video:null};
  const stale={runner:{state:'stopped',running:false,jobTitle:'旧章节'},video:{paused:true,ended:false,currentTime:99}};
  const read = (value, frames=[]) => ({url:'https://unit.chaoxing.com/mycourse/studentstudy',frames,
    executeJavaScript:async()=>value});
  const root = read(stale,[read(active)]);
  const controller=createPlaybackController({browser:{view:{webContents:{mainFrame:root}}},portal:{status:()=>({})}});
  const status=await controller.status();
  assert.equal(status.mode,'playing');
  assert.equal(status.video.currentTime,25);
});

test('new course auto-starts; a pause during navigation cancels the scheduled start', async () => {
  let starts=0, finishOpening, announceOpening;
  const controller=createPlaybackController({browser:{},portal:{
    status:()=>({selected:'course'}),
    start:async()=>{starts++;return {ok:true,pending:true};},
    cancelStart(){},
  }});
  try {
    const opened=await controller.switchPage(async()=>({ok:true}),{autoStart:true});
    assert.equal(opened.start.pending,true);
    assert.equal(starts,1);

    const opening=new Promise(resolve=>{announceOpening=resolve;});
    const switching=controller.switchPage(async()=>{
      announceOpening();
      await new Promise(resolve=>{finishOpening=resolve;});
      return {ok:true};
    },{autoStart:true});
    await opening;
    await controller.command('pause');
    finishOpening();
    assert.deepEqual(await switching,{ok:true});
    assert.equal(starts,1);
    await controller.switchPage(async()=>({ok:true}));
    assert.equal(starts,1,'chapter navigation does not request a new course start');
  } finally {controller.cancelRecovery()}
});

test('a video answer awaiting confirmation cannot be mistaken for a failed playback start', async () => {
  const frame = {
    url:'https://unit.chaoxing.com/mycourse/studentstudy', frames:[],
    executeJavaScript:async code => {
      assert.match(code,/function inspectPlayback/);
      return {runner:{state:'quizWait',running:true,quiz:{phase:'suggested',applied:true}}};
    }
  };
  const controller = createPlaybackController({
    browser:{view:{webContents:{mainFrame:frame}}},
    portal:{status:()=>({})}
  });
  const result = await controller.command('resume');
  assert.equal(result.ok,false);
  assert.match(result.error,/打开网页确认并提交/);
});

function recoveryFixture(t) {
  t.mock.timers.enable({apis:['Date','setInterval'],now:0});
  let runner = null, course = {selected:'course',phase:'chapters'};
  const attempts = [];
  const frame = {
    url:'https://unit.chaoxing.com/mycourse/studentstudy', frames:[],
    async executeJavaScript(code) {
      if (code.includes('function inspectPlayback')) return {runner};
      if (code.includes('const method')) {
        attempts.push(['resume', Date.now()]);
        runner = {...runner,state:'locating',retryable:false};
        return {ok:true};
      }
      if (code.includes('runner.stop')) {
        runner = {state:'stopped'};
        return true;
      }
      throw Error('Unexpected playback command');
    }
  };
  const controller = createPlaybackController({
    browser:{view:{webContents:{mainFrame:frame}}},
    portal:{
      status:()=>course,
      start:async()=>{
        attempts.push(['prepare', Date.now()]);
        course = {...course,phase:'chapters',pendingStart:true,error:''};
        return {ok:true,pending:true};
      },
      cancelStart(){course = {...course,pendingStart:false};},
    },
  });
  t.after(()=>controller.cancelRecovery());
  return {
    controller, attempts,
    updateRunner(value) {runner = value;},
    updateCourse(patch) {course = {...course,...patch};},
    async advance(ms) {
      t.mock.timers.tick(ms);
      await new Promise(resolve=>setImmediate(resolve));
    },
  };
}

test('persistent playback fault retries at 15-second intervals and stops after the fifth attempt', async t => {
  const f = recoveryFixture(t);
  const fault = {state:'blocked',retryable:true,chapterKey:'chapter-1',lastError:'播放器暂时未就绪'};
  await f.controller.command('start');
  f.updateCourse({phase:'ready',pendingStart:false});
  f.updateRunner(fault);
  await f.advance(1000);
  const first = await f.controller.status();
  assert.equal(first.reason,fault.lastError);
  assert.equal(first.retry.nextAt-Date.now(),15000);
  for (let count=1;count<=5;count++){
    await f.advance(14000);
    assert.equal(f.attempts.length,count);
    await f.advance(1000);
    assert.equal((await f.controller.status()).retry.attempts,count);
    f.updateRunner(fault);
  }
  await f.advance(1000);
  const final = await f.controller.status();
  assert.equal(final.retry.exhausted,true);
  assert.equal(final.retryActive,false);
  await f.advance(60000);
  assert.deepEqual(f.attempts.map(attempt=>attempt[1]),[0,16000,31000,46000,61000,76000]);
  assert.equal((await f.controller.command('resume')).ok,true);
  assert.equal(f.attempts.length,7,'manual retry is still available');
});

test('auto-retries course preparation and cancels stale timers after manual retry, pause and switching', async t => {
  const f = recoveryFixture(t);
  await f.controller.command('start');
  const failure = {phase:'manual',pendingStart:false,error:'准备课程超时'};
  f.updateCourse(failure);
  await f.advance(1000);
  assert.equal((await f.controller.status()).retry.reason,'准备课程超时');
  await f.advance(15000);
  assert.deepEqual(f.attempts,[['prepare',0],['prepare',16000]]);
  f.updateCourse(failure);
  await f.advance(1000);
  assert.equal((await f.controller.command('resume')).ok,true);
  await f.advance(15000);
  assert.equal(f.attempts.length,3,'manual command must invalidate the previous schedule');

  f.updateCourse(failure);
  await f.advance(1000);
  await f.controller.command('pause');
  await f.advance(30000);
  assert.equal(f.attempts.length,3,'pause must cancel automatic retries');

  f.updateRunner(null);
  await f.controller.command('start');
  f.updateCourse(failure);
  await f.advance(1000);
  await f.controller.switchPage(async()=>{f.updateCourse({selected:'second'});return {ok:true};});
  await f.advance(30000);
  assert.equal(f.attempts.length,4,'switching must cancel retries from the previous course');
});

test('real recovery clears the countdown and authentication and quiz confirmation do not restart playback', async t => {
  const f = recoveryFixture(t);
  await f.controller.command('start');
  f.updateCourse({phase:'ready',pendingStart:false});
  f.updateRunner({state:'blocked',retryable:true,chapterKey:'chapter-1'});
  await f.advance(1000);
  await f.advance(15000);
  f.updateRunner({state:'playing',running:true,video:{paused:false,ended:false,currentTime:5}});
  await f.advance(1000);
  assert.equal((await f.controller.status()).retry.attempts,1,'transient playing does not reset retries');
  f.updateRunner({state:'playing',running:true,video:{paused:false,ended:false,currentTime:6}});
  await f.advance(1000);
  assert.equal((await f.controller.status()).retry,null);
  f.updateRunner({state:'quizWait',quiz:{phase:'suggested',applied:true}});
  await f.advance(20000);
  assert.equal((await f.controller.status()).retryActive,false);
  f.updateRunner({state:'blocked',retryable:true,chapterKey:'chapter-1'});
  f.updateCourse({phase:'verification',verification:{kind:'face'}});
  await f.advance(20000);
  assert.equal((await f.controller.status()).retryActive,false);
  assert.equal(f.attempts.length,2);
});
