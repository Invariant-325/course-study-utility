const test = require('node:test');
const assert = require('node:assert/strict');
const {createCourseBatch} = require('../desktop/course-batch.cjs');

test('batch continues after verification and completion, and reports deferred courses', async () => {
  const opened = [], notifications = [];
  let current, state = {portal:{phase:'opening'},playback:{}};
  const batch = createCourseBatch({
    open: async id => {current=id; opened.push(id); return {ok:true}},
    start: async () => ({ok:true}), stop: async () => ({ok:true}),
    status: async () => state, notify: value => notifications.push(value), log: () => {},
  });
  assert(batch.startAll(['face', 'video']).ok);
  await batch.tick(); assert.equal(current,'face');
  state = {portal:{phase:'verification'},playback:{}};
  await batch.tick(); assert.equal(current,'video');
  state = {portal:{phase:'ready'},playback:{runner:{state:'completed'}}};
  await batch.tick(); assert.deepEqual(opened,['face','video']);
  assert.deepEqual(notifications.at(-1),{finished:true,deferred:1});
  assert.equal(batch.snapshot().active,false);
});

test('batch cancellation while opening prevents automatic start and later courses', async () => {
  let resolveOpen, starts = 0;
  const batch = createCourseBatch({open:()=>new Promise(resolve=>{resolveOpen=resolve}),start:async()=>{starts++},status:async()=>({}),stop:async()=>{},notify:()=>{},log:()=>{}});
  assert(batch.startAll(['a','b']).ok);
  const ticking = batch.tick();
  batch.cancel(); resolveOpen({ok:true});
  await ticking; await batch.tick();
  assert.equal(starts,0);
  assert.equal(batch.snapshot().active,false);
});

test('batch waits through recovery and moves on only after retries run out', async () => {
  const opened = [];
  let recovering = true;
  const batch = createCourseBatch({
    open:async id=>{opened.push(id);return {ok:true};}, start:async()=>({ok:true}),
    stop:async()=>({ok:true}), notify:()=>{}, log:()=>{},
    status:async()=>({portal:{phase:'ready'},playback:{runner:{state:'quizWait'},retryActive:recovering,retry:{exhausted:!recovering}}}),
  });
  batch.startAll(['first','second']);
  await batch.tick();
  await batch.tick();
  assert.deepEqual(opened,['first']);
  recovering = false;
  await batch.tick();
  assert.deepEqual(opened,['first','second']);
});
