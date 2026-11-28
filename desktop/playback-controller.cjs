const {readFrame, withDeadline} = require('./playback-deadline.cjs');
const {isPlatformUrl} = require('./browser-policy.cjs');

function inspectPlayback() {
  const runner = window.__cxNaturalWatchApp?.runner;
  runner?.reconcilePlayback?.();
  const snapshot = runner?.snapshot?.() || null;
  const videos = [...document.querySelectorAll('video')].filter(video =>
    video.isConnected && video.getBoundingClientRect().width > 0);
  const video = videos.find(video => !video.paused && !video.ended) || videos[0];
  return {runner: snapshot, video: video ? {
    paused: video.paused, ended: video.ended,
    currentTime: Number(video.currentTime) || 0,
    duration: Number.isFinite(video.duration) ? video.duration : 0
  } : null};
}

function modeFor(runner, video, course) {
  if (course.verification) return 'waiting';
  const state = runner?.state || 'idle';
  if (state === 'quizWait') return ['manual','suggested'].includes(runner.quiz?.phase) ? 'waiting' : 'working';
  if (course.phase === 'manual' || ['blocked','needsReview'].includes(state)) return 'review';
  if (course.pendingStart || ['locating','settling','advancing'].includes(state)) return 'preparing';
  if (state === 'awaitingConfirm') return 'waiting';
  if (video && !video.paused && !video.ended) return 'playing';
  if (state === 'paused' || (state === 'playing' && video?.paused && !video.ended)) return 'paused';
  return state === 'playing' ? 'playing' : 'idle';
}

function createPlaybackController({browser, portal, resources}) {
  let busy = false;
  const score = runner => runner.running ? 3 : runner.state === 'paused' ? 2
    : ['needsReview','blocked','awaitingConfirm'].includes(runner.state) ? 1 : 0;

  function frames() {
    const root = (browser.studyView || browser.view)?.webContents?.mainFrame;
    const queue = root ? [root] : [];
    const result = [];
    while (queue.length && result.length < 100) {
      const frame = queue.shift();
      try {
        if (isPlatformUrl(frame.url)) result.push(frame);
        queue.push(...frame.frames);
      } catch { /* Frame was detached during navigation. */ }
    }
    return result;
  }

  async function observe() {
    const code = '(' + inspectPlayback.toString() + ')()';
    const readings = (await Promise.all(frames().map(async frame => {
      const reading = await readFrame(frame, code);
      return reading && {frame, ...reading};
    }))).filter(Boolean);
    const candidates = readings.filter(item => item.runner)
      .sort((left, right) => score(right.runner) - score(left.runner));
    const owner = candidates[0];
    const videos = readings.map(item => item.video).filter(Boolean);
    const video = owner?.runner.video || owner?.video ||
      videos.find(item => !item.paused && !item.ended) || videos[0] || null;
    return {candidates, runner:owner?.runner || null, video, course:portal.status()};
  }

  async function status() {
    const {runner, video, course} = await observe();
    const popup = runner?.state === 'quizWait' ? runner.quiz : null;
    let resource = resources && runner?.state !== 'quizWait' && !course.verification
      ? await withDeadline(resources.status(),3500,null).catch(()=>null)
      : null;
    if (resource?.active && ['stopped','completed','blocked','needsReview'].includes(runner?.state)) {
      await withDeadline(resources.stop(),3500,null).catch(()=>null);
      resource = null;
    }
    const reason = course.verification ? (course.verification.kind === 'face' ? '等待人脸验证' : '等待登录')
      : course.phase === 'manual' ? course.error
      : popup?.error || (popup?.phase === 'suggested' ? '视频弹题等待在网页确认' : '') ||
        runner?.awaitingReason || runner?.lastError || runner?.completion?.reasons?.join('；') ||
        runner?.blockedReason || runner?.noteReason || '';
    return {ok:true, runner, video:resource?.active ? resource.media : video, busy,
      mode:resource?.active ? (resource.paused ? 'paused' : 'playing') : modeFor(runner, video, course),
      reason:resource?.active ? resource.reason : reason};
  }

  async function halt(action) {
    portal.cancelStart();
    const actions = frames().map(frame => readFrame(frame, `(() => {
      const runner = window.__cxNaturalWatchApp?.runner;
      if (runner) {
        if (${action === 'stop'} || runner.pause?.() === false) runner.stop?.();
      }
      for (const video of document.querySelectorAll('video')) video.pause();
      return true;
    })()`,true));
    if (resources) actions.push(withDeadline(resources[action](),3500,null).catch(()=>null));
    await Promise.all(actions);
  }

  async function exclusive(operation) {
    if (busy) return {ok:false,error:'操作正在执行'};
    busy = true;
    try { return await operation(); }
    finally { busy = false; }
  }

  async function command(action) {
    if (!['start','resume','pause','stop'].includes(action)) return {ok:false,error:'无效操作'};
    return exclusive(async () => {
      if (action === 'pause' || action === 'stop') {
        await halt(action);
        return {ok:true};
      }
      const {candidates, runner, video, course} = await observe();
      if (course.verification) return portal.start();
      if (runner?.state === 'quizWait' && runner.quiz?.manualReview) {
        return {ok:false,error:runner.quiz.error || '视频弹题需要检查，请打开网页'};
      }
      if (runner?.state === 'quizWait' && runner.quiz?.phase === 'suggested') {
        return {ok:false,error:'视频弹题已识别，请打开网页确认并提交'};
      }
      const paused = modeFor(runner, video, course) === 'paused';
      for (const {frame} of candidates) {
        const result = await readFrame(frame, `(() => {
          const r = window.__cxNaturalWatchApp?.runner;
          if (!r) return null;
          const s = r.snapshot();
          if (s.running && s.state === 'playing') {
            if (!${paused}) return {ok:true,alreadyRunning:true};
            if (r.pause() === false) return {ok:false};
            return {ok:r.resume() !== false};
          }
          const method = ['paused','blocked','awaitingConfirm','needsReview','quizWait'].includes(s.state)
            ? 'resume' : 'start';
          return {ok:r[method]() !== false};
        })()`,true);
        if (result) return result.ok ? result : {ok:false,error:'当前任务状态不允许启动，先查看异常提示'};
      }
      return portal.start();
    });
  }

  function switchPage(open) {
    return exclusive(async () => {
      await halt('stop');
      return open();
    });
  }

  return {status, command, switchPage};
}
module.exports={createPlaybackController};
