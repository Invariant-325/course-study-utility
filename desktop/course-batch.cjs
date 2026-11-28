function createCourseBatch({open, start, stop, status, notify, log, now = Date.now}) {
  const openingLimit = 45000;
  let session = null;
  let working = false;

  function cancel() {
    session = null;
    notify();
  }

  function startAll(courses) {
    if (working || session) return {ok:false,error:'连续学习正在运行'};
    if (!courses.length) return {ok:false,error:'请先读取课程列表'};
    session = {queue:[...courses], total:courses.length, current:null, startedAt:0, preparingAt:null, seenRunner:false, deferred:0};
    notify();
    return {ok:true};
  }

  async function tick() {
    const run = session;
    if (!run || working) return;
    working = true;
    try {
      if (run.current) {
        const observed = await status();
        if (session !== run) return;
        const runnerState = observed.playback?.runner?.state;
        const phase = observed.portal?.phase;
        const preparing = ['locating','settling','advancing'].includes(runnerState);
        run.preparingAt = preparing ? (run.preparingAt ?? now()) : null;
        run.seenRunner ||= ['playing','locating','settling','advancing','quizWait','awaitingConfirm'].includes(runnerState);
        if (runnerState === 'paused' || (run.seenRunner && runnerState === 'stopped') || phase === 'login') {
          if (phase === 'login') notify({loginRequired:true});
          cancel();
          return;
        }
        const completed = runnerState === 'completed' || phase === 'complete';
        if (!completed && observed.playback?.retryActive) return;
        const deferred = phase === 'verification' || phase === 'manual' || ['blocked','needsReview','awaitingConfirm'].includes(runnerState) ||
          observed.playback?.retry?.exhausted ||
          (!run.seenRunner && now() - run.startedAt >= openingLimit) ||
          (run.preparingAt !== null && now() - run.preparingAt >= 90000);
        if (!completed && !deferred) return;
        const stopped = await stop();
        if (session !== run || stopped?.ok === false) return;
        if (deferred || observed.playback?.runner?.pendingCount > 0 || observed.playback?.runner?.completion?.pendingOthers > 0) {
          run.deferred++;
          log('course-deferred');
        }
        run.current = null;
      }

      if (!run.queue.length) {
        notify({finished:true,deferred:run.deferred});
        session = null;
        return;
      }
      run.current = run.queue.shift();
      run.startedAt = now();
      run.seenRunner = false;
      run.preparingAt = null;
      const opened = await open(run.current);
      if (session !== run) return;
      if (!opened?.ok) { run.deferred++; run.current = null; log('course-open-failed'); return; }
      notify();
      const started = await start();
      if (session === run && started?.ok === false) {
        run.deferred++;
        run.current = null;
        log('course-start-failed');
      }
    } catch {
      if (session === run) { run.deferred++; run.current = null; log('course-control-error'); }
    } finally {
      working = false;
    }
  }

  return {startAll, tick, cancel, snapshot:()=>session ? {active:true,current:session.current,remaining:session.queue.length,total:session.total} : {active:false}};
}
module.exports={createCourseBatch};
