const test = require('node:test');
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const {createCoursePortal} = require('../desktop/course-portal.cjs');
const {createPlaybackController} = require('../desktop/playback-controller.cjs');

function fixture() {
  const url = 'https://unit.chaoxing.com/mycourse/studentstudy?courseId=42';
  let mounted = false, starts = false, face = false;
  const frame = {url, frames:[], async executeJavaScript(code) {
    if (code.includes('function readCourseLinks')) return [{url,name:'测试课程'}];
    if (code.includes('function readChallenge')) return face ? {kind:'face',image:'fixture'} : null;
    if (code.includes('mounted:')) return {mounted,state:'idle'};
    if (code.includes('runner.start()')) return starts;
    return null;
  }};
  const browser = {view:{webContents:{isDestroyed:()=>false,mainFrame:frame}},goto:async()=>({ok:true})};
  const portal = createCoursePortal({browser,interval:10000,preparationTimeoutMs:40});
  return {browser,portal,mount(value){mounted=true;starts=value},face(value){face=value}};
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
