const {withDeadline}=require('./playback-deadline.cjs');
const { PORTAL_URL, isPlatformUrl, isAllowedNavigationUrl, isLandingUrl, securePortalReturn, clickCourseMenu } = require('./browser-policy.cjs');

function createCourseBrowser({ win, WebContentsView, ses, preload, inject, log, defaultMuted = false }) {
  const pages = [];
  let active, closing = false, resetting = false, pinnedStudy = null;
  const states = new WeakMap();
  const blocked = (value,stage) => {
    if(active)states.get(active).error='已阻止不受信任的网页：仅允许 HTTPS 平台页面';
    log('navigation-blocked');
    // Authentication redirects can carry credentials in their query or path.
    // Keep only the scheme and host in the local diagnostic log.
    try {
      const url=new URL(value);
      log('navigation-blocked-detail: '+stage+' '+url.protocol+' '+(url.hostname||'(no host)'));
    } catch {log('navigation-blocked-detail: '+stage+' invalid-url');}
  };
  // Request-level guard also covers loadURL(), HTTP redirects and iframe loads.
  // It is installed once on this dedicated platform session, not on the UI or
  // the user's browser. Images/video CDN requests are not treated as documents.
  ses.webRequest.onBeforeRequest({urls:['<all_urls>']},(details,callback)=>{
    const documentRequest=details.resourceType==='mainFrame'||details.resourceType==='subFrame';
    const secureReturn=documentRequest&&details.method==='GET'&&securePortalReturn(details.url,details.webContents?.getURL());
    if(secureReturn){log('login-return-upgraded');callback({redirectURL:secureReturn});return;}
    const cancel=documentRequest&&details.url!=='about:blank'&&details.url!=='about:srcdoc'&&!isAllowedNavigationUrl(details.url);
    if(cancel)blocked(details.url,'document-request');callback({cancel});
  });
  // 默认不展示网页内容：全程在后台运行，需要登录/扫码时才临时显示
  let viewVisible = false;
  const SIDEBAR_W = 280;
  function layout() {
    if (!active || win.isDestroyed()) return;
    const b = win.getContentBounds();
    // 显示时占右侧内容区，不盖住自绘侧栏
    active.setBounds({
      x: SIDEBAR_W,
      y: 48,
      width: Math.max(200, b.width - SIDEBAR_W),
      height: Math.max(200, b.height - 48),
    });
    active.setVisible(viewVisible);
  }
  function setViewVisible(v) {
    viewVisible = !!v;
    if (active) {
      active.setVisible(viewVisible);
      if (viewVisible) layout();
    }
    return viewVisible;
  }
  function isViewVisible() {
    return viewVisible;
  }
  function activate(page) {
    if (active) { active.setVisible(false); win.contentView.removeChildView(active); }
    active = page;
    win.contentView.addChildView(page);
    layout();
    page.webContents.invalidate();
  }
  function dispose(page) {
    clearTimeout(states.get(page).routeTimer);
    const index = pages.indexOf(page);
    if (index >= 0) pages.splice(index, 1);
    if (active === page) {
      if (!win.isDestroyed()) win.contentView.removeChildView(page);
      active = null;
      if (!closing && pages.length) activate(pages[pages.length - 1]);
    }
    if (!page.webContents.isDestroyed()) page.webContents.close();
  }
  async function load(page, url) {
    if (resetting) return {ok:false,error:'正在退出登录'};
    if (!isAllowedNavigationUrl(url)) {blocked(url,'load');return { ok: false, error: '仅允许打开 HTTPS 平台页面' };}
    const state = states.get(page);
    state.error = '';
    const request = (state.loadRequest || 0) + 1;
    state.loadRequest = request;
    try {
      const done = await withDeadline(page.webContents.loadURL(url).then(() => true), 15000, false);
      if (done) return {ok:true};
      if (!page.webContents.isDestroyed() && state.loadRequest === request) {
        page.webContents.stop();
        state.error = '课程页面加载超时，可重新打开课程';
      }
      return {ok:false,error:'课程页面加载超时，可重新打开课程'};
    }
    catch (e) {
      if (e.code === 'ERR_ABORTED') return { ok: true };
      state.error = '页面加载失败：' + (e.code || 'NETWORK_ERROR') + '，可点击刷新重试';
      return { ok: false, error: state.error };
    }
  }
  async function afterLoad(page) {
    const wc = page.webContents;
    if (wc.isDestroyed()) return;
    const state = states.get(page);
    state.error = '';
    state.lastGood = wc.getURL();
    if (page === active) { layout(); wc.invalidate(); }
    inject(wc);
    await routeToCourses(page);
  }
  async function routeToCourses(page) {
    const wc = page.webContents;
    const state = states.get(page);
    if (closing || page !== active || wc.isDestroyed() || !isLandingUrl(wc.getURL()) || state.menuOpened || state.routing) return;
    const epoch = state.epoch;
    state.routing = true;
    try {
      const clicked = await wc.executeJavaScript('(' + clickCourseMenu.toString() + ')()', true);
      if (wc.isDestroyed() || state.epoch !== epoch) return;
      state.menuOpened = clicked;
      if (!clicked && ++state.routeAttempts < 12) {
        clearTimeout(state.routeTimer);
        state.routeTimer = setTimeout(() => routeToCourses(page).catch(() => log('course-menu-unavailable')), 500);
      }
    } finally { state.routing = false; }
  }
  function create(options = {}, opener = null) {
    const page = new WebContentsView({ ...(options.webContents ? {webContents: options.webContents} : {}), webPreferences: { ...options.webPreferences,
      session: ses, preload, contextIsolation: true, nodeIntegration: false,webSecurity:true,allowRunningInsecureContent:false,
      nodeIntegrationInSubFrames: false, sandbox: true, backgroundThrottling: false } });
    page.webContents.setAudioMuted(defaultMuted);
    page.setBackgroundColor('#ffffff');
    const wc = page.webContents;
    const state = { opener, error: '', lastGood: PORTAL_URL, routing: false, recovered: false,
      epoch: 0, menuOpened: false, routeAttempts: 0, routeTimer: null };
    states.set(page, state);
    pages.push(page);
    activate(page);
    wc.setWindowOpenHandler(({ url }) => {
      if (!isAllowedNavigationUrl(wc.getURL()) || (url !== 'about:blank' && !isAllowedNavigationUrl(url))) {blocked(url,'popup');return { action: 'deny' };}
      if (pages.length >= 12) return { action: 'deny' };
      // Preserve opener, POST, and delayed about:blank navigation. Chromium owns
      // navigation; manually loadURL(url) here loses all three.
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: {
        session: ses, preload, contextIsolation: true, sandbox: true,webSecurity:true,allowRunningInsecureContent:false,
        nodeIntegration: false, nodeIntegrationInSubFrames: false,
      } }, createWindow: opts => create(opts,page).webContents };
    });
    wc.on('will-navigate', (event, url) => {
      if (!isAllowedNavigationUrl(url) && !securePortalReturn(url,wc.getURL())) {event.preventDefault();blocked(url,'navigate');}
    });
    wc.on('will-frame-navigate',event=>{
      if(event.url!=='about:blank'&&event.url!=='about:srcdoc'&&!isAllowedNavigationUrl(event.url)&&!securePortalReturn(event.url,wc.getURL())){event.preventDefault();blocked(event.url,'frame');}
    });
    wc.on('will-redirect',(event,url)=>{
      const target=event.url||url;
      if(!isAllowedNavigationUrl(target)&&!securePortalReturn(target,wc.getURL())){event.preventDefault();blocked(target,'redirect');}
    });
    wc.on('certificate-error',(event,_url,_error,_certificate,callback)=>{
      event.preventDefault();states.get(page).error='网页证书验证失败，已拒绝连接';log('certificate-rejected');callback(false);
    });
    wc.on('did-start-navigation', (_e, _url, inPlace, mainFrame) => {
      if (!mainFrame || inPlace) return;
      clearTimeout(state.routeTimer);
      state.epoch++;
      state.menuOpened = false;
      state.routeAttempts = 0;
    });
    wc.on('console-message', (_event, _level, message) => {
      const eventCode = /^CX_PLAYBACK (media-deferred|recovering|background-pause|buffering-pause|quiz-parse-unavailable|quiz-capture-unavailable)$/.exec(typeof message === 'string' ? message : _level?.message)?.[1];
      if (eventCode && isAllowedNavigationUrl(wc.getURL())) log('[playback] ' + eventCode);
    });
    wc.on('did-finish-load', () => { log('web-page-loaded'); afterLoad(page).catch(() => log('web-ready-failed')); });
    wc.on('did-frame-finish-load', () => inject(wc));
    wc.on('did-navigate-in-page', () => inject(wc));
    wc.on('did-fail-load', (_e, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) { state.error = '页面加载失败（' + code + '），请刷新重试'; log('web-load-failed: ' + code); }
    });
    wc.on('render-process-gone', (_e, details) => {
      log('web-process-gone: ' + details.reason);
      state.error = '网页进程已退出，请刷新重试';
      if (!state.recovered && page === active && isPlatformUrl(state.lastGood)) {
        state.recovered = true;
        load(page, state.lastGood);
      }
    });
    wc.on('page-title-updated', () => { if (!win.isDestroyed()) win.setTitle('课程伴学工具'); });
    wc.on('destroyed', () => { if (!closing && pages.includes(page)) dispose(page); });
    return page;
  }
  create();
  win.on('resize', layout);
  win.on('restore', () => { layout(); if (active) active.webContents.invalidate(); });
  return {
    get view() { return active; },
    get studyView() { return pinnedStudy && pages.includes(pinnedStudy) ? pinnedStudy : active; },
    views() { return pages.filter(p=>!p.webContents.isDestroyed()); },
    resourceViews(parent,initialIds,target) { return pages.filter(page=>{if(page===parent||page===target)return true;if(initialIds.includes(page.webContents.id))return false;let p=page;for(let n=0;n<12;n++){p=states.get(p)?.opener;if(!p)return false;if(p===parent)return true;}return false;}); },
    pinStudy(page) { if(pages.includes(page))pinnedStudy=page; },
    finishStudyResource(parent,initialIds) { for(const page of this.resourceViews(parent,initialIds))if(page!==parent)dispose(page);if(pages.includes(parent))activate(parent);pinnedStudy=null; },
    setMuted(value) {defaultMuted=!!value;for(const p of pages)if(!p.webContents.isDestroyed())p.webContents.setAudioMuted(defaultMuted);},
    setVisible: setViewVisible,
    isVisible: isViewVisible,
    goto(url) { return load(active, url); },
    async reset(clearSession) {
      resetting = true;
      try {
        pinnedStudy = null;
        setViewVisible(false);
        for (const page of [...pages].reverse()) dispose(page);
        create();
        await clearSession();
      } finally { resetting = false; }
    },
    async home() {
      const state = states.get(active);
      if (isLandingUrl(active.webContents.getURL())) {
        state.menuOpened = false; state.routeAttempts = 0;
        await routeToCourses(active);
        return { ok: true };
      }
      return load(active, PORTAL_URL);
    },
    reload() { if (active.webContents.isCrashed()) return load(active, states.get(active).lastGood); active.webContents.reload(); return { ok: true }; },
    back() {
      const history = active.webContents.navigationHistory;
      const entries = history.getAllEntries();
      for (let i = history.getActiveIndex() - 1; i >= 0; i--) {
        if (isAllowedNavigationUrl(entries[i].url)) { history.goToIndex(i); layout(); return { ok: true }; }
      }
      if (pages.length > 1) { dispose(active); return { ok: true }; }
      return load(active, PORTAL_URL);
    },
    info() { const wc = active.webContents; return { url: wc.getURL(), title: wc.getTitle(), loading: wc.isLoading(), error: states.get(active).error, canGoBack: pages.length > 1 || wc.navigationHistory.canGoBack() }; },
    close() { closing = true; for (const page of [...pages].reverse()) dispose(page); },
  };
}
module.exports = { createCourseBrowser };
