// ---------------------------------------------------------------------------
// quiz-runner.js —— 视频弹题编排（阶段 D1）
//
// 流程：检测 → 解析 → 请求模型 → 展示建议 → 用户确认勾选 → 用户提交 → 等题目消失 → 交还播放
//
// 安全与成本约束：
//   - 使用 MutationObserver 与低频检查，桌面端仅截取当前题目
//   - 同一题目 hash 只请求一次（Llm 内部缓存 + 本模块 lastHash 双重去重）
//   - 桌面端自动提交需启用对应设置，并确认页面实际选中了模型返回的选项
//   - 无法识别 / 请求失败 → 进入 manual，不重试、不猜
//   - 识别不到题目时不会阻塞播放（由 Runner 决定恢复时机）
// ---------------------------------------------------------------------------
const QuizRunner = (function () {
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
    if (S.phase === PHASE.submitted && autoSubmitted && !continuedFeedback) {
      const continuation = SEL.quizContinueButton.map(selector => root.querySelector(selector)).find(button => button && Dom.isVisible(button));
      if (continuation) {
        continuedFeedback = Dom.click(continuation);
        if (continuedFeedback) return;
      }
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

      S.lastHash = question.hash;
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
      if(nativeVision){
        const questionId='video-quiz:'+question.hash;
        let image=await window.__cxHost.captureQuestion({questionId});
        if (!questionIsCurrent(question, token)) return discardResult(token);
        if (!image?.ok) {
          image = await window.__cxHost.captureQuestion({questionId,minWidth:1600});
          if (!questionIsCurrent(question, token)) return discardResult(token);
        }
        if(!image?.ok){console.info('CX_PLAYBACK quiz-capture-unavailable');throw new Error(image?.reason||'视频题目截图失败');}
        const response=await QuizVision.ask(image.dataUrl,questionId,question.options.map(o=>o.letter));
        if(response.ok){
          const checked=QuizModel.validateAnswer(question,{answer:response.answers,confidence:0,uncertain:false});
          result=checked.ok?{ok:true,payload:checked}:{ok:false,error:checked.errors.join('；')};
        }else result=response;
      }else result=await Llm.ask(question);
      if (!questionIsCurrent(question, token)) return discardResult(token);

      if (!result.ok) {
        S.phase = PHASE.manual;
        S.error = result.error || '模型未返回可用答案';
        Log.warn('弹题请求失败：' + S.error + '（不会重试同一题）');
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
      if (nativeVision && Config.get('quizAutoSubmit') === true && S.applied && questionIsCurrent(question, token)) {
        const selected = new Set(S.suggestion.letters);
        const options = QuizModel.parse(quizDocument).options;
        const verified = options.length === S.question.options.length && options.every(option =>
          QuizModel.isChecked(option) === selected.has(option.letter));
        if (verified) autoSubmitted = submit();
        if (!autoSubmitted) {
          S.phase = PHASE.manual;
          S.error = '未能确认视频弹题的勾选或提交按钮，请在网页检查';
          publish();
        }
      }
    } catch (e) {
      if (!isCurrent(token)) return;
      if (S.question && !questionIsCurrent(S.question, token)) return discardResult(token);
      S.phase = PHASE.manual;
      S.error = '弹题处理异常：' + (e && e.message);
      Log.error(S.error);
      publish();
    } finally {
      if (token === generation) handling = false;
    }
  }

  function discardResult(token) {
    if (!isCurrent(token)) return;
    resetState();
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
      if (!letters.has(option.letter) || QuizModel.isChecked(option) === true) continue;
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
    let button = null;
    for (const selector of SEL.quizSubmitButton) {
      try {
        const found = root ? root.querySelector(selector) : quizDocument.querySelector(selector);
        if (found && !found.disabled && found.getAttribute('aria-disabled') !== 'true') {
          button = found;
          break;
        }
      } catch (e) {
        /* ignore */
      }
    }
    if (!button) {
      // 视频弹题不一定有独立提交按钮（勾选即生效），此时不强行点击
      Log.warn('未找到提交按钮：该题型可能勾选即生效，请确认后手动继续');
      publish();
      return false;
    }

    if (!Dom.click(button)) {
      Log.warn('提交按钮点击失败');
      return false;
    }

    S.submitted = true;
    S.phase = PHASE.submitted;
    Log.info('已点击提交按钮');
    publish();
    return true;
  }

  // ---------- 人工处理 / 结束 ----------
  function dismiss() {
    S.phase = PHASE.manual;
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
  function start(doc = document, isActive = () => true) {
    if (running) return false;
    generation++;
    quizDocument = doc;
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
