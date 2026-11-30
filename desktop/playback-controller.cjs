const {readFrame, withDeadline} = require('./playback-deadline.cjs');
const {isPlatformUrl} = require('./browser-policy.cjs');

const RETRY_DELAY = 15000;
const MAX_RETRIES = 5;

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

function failureReason(runner, course) {
  const popup = runner?.state === 'quizWait' ? runner.quiz : null;
  return course.verification ? (course.verification.kind === 'face' ? '等待人脸验证' : '等待登录')
    : course.phase === 'manual' ? course.error
    : popup?.error || (popup?.phase === 'suggested' ? '视频弹题等待在网页确认' : '') ||
      runner?.awaitingReason || runner?.lastError || runner?.completion?.reasons?.join('；') ||
      runner?.blockedReason || runner?.noteReason || '';
}

function recoveryAction(runner, course) {
  if (course.verification || course.pendingStart || ['login','verification','complete'].includes(course.phase)) return '';
  if (runner?.retryable === true) return 'resume';
  if (course.phase === 'manual' && course.error && (!runner || runner.state === 'idle')) return 'prepare';
  return '';
}

function createPlaybackController({browser, portal, resources, onRecovery = () => {}}) {
  let busy = false;
  let tracking = null, retry = null, monitor = null, checking = false, automatic = null;
  let intent = 0;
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
    let resource = resources && runner?.state !== 'quizWait' && !course.verification
      ? await withDeadline(resources.status(),3500,null).catch(()=>null)
      : null;
    if (resource?.active && ['stopped','completed','blocked','needsReview'].includes(runner?.state)) {
      await withDeadline(resources.stop(),3500,null).catch(()=>null);
      resource = null;
    }
    const recovering = tracking && tracking.selected === course.selected && !course.verification &&
      !['login','verification','complete'].includes(course.phase) &&
      !['paused','stopped','completed'].includes(runner?.state);
    const retryStatus = recovering && retry ? {...retry, limit:MAX_RETRIES} : null;
    return {ok:true, runner, video:resource?.active ? resource.media : video, busy,
      mode:resource?.active ? (resource.paused ? 'paused' : 'playing') : modeFor(runner, video, course),
      reason:resource?.active ? resource.reason : failureReason(runner, course),
      retry:retryStatus,
      retryActive:!!(recovering && (retryStatus ? !retryStatus.exhausted : recoveryAction(runner, course)))};
  }

  function clearRetry() {
    if (retry) onRecovery(false);
    retry = null;
  }

  function cancelRecovery() {
    intent++;
    clearInterval(monitor);
    monitor = null;
    tracking = null;
    clearRetry();
  }

  function trackRecovery(selected) {
    tracking = {selected};
    monitor = setInterval(() => { void checkRecovery().catch(() => {}); }, 1000);
    monitor.unref?.();
  }

  async function checkRecovery() {
    if (!tracking || busy || checking) return;
    const session = tracking;
    checking = true;
    try {
      const observed = await observe();
      if (tracking !== session || busy) return;
      const {runner, video, course} = observed;
      const mode = modeFor(runner, video, course);
      if (course.selected !== session.selected || course.phase === 'complete' ||
          (!course.pendingStart && ['paused','stopped','completed'].includes(runner?.state))) {
        cancelRecovery();
        return;
      }
      const action = recoveryAction(runner, course);
      if (!action) {
        // Preparation and an in-flight model request do not reset the budget.
        if (retry && mode === 'playing' && !video?.paused && !video?.ended) {
          const position = video?.currentTime;
          const resource = ['live','reading'].includes(runner?.jobType);
          if (retry.playingSince !== undefined && (resource || position > retry.playingSince)) clearRetry();
          else if (retry.playingSince === undefined) retry.playingSince = position ?? 0;
        } else if (!['preparing','working'].includes(mode) && course.phase !== 'opening' && mode !== 'paused') {
          clearRetry();
        }
        return;
      }
      const chapter = runner?.chapterKey || '';
      if (retry?.chapter && chapter && retry.chapter !== chapter) clearRetry();
      retry ??= {chapter, reason:'', attempts:0, nextAt:0, running:false, exhausted:false};
      retry.chapter ||= chapter;
      retry.reason = failureReason(runner, course);
      retry.running = false;
      delete retry.playingSince;
      if (retry.attempts >= MAX_RETRIES) {
        if (!retry.exhausted) onRecovery(false);
        retry.exhausted = true;
        return;
      }
      if (!retry.nextAt) {
        retry.nextAt = Date.now() + RETRY_DELAY;
        onRecovery(true);
      }
      if (Date.now() < retry.nextAt) return;
      retry.attempts++;
      retry.nextAt = Date.now() + RETRY_DELAY;
      retry.running = true;
      automatic = exclusive(() => begin(observed, action)).catch(() => null);
      try { await automatic; }
      finally { automatic = null; }
    } finally {
      checking = false;
    }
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

  async function begin({candidates, runner, video, course}, recovery = '') {
    if (recovery === 'prepare' || course.verification) return portal.start();
    if (runner?.state === 'quizWait' && runner.quiz?.manualReview) {
      return {ok:false,error:runner.quiz.error || '视频弹题需要检查，请打开网页'};
    }
    if (runner?.state === 'quizWait' && runner.quiz?.phase === 'suggested') {
      return {ok:false,error:'视频弹题已识别，请打开网页确认并提交'};
    }
    const paused = modeFor(runner, video, course) === 'paused';
    for (const {frame} of recovery ? candidates.slice(0,1) : candidates) {
      const result = await readFrame(frame, `(() => {
          const r = window.__cxNaturalWatchApp?.runner;
          if (!r) return null;
          const s = r.snapshot();
          if (${recovery === 'resume'} && (!s.retryable || s.chapterKey !== ${JSON.stringify(runner?.chapterKey)})) return null;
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
    return recovery ? {ok:false} : portal.start();
  }

  async function requestStart(fromCatalog) {
    const wasTracking = !!tracking;
    cancelRecovery();
    const stamp = intent;
    const observed = fromCatalog ? {course:portal.status()} : await observe();
    if (intent !== stamp) return {ok:false,error:'已取消'};
    const result = fromCatalog ? await portal.start() : await begin(observed);
    if (intent === stamp && (result?.ok || wasTracking) && observed.course.selected) {
      trackRecovery(observed.course.selected);
    }
    return result;
  }

  async function command(action, {fromCatalog = false} = {}) {
    if (!['start','resume','pause','stop'].includes(action)) return {ok:false,error:'无效操作'};
    const stopping = action === 'pause' || action === 'stop';
    if (stopping) {
      cancelRecovery();
      if (automatic) await automatic;
    }
    return exclusive(async () => {
      if (stopping) {
        await halt(action);
        return {ok:true};
      }
      return requestStart(fromCatalog);
    });
  }

  async function switchPage(open, {autoStart = false} = {}) {
    cancelRecovery();
    const stamp = intent;
    if (automatic) await automatic;
    return exclusive(async () => {
      await halt('stop');
      const result = await open();
      if (autoStart && result?.ok && intent === stamp) {
        return {...result, start:await requestStart(true)};
      }
      return result;
    });
  }

  return {status, command, switchPage, cancelRecovery};
}
module.exports={createPlaybackController};
