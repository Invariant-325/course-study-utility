const {readFrame,withDeadline}=require('./playback-deadline.cjs');
const { createHash } = require('node:crypto');
const { isPlatformUrl } = require('./browser-policy.cjs');
const { catalogCode,refreshCatalogCode } = require('./page-catalog.cjs');
const {readCourseExams} = require('./course-exams.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function courseIdentity(url) {
  if (!isPlatformUrl(url)) return '';
  const params = new URL(url).searchParams;
  const course = params.get('courseid') || params.get('courseId');
  const clazz = params.get('clazzid') || params.get('clazzId') || '';
  return course ? JSON.stringify([course, clazz]) : '';
}

// These readers run in the platform's own renderer. No authentication result is
// fabricated and no course URL/signature is constructed by the application.
function readCourseLinks() {
  if (!/\/visit\/(?:interaction|courses)/i.test(location.pathname) && !document.querySelector('#courseList, .course-list, .courseList')) return [];
  return [...document.querySelectorAll('a[href]')].flatMap(a => {
    let u; try { u = new URL(a.href, location.href); } catch { return []; }
    if (!/(^|\.)(chaoxing|xuexitong)\.com$/i.test(u.hostname) || !/^https?:$/.test(u.protocol)) return [];
    if (!/\/(?:stucoursemiddle|mycourse\/stu|mycourse\/studentstudy)(?:\/|$)/i.test(u.pathname)) return [];
    if (!u.searchParams.get('courseid') && !u.searchParams.get('courseId')) return [];
    const card = a.closest('li[id^="course_"], .course, .course-card, .courseItem') || a;
    const title = card.querySelector('h3, h4, .course-name, .courseName, a[title]');
    const name = (title?.getAttribute('title') || title?.textContent || a.getAttribute('title') || a.textContent || card.querySelector('img')?.alt || '').replace(/\s+/g, ' ').trim();
    if (!name || /^(课程已结束|进入课程|查看课程)$/.test(name)) return [];
    const img=card.querySelector('img');let cover=img?.currentSrc||img?.getAttribute('data-original')||img?.getAttribute('data-src')||img?.src||'';try{if(cover)cover=new URL(cover,location.href).href}catch{cover=''};return [{ url: u.href, name: name.slice(0, 180),cover }];
  });
}
function readChallenge() {
  const text = (document.body?.innerText || '').slice(0, 20000);
  const face = /人脸验证|刷脸验证|人脸采集|请[^。\n]{0,50}(?:人脸|刷脸)/.test(text) || (/face|verify/i.test(location.hostname+location.pathname) && /人脸|刷脸/.test(text));
  const login = /扫码登录|扫描二维码登录/.test(text) || (/passport|login/i.test(location.hostname+location.pathname) && /学习通扫码/.test(text));
  if (!face && !login) return null;
  const candidates = [...document.querySelectorAll('canvas, img, svg')].filter(el => {
    const r = el.getBoundingClientRect();
    return r.width >= 100 && r.width <= 700 && r.height >= 100 && r.height <= 700 && r.width/r.height > .75 && r.width/r.height < 1.3 && getComputedStyle(el).visibility !== 'hidden';
  });
  const score = el => /qr|qrcode|code|face/i.test(el.id + ' ' + el.className + ' ' + (el.parentElement?.id || '') + ' ' + (el.getAttribute('src') || '')) ? 1 : 0;
  candidates.sort((a,b) => score(b)-score(a));
  const el = candidates[0];
  let image = null;
  if (el) {
    try {
      if (el.tagName === 'CANVAS') image = el.toDataURL('image/png');
      else if (el.tagName === 'IMG' && el.complete && el.naturalWidth) {
        const canvas = document.createElement('canvas'); canvas.width = el.naturalWidth; canvas.height = el.naturalHeight;
        canvas.getContext('2d').drawImage(el, 0, 0); image = canvas.toDataURL('image/png');
      }
    } catch { /* Cross-origin images use a native screenshot fallback. */ }
  }
  const r = el?.getBoundingClientRect();
  return { kind: face ? 'face' : 'login', image, source:el?.tagName==='IMG' ? el.currentSrc || el.src : null, rect: r ? {x:r.x,y:r.y,width:r.width,height:r.height} : null,
    viewport: {width:innerWidth,height:innerHeight}, expired: /二维码已过期|二维码失效|已失效/.test(text) };
}
function enterStudyPage() {
  const a = [...document.querySelectorAll('a[href]')].find(a => {
    try { const u = new URL(a.href, location.href); return /^https?:$/.test(u.protocol) && /(^|\.)(chaoxing|xuexitong)\.com$/i.test(u.hostname) && /\/mycourse\/studentstudy(?:\/|$)/i.test(u.pathname); } catch { return false; }
  });
  if (a) {a.click();return true;}
  // Some courses land on the activity page. Use its existing chapter menu.
  const menu=[...document.querySelectorAll('a,[role=button],[onclick]')].find(e=>{
    if(!/^章节$/.test((e.textContent||'').replace(/\s+/g,''))||!e.getClientRects().length)return false;
    const href=e.getAttribute('href');if(!href||/^(?:#|javascript:)/i.test(href))return true;
    try{const u=new URL(href,location.href);return u.protocol==='https:'&&/(^|\.)(chaoxing|xuexitong)\.com$/i.test(u.hostname)}catch{return false}
  });
  if(!menu)return false;menu.click();return true;
}

function createCoursePortal({ browser, interval = 1800,onActivity=()=>{},getStrategy=()=> 'auto', preparationTimeoutMs=25000 }) {
  const courses = new Map();
  let profile={name:'',avatar:''};
  let selected = '', pendingStart = false, busy = false, refreshBusy = false, stopped = false;
  let state = { phase:'loading', selected:'', verification:null, error:'', count:0 };
  const attempted = new Map();
  let openingSince=0, pendingSince=0, startGeneration=0;
  let preparationError='';
  function failPreparation(reason) {
    pendingStart=false;
    startGeneration++;
    preparationError=reason;
    state.phase='manual';
    state.error=reason;
  }
  function expirePreparation() {
    if(pendingStart&&!state.verification&&Date.now()-pendingSince>=preparationTimeoutMs){
      failPreparation('准备课程超时，可点击「重新检查本章」重试');
    }
  }
  function frames() {
    const wc = (browser.studyView||browser.view)?.webContents;
    if (!wc || wc.isDestroyed()) return [];
    const out = [], queue = [wc.mainFrame];
    while (queue.length && out.length < 100) { const f=queue.shift(); try { if(isPlatformUrl(f.url))out.push(f); queue.push(...f.frames); } catch {} }
    return out;
  }
  const read = (frame, fn) => readFrame(frame, '(' + fn.toString() + ')()', true);
  function remember(list) {
    for (const item of list) {
      if (!isPlatformUrl(item.url)) continue;
      const u = new URL(item.url), id = createHash('sha256').update([u.searchParams.get('courseid') || u.searchParams.get('courseId'),u.searchParams.get('clazzid') || u.searchParams.get('clazzId') || ''].join(':')).digest('hex').slice(0,24);
      courses.set(id, {id,name:item.name,url:item.url,cover:isPlatformUrl(item.cover)?item.cover:''});
    }
    state.count = courses.size;
  }
  async function screenshot(frame, challenge) {
    const wc = browser.view.webContents;
    let rect = {...challenge.rect}, child = frame;
    if (!rect.width) return null;
    while (child.parent) {
      const parent = child.parent;
      const offset = await readFrame(parent, `(()=>{const url=${JSON.stringify(child.url)},name=${JSON.stringify(child.name || '')};const all=[...document.querySelectorAll('iframe,frame')];let matches=all.filter(e=>e.src===url||(name&&e.name===name));if(matches.length!==1&&all.length===1)matches=all;if(matches.length!==1)return null;const e=matches[0],r=e.getBoundingClientRect();return{x:r.x+e.clientLeft,y:r.y+e.clientTop}})()`);
      if (!offset) return null;
      rect.x += offset.x; rect.y += offset.y; child = parent;
    }
    const bounds=browser.view.getBounds();
    if(rect.x<0||rect.y<0||rect.x+rect.width>bounds.width||rect.y+rect.height>bounds.height)return null;
    const image = await withDeadline(wc.capturePage({x:Math.floor(rect.x),y:Math.floor(rect.y),width:Math.ceil(rect.width),height:Math.ceil(rect.height)}),3500,null);
    return !image || image.isEmpty() ? null : image.toDataURL();
  }
  async function tick() {
    expirePreparation();
    if (busy || stopped || preparationError) return; busy=true;
    const generation=startGeneration;
    try {
      const all = frames();if(all.length)state.error='';
      for(const frame of all){if(!/^https?:\/\/i\.chaoxing\.com(?:[:/]|$)/.test(frame.url))continue;
        try{const p=await readFrame(frame, `(()=>{const e=document.querySelector('#personalName,.personalName,.user-name,#userName,#username,#space_nickname,.userInfo .name,.user-info .name');let name=(e?.textContent||e?.getAttribute('title')||'').trim();if(!name){const m=(document.body?.innerText||'').match(/账号[：:]\\s*([^\\n]{1,40})/);if(m)name=m[1].trim()}const img=document.querySelector('#userPhoto,.personalHead img,.personalPic img,.userInfo img,.user-info img,img[id*=head],img[class*=avatar],img[src*=portrait],img[src*=photo]');return{name:name.slice(0,60),avatar:img?.currentSrc||img?.src||''}})()`);if(generation!==startGeneration)return;if(p?.name)profile={name:p.name,avatar:isPlatformUrl(p.avatar)?p.avatar:''};}catch{}}

      // The course list can be embedded in cross-origin portal frames.
      const lists=await Promise.all(all.map(frame=>read(frame,readCourseLinks)));
      if(generation!==startGeneration)return;
      for (const links of lists) if (links) remember(links);
      let verification = null;
      const challenges=await Promise.all(all.map(frame=>read(frame,readChallenge)));
      for (const [index,frame] of all.entries()) {
        try {
          const challenge=challenges[index];
          if (!challenge) continue;
          if (!challenge.image && challenge.source && isPlatformUrl(challenge.source)) {
            try {
              const response=await browser.view.webContents.session.fetch(challenge.source,{headers:{Referer:frame.url},credentials:'include',signal:AbortSignal.timeout(5000)});
              const mime=(response.headers.get('content-type') || '').split(';')[0];
              if(response.ok&&/^image\/(png|jpeg|gif|webp)$/.test(mime)) {
                const bytes=Buffer.from(await response.arrayBuffer());
                if(bytes.length&&bytes.length<2*1024*1024)challenge.image='data:'+mime+';base64,'+bytes.toString('base64');
              }
            } catch { /* Fall back to the actual rendered QR area. */ }
          }
          if (!challenge.image && challenge.rect) challenge.image=await screenshot(frame,challenge);
          verification={kind:challenge.kind,image:challenge.image,expired:challenge.expired}; break;
        } catch { /* Frame can navigate during an auth callback. */ }
      }
      if(generation!==startGeneration)return;
      if(state.verification&&!verification&&pendingStart)pendingSince=Date.now();
      state.verification=verification;
      if (verification) { onActivity(false);openingSince=Date.now();state.phase=verification.kind==='face'?'verification':'login'; return; }
      const wc=browser.view?.webContents;
      if (!wc || wc.isDestroyed()) return;
      const readiness=await Promise.all(all.map(frame=>readFrame(frame,
        `(()=>{const a=window.__cxNaturalWatchApp;return {mounted:!!(a?.tree&&a?.runner&&(location.pathname.toLowerCase().split('/').filter(Boolean).slice(-2).join('/')==='mycourse/studentstudy'||a.tree.catalogEntries?.()?.items?.length)),state:a?.runner?.snapshot?.().state}})()`)));
      if(generation!==startGeneration)return;
      const readyIndex=readiness.findIndex(value=>value?.mounted);
      if (readyIndex>=0) {
        const ready=readiness[readyIndex],studyFrame=all[readyIndex];
        if(generation!==startGeneration)return;
        if(!pendingStart)void readFrame(studyFrame,'Promise.resolve(window.__cxNaturalWatchApp.runner.refreshProgress?.(false))');
        onActivity(['playing','locating','settling','advancing','quizWait','awaitingConfirm'].includes(ready.state));
        state.phase=['playing','locating','settling','advancing','quizWait','awaitingConfirm'].includes(ready.state)?'running':'ready'; state.error='';
        if (pendingStart) {
          const selectedAtStart=selected;
          const started=await readFrame(studyFrame,'(()=>{const runner=window.__cxNaturalWatchApp?.runner;return runner && (["playing","locating","advancing","settling","quizWait"].includes(runner.snapshot().state) || runner.start()===true)})()',true);
          // Navigation can detach the frame between readiness and execution.
          // Keep the request pending until the actual call succeeds.
          if(generation!==startGeneration||selected!==selectedAtStart)return;
          if(started){pendingStart=false;state.phase='running';}
          else if(started===false)failPreparation('播放器未能启动，可点击「重新检查本章」重试');
        }
      } else if (selected) {
        onActivity(false);
        state.phase='opening';
        let catalogFrame=null,catalog=null;
        const catalogs=await Promise.all(all.map(frame=>readFrame(frame,catalogCode())));
        if(generation!==startGeneration)return;
        const catalogIndex=catalogs.findIndex(value=>value?.ok);
        if(catalogIndex>=0){catalog=catalogs[catalogIndex];catalogFrame=all[catalogIndex];}
        if(catalog){void readFrame(catalogFrame,refreshCatalogCode());state.phase='chapters';state.error='';if(!pendingStart)return;}
        if(!pendingStart&&Date.now()-openingSince>preparationTimeoutMs){state.phase='manual';state.error='未能打开章节，可在主界面重试或显示网页查看';return;}
        if(catalog&&pendingStart){
          const key=catalogFrame.url,attempt=attempted.get(key);
          if(attempt&&Date.now()-attempt.at<4000)return;
          const tried=attempt?.tried||[];
          if((attempt?.count||0)>=5){failPreparation('尝试打开多个待完成章节后仍未进入学习页');return;}
          const result=await readFrame(catalogFrame,catalogCode({strategy:getStrategy(),skipTitles:tried}),true);
          if(generation!==startGeneration)return;
          if(result?.reason==='no-pending-chapter'){pendingStart=false;state.phase='complete';return;}
          if(result?.reason==='no-actionable-chapter'){failPreparation('目录中还有任务，但找不到可打开的章节入口');return;}
          attempted.set(key,{at:Date.now(),count:(attempt?.count||0)+1,tried:result?.ok&&result.title?[...tried,result.title]:tried});return;
        }
        for (const frame of all) {
          const key=frame.url;
          const attempt=attempted.get(key);
          if(attempt&&(Date.now()-attempt.at<4000||attempt.count>=3))continue;
          if(await read(frame,enterStudyPage).catch(()=>false)) { attempted.set(key,{at:Date.now(),count:(attempt?.count||0)+1}); break; }
        }
      } else state.phase=courses.size?'catalog':'login';
    } catch { state.error='后台读取暂时失败，可重新读取或显示原网页处理'; }
    finally { busy=false; }
  }
  const timer=setInterval(tick,interval); timer.unref?.();
  return {
    scanCandidates() {return [...courses.values()].map(({id,url})=>({id,url}));},
    async list() { await tick(); return {ok:true,courses:[...courses.values()].map(({id,name,cover})=>({id,name,cover})),state:{...state},profile:{...profile}}; },
    status() { expirePreparation();return {...state,pendingStart,...(!state.error&&browser.info?.().error?{error:browser.info().error}:{})}; },
    async exams() {
      const course = selected;
      if (!course || state.verification || state.phase === 'opening') return {available:false,items:[]};
      const found = await Promise.all(frames().map(frame => read(frame,readCourseExams)));
      if (course !== selected || state.verification) return {available:false,items:[]};
      const items = new Map();
      for (const result of found.filter(Boolean)) {
        for (const item of result.items) items.set(JSON.stringify([item.title,item.detail]),item);
      }
      return {available:found.some(Boolean),entry:found.some(result => result?.entry),items:[...items.values()].slice(0,30)};
    },
    async overview() {
      const values=await Promise.all(frames().map(frame=>readFrame(frame,catalogCode())));
      return values.find(value=>value?.ok)||{ok:false,reason:'no-catalog'};
    },
    async refreshProgress(){
      for(const frame of frames()){
        const runner=await readFrame(frame,'window.__cxNaturalWatchApp?.runner?.refreshProgress?.(true)');
        if(runner)return runner;
        const catalog=await frame.executeJavaScript(catalogCode()).catch(()=>null);
        if(catalog?.ok)return frame.executeJavaScript(refreshCatalogCode(true)).catch(()=>({ok:false}));
      }
      return {ok:false,reason:'no-catalog'};
    },
    async openChapter(chapter) {
      if(!selected)return {ok:false,error:'先选择课程'};
      if(!chapter||typeof chapter.key!=='string'||typeof chapter.title!=='string')return {ok:false,error:'章节参数无效'};
      for(const frame of frames()){
        const result=await frame.executeJavaScript(catalogCode({key:chapter.key,title:chapter.title}),true).catch(()=>null);
        if(result?.ok){attempted.clear();openingSince=Date.now();state.phase='opening';state.error='';return {ok:true};}
      }
      return {ok:false,error:'章节列表已变化，请重新读取后再试'};
    },
    async refresh() {
      if(refreshBusy)return {ok:false,error:'正在读取课程'};
      if(pendingStart||state.phase==='running')return {ok:false,error:'任务执行中，停止后再刷新课程列表'};
      refreshBusy=true;
      try {
        preparationError='';const generation=++startGeneration;selected=''; state.selected=''; courses.clear();state.count=0;attempted.clear(); state.phase='loading';
        await browser.home();
        const found=new Set();
        for(let page=0;page<40;page++) {
          await sleep(650); await tick();
          if(generation!==startGeneration)return {ok:false,error:'课程刷新已取消'};
          const all=frames(); let next=false;
          for(const f of all) {
            if(!/\/visit\/(?:interaction|courses)/i.test(f.url))continue;
            const signature=(await read(f,readCourseLinks)).map(x=>x.url).join('|');
            if(!signature||found.has(signature))continue;found.add(signature);
            next=await f.executeJavaScript(`(()=>{const e=document.querySelector('a[title="下一页"], .pagination .next:not(.disabled), .pageNext:not(.disabled)');if(!e||e.getAttribute('aria-disabled')==='true')return false;e.click();return true})()`,true);
            if(next)break;
          }
          if(!next && (courses.size||page>14||state.verification))break;
        }
        return this.list();
      } finally {refreshBusy=false;}
    },
    async open(id) {
      const course=courses.get(String(id)); if(!course)return {ok:false,error:'课程不存在，先重新读取课程列表'};
      startGeneration++;preparationError='';selected=course.id;openingSince=Date.now();state.selected=selected;pendingStart=false;attempted.clear();state.phase='opening';state.error='';state.verification=null;
      const result=await browser.goto(course.url); if(!result.ok)return result;
      await tick();return {ok:true,state:{...state}};
    },
    reuseCurrent(id) {
      const course = courses.get(String(id));
      if (!course || course.id !== selected || refreshBusy ||
          !['chapters','ready','running','complete','verification'].includes(state.phase)) return null;
      const current = browser.info?.();
      if (!current?.url || current.loading || current.error) return null;
      const identity = courseIdentity(current.url);
      if (!identity || identity !== courseIdentity(course.url)) return null;
      return {ok:true,reused:true,state:{...state}};
    },
    async start() {
      if(!selected)return {ok:false,error:'先从主界面选择一门课程'};
      preparationError='';state.error='';attempted.clear();pendingStart=true;pendingSince=Date.now();startGeneration++;
      void tick();
      return {ok:true,pending:true,state:{...state}};
    },
    cancelStart() { pendingStart=false;startGeneration++; },
    reset() {
      startGeneration++;
      selected='';pendingStart=false;preparationError='';
      courses.clear();attempted.clear();profile={name:'',avatar:''};
      state={phase:'login',selected:'',verification:null,error:'',count:0};
      onActivity(false);
    },
    close() {stopped=true;pendingStart=false;startGeneration++;onActivity(false);clearInterval(timer);courses.clear();state.verification=null;},
    tick,
  };
}
module.exports={createCoursePortal,readCourseLinks,readChallenge,enterStudyPage};
