// ---------------------------------------------------------------------------
// quiz-runner.js —— 视频弹题编排（阶段 D1）
//
// 流程：检测 → 解析 → 请求模型 → 展示建议 → 用户确认勾选 → 用户提交 → 等题目消失 → 交还播放
//
// 安全与成本约束：
//   - 使用 MutationObserver 与低频检查，桌面端仅截取当前题目
//   - 同一题目去重，只有平台明确判错才尝试不同答案
//   - 桌面端自动提交需启用对应设置，并确认页面实际选中了模型返回的选项
//   - 无法识别 / 请求失败 → 进入 manual，不重试、不猜
//   - 识别不到题目时不会阻塞播放（由 Runner 决定恢复时机）
// ---------------------------------------------------------------------------
const QuizRunner = (function () {
  const MAX_WRONG_RETRIES = 2;
  const RESULT_TIMEOUT_MS = 12000;
  const PHASE = {
    idle: 'idle',
    detecting: 'detecting',
    requesting: 'requesting',
    suggested: 'suggested',
    manual: 'manual',
    submitted: 'submitted',
    resolved: 'resolved',
  };

  const S = {
    phase: PHASE.idle,
    question: null,
    suggestion: null,
    error: '',
    lastHash: '',
    applied: false,
    submitted: false,
    startedAt: 0,
    manualReview: false,
    retryable: false,
  };

  let hooks = {};
  let observer = null;
  let fallbackTimer = null;
  let debounceTimer = null;
  let missingStreak = 0;
  let running = false;
  let handling = false;
  let quizDocument = document;
  let contextIsCurrent = () => true;
  let generation = 0;
  let parseWaitSince = 0;
  let autoSubmitted = false;
  let pendingSubmission = null;
  let retry = { hash: '', rejected: [] };
  let replayRetry = null;
  let chapter = '';
  let continuedFeedback = false;

  function publish() {
    if (hooks.onUpdate) {
      try {
        hooks.onUpdate(snapshot());
      } catch (e) {
        /* ignore */
      }
    }
  }

  function snapshot() {
    return {
      phase: S.phase,
      question: S.question
        ? {
            type: S.question.type,
            typeLabel: QuizModel.TYPE_LABELS[S.question.type] || '未知题型',
            stem: S.question.stem,
            options: S.question.options.map(function (option) {
              return { letter: option.letter, text: option.text };
            }),
            hash: S.question.hash,
          }
        : null,
      suggestion: S.suggestion,
      error: S.error,
      manualReview: S.manualReview,
      retryable: S.retryable,
      applied: S.applied,
      submitted: S.submitted,
      ai: Llm.stats(),
      llmConfig: (function () {
        const nativeVision=!!window.__cxHost;
      const cfg = nativeVision ? QuizVision.readConfig() : Llm.readConfig();
        return {
          enabled: cfg.enabled,
          mode: cfg.mode,
          model: cfg.model,
          proxyUrl: cfg.proxyUrl,
          hasKey: !!cfg.apiKey,
        };
      })(),
    };
  }

  function resetState() {
    S.phase = PHASE.idle;
    S.question = null;
    S.suggestion = null;
    S.error = '';
    S.lastHash = '';
    S.applied = false;
    S.submitted = false;
    S.manualReview = false;
    S.retryable = false;
    pendingSubmission = null;
    retry = {hash:'',rejected:[]};
    autoSubmitted = false;
    continuedFeedback = false;
    S.startedAt = Date.now();
    missingStreak = 0;
    handling = false;
  }

  function stopTimers() {
    if (observer) {
      try {
        observer.disconnect();
      } catch (e) {
        /* ignore */
      }
      observer = null;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function isCurrent(token = generation) {
    return running && token === generation && contextIsCurrent();
  }

  function questionIsCurrent(question, token) {
    if (!isCurrent(token)) return false;
    const current = QuizModel.parse(quizDocument);
    return current.ok && current.root === question.root && current.hash === question.hash;
  }

  function shown(root, selector) {
    return [...root.querySelectorAll(selector)].find(Dom.isVisible);
  }

  function actionable(root, selector) {
    return [...root.querySelectorAll(selector)].find(element =>
      Dom.isVisible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true');
  }

  function answerKey(letters) {
    return letters.slice().sort().join(',');
  }

  function requireReview(message) {
    pendingSubmission = null;
    S.phase = PHASE.manual;
    S.manualReview = true;
    S.retryable = false;
    S.error = message;
    publish();
  }

  function handleWrongAnswer(root, attempt) {
    if (attempt.replaying) return;
    const current = QuizModel.parse(quizDocument);
    if (!current.ok || current.hash !== attempt.hash) {
      requireReview('视频弹题答错后题目已变化，请打开网页确认');
      return;
    }
    if (!attempt.letters.length) {
      requireReview('平台提示答错，但未能确认上一组选项，请打开网页重答');
      return;
    }
    const key = answerKey(attempt.letters);
    if (!retry.rejected.some(letters => answerKey(letters) === key)) retry.rejected.push(attempt.letters);
    if (Config.get('quizGateEnabled') !== true || Config.get('quizAutoSubmit') !== true ||
        retry.rejected.length > MAX_WRONG_RETRIES) {
      requireReview('视频弹题答错，请打开网页核对并重答');
      return;
    }

    const submitButton = actionable(root, SEL.quizSubmitButton.join(','));
    const replay = actionable(root, SEL.quizReplay);
    if (!submitButton && replay) {
      replayRetry = {doc:quizDocument,chapter,attempts:retry};
      attempt.replaying = true;
      attempt.startedAt = Date.now();
      S.error = '答错后平台要求回看，正在回看后重答';
      if (!Dom.click(replay)) {
        replayRetry = null;
        requireReview('平台要求回看，请打开网页点击回看');
      } else publish();
      return;
    }
    if (!submitButton) {
      requireReview('平台未开放直接重答，请打开网页查看答错后的操作');
      return;
    }

    pendingSubmission = null;
    S.lastHash = '';
    S.phase = PHASE.detecting;
    S.error = '平台提示答错，正在重新作答';
    S.suggestion = null;
    publish();
    void handleQuestion();
  }

  function inspectSubmission(root) {
    const attempt = pendingSubmission;
    if (!attempt) return;
    const waiting = shown(root, SEL.quizSubmitting);
    if (waiting) attempt.sawBusy = true;
    const wrong = shown(root, SEL.quizRetryWrong);
    if (!waiting && !attempt.replaying) {
      // A visible error from the previous attempt is only new after the
      // platform's submitting indicator has completed another cycle.
      if (wrong && (!attempt.hadWrong || attempt.sawBusy)) {
        handleWrongAnswer(root, attempt);
        return;
      }
      const next = !wrong && actionable(root, SEL.quizContinueButton.join(','));
      if (next && !continuedFeedback && (continuedFeedback = Dom.click(next))) return;
    }
    if (Date.now() - attempt.startedAt > RESULT_TIMEOUT_MS) {
      if (attempt.replaying) replayRetry = null;
      requireReview('未收到明确的弹题结果，请打开网页确认');
    }
  }

  // ---------- 检测 ----------
  function detectAndHandle() {
    if (!isCurrent() || handling) return;
    const root = QuizModel.findRoot(quizDocument);

    if (!root) {
      missingStreak++;
      // 连续两次看不到题目才认定结束，避免渲染抖动误判
      if (missingStreak >= 2 && S.phase !== PHASE.idle && S.phase !== PHASE.resolved) {
        resolve('quiz-gone');
      }
      return;
    }

    missingStreak = 0;
    if (S.phase === PHASE.submitted && autoSubmitted) {
      inspectSubmission(root);
      if (S.phase !== PHASE.submitted || handling) return;
    }
    if ([PHASE.suggested, PHASE.manual, PHASE.submitted].includes(S.phase)) {
      const next = QuizModel.parse(quizDocument);
      if (!next.ok || next.hash === S.lastHash) return;
      S.phase = PHASE.detecting;
      S.suggestion = null;
      parseWaitSince = 0;
    }
    handleQuestion();
  }

  function scheduleDetect() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      detectAndHandle();
    }, 400);
  }

  async function handleQuestion() {
    if (handling) return;
    handling = true;
    const token = generation;
    try {
      const question = QuizModel.parse(quizDocument);

      if (!question.ok) {
        parseWaitSince ||= Date.now();
        if (window.__cxHost && Date.now() - parseWaitSince < 4000) return;
        S.phase = PHASE.manual;
        S.retryable = true;
        const detail = ({'no-options':'未找到可读选项','unknown-type':'无法确认选项类型','no-stem':'题干尚未加载','too-few-options':'选项不完整','empty-option-text':'选项文字尚未加载'})[question.reason] || '题目结构无法识别';
        S.error = '视频弹题：' + detail;
        console.info('CX_PLAYBACK quiz-parse-unavailable');
        S.question = null;
        Log.warn(S.error + '，已转人工处理');
        publish();
        return;
      }

      if (question.hash === S.lastHash) {
        return; // 同一题不重复处理
      }

      if (retry.hash !== question.hash) {
        retry = {hash:question.hash,rejected:[]};
        if (replayRetry?.attempts.hash === question.hash) retry = replayRetry.attempts;
        replayRetry = null;
      }
      S.lastHash = question.hash;
      S.manualReview = false;
      S.retryable = false;
      S.question = question;
      S.suggestion = null;
      S.applied = false;
      S.submitted = false;
      S.error = '';
      autoSubmitted = false;
      continuedFeedback = false;

      const nativeVision=!!window.__cxHost;
      if (nativeVision && Config.get('quizGateEnabled') !== true) {
        S.phase = PHASE.manual;
        S.error = '已检测到视频弹题，自动做题未开启';
        publish();
        return;
      }
      const cfg = nativeVision ? QuizVision.readConfig() : Llm.readConfig();
      if (!cfg.enabled) {
        S.phase = PHASE.manual;
        S.error = 'AI 未开启（面板里打开"AI 弹题"并配置模型后才调用）';
        Log.info('检测到弹题，但 AI 未开启：' + question.stem.slice(0, 40));
        publish();
        return;
      }

      S.phase = PHASE.requesting;
      publish();
      Log.info('检测到弹题，请求模型：' + question.stem.slice(0, 40));

      let result;
      const rejected = retry.rejected;
      if (nativeVision && rejected.length && question.type === QuizModel.TYPES.judge && question.options.length === 2) {
        const remaining = question.options.filter(option => !rejected.some(letters => answerKey(letters) === option.letter));
        if (remaining.length !== 1) return requireReview('判断题的两个选项都已被平台判错，请打开网页确认');
        result = {ok:true,payload:QuizModel.validateAnswer(question,{answer:[remaining[0].letter]})};
      } else if(nativeVision){
        const questionId='video-quiz:'+question.hash;
        let image=await window.__cxHost.captureQuestion({questionId});
        if (!questionIsCurrent(question, token)) return discardResult(token);
        if (!image?.ok) {
          image = await window.__cxHost.captureQuestion({questionId,minWidth:1600});
          if (!questionIsCurrent(question, token)) return discardResult(token);
        }
        if(!image?.ok){console.info('CX_PLAYBACK quiz-capture-unavailable');throw new Error(image?.reason||'视频题目截图失败');}
        const response=await QuizVision.ask(image.dataUrl,questionId,question.options.map(o=>o.letter), rejected);
        if(response.ok){
          const checked=QuizModel.validateAnswer(question,{answer:response.answers,confidence:0,uncertain:false});
          result=checked.ok?{ok:true,payload:checked}:{ok:false,error:checked.errors.join('；')};
        }else result=response;
      }else result=await Llm.ask(question);
      if (!questionIsCurrent(question, token)) return discardResult(token);

      if (result.ok && rejected.some(letters => answerKey(letters) === answerKey(result.payload.letters))) {
        return requireReview('模型仍给出了平台判错的答案，请打开网页重答');
      }
      if (!result.ok) {
        if (rejected.length) return requireReview(result.error || '重答时未取得新的答案，请打开网页确认');
        S.phase = PHASE.manual;
        S.error = result.error || '模型未返回可用答案';
        S.retryable = !/MISSING_CREDENTIAL|HTTP_(400|401|402|403|404)|未配置.*密钥/.test(S.error);
        Log.warn('弹题请求失败：' + S.error);
        publish();
        return;
      }

      S.suggestion = result.payload;
      S.phase = PHASE.suggested;
      Log.info(
        '建议答案：' +
          result.payload.letters.join(',') +
          '（confidence=' + result.payload.confidence.toFixed(2) +
          (result.payload.uncertain ? '，模型自述不确定' : '') + '）'
      );
      publish();

      if (Config.get('quizAutoApply') === true) {
        applySuggestion({ silent: true });
      }
      if (nativeVision && Config.get('quizGateEnabled') === true && Config.get('quizAutoSubmit') === true && questionIsCurrent(question, token)) {
        const selected = new Set(S.suggestion.letters);
        const options = QuizModel.parse(quizDocument).options;
        const verified = S.applied && options.length === S.question.options.length && options.every(option =>
          QuizModel.isChecked(option) === selected.has(option.letter));
        if (verified) autoSubmitted = submit();
        if (!autoSubmitted) requireReview('未能确认视频弹题的勾选或提交按钮，请打开网页检查');
      }
    } catch (e) {
      if (!isCurrent(token)) return;
      if (S.question && !questionIsCurrent(S.question, token)) return discardResult(token);
      if (retry.rejected.length) return requireReview('重答失败，请打开网页确认');
      S.phase = PHASE.manual;
      S.retryable = true;
      S.error = '弹题处理异常：' + (e && e.message);
      Log.error(S.error);
      publish();
    } finally {
      if (token === generation) handling = false;
    }
  }

  function discardResult(token) {
    if (!isCurrent(token)) return;
    const attempts = retry;
    resetState();
    retry = attempts;
    S.phase = PHASE.detecting;
    publish();
  }

  // ---------- 应用建议（仅勾选）----------
  function applySuggestion(options) {
    const silent = options && options.silent;
    if (!S.question || !S.suggestion) {
      if (!silent) Log.warn('当前没有可应用的建议');
      return false;
    }

    if (!questionIsCurrent(S.question)) return false;
    const letters = new Set(S.suggestion.letters);
    let clicked = 0;

    const question = S.question;
    for (const option of QuizModel.parse(quizDocument).options) {
      if (!questionIsCurrent(question)) return false;
      const checked = QuizModel.isChecked(option) === true;
      const wanted = letters.has(option.letter);
      if (checked === wanted || (!wanted && !(retry.rejected.length && question.type === QuizModel.TYPES.multiple))) continue;
      const target = option.input || option.box;
      if (!target) continue;
      if (Dom.click(target)) clicked++;
    }

    if (!questionIsCurrent(question)) return false;
    S.applied = QuizModel.parse(quizDocument).options.some(option => letters.has(option.letter) && QuizModel.isChecked(option) === true);
    Log.info('已应用建议（勾选 ' + clicked + ' 项）');
    publish();
    return S.applied;
  }

  // ---------- 提交（必须显式调用）----------
  function submit() {
    if (!S.question) {
      Log.warn('当前没有题目可提交');
      return false;
    }
    if (S.submitted) {
      Log.warn('该题已提交过');
      return false;
    }

    const root = S.question.root;
    if (!questionIsCurrent(S.question)) return false;
    const button = actionable(root, SEL.quizSubmitButton.join(','));
    if (!button) {
      // 视频弹题不一定有独立提交按钮（勾选即生效），此时不强行点击
      Log.warn('未找到提交按钮：该题型可能勾选即生效，请确认后手动继续');
      publish();
      return false;
    }

    const attempt = {
      hash:S.question.hash,
      letters:QuizModel.parse(quizDocument).options.filter(option=>QuizModel.isChecked(option)===true).map(option=>option.letter),
      hadWrong:!!shown(root, SEL.quizRetryWrong),
      sawBusy:false,
      startedAt:Date.now()
    };
    if (!Dom.click(button)) {
      Log.warn('提交按钮点击失败');
      return false;
    }

    attempt.sawBusy = !!shown(root, SEL.quizSubmitting);
    pendingSubmission = attempt;
    S.submitted = true;
    S.phase = PHASE.submitted;
    Log.info('已点击提交按钮');
    publish();
    return true;
  }

  // ---------- 人工处理 / 结束 ----------
  function dismiss() {
    S.phase = PHASE.manual;
    S.retryable = false;
    S.error = '已转人工处理，脚本不再对该题调用模型';
    publish();
    return true;
  }

  function resolve(reason) {
    if (S.phase === PHASE.resolved) return;
    S.phase = PHASE.resolved;
    stopTimers();
    running = false;
    Log.info('弹题流程结束（' + (reason || 'resolved') + '）');
    publish();
    if (hooks.onResolved) {
      try {
        hooks.onResolved(reason || 'resolved');
      } catch (e) {
        /* ignore */
      }
    }
  }

  // ---------- 生命周期 ----------
  function start(doc = document, isActive = () => true, chapterKey = '') {
    if (running) return false;
    generation++;
    quizDocument = doc;
    chapter = chapterKey;
    if (replayRetry && (replayRetry.doc !== doc || replayRetry.chapter !== chapter)) replayRetry = null;
    contextIsCurrent = isActive;
    parseWaitSince = 0;
    resetState();
    running = true;
    S.phase = PHASE.detecting;
    publish();

    try {
      const target = quizDocument.body || quizDocument.documentElement;
      observer = new MutationObserver(function () {
        scheduleDetect();
      });
      observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
    } catch (e) {
      Log.warn('MutationObserver 不可用，改用低频检查');
    }

    // 兜底：MutationObserver 可能在 iframe 内部变化时收不到
    fallbackTimer = setInterval(detectAndHandle, 500);
    detectAndHandle();
    Log.info('开始监听视频弹题');
    return true;
  }

  function stop() {
    replayRetry = null;
    generation++;
    running = false;
    stopTimers();
    if (S.phase !== PHASE.resolved) S.phase = PHASE.idle;
    publish();
  }

  return {
    setHooks(next) {
      hooks = next || {};
    },
    start,
    stop,
    snapshot,
    applySuggestion,
    submit,
    dismiss,
    resolve,
    PHASE,
    isRunning() {
      return running;
    },
  };
})();
