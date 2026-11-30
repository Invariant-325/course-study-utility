// ---------------------------------------------------------------------------
// runner.js —— 主调度：把状态机、DOM 操作、播放器事件接起来
//
// 并发安全：所有异步流程携带 runToken；start/stop/pause/resume 递增 token，
// 旧链路在下一个检查点自行退出。
// 循环安全：advanceGuard 限制切换次数；settle 超时进入 awaitingConfirm，
// 绝不把"视频播完"当成"平台确认完成"。
// ---------------------------------------------------------------------------
const Runner = (function () {
  const UNCLASSIFIED_TASK = 'unclassified-task';
  const R = {
    hooks: {},
    runToken: 0,
    running: false,
    currentJob: null,
    currentTitle: '',
    boundCatalog: '',
    quizContext: null,
    handledWork:new Set(),
    playedCount: 0, // 真正开始播放过的次数
    confirmedCount: 0, // 平台确认完成的次数
    pendingConfirm: new Set(), // 用户跳过、待人工确认的 stableKey
    lastError: '',
    retryOnError: false,
    resumeAttempts: 0,
    recoverySince: 0,
    lastRecoveryAt: 0,
    playRejectCount: 0,
    advanceGuard: 0,
    advancePending: false,
    userIntentUntil: 0,
    lastUserIntentAt: 0,
    lastBlurAt: 0,
    lastStalledAt: 0,
    settleObserver: null,
    settleTimer: null,
    watchdogTimer: null,
    quizProbeTimer: null,
    quizProbeObserver: null,
    advanceTimer: null,
    resumeTimer: null,
    pauseClassifyTimer: null,
    awaitingSince: 0,
    awaitingTries: 0,
    awaitingReason: '',
    completion: null,
    intentDoc: null,
    intentHandler: null,
    blurView: null,
    blurHandler: null,
    stalledVideo: null,
    stalledHandler: null,
  };

  const sm = StateMachine.create(function (next, previous, reason) {
    if (next === 'blocked') R.lastError = reason || '未知错误';
    Log.debug('状态：' + previous + ' -> ' + next + (reason ? '（' + reason + '）' : ''));
    publish();
  });

  function isStale(token) {
    return token !== R.runToken;
  }

  function activeChapterIdentity() {
    return CourseTree.activeCatalogIdentity?.() || CourseTree.activeCatalogKey?.() ||
      CourseTree.catalogProgress().items.find(item => item.active)?.text || '';
  }

  function chapterChanged(chapter) {
    const active = chapter && activeChapterIdentity();
    return !!active && chapter !== active;
  }

  function quizDocumentAttached(doc) {
    let view = doc?.defaultView;
    if (!view) return false;
    try {
      for (; view !== window && view !== view.parent; view = view.parent) {
        if (!view.frameElement?.isConnected || view.frameElement.contentDocument !== view.document) return false;
      }
      return view === window;
    } catch {
      return false;
    }
  }

  function reconcilePlayback() {
    if (!R.running) return;
    const state = sm.state();
    const quiz = R.quizContext;
    const video = VideoCtl.current();
    const abandonedFailure = ['blocked','needsReview','awaitingConfirm'].includes(state) &&
      chapterChanged(R.boundCatalog);
    const abandonedQuiz = quiz && (chapterChanged(quiz.chapter) || !quizDocumentAttached(quiz.doc));
    const abandonedVideo = state === 'playing' && (chapterChanged(R.boundCatalog) || video?.isConnected === false);
    if (!abandonedQuiz && !abandonedVideo && !abandonedFailure) return;
    R.runToken++;
    R.running = false;
    stopQuiz();
    stopAll();
    sm.go('stopped', 'manual-chapter-change');
    publish();
  }

  function snapshot() {
    const state = sm.state();
    const quiz = typeof QuizRunner !== 'undefined' ? QuizRunner.snapshot() : null;
    const retryable = (state === 'blocked' || state === 'awaitingConfirm') ? R.retryOnError
      : state === 'needsReview' ? sm.noteReason() !== UNCLASSIFIED_TASK
      : state === 'quizWait' && quiz?.phase === 'manual' && quiz.retryable && !quiz.manualReview;
    return {
      state,
      retryable: !!retryable,
      chapterKey: retryable ? activeChapterIdentity() : '',
      stateLabel: sm.label(),
      running: R.running,
      jobTitle: R.currentTitle || (R.currentJob ? R.currentJob.title : ''),
      jobState: R.currentJob ? R.currentJob.state : '',
      jobType: R.currentJob ? R.currentJob.type : '',
      video: VideoCtl.info(),
      playedCount: R.playedCount,
      confirmedCount: R.confirmedCount,
      pendingCount: R.pendingConfirm.size,
      lastError: R.lastError,
      blockedReason: sm.blockedReason(),
      noteReason: sm.noteReason(),
      resumeAttempts: R.resumeAttempts,
      advanceGuard: R.advanceGuard,
      awaitingSince: R.awaitingSince,
      awaitingTries: R.awaitingTries,
      awaitingReason:R.awaitingReason,
      completion: R.completion,
      quiz,
    };
  }

  function publish() {
    if (!R.hooks.onUpdate) return;
    try {
      R.hooks.onUpdate(snapshot());
    } catch (e) {
      /* 面板异常不得影响主流程 */
    }
  }

  // ---------------- 清理 ----------------
  function stopSettle() {
    if (R.settleTimer) {
      clearTimeout(R.settleTimer);
      R.settleTimer = null;
    }
    if (R.settleObserver) {
      Dom.stopObserver(R.settleObserver);
      R.settleObserver = null;
    }
  }

  function stopWatchdog() {
    if (R.watchdogTimer) {
      clearInterval(R.watchdogTimer);
      R.watchdogTimer = null;
    }
  }

  function stopPendingTimers() {
    if (R.advanceTimer) {
      clearTimeout(R.advanceTimer);
      R.advanceTimer = null;
    }
    if (R.resumeTimer) {
      clearTimeout(R.resumeTimer);
      R.resumeTimer = null;
    }
    if (R.pauseClassifyTimer) {
      clearTimeout(R.pauseClassifyTimer);
      R.pauseClassifyTimer = null;
    }
  }

  function unbindMediaSignals() {
    clearInterval(R.quizProbeTimer);
    R.quizProbeTimer = null;
    R.quizProbeObserver?.disconnect();
    R.quizProbeObserver = null;
    if (R.intentDoc && R.intentHandler) {
      try {
        R.intentDoc.removeEventListener('pointerdown', R.intentHandler, true);
        R.intentDoc.removeEventListener('keydown', R.intentHandler, true);
      } catch (e) {
        /* ignore */
      }
    }
    R.intentDoc = null;
    R.intentHandler = null;

    if (R.blurView && R.blurHandler) {
      try {
        R.blurView.removeEventListener('blur', R.blurHandler);
      } catch (e) {
        /* ignore */
      }
    }
    R.blurView = null;
    R.blurHandler = null;

    if (R.stalledVideo && R.stalledHandler) {
      try {
        R.stalledVideo.removeEventListener('stalled', R.stalledHandler);
        R.stalledVideo.removeEventListener('waiting', R.stalledHandler);
      } catch (e) {
        /* ignore */
      }
    }
    R.stalledVideo = null;
    R.stalledHandler = null;
  }

  // 只记录时间，不拦截任何事件
  function bindMediaSignals(video) {
    unbindMediaSignals();
    if (!video) return;

    let doc = null;
    let view = null;
    try {
      doc = video.ownerDocument;
      view = doc.defaultView;
    } catch (e) {
      doc = null;
    }
    if (!doc) return;

    R.intentDoc = doc;
    R.intentHandler = function (event) {
      if (!event.isTrusted) return;
      R.lastUserIntentAt = Date.now();
      R.userIntentUntil = R.lastUserIntentAt + 3000;
    };
    doc.addEventListener('pointerdown', R.intentHandler, true);
    doc.addEventListener('keydown', R.intentHandler, true);

    if (view) {
      R.blurView = view;
      R.blurHandler = function () {
        R.lastBlurAt = Date.now();
      };
      view.addEventListener('blur', R.blurHandler);
    }

    R.stalledVideo = video;
    R.stalledHandler = function () {
      R.lastStalledAt = Date.now();
    };
    video.addEventListener('stalled', R.stalledHandler);
    video.addEventListener('waiting', R.stalledHandler);
  }

  function stopAll() {
    stopSettle();
    stopWatchdog();
    stopPendingTimers();
    unbindMediaSignals();
    R.advancePending = false;
    VideoCtl.detach();
  }

  function block(reason, retryable = true) {
    stopAll();
    R.lastError = reason;
    R.retryOnError = retryable;
    Log.error(reason);
    sm.go('blocked', reason);
    publish();
  }

  // 证据不足导致无法确认完成：这是"不确定"，不是"失败"，也不是"完成"
  function enterNeedsReview(reason, completion, stateReason = reason) {
    stopAll();
    R.awaitingReason=reason;
    if (completion) R.completion = completion;
    Log.warn('无法确认完成：' + reason);
    R.reviewCatalogSignature=JSON.stringify(CourseTree.catalogProgress().items);
    sm.go('needsReview', stateReason);
    publish();
  }

  // ---------------- 页面判定 ----------------
  function isCoursePage() {
    if (CourseUrl.isExcluded(location.href)) return false;
    if (CourseUrl.isStudyPage(location.href)) return true;
    // 路径不认识但确实是学习页时兜底：必须同时具备目录与任务点容器
    try {
      const hasCatalog = !!document.querySelector('#coursetree') || !!document.querySelector('.posCatalog_level');
      const hasTask = !!document.querySelector('.ans-attach-ct') || !!document.querySelector('.ans-job-icon');
      return hasCatalog && hasTask;
    } catch (e) {
      return false;
    }
  }

  function checkFinished(job) {
    if (!job || !job.container) return false;
    try {
      if (!job.container.isConnected) return false;
    } catch (e) {
      /* ignore */
    }
    return CourseTree.readJobState(job.container).state === 'finished';
  }

  function unattendedPlayback() {
    return !!window.__cxHost && Config.get('studyStrategy') !== 'quiz-only';
  }

  function deferMedia(token, reason, {retryPlayback = true} = {}) {
    if (isStale(token)) return;
    if (window.__cxHost && retryPlayback) {
      const media = VideoCtl.current();
      R.runToken++;
      block(reason);
      if (media && !media.paused) media.pause();
      stopHostStudy('stop');
      return;
    }
    const job = R.currentJob;
    const key = job?.stableKey || job?.id;
    if (!unattendedPlayback() || !key) { block(reason); return; }
    const media = VideoCtl.current();
    const nextToken = ++R.runToken;
    stopAll();
    if (media && !media.paused) media.pause();
    stopHostStudy('stop');
    R.pendingConfirm.add(key);
    Log.warn('保留为未确认，继续其他任务：' + reason);
    console.info('CX_PLAYBACK media-deferred');
    if (sm.state() === 'playing') sm.go('settling', 'media-deferred');
    goAdvance(nextToken, true);
  }

  function recoverMedia(token) {
    if (R.resumeTimer || isStale(token) || sm.state() !== 'playing') return;
    const max = Number(Config.get('maxResumeAttempts')) || 3;
    if (R.resumeAttempts >= max) {
      deferMedia(token, '播放器多次恢复失败');
      return;
    }
    const video = VideoCtl.current();
    if (!video || video.ended) return;
    R.resumeAttempts++;
    R.lastRecoveryAt = Date.now();
    console.info('CX_PLAYBACK recovering');
    R.resumeTimer = setTimeout(async () => {
      try {
        if (isStale(token) || sm.state() !== 'playing' || VideoCtl.current() !== video || video.ended) return;
        if (PauseClassifier.detectQuizRoot()) { classifyAndHandlePause(token); return; }
        if (!video.paused) return;
        const result = await VideoCtl.play(video);
        if (!result.ok && !isStale(token)) Log.warn('播放器恢复失败：' + result.reason);
      } finally {
        R.resumeTimer = null;
      }
    }, 700 * R.resumeAttempts);
  }

  // ---------------- 停滞监测（P0-5）----------------
  function startWatchdog(token) {
    stopWatchdog();
    if (!Config.get('watchdogEnabled')) return;
    const stallTimeoutMs = Number(Config.get('stallTimeoutMs')) || 75000;
    let lastPosition = -1;
    let lastChangeAt = Date.now();
    let loadingSince = 0;

    R.watchdogTimer = setInterval(function () {
      if (isStale(token) || sm.state() !== 'playing') return;
      const info = VideoCtl.info();
      if (!info) return;

      if (unattendedPlayback() && info.paused && !info.ended) {
        R.recoverySince ||= Date.now();
        if (Date.now() - R.recoverySince >= stallTimeoutMs) {
          deferMedia(token, '播放器暂停后长时间未恢复');
        } else if (info.readyState >= 3) {
          classifyAndHandlePause(token);
        }
        return;
      }
      if (!info.paused) R.recoverySince = 0;
      // 暂停/结束不归停滞管，重置基准
      if (info.paused || info.ended) {
        lastChangeAt = Date.now();
        loadingSince = 0;
        return;
      }

      if (Math.abs(info.currentTime - lastPosition) > 0.5) {
        if (R.lastRecoveryAt && Date.now() - R.lastRecoveryAt >= 30000) {
          R.resumeAttempts = 0;
          R.lastRecoveryAt = 0;
        }
        lastPosition = info.currentTime;
        lastChangeAt = Date.now();
        loadingSince = 0;
        return;
      }

      const stalledMs = Date.now() - lastChangeAt;

      // 区分缓冲：readyState/networkState 表明仍在加载时只观察，不判异常
      const loading = info.readyState < 3 || info.networkState === 2;
      if (loading) {
        if (!loadingSince) loadingSince = Date.now();
        if (unattendedPlayback() && Date.now() - loadingSince >= stallTimeoutMs * 2) {
          deferMedia(token, '播放器持续缓冲且没有进度');
          return;
        }
        if (stalledMs >= stallTimeoutMs) {
          Log.warn(
            '播放位置 ' +
              Math.round(stalledMs / 1000) +
              ' 秒未前进，但仍在加载（readyState=' +
              info.readyState +
              '，networkState=' +
              info.networkState +
              '），继续观察'
          );
          lastChangeAt = Date.now();
        }
        return;
      }

      loadingSince = 0;
      if (stalledMs >= stallTimeoutMs) {
        deferMedia(token,
          '播放进度已 ' +
            Math.round(stalledMs / 1000) +
            ' 秒无变化（未暂停、未结束、非加载中），判定为停滞，需要人工确认'
        );
      } else {
        publish();
      }
    }, Number(Config.get('watchdogIntervalMs')) || 15000);
  }

  // ---------------- 播放一个任务点 ----------------
  async function playStudyResource(job,token){
    if(!window.__cxHost?.studyTask){enterNeedsReview('直播回放和阅读需要桌面应用支持，请在网页打开任务');return;}
    VideoCtl.detach();
    const chapter=CourseTree.activeCatalogKey?.()||'';
    const opened=await window.__cxHost.studyTask({action:'open',kind:job.type,chapter}).catch(()=>null);
    if(isStale(token))return;if(!opened?.ok){deferMedia(token,'未能打开直播或阅读任务');return;}
    sm.go('playing','study-resource-opened');publish();
    let lastPosition = -1, lastProgressAt = Date.now(), replayAttempts = 0;
    while(!isStale(token)&&R.running){
      const status=await window.__cxHost.studyTask({action:'status',chapter}).catch(()=>null);if(isStale(token))return;
      if(!status?.ok||!status.active){deferMedia(token,'直播或阅读页面已关闭');return;}
      if(status.paused){pause();R.awaitingReason=status.reason||'已暂停，点击继续恢复';publish();return;}
      await CourseTree.refreshCatalog?.();if(isStale(token))return;
      if((CourseTree.currentCatalogComplete?.()||(job.container?.isConnected&&CourseTree.readJobState(job.container).state==='finished'))&&(job.type==='reading'||Config.get('advanceOnPlatformComplete')!==false||status.mediaEnded)){
        await window.__cxHost.studyTask({action:'finish',chapter});if(isStale(token))return;R.confirmedCount++;sm.go('settling','platform-confirmed');await advance(token);return;
      }
      const position = status.media?.currentTime;
      if (Number.isFinite(position) && position > lastPosition) {
        lastPosition = position;
        lastProgressAt = Date.now();
        replayAttempts = 0;
      }
      if (job.type === 'live' && status.media?.paused && !status.mediaEnded && replayAttempts < 3) {
        replayAttempts++;
        await window.__cxHost.studyTask({action:'resumeReplay',chapter}).catch(()=>null);
        if (isStale(token)) return;
      }
      const limit = job.type === 'reading' ? 180000 : 90000;
      if (unattendedPlayback() && Date.now() - lastProgressAt >= limit) {
        deferMedia(token, '直播或阅读长时间未更新进度');
        return;
      }
      await Dom.waitTimeout(5000);
    }
  }

  async function playJob(job, token, options) {
    const opts = options || {};
    if (isStale(token) || !job) return;
    R.boundCatalog = activeChapterIdentity();
    R.currentJob = job;
    R.currentTitle = job.title;
    if (sm.state() !== 'locating') sm.go('locating', 'job-selected');
    publish();
    if(['live','reading'].includes(job.type)){await playStudyResource(job,token);return;}

    let video = null;
    const attempts = Math.max(1, Number(Config.get('locateMaxAttempts')) || 6);
    for (let i = 0; i < attempts; i++) {
      if (isStale(token)) return;
      video = CourseTree.findVideoInJob(job);
      if (video) break;
      Log.debug('未找到 video，等待就绪（' + (i + 1) + '/' + attempts + '）');
      await Dom.waitTimeout(Number(Config.get('locateRetryDelayMs')) || 2500);
    }
    if (isStale(token)) return;
    if (!video) {
      deferMedia(token, '任务点内未找到播放器');
      return;
    }

    VideoCtl.attach(video, {
      onEnded: function () {
        onEnded(token);
      },
      onPause: function () {
        onPause(token);
      },
      onPlaying: function () {
        if (!isStale(token) && sm.state() === 'quizWait' && PauseClassifier.findQuizRoot(video.ownerDocument)) {
          video.pause();
          return;
        }
        if (!unattendedPlayback()) R.resumeAttempts = 0;
        publish();
      },
      onError: function (v, error) {
        if (unattendedPlayback()) deferMedia(token, '播放器报错，无法继续此视频');
        else onMediaError(error);
      },
      onLoaded: function () {
        publish();
      },
      onTick: function () {
        publish();
      },
    });
    bindMediaSignals(video);
    watchVideoQuiz(video, token);
    if (handleVisibleQuiz(token, video)) return;

    const result = await VideoCtl.play(video);
    if (isStale(token) || sm.state() === 'quizWait') return;

    if (!result.ok) {
      R.playRejectCount++;
      const maxReject = Number(Config.get('maxPlayReject')) || 3;
      if (R.playRejectCount > maxReject) {
        deferMedia(token, '浏览器多次拒绝自动播放');
        return;
      }
      Log.warn('播放被拒绝（' + result.reason + '），2 秒后重试');
      await Dom.waitTimeout(2000);
      if (isStale(token)) return;
      return playJob(job, token, { continued: true });
    }

    R.playRejectCount = 0;
    R.resumeAttempts = 0;
    R.recoverySince = 0;
    R.lastRecoveryAt = 0;
    if (!opts.continued) R.playedCount++;
    Config.saveCursor({ jobKey: job.stableKey || job.id, jobTitle: job.title });
    if (sm.state() !== 'playing') sm.go('playing', 'play-started');
    startWatchdog(token);
    handleVisibleQuiz(token, video);
    publish();
  }

  // ---------------- 结束 -> 等待平台确认 ----------------
  function onEnded(token) {
    if (isStale(token)) return;
    if (sm.state() !== 'playing' || handleVisibleQuiz(token, VideoCtl.current())) return;
    Log.info('视频播放结束（播放器事件）：' + R.currentTitle);
    stopWatchdog();
    sm.go('settling', 'video-ended');
    publish();
    beginSettle(token);
  }

  function beginSettle(token) {
    const job = R.currentJob;
    if (!job) {
      enterAwaitingConfirm(token, null, 0);
      return;
    }
    if (checkFinished(job)) {
      Log.info('平台已标记该任务点完成');
      R.confirmedCount++;
      goAdvance(token);
      return;
    }

    const container = job.container;
    const view = (container.ownerDocument && container.ownerDocument.defaultView) || window;
    try {
      R.settleObserver = new view.MutationObserver(function () {
        if (isStale(token)) return;
        if (checkFinished(job)) {
          Log.info('平台已标记该任务点完成（DOM 已更新）');
          R.confirmedCount++;
          stopSettle();
          goAdvance(token);
        }
      });
      R.settleObserver.observe(container, {
        attributes: true,
        subtree: true,
        attributeFilter: ['class', 'aria-label', 'title'],
      });
    } catch (e) {
      Log.warn('无法监听完成态变化，将依赖超时判定', e && e.message);
    }

    const timeoutMs = Number(Config.get('settleTimeoutMs')) || 20000;
    R.settleTimer = setTimeout(function () {
      if (isStale(token)) return;
      stopSettle();
      if (checkFinished(job)) {
        R.confirmedCount++;
        goAdvance(token);
        return;
      }
      if (unattendedPlayback()) { deferMedia(token, '视频已播完但平台尚未确认', {retryPlayback:false}); return; }
      enterAwaitingConfirm(token, job, timeoutMs);
    }, timeoutMs);
  }

  // 视频已播完但平台未确认：可恢复异常态，绝不自动记为成功
  function enterAwaitingConfirm(token, job, waitedMs) {
    if (isStale(token)) return;
    stopSettle();
    stopWatchdog();
    R.awaitingSince = Date.now();
    R.awaitingTries = 0;
    R.retryOnError = false;
    R.awaitingReason =
      '等待平台确认超时（' +
      Math.round((Number(waitedMs) || 0) / 1000) +
      ' 秒）：' +
      (job ? job.title : '(未知任务)');
    Log.warn(R.awaitingReason);
    Log.warn('视频播放已结束，但平台未把该任务点标记为完成。可选择「继续等待」「跳过并记录」或「停止」。');
    sm.go('awaitingConfirm', 'platform-not-confirmed');
    publish();
  }

  function goAdvance(token, deferred = false) {
    if (isStale(token)) return;
    if (R.advancePending) return;
    R.advancePending = true;
    R.advanceTimer = setTimeout(async function () {
      R.advancePending = false;
      R.advanceTimer = null;
      if (isStale(token)) return;
      await advance(token, false, deferred);
    }, 1000);
  }

  // ---------------- 完成度评估（P0-4）----------------
  function evaluateCompletion(jobs, inaccessible) {
    const progress = CourseTree.catalogProgress();
    const summary = CourseTree.readCatalogSummary();
    if(progress.ok&&progress.total>0&&progress.unknown===0&&progress.pending===0)return {verdict:'complete',videoComplete:true,pendingOthers:0,totalLeaves:progress.total,reasons:[],catalog:progress,summary};

    const videoUnfinished = jobs.filter(function (job) {
      return job.state === 'unfinished' && (['video','live','reading','unknown'].includes(job.type));
    });
    const unknownJobs = jobs.filter(function (job) {
      return job.state === 'unknown';
    });

    const reasons = [];
    if (inaccessible && inaccessible.length) {
      reasons.push('frame-unreadable: ' + inaccessible.length + ' 个子框架不可读');
    }
    if (unknownJobs.length) {
      reasons.push('task-unknown-state: ' + unknownJobs.length + ' 个任务点无法判定完成状态');
    }
    if (videoUnfinished.length) {
      reasons.push('video-unfinished: ' + videoUnfinished.length + ' 个视频任务点未完成');
    }
    if (progress.ok && progress.unknown > 0) {
      reasons.push('catalog-unknown: ' + progress.unknown + ' 个节的待完成计数无法解析');
    }
    if (R.pendingConfirm.size) {
      reasons.push('pending-confirm: ' + R.pendingConfirm.size + ' 个已跳过的任务待人工确认');
    }

    const videoComplete =
      videoUnfinished.length === 0 && unknownJobs.length === 0 && R.pendingConfirm.size === 0;

    let verdict;
    if (videoUnfinished.length > 0) verdict = 'incomplete';
    else if (!videoComplete) verdict = 'unverifiable';
    else verdict = 'complete';

    return {
      verdict: verdict,
      videoComplete: videoComplete,
      pendingOthers: progress.ok ? progress.pending : null,
      totalLeaves: progress.ok ? progress.total : 0,
      reasons: reasons,
      catalog: progress,
      summary: summary,
    };
  }

  // ---------------- 章节测验闸门 ----------------
  // 需求：本节视频播完后，先把本节未完成的章节测验做掉，再切下一节。
  // 任何一步不确定就转人工（awaitingConfirm），绝不盲点或伪造完成。
  async function waitForQuizPage(token, timeoutMs) {
    const started = Date.now();
    const limit = Number(timeoutMs) || 15000;
    while (Date.now() - started < limit) {
      if (isStale(token)) return false;
      try {
        if (typeof ChapterQuizRunner !== 'undefined' && ChapterQuizRunner.isQuizPage()) return true;
        if(window.__cxHost?.chapterQuiz){const status=await window.__cxHost.chapterQuiz({action:'status',chapter:CourseTree.activeCatalogKey?.()||''});if(status?.ready)return true;}
      } catch (e) {
        /* ignore */
      }
      await new Promise(function (r) {
        setTimeout(r, 500);
      });
    }
    return false;
  }

  function enterQuizManual(reason, retryable = false) {
    R.awaitingSince = Date.now();
    R.awaitingTries = 0;
    R.awaitingReason = reason;
    R.retryOnError = retryable;
    Log.warn(reason);
    sm.go('awaitingConfirm', 'chapter-quiz-manual');
    publish();
  }

  async function processPendingQuiz(token, jobs) {
    const workJobs=jobs.filter(job=>job.type==='work');
    if(workJobs.length&&workJobs.every(job=>job.state==='finished'))return 'already-done';
    if (Config.get('quizGateEnabled') === false || Config.get('studyStrategy') === 'video-only') return 'off';
    if (typeof CourseTree.findPendingWorkJobs !== 'function') return 'off';
    if (typeof ChapterQuizRunner === 'undefined') return 'off';

    const rawPending = CourseTree.findPendingWorkJobs(jobs);
    let pending=rawPending.filter(j=>!R.handledWork.has(j.stableKey||j.id));
    if(rawPending.length&&!pending.length){enterQuizManual('测验已提交，等待平台确认；刷新进度后继续，避免重复作答');return 'blocked';}
    let openedTab=false,hostReady=false;
    if(!pending.length&&!CourseTree.currentCatalogComplete?.()){
      let tabs=CourseTree.readTaskTabs?.()||{};const videos=jobs.filter(j=>j.type==='video');
      if(window.__cxHost?.chapterQuiz){if(!tabs.quiz){const read=await window.__cxHost.chapterQuiz({action:'tabs',chapter:CourseTree.activeCatalogKey?.()||''});tabs=read?.tabs||tabs;}hostReady=(await window.__cxHost.chapterQuiz({action:'status',chapter:CourseTree.activeCatalogKey?.()||''}))?.ready===true;}
      const ready=ChapterQuizRunner.isQuizPage()||hostReady;
      if(ready||(tabs?.quiz&&videos.length&&videos.every(j=>j.state==='finished'))){
        if(!ready){let opened=CourseTree.openQuizTab?.();if(!opened?.ok&&window.__cxHost?.chapterQuiz){const result=await window.__cxHost.chapterQuiz({action:'open',chapter:CourseTree.activeCatalogKey?.()||''});opened={ok:result?.opened===true};}if(!opened?.ok)return 'entry-unavailable';openedTab=true;}
        const key='chapter-quiz:'+(CourseTree.activeCatalogKey?.()||'current');
        if(R.handledWork.has(key)){enterQuizManual('本章习题已提交，正在等待平台更新完成状态');return 'blocked';}
        pending=[{id:key,stableKey:key,type:'work',state:'unfinished'}];
      }
    }
    if (!pending.length) return 'none';

    Log.info('本节还有 ' + pending.length + ' 个未完成章节测验，先做完再继续');
    sm.go('quizWait', 'chapter-quiz-pending');
    publish();

    let onQuizPage = false;
    try {
      onQuizPage = ChapterQuizRunner.isQuizPage()||hostReady;
    } catch (e) {
      onQuizPage = false;
    }

    if (!onQuizPage) {
      const opened = openedTab?{ok:true,by:'chapter-quiz-tab'}:CourseTree.openWorkJob(pending[0]);
      Log.info('打开测验入口：' + (opened.ok ? opened.by : '失败(' + opened.reason + ')'));
      if (!opened.ok) {
        enterQuizManual('本节有 ' + pending.length + ' 个测验，但暂时找不到入口', true);
        return 'blocked';
      }
      const appeared = await waitForQuizPage(token, Number(Config.get('quizPageTimeoutMs')) || 20000);
      if (!appeared) {
        if (isStale(token)) return 'blocked';
        enterQuizManual('已尝试打开测验，但题目没有加载', true);
        return 'blocked';
      }
    }

    if (isStale(token)) return 'blocked';

    let result = null;
    try {
      const options={
        // 是否自动提交由配置决定；不勾选时只填写，等人工提交
        submit: Config.get('quizAutoSubmit') === true,
        force: false,
        confirmTimeoutMs: 8000,
      };
      if(ChapterQuizRunner.isQuizPage())result=await ChapterQuizRunner.runAuto(options);
      else if(window.__cxHost?.chapterQuiz)result=await window.__cxHost.chapterQuiz({action:'run',chapter:CourseTree.activeCatalogKey?.()||'',submit:options.submit});
      else result={ok:false,phase:'detect',error:'no-readable-quiz-frame'};
    } catch (e) {
      result = { ok: false, phase: 'exception', error: String((e && e.message) || e) };
    }

    if (isStale(token)) return 'blocked';

    if (!result || !result.ok) {
      const why = result ? (result.phase || '') + ' ' + (result.error || '') : '无返回';
      const retryable = ['detect','analyze'].includes(result?.phase) &&
        !/MISSING_CREDENTIAL|HTTP_(401|403)|未配置.*密钥/.test(result.error || '');
      enterQuizManual('本章测验自动完成失败（' + why + '）', retryable);
      return 'blocked';
    }

    // 只填写未提交：测验在平台侧仍未完成，不能放行到下一节，否则下一轮会重复进来
    if (result.phase === 'filled') {
      enterQuizManual('本章测验已填写但未提交（自动提交未开启）。请核对答案并在页面点「提交」，然后点「继续」');
      return 'blocked';
    }

    R.handledWork.add(pending[0].stableKey||pending[0].id);
    if(typeof CourseTree.refreshCatalog==='function')await CourseTree.refreshCatalog(true);
    Log.info('本章测验已完成并提交（填 ' + (result.filled || 0) + ' 题），继续连播');
    return 'handled';
  }

  // ---------------- 推进 ----------------
  async function advance(token, continuePastUnclassified = false, deferred = false) {
    if (isStale(token)) return;
    R.advanceGuard++;
    const chapterCount = CourseTree.catalogEntries?.().items.length || 0;
    const limit = Math.max(200, chapterCount * 4);
    if (R.advanceGuard > limit) {
      block('单次运行切换次数已达上限，已停止以避免循环', false);
      return;
    }
    if (sm.state() !== 'advancing') sm.go('advancing', 'advance');
    publish();

    const beforeDetail = CourseTree.enumerateDetail();
    const chapterComplete=CourseTree.currentCatalogComplete?.()===true;
    const beforeJobs = chapterComplete?[]:beforeDetail.jobs;
    const beforeSignature = CourseTree.signatureOf(beforeJobs);

    // 1) 同页仍有未完成视频（排除已跳过待确认的任务）
    const pick = Config.get('studyStrategy') === 'quiz-only' ? {job:null} : CourseTree.pickNextVideoTarget(beforeJobs, R.currentJob ? R.currentJob.id : null, {
      excludeKeys: R.pendingConfirm,
    });
    if (pick.job) {
      Log.info('同页下一个任务点：' + pick.job.title);
      await playJob(pick.job, token);
      return;
    }

    // 1.5) 本节视频已无可播项 → 先做本节未完成的章节测验，做完再切下一节
    const gate = await processPendingQuiz(token, beforeJobs);
    if (gate === 'handled') {
      if (isStale(token)) return;
      // 测验做完后重新评估本节，可能还有别的任务点
      await advance(token);
      return;
    }
    if (isStale(token) || gate === 'blocked') return;

    if(typeof CourseTree.refreshCatalog==='function')await CourseTree.refreshCatalog();
    if(isStale(token))return;
    if(Config.get('studyStrategy')==='auto'){
      const active=CourseTree.catalogProgress().items.find(i=>i.active);
      const jobs=CourseTree.enumerateDetail().jobs;
      const tabs=CourseTree.readTaskTabs?.()||{};
      const unfinishedQuiz=jobs.some(j=>j.type==='work'&&j.state!=='finished');
      const onlyFinishedMedia=jobs.length>0&&jobs.every(j=>['video','live','reading'].includes(j.type)&&j.state==='finished');
      const quizKnown=gate==='entry-unavailable'||(tabs.quiz&&gate!=='already-done')||unfinishedQuiz;
      const mediaPending=jobs.some(j=>['video','live','reading'].includes(j.type)&&j.state!=='finished');
      const canAdvance=active&&!quizKnown&&(onlyFinishedMedia&&tabs.video===true||(continuePastUnclassified||gate==='already-done')&&!mediaPending);
      if(active?.pending!==0&&!canAdvance&&!deferred){
        if(Config.get('quizGateEnabled')===false&&unfinishedQuiz)enterQuizManual('本章习题未完成，自动做题已关闭。开启自动做题，或选择章节后点击做题并提交。');
        else if(quizKnown)enterNeedsReview('检测到本章习题，但未能打开。可以在课程网页打开习题后继续。');
        else if(!active||mediaPending)enterNeedsReview('当前章节或视频状态尚未确认。点击继续重新检查本章。');
        else enterNeedsReview('目录仍有待完成项，但未找到可处理的任务。点击继续查看下一节。', undefined, UNCLASSIFIED_TASK);
        return;
      }
    }
    // 2) 切换下一节
    let outcome = CourseTree.clickNextCatalogItem({inspectUnknown:unattendedPlayback()});
    Log.info('目录切换：' + (outcome.ok ? '成功（' + (outcome.title || '') + '）' : '失败（' + outcome.reason + '）'));
    if (!outcome.ok && outcome.reason==='unverified-catalog') {enterNeedsReview('章节进度尚未核实，已停止自动推进');return;}
    if (!outcome.ok && outcome.reason!=='all-complete') {
      outcome = CourseTree.clickNextSectionButton();
      Log.info('按钮切换：' + (outcome.ok ? '成功（' + outcome.by + '）' : '失败（' + outcome.reason + '）'));
    }

    if (!outcome.ok) {
      const detail = CourseTree.enumerateDetail();
      const completion = evaluateCompletion(detail.jobs, detail.inaccessible);
      R.completion = completion;

      if (completion.videoComplete) {
        Log.info('视频任务已全部得到平台确认');
        R.confirmedCount = Math.max(R.confirmedCount, 1);
        if (completion.pendingOthers && completion.pendingOthers > 0) {
          Log.warn(
            '仍有 ' +
              completion.pendingOthers +
              ' 个非视频任务（如章节测验）未处理，整门课程尚未完成'
          );
        }
        sm.go('completed', 'video-complete');
        publish();
        return;
      }

      if (completion.verdict === 'incomplete') {
        block('仍有未完成的视频任务，但找不到下一个可操作节点：' + completion.reasons.join('; '));
        return;
      }

      enterNeedsReview(completion.reasons.join('; ') || '证据不足，无法确认任务完成状态', completion);
      return;
    }

    // 3) 等页面就绪
    const waited = await CourseTree.waitForJobsChange(
      beforeSignature,
      Number(Config.get('advanceTimeoutMs')) || 15000
    );
    if (isStale(token)) return;
    if (!waited.changed) {
      Log.warn('切换后页面结构未变化，重新定位');
    }
    R.currentJob = null;
    R.currentTitle = '';
    R.boundCatalog = '';
    await locateAndPlay(token, null);
  }

  // ---------------- 定位并播放 ----------------
  async function locateAndPlay(token, afterJobId) {
    if (isStale(token)) return;
    if (sm.state() !== 'locating') sm.go('locating', afterJobId ? 'continue-after' : 'begin');
    publish();

    if(typeof CourseTree.refreshCatalog==='function')await CourseTree.refreshCatalog();
    if(isStale(token))return;
    if(Config.get('studyStrategy')==='quiz-only'&&Config.get('quizGateEnabled')!==true){block('仅补测验需要先开启自动做题', false);return;}
    if(Config.get('studyStrategy')==='quiz-first'){
      const gate=await processPendingQuiz(token,CourseTree.enumerateDetail().jobs);
      if(gate==='blocked')return;
      if(gate==='handled'){if(isStale(token))return;await locateAndPlay(token,afterJobId);return;}
    }
    let detail = CourseTree.enumerateDetail();
    let jobs = detail.jobs;
    let inaccessible = detail.inaccessible;

    Log.debug('枚举任务点 ' + jobs.length + ' 个（文档 ' + detail.stats.documentCount + ' 个）');
    if (inaccessible.length) {
      Log.warn(
        '有 ' +
          inaccessible.length +
          ' 个不可读的子框架：' +
          inaccessible
            .slice(0, 3)
            .map(function (item) {
              return (item.reason || '?') + ' ' + String(item.src || '').slice(0, 80);
            })
            .join(' ; ')
      );
    }

    const canPlay = Config.get('studyStrategy') !== 'quiz-only';
    const selectMedia = () => canPlay && !CourseTree.currentCatalogComplete?.()
      ? CourseTree.pickNextVideoTarget(jobs, afterJobId, {excludeKeys:R.pendingConfirm}).job : null;
    let target = selectMedia();

    const active = CourseTree.catalogProgress().items.find(item => item.active);
    const mediaMayStillLoad = () => jobs.every(job => ['document','unknown'].includes(job.type) ||
      (job.type === 'video' && job.state === 'unknown' && !CourseTree.findVideoInJob(job)));
    if (canPlay && !target && active?.pending !== 0 &&
        (!jobs.length || (active?.pending > 0 && mediaMayStillLoad()))) {
      Log.info('等待当前章节的播放器加载（最多 8 秒）');
      const deadline = Date.now() + 8000;
      do {
        await Dom.waitTimeout(700);
        if (isStale(token)) return;
        detail = CourseTree.enumerateDetail();
        ({jobs, inaccessible} = detail);
        target = selectMedia();
      } while (!target && !CourseTree.currentCatalogComplete?.() &&
        mediaMayStillLoad() && Date.now() < deadline);
    }

    if (!target) {
      Log.info(
        '本页无可播任务点（未完成 ' +
          detail.stats.unfinished +
          '，已完成 ' +
          detail.stats.finished +
          '，未知 ' +
          detail.stats.unknown +
          '，不可读框架 ' +
          inaccessible.length +
          '）'
      );

      if(Config.get('quizGateEnabled')===true){const gate=await processPendingQuiz(token,jobs);if(gate==='blocked')return;if(gate==='handled'){await advance(token);return;}}
      if (!CourseTree.currentCatalogComplete?.()&&detail.stats.unknown > 0 && detail.stats.unfinished === 0) {
        // 有任务点但无法判定完成态：这是证据不足，不是失败
        const completion = evaluateCompletion(detail.jobs, detail.inaccessible);
        enterNeedsReview(
          completion.reasons.join('; ') || '存在无法判定完成状态的任务点，请用"诊断"查看结构',
          completion
        );
        return;
      }
      await advance(token);
      return;
    }

    await playJob(target, token);
  }

  function handleVisibleQuiz(token, video) {
    if (isStale(token) || !['locating', 'playing'].includes(sm.state())) return false;
    const quizRoot = PauseClassifier.findQuizRoot(video?.ownerDocument);
    if (!quizRoot) return false;
    stopWatchdog();
    stopPendingTimers();
    sm.go('quizWait', 'quiz-detected');
    const quizVideo = video?.ownerDocument === quizRoot.ownerDocument ? video : quizRoot.ownerDocument.querySelector('video');
    if (quizVideo && !quizVideo.paused && !quizVideo.ended) quizVideo.pause();
    startQuiz(token, quizRoot.ownerDocument);
    publish();
    return true;
  }

  function watchVideoQuiz(video, token) {
    if (typeof QuizRunner === 'undefined') return;
    const check = () => {
      if (isStale(token)) return;
      reconcilePlayback();
      if(!isStale(token)&&sm.state()==='quizWait'&&!video.paused&&PauseClassifier.findQuizRoot(video.ownerDocument)){
        video.pause();
        return;
      }
      handleVisibleQuiz(token, video);
    };
    const Observer = video.ownerDocument.defaultView?.MutationObserver;
    if (Observer && video.ownerDocument.body) {
      R.quizProbeObserver = new Observer(() => { if (video.paused) check(); });
      R.quizProbeObserver.observe(video.ownerDocument.body, {childList:true,subtree:true,attributes:true,attributeFilter:['class','style','hidden']});
    }
    R.quizProbeTimer = setInterval(check, 650);
  }

  // ---------------- 暂停分诊（P0-2）----------------
  function onPause(token) {
    if (isStale(token)) return;
    if (sm.state() !== 'playing') return;

    // 观察窗口：弹题 DOM 可能滞后于 pause 事件，先等再分类
    const observeMs = Number(Config.get('pauseObserveMs')) || 900;
    if (R.pauseClassifyTimer) clearTimeout(R.pauseClassifyTimer);
    R.pauseClassifyTimer = setTimeout(function () {
      R.pauseClassifyTimer = null;
      if (isStale(token)) return;
      if (sm.state() !== 'playing') return;
      classifyAndHandlePause(token);
    }, observeMs);
  }

  function classifyAndHandlePause(token) {
    const video = VideoCtl.current();
    if (!video || (!video.paused && !video.ended)) return;

    const verdict = PauseClassifier.classify({
      video: video,
      now: Date.now(),
      userIntentAt: R.lastUserIntentAt,
      lastBlurAt: R.lastBlurAt,
      lastStalledAt: R.lastStalledAt,
    });

    Log.info('暂停分诊：' + verdict.reason + '（' + verdict.label + '）');

    if (verdict.reason === 'ended') {
      onEnded(token);
      return;
    }

    if (verdict.reason === 'quiz' && handleVisibleQuiz(token, video)) return;

    if (verdict.reason === 'user') {
      stopWatchdog();
      sm.go('paused', 'user-pause');
      Log.info('检测到你手动暂停，脚本不会自动恢复。需要继续时点面板「继续」');
      publish();
      return;
    }

    if (verdict.reason === 'background') {
      console.info('CX_PLAYBACK background-pause');
      if (unattendedPlayback()) { recoverMedia(token); return; }
      stopWatchdog();
      sm.go('paused', 'background-pause');
      Log.warn('页面已切到后台/失焦，平台暂停了播放。回到前台后点面板「继续」（脚本不会自动恢复）');
      publish();
      return;
    }

    if (verdict.reason === 'loading') {
      console.info('CX_PLAYBACK buffering-pause');
      Log.info('视频缓冲/加载中，等待恢复，不做干预');
      publish();
      return;
    }

    if (unattendedPlayback()) { recoverMedia(token); return; }

    // unexpected：有限恢复
    R.resumeAttempts++;
    const max = Number(Config.get('maxResumeAttempts')) || 3;
    if (R.resumeAttempts > max) {
      block('视频被反复暂停（已尝试恢复 ' + max + ' 次），可能有需要人工处理的交互');
      return;
    }
    Log.warn('意外暂停（' + R.resumeAttempts + '/' + max + '），尝试恢复播放');
    publish();

    R.resumeTimer = setTimeout(async function () {
      R.resumeTimer = null;
      if (isStale(token) || sm.state() !== 'playing') return;
      const current = VideoCtl.current();
      if (!current || !current.paused || current.ended) return;
      const result = await VideoCtl.play(current);
      if (!result.ok) Log.warn('恢复播放失败：' + result.reason);
    }, 700);
  }

  function onMediaError(error) {
    const message = error
      ? (error.code !== undefined ? 'code=' + error.code : '') + ' ' + (error.message || '')
      : '未知';
    block('视频加载错误（' + message.trim() + '），不做自动刷新');
  }

  // ---------------- 弹题流程（阶段 D1）----------------
  function startQuiz(token, quizDocument) {
    if (typeof QuizRunner === 'undefined') return;
    const context = { doc: quizDocument, chapter: activeChapterIdentity() };
    R.quizContext = context;
    QuizRunner.setHooks({
      onUpdate: function () {
        publish();
      },
      onResolved: function (reason) {
        resumeAfterQuiz(token, reason);
      },
    });
    QuizRunner.start(quizDocument, () => {
      if (isStale(token) || R.quizContext !== context) return false;
      reconcilePlayback();
      return !isStale(token) && R.quizContext === context;
    }, context.chapter);
  }

  // 弹题结束后重新检查播放器与任务状态，再继续播放
  function resumeAfterQuiz(token, reason) {
    if (isStale(token)) return;
    if (sm.state() !== 'quizWait') return;
    reconcilePlayback();
    if (isStale(token)) return;
    R.quizContext = null;

    Log.info('弹题流程结束（' + (reason || 'resolved') + '），重新检查播放器');
    R.runToken++;
    const next = R.runToken;
    R.running = true;
    sm.go('locating', 'quiz-done');
    publish();

    (async function () {
      if (isStale(next)) return;
      if (R.currentJob && R.currentJob.container && R.currentJob.container.isConnected) {
        const jobState = CourseTree.readJobState(R.currentJob.container);
        if (!CourseTree.currentCatalogComplete?.()&&jobState.state === 'unfinished') {
          await playJob(R.currentJob, next, { continued: true });
          return;
        }
      }
      await locateAndPlay(next, R.currentJob ? R.currentJob.id : null);
    })().catch(function (e) {
      if (isStale(next)) return;
      Log.error('弹题后恢复失败：' + (e && e.message));
      block('弹题后恢复失败：' + (e && e.message));
    });
  }

  function stopQuiz() {
    R.quizContext = null;
    try {if(typeof QuizRunner!=='undefined')QuizRunner.stop();}catch{}
    try {if(typeof ChapterQuizRunner!=='undefined')ChapterQuizRunner.stop();}catch{}
  }

  // ---------------- awaitingConfirm 的三个操作 ----------------
  function keepWaiting() {
    if (sm.state() !== 'awaitingConfirm') {
      Log.warn('当前状态不是「等待平台确认」，忽略');
      return false;
    }
    R.awaitingTries++;
    const maxTries = Number(Config.get('awaitingConfirmMaxWait')) || 3;
    if (R.awaitingTries > maxTries) {
      Log.warn('「继续等待」已达上限 ' + maxTries + ' 次，请选择跳过或停止');
      return false;
    }
    R.runToken++;
    const token = R.runToken;
    R.running = true;
    sm.go('settling', 'keep-waiting');
    Log.info('继续等待平台确认（第 ' + R.awaitingTries + ' 次）');
    publish();
    beginSettle(token);
    return true;
  }

  function skipAwaiting() {
    if (sm.state() !== 'awaitingConfirm') {
      Log.warn('当前状态不是「等待平台确认」，忽略');
      return false;
    }
    const job = R.currentJob;
    if (job && job.stableKey) {
      R.pendingConfirm.add(job.stableKey);
      const explicit = !!window.__cxHost;
      Config.savePending(new Set([...Config.readPending(explicit), job.stableKey]), explicit);
      Log.warn(
        '已跳过并记录待确认任务：' + job.title + '（key=' + job.stableKey + '）。跳过不等于完成，不计入成功数。'
      );
    } else {
      Log.warn('当前任务缺少稳定标识，跳过未记录，下一轮可能再次选中');
    }
    R.runToken++;
    const token = R.runToken;
    R.running = true;
    goAdvance(token);
    return true;
  }

  // ---------------- 对外控制 ----------------
  function start() {
    if (R.running) {
      Log.warn('已在运行中');
      return false;
    }
    if (!isCoursePage()) {
      Log.error('当前页面不是可运行的学习页（' + CourseUrl.describe(location.href) + '），未启动');
      return false;
    }
    R.runToken++;
    const token = R.runToken;
    R.running = true;
    R.playedCount = 0;
    R.confirmedCount = 0;
    R.advanceGuard = 0;
    R.handledWork=new Set();
    if(typeof CourseTree.resetTraversal==='function')CourseTree.resetTraversal();
    R.resumeAttempts = 0;
    R.playRejectCount = 0;
    R.lastError = '';
    R.currentJob = null;
    R.currentTitle = '';
    R.boundCatalog = '';
    R.awaitingTries = 0;
    R.completion = null;
    // Older desktop versions also persisted automatic deferrals in pendingConfirm.
    R.pendingConfirm = new Set(Config.readPending(!!window.__cxHost));

    if (sm.state() !== 'stopped' && sm.state() !== 'idle') sm.reset();
    Log.info('开始：自然播放连播（1.0 倍速，不改进度）');
    if (R.pendingConfirm.size) {
      Log.info('已载入 ' + R.pendingConfirm.size + ' 个历史跳过任务，本次将排除它们');
    }
    sm.go('locating','start-prepare');
    publish();

    (async()=>{
      if (window.__cxHost && handleVisibleQuiz(token, VideoCtl.current())) return;
      if(Config.get('studyStrategy')==='auto'&&typeof CourseTree.selectFirstIncomplete==='function'){
        await CourseTree.refreshCatalog(true);if(isStale(token))return;
        const first=CourseTree.selectFirstIncomplete();
        if(!first.ok){enterNeedsReview('自动策略：前面章节进度未知或入口不可用，刷新确认后继续');return;}
        if(first.changed)await CourseTree.waitForJobsChange(first.before,Number(Config.get('advanceTimeoutMs'))||15000);
        if(isStale(token))return;
      }
      await locateAndPlay(token,null);
    })().catch(function (e) {
      Log.error('主流程异常：' + (e && e.message));
      block('主流程异常：' + (e && e.message));
    });
    return true;
  }

  function stopHostStudy(action='pause'){window.__cxHost?.studyTask?.({action})?.catch?.(()=>{});}
  function stopHostQuiz(){window.__cxHost?.chapterQuiz?.({action:'stop',chapter:CourseTree.activeCatalogKey?.()||''})?.catch?.(()=>{});}
  function pause() {
    const state = sm.state();
    if (['locating', 'playing', 'settling', 'advancing', 'quizWait'].indexOf(state) === -1) {
      Log.warn('当前状态（' + sm.label() + '）不可暂停');
      return false;
    }
    R.runToken++;
    R.running = false;
    const video = VideoCtl.current();
    stopHostQuiz();stopHostStudy();
    stopQuiz();
    stopAll();
    if (video) {
      try {
        video.pause();
      } catch (e) {
        /* ignore */
      }
    }
    sm.go('paused', 'user-pause');
    Log.info('已暂停');
    publish();
    return true;
  }

  function resume() {
    const tokenBefore = R.runToken;
    reconcilePlayback();
    if (isStale(tokenBefore)) return false;
    const state = sm.state();

    if (state === 'quizWait') {
      const video = VideoCtl.current();
      const quiz = window.__cxHost && PauseClassifier.findQuizRoot(video?.ownerDocument);
      if (quiz) {
        const status = QuizRunner.snapshot();
        if (status?.phase !== QuizRunner.PHASE.manual || status.manualReview) return false;
        stopQuiz();
        startQuiz(R.runToken, quiz.ownerDocument);
        return true;
      }
      stopQuiz();
      R.runToken++;
      const token = R.runToken;
      R.running = true;
      Log.info('用户结束弹题处理，继续播放');
      resumeAfterQuiz(token, 'user-continue');
      return true;
    }

    if (['paused', 'blocked', 'awaitingConfirm', 'needsReview'].indexOf(state) === -1) {
      Log.warn('当前状态（' + sm.label() + '）不可继续');
      return false;
    }
    R.runToken++;
    const token = R.runToken;
    R.running = true;
    R.resumeAttempts = 0;
    R.playRejectCount = 0;
    const continuePastUnclassified=state==='needsReview'&&sm.noteReason()===UNCLASSIFIED_TASK;
    R.awaitingReason='';R.lastError='';
    Log.info('继续');
    publish();

    (async function () {
      if (sm.state() !== 'locating') sm.go('locating', 'resume');
      if (window.__cxHost && handleVisibleQuiz(token, VideoCtl.current())) return;

      // 当前任务点仍存在且未完成：直接接着播
      if (R.currentJob && R.currentJob.container && R.currentJob.container.isConnected) {
        const jobState = CourseTree.readJobState(R.currentJob.container);
        if (!CourseTree.currentCatalogComplete?.()&&jobState.state === 'unfinished') {
          await playJob(R.currentJob, token, { continued: true });
          return;
        }
      }
      if(continuePastUnclassified)await advance(token,true);
      else await locateAndPlay(token, R.currentJob?.state === 'unknown' ? null : R.currentJob?.id);
    })().catch(function (e) {
      Log.error('继续失败：' + (e && e.message));
      block('继续失败：' + (e && e.message));
    });
    return true;
  }

  function stop() {
    R.runToken++;
    R.running = false;
    stopHostQuiz();stopHostStudy('stop');
    stopQuiz();
    const video = VideoCtl.current();
    stopAll();
    if (video) {
      try {
        video.pause();
      } catch (e) {
        /* ignore */
      }
    }
    sm.go('stopped', 'user-stop');
    Log.info('已停止');
    publish();
    return true;
  }

  // ---------------- 诊断导出 ----------------
  function diagnose() {
    const detail = CourseTree.enumerateDetail();
    const catalog = CourseTree.catalogEntries();
    const progress = CourseTree.catalogProgress();
    const summary = CourseTree.readCatalogSummary();
    if(progress.ok&&progress.total>0&&progress.unknown===0&&progress.pending===0)return {verdict:'complete',videoComplete:true,pendingOthers:0,totalLeaves:progress.total,reasons:[],catalog:progress,summary};
    const tabs = CourseTree.readTaskTabs();
    const video = VideoCtl.current();

    // 明确区分四种情况，而不是笼统的"没找到任务点"
    let jobDiagnosis = 'ok';
    if (!detail.jobs.length) {
      if (detail.documents.length <= 1 && detail.inaccessible.length) {
        jobDiagnosis = 'frame-inaccessible';
      } else if (!detail.inaccessible.length && !document.querySelector('.ans-attach-ct') && !document.querySelector('.ans-job-icon')) {
        jobDiagnosis = 'selector-miss';
      } else {
        jobDiagnosis = 'not-loaded';
      }
    }

    return {
      at: new Date().toISOString(),
      page: {
        // 脱敏：只保留路径与白名单参数，去掉 enc/cpi/t/stuenc 等会话参数
        path: (function () {
          try {
            const u = new URL(location.href);
            const keep = ['courseId', 'courseid', 'chapterId', 'chapterid', 'clazzid'];
            const params = [];
            keep.forEach(function (key) {
              const value = u.searchParams.get(key);
              if (value) params.push(key + '=' + value);
            });
            return u.origin + u.pathname + (params.length ? '?' + params.join('&') : '');
          } catch (e) {
            return '(unavailable)';
          }
        })(),
        type: CourseUrl.describe(location.href),
        isStudyPage: CourseUrl.isStudyPage(location.href),
        identity: CourseUrl.identity(location.href),
        visibility: (function () {
          try {
            return { state: document.visibilityState, hasFocus: document.hasFocus() };
          } catch (e) {
            return null;
          }
        })(),
      },
      state: snapshot(),
      jobDiagnosis: jobDiagnosis,
      stats: detail.stats,
      inaccessible: detail.inaccessible.map(function (item) {
        return {
          depth: item.depth,
          reason: item.reason,
          src: String(item.src || '').slice(0, 160),
        };
      }),
      documents: detail.documents.map(function (entry) {
        let frameSrc = '';
        try {
          frameSrc = entry.frameEl ? Dom.frameUrl(entry.frameEl) : '(top)';
        } catch (e) {
          frameSrc = '';
        }
        return {
          depth: entry.depth,
          frameSrc: String(frameSrc).slice(0, 160),
          jobContainers: entry.doc.querySelectorAll('.ans-attach-ct').length,
          jobIcons: entry.doc.querySelectorAll('.ans-job-icon').length,
          iframes: entry.doc.querySelectorAll('iframe').length,
          videos: entry.doc.querySelectorAll('video').length,
        };
      }),
      jobs: detail.jobs.map(function (job) {
        return {
          id: job.id,
          stableKey: job.stableKey,
          type: job.type,
          state: job.state,
          stateBy: job.stateBy,
          stateLabel: job.stateLabel,
          title: job.title,
          hasVideo: !!CourseTree.findVideoInJob(job),
          skippedAsPending: R.pendingConfirm.has(job.stableKey),
        };
      }),
      catalog: {
        rootSelector: catalog.rootSelector,
        leaves: progress.total,
        firstLayer: progress.firstLayerCount,
        pending: progress.pending,
        unknown: progress.unknown,
        summary: summary,
        activeIndex: catalog.items.findIndex(function (el) {
          return CourseTree.readCatalogPending && el.classList && el.classList.contains(SEL.catalogActiveClass);
        }),
      },
      taskTabs: tabs,
      currentVideo: video
        ? {
            id: video.id || '',
            className: String(video.className || ''),
            info: VideoCtl.info(video),
          }
        : null,
      selectorsUsed: SEL,
    };
  }

  return {
    setHooks(hooks) {
      R.hooks = hooks || {};
    },
    start,
    pause,
    resume,
    stop,
    keepWaiting,
    skipAwaiting,
    // ---- 弹题（阶段 D1）----
    applyQuizSuggestion(options) {
      if (typeof QuizRunner === 'undefined') return false;
      return QuizRunner.applySuggestion(options);
    },
    submitQuiz() {
      if (typeof QuizRunner === 'undefined') return false;
      return QuizRunner.submit();
    },
    dismissQuiz() {
      if (typeof QuizRunner === 'undefined') return false;
      return QuizRunner.dismiss();
    },
    quizSnapshot() {
      return typeof QuizRunner !== 'undefined' ? QuizRunner.snapshot() : null;
    },
    async refreshProgress(force){
      const token=R.runToken;
      const live=CourseTree.catalogProgress();
      const result=force&&typeof CourseTree.refreshCatalog==='function'?await CourseTree.refreshCatalog(true):{ok:live.ok,source:'live-catalog'};
      if(!force&&typeof CourseTree.refreshCatalog==='function')CourseTree.refreshCatalog(false).catch(()=>{});
      if(!isStale(token)&&R.running&&sm.state()==='needsReview'&&R.reviewCatalogSignature!==JSON.stringify(CourseTree.catalogProgress().items)){resume();return result;}
      if (!isStale(token)) reconcilePlayback();
      if(handleVisibleQuiz(token, VideoCtl.current()))return result;
      if(!['live','reading'].includes(R.currentJob?.type)&&!isStale(token)&&R.running&&sm.state()==='playing'&&Config.get('advanceOnPlatformComplete')!==false&&(CourseTree.currentCatalogComplete?.()||(R.currentJob?.container?.isConnected&&CourseTree.readJobState(R.currentJob.container).state==='finished'))){
        const video=VideoCtl.current();stopWatchdog();VideoCtl.detach();if(video)video.pause();
        Log.info('平台已确认当前视频任务完成，停止播放并检查本章后续任务');sm.go('settling','platform-confirmed');sm.go('advancing','platform-confirmed');goAdvance(token);
      }
      return result;
    },
    reconcilePlayback,
    diagnose,
    snapshot,
    evaluateCompletion,
    isRunning() {
      return R.running;
    },
    state() {
      return sm.state();
    },
    stateLabel() {
      return sm.label();
    },
    pendingKeys() {
      return Array.from(R.pendingConfirm);
    },
  };
})();
