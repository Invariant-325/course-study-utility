// ---------------------------------------------------------------------------
// preload.js —— 一个 preload 服务两种页面
//
//   file://  （控制面板）  → 暴露 __cxApp：窗口控制、网页控制、视觉调用、环境状态
//   http(s) （学习通网页） → 暴露 __cxHost：GM_* 适配层（KV / 代发请求 / 视觉）
//
// 两者都开 contextIsolation，不向页面暴露 require/process。
// ---------------------------------------------------------------------------
const { contextBridge, ipcRenderer } = require('electron');

const isAppUi = (() => {
  try {
    return String(location.protocol) === 'file:';
  } catch (e) {
    return false;
  }
})();

if (isAppUi) {
  contextBridge.exposeInMainWorld('__cxApp', {
    windowControl: (action) => ipcRenderer.invoke('window:control', action),
    onCourseChanged:callback=>{const listener=()=>callback();ipcRenderer.on('course:changed',listener);return()=>ipcRenderer.removeListener('course:changed',listener)},
    startCourseBatch: () => ipcRenderer.invoke('courses:batchStart'),
    onCourseBatchChanged: cb => ipcRenderer.on('courses:batchChanged', (_event,result) => cb(result)),
    coursesList: () => ipcRenderer.invoke('courses:list'),
    coursesRefresh: () => ipcRenderer.invoke('courses:refresh'),
    logout: () => ipcRenderer.invoke('account:logout'),
    courseOpen: id => ipcRenderer.invoke('courses:open', id),
    courseStatus: () => ipcRenderer.invoke('courses:status'),
    courseExams: () => ipcRenderer.invoke('course:exams'),
    courseCheck: (action) => ipcRenderer.invoke('course:check',action),
    courseCheckClock: () => ipcRenderer.invoke('course:check-clock'),
    onCourseCheckStage: cb => ipcRenderer.on('course:check-stage',(_event,stage)=>cb(stage)),
    courseStart: () => ipcRenderer.invoke('courses:start'),
    courseCancelStart: () => ipcRenderer.invoke('courses:cancel'),
    preferences: patch => ipcRenderer.invoke('app:preferences',patch),
    learningPreferences: patch => ipcRenderer.invoke('learning:preferences',patch),
    playbackState: () => ipcRenderer.invoke('playback:status'),
    manualQuiz: chapter => ipcRenderer.invoke('quiz:manual',chapter),manualQuizStatus:()=>ipcRenderer.invoke('quiz:manualStatus'),
    playbackCommand: action => ipcRenderer.invoke('playback:command',action),
    checkUpdates: () => ipcRenderer.invoke('app:updates'),
    openExternal: url => ipcRenderer.invoke('app:external',url),
    // 网页控制
    goto: (url) => ipcRenderer.invoke('web:goto', url),
    toggleWeb: (force) => ipcRenderer.invoke('web:toggle', force),
    webVisible: () => ipcRenderer.invoke('web:visible'),

    home: () => ipcRenderer.invoke('web:home'),
    reload: () => ipcRenderer.invoke('web:reload'),
    back: () => ipcRenderer.invoke('web:back'),
    evalMain: (code) => ipcRenderer.invoke('web:eval', code),
    evalQuiz: (code) => ipcRenderer.invoke('web:evalQuiz', code),

    // 视觉
    askVision: (payload) => ipcRenderer.invoke('vision:ask', payload),
    visionStatus: () => ipcRenderer.invoke('vision:status'),

    // 模型设置（普通用户只需填 API Key）
    setModelKey: (key) => ipcRenderer.invoke('model:setKey', key),
    clearModelKey: () => ipcRenderer.invoke('model:clearKey'),
    testModel: () => ipcRenderer.invoke('model:test'),

    // 课程总览与待办队列
    courseOverview: () => ipcRenderer.invoke('course:overview'),
    openChapter: chapter => ipcRenderer.invoke('course:openChapter',chapter),
    refreshProgress: () => ipcRenderer.invoke('course:refreshProgress'),
    tasksList: () => ipcRenderer.invoke('tasks:list'),
    tasksAdd: (task) => ipcRenderer.invoke('tasks:add', task),
    tasksUpdate: (id, patch) => ipcRenderer.invoke('tasks:update', id, patch),
    tasksRemove: (id) => ipcRenderer.invoke('tasks:remove', id),
    tasksSave: (list) => ipcRenderer.invoke('tasks:save', list),

    // 统计与通知
    statsGet: () => ipcRenderer.invoke('stats:get'),
    statsRecord: (delta) => ipcRenderer.invoke('stats:record', delta),
    notify: (payload) => ipcRenderer.invoke('app:notify', payload),

    // 运行状态（页面/标题）
    pageInfo: () => ipcRenderer.invoke('web:info'),
    appInfo: () => ipcRenderer.invoke('app:info'),

    // 夜间静默模式
    nightSchedule: (delayMs) => ipcRenderer.invoke('night:schedule', delayMs),
    nightCancel: () => ipcRenderer.invoke('night:cancel'),
    nightStatus: () => ipcRenderer.invoke('night:status'),
    setMuted: (muted) => ipcRenderer.invoke('app:setMuted', muted),
    onNight: (cb) => {
      const handler = (_e, state) => {
        try {
          cb(state);
        } catch (err) {
          /* ignore */
        }
      };
      ipcRenderer.on('night:changed', handler);
      return () => ipcRenderer.removeListener('night:changed', handler);
    },

    // KV（面板保存设置）
    kvGet: (key, fallback) => {
      try {
        return ipcRenderer.sendSync('kv:get', String(key), fallback);
      } catch (e) {
        return fallback;
      }
    },
    kvSet: (key, value) => ipcRenderer.send('kv:set', String(key), value),

    onLog: (cb) => {
      const handler = (_e, line) => {
        try {
          cb(line);
        } catch (err) {
          /* ignore */
        }
      };
      ipcRenderer.on('ui:log', handler);
      return () => ipcRenderer.removeListener('ui:log', handler);
    },
  });
} else {
  contextBridge.exposeInMainWorld('__cxHost', {
    studyTask:request=>ipcRenderer.invoke('study:resource',request),
    captureQuestion:request=>ipcRenderer.invoke('quiz:capture',request),
    chapterQuiz:request=>ipcRenderer.invoke('quiz:chapter',request),
    kvGet(key, fallback) {
      try {
        return ipcRenderer.sendSync('kv:get', String(key), fallback);
      } catch (e) {
        return fallback;
      }
    },
    kvSet(key, value) {
      try {
        ipcRenderer.send('kv:set', String(key), value);
        return true;
      } catch (e) {
        return false;
      }
    },
    xhr(options) {
      return ipcRenderer.invoke('net:xhr', options);
    },
    askVision(payload) {
      return ipcRenderer.invoke('vision:ask', payload);
    },
    visionStatus() {
      return ipcRenderer.invoke('vision:status');
    },
    registerMenu(label) {
      try {
        ipcRenderer.send('menu:register', String(label));
      } catch (e) {
        /* ignore */
      }
    },
  });

  // Sandboxed subframes have no Electron preload bridge. Relay only the fixed
  // course API from platform frames; never expose require or enable Node there.
  if (window === window.top && /(^|\.)(chaoxing|xuexitong)\.com$/i.test(location.hostname)) {
    window.addEventListener('message', async event => {
      const data = event.data;
      let origin;
      try { origin = new URL(event.origin); } catch { return; }
      if (!/^https?:$/.test(origin.protocol) || !/(^|\.)(chaoxing|xuexitong)\.com$/i.test(origin.hostname)) return;
      if(event.source&&data?.channel==='cx-course-progress'){ipcRenderer.send('course:domChanged');return;}
      if (event.source === window || !event.source || !data || data.channel !== 'cx-host-request') return;
      if (typeof data.id !== 'string' || data.id.length > 100 || !Array.isArray(data.args)) return;
      const channels = { askVision: 'vision:ask', visionStatus: 'vision:status', chapterQuiz:'quiz:chapter', captureQuestion:'quiz:capture', studyTask:'study:resource', xhr: 'net:xhr' };
      try {
        let result;
        if (data.method === 'kvSet') {
          ipcRenderer.send('kv:set', String(data.args[0]), data.args[1]); result = true;
        } else {
          if (!Object.prototype.hasOwnProperty.call(channels, data.method)) return;
          result = await ipcRenderer.invoke(channels[data.method], ...data.args);
        }
        event.source.postMessage({ channel: 'cx-host-reply', id: data.id, result }, event.origin);
      } catch {
        try { event.source.postMessage({ channel: 'cx-host-reply', id: data.id, error: 'App 调用失败' }, event.origin); } catch {}
      }
    });
  }
}

if(!isAppUi&&/(^|\.)(chaoxing|xuexitong)\.com$/i.test(location.hostname)){
 let progressTimer;
 const notify=()=>{clearTimeout(progressTimer);progressTimer=setTimeout(()=>ipcRenderer.send('course:domChanged'),100)};
 const observe=()=>{if(!document.body)return;const catalog='#coursetree,.posCatalog_level,.chapter_item,.chapter-item,.catalog_item,.catalog-item';new MutationObserver(changes=>{if(changes.some(change=>{const element=change.target.nodeType===1?change.target:change.target.parentElement;return element?.closest(catalog)||[...change.addedNodes].some(n=>n.nodeType===1&&(n.matches?.(catalog)||n.querySelector?.(catalog)));}))notify();}).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['class','title','aria-label','data-pending','data-unfinished']});notify();};
 if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',observe,{once:true});else observe();
}
