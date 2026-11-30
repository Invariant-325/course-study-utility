const {BrowserWindow,session}=require('electron');
const {isAllowedNavigationUrl}=require('./browser-policy.cjs');
// A player quiz is laid out inside an overlay. The cloned player has no video
// or JavaScript, so its original absolute positions and clipping cannot be reused.
function layoutVideoQuestion(question) {
  const reset = (element, styles) => {
    for (const [property, value] of Object.entries(styles)) {
      element.style.setProperty(property, value, 'important');
    }
  };
  for (let element = question; element !== document.body; element = element.parentElement) {
    for (const sibling of element.parentElement.children) {
      if (sibling !== element && !sibling.matches('style, link[rel=stylesheet]')) {
        reset(sibling, {display: 'none'});
      }
    }
    reset(element, {
      position: 'relative', inset: 'auto', transform: 'none',
      display: 'block', overflow: 'visible', margin: '0', float: 'none',
      width: '100%', 'max-width': 'none', 'min-width': '0', 'box-sizing': 'border-box',
      height: 'auto', 'max-height': 'none', 'min-height': '0',
      contain: 'none', 'clip-path': 'none'
    });
    if (element !== question) reset(element, {padding: '0', border: '0'});
  }
  // The player sizes this scroll area at runtime. Without the player script
  // it can collapse to 0px even though its stem and options have valid boxes.
  for (const panel of question.querySelectorAll('.tkTopic, .tkTopic_title, .tkTopic_con')) {
    reset(panel, {position: 'relative', inset: 'auto', height: 'auto', 'max-height': 'none', overflow: 'visible'});
  }
  for (const controls of question.querySelectorAll('.tkTopic_oper')) {
    reset(controls, {display: 'none'});
  }
  // Without the video behind the transparent quiz, white text needs a dark
  // canvas. Use the rendered question text to handle light player skins too.
  let light = 0;
  let dark = 0;
  const walker = document.createTreeWalker(question, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const weight = node.textContent.trim().length;
    const element = node.parentElement;
    if (!weight || !element.getClientRects().length || element.closest('style, script')) continue;
    const style = getComputedStyle(element);
    if (style.visibility !== 'visible') continue;
    const rgb = style.color.match(/\d+(?:\.\d+)?/g);
    if (!rgb || rgb.length < 3) continue;
    const brightness = .2126 * Number(rgb[0]) + .7152 * Number(rgb[1]) + .0722 * Number(rgb[2]);
    if (brightness >= 150) light += weight;
    else dark += weight;
  }
  const background = light > dark ? '#17191c' : '#ffffff';
  for (const element of [document.documentElement, document.body]) {
    reset(element, {height: 'auto', overflow: 'visible', margin: '0', padding: '0', transform: 'none', background});
  }
  reset(question, {width: 'calc(100% - 32px)', margin: '16px'});
}

function measureQuestion(question, video, align = true) {
  const bounds = question.getBoundingClientRect();
  let {left, top, right, bottom} = bounds;
  // The video overlay's outer box can contain just its header. Its stem and
  // options remain visible below that box and must be included in the crop.
  if (video) {
    for (const element of question.querySelectorAll('*')) {
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height || getComputedStyle(element).visibility !== 'visible') continue;
      left = Math.min(left, rect.left);
      top = Math.min(top, rect.top);
      right = Math.max(right, rect.right);
      bottom = Math.max(bottom, rect.bottom);
    }
  }
  if (video && align && (left < 0 || top < 0)) {
    const x = left < 0 ? Math.ceil(-left) + 8 : 0;
    const y = top < 0 ? Math.ceil(-top) + 8 : 0;
    question.style.setProperty('transform', `translate(${x}px, ${y}px)`, 'important');
    return measureQuestion(question, video, false);
  }
  return {
    left: Math.floor(left), top: Math.floor(top),
    right: Math.ceil(right), bottom: Math.ceil(bottom),
    viewportWidth: innerWidth, viewportHeight: innerHeight
  };
}

function createQuestionCapture({browser}){
 let busy=false;
 async function bounded(promise,ms){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('capture-timeout')),ms)})]);}finally{clearTimeout(timer)}}
 const run=(frame,code)=>bounded(frame.executeJavaScript(code,true),4000);
 function frames(){const out=[],todo=browser.view?.webContents?.mainFrame?[browser.view.webContents.mainFrame]:[];while(todo.length&&out.length<100){const f=todo.shift();try{if(isAllowedNavigationUrl(f.url))out.push(f);todo.push(...f.frames)}catch{}}return out;}
 async function capture(request={},courseSource=null){
  if(busy)return {ok:false,reason:'正在截取上一道题'};const key=String(request.questionId||'');if(!key||key.length>512)return {ok:false,reason:'题目标识无效'};
  const original=browser.view?.webContents;if(!original||original.isDestroyed())return {ok:false,reason:'课程网页尚未就绪'};busy=true;let mirror,renderSession;
  try{
   let target=courseSource?.frame;
   if(target&&!frames().includes(target))return {ok:false,reason:"题目页面已变化"};
   if(!courseSource)for(const f of frames()){if(await run(f,`(()=>{const k=${JSON.stringify(key)};return k.startsWith("video-quiz:")?window.__cxVideoQuiz?.parse?.().hash===k.slice(11):!!window.__cxChapterQuiz?.parse?.().questions?.some(q=>q.key===k)})()`).catch(()=>false)){target=f;break;}}
   if(!target)return {ok:false,reason:'当前页面未找到这道题'};
   // Copy the live DOM, not extracted stems/options. Chromium renders all original
   // styles/fonts/images in an offscreen view, then captures the marked question.
   const courseElement=courseSource ? `(${require("./course-check.cjs").courseCheckPage.toString()})("capture",${JSON.stringify(courseSource.expected)})` : "null";
   const snapshot=await run(target,`(()=>{const k=${JSON.stringify(key)},video=k.startsWith("video-quiz:"),q=${!!courseSource}?null:video?window.__cxVideoQuiz?.parse?.():window.__cxChapterQuiz.parse().questions.find(q=>q.key===k);const el=${!!courseSource}?${courseElement}:video?(q?.ok&&q.hash===k.slice(11)?q.root:null):q?.el;if(!(el instanceof Element))return null;const root=document.documentElement.cloneNode(true);const originals=[...document.querySelectorAll("*")],index=originals.indexOf(el);const marked=root.querySelectorAll("*")[index-1];if(!marked)return null;marked.setAttribute('data-cx-native-capture','true');const actualCanvases=[...el.querySelectorAll('canvas')],copies=[...marked.querySelectorAll('canvas')];for(let i=0;i<copies.length;i++){const img=document.createElement('img');img.src=actualCanvases[i].toDataURL();img.width=actualCanvases[i].width;img.height=actualCanvases[i].height;copies[i].replaceWith(img)}for(const e of root.querySelectorAll('script,iframe,frame,object,embed,input[type=password],input[type=hidden]'))e.remove();for(const media of root.querySelectorAll('video,audio')){media.removeAttribute('src');media.removeAttribute('autoplay');for(const source of media.querySelectorAll('source,track'))source.remove()}for(const e of root.querySelectorAll('*'))for(const a of [...e.attributes])if(/^on/i.test(a.name)||a.name==='action'||a.name==='formaction')e.removeAttribute(a.name);const base=document.createElement('base');base.href=location.href;root.querySelector('base')?.remove();root.querySelector('head').prepend(base);return {html:'<!doctype html>'+root.outerHTML,width:innerWidth}})()`);
   if(!snapshot)return {ok:false,reason:'题目页面已变化'};
   renderSession=session.fromPartition('question-render-'+require('node:crypto').randomUUID());
   const url=target.url;
   await renderSession.protocol.handle('https',async req=>{
    if(new URL(req.url).href===new URL(url).href)return new Response(snapshot.html,{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; form-action 'none'"}});
    if(!isAllowedNavigationUrl(req.url)||req.method!=='GET')return new Response('',{status:403});
    try{return await original.session.fetch(req.url,{headers:{Referer:url},signal:AbortSignal.timeout(5000)})}catch{return new Response('',{status:502})}
   });
   const video=key.startsWith('video-quiz:');
   mirror=new BrowserWindow({show:false,width:Math.max(video?960:320,Math.ceil(snapshot.width),Math.min(1800,Math.max(0,Number(request.minWidth)||0))),height:3000,webPreferences:{offscreen:true,session:renderSession,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false}});
   mirror.webContents.setWindowOpenHandler(()=>({action:'deny'}));
   mirror.webContents.on('will-navigate',(event,next)=>{if(next!==url)event.preventDefault()});
   await bounded(mirror.loadURL(url),10000);
   const rect=await bounded(mirror.webContents.executeJavaScript(`(async()=>{await document.fonts.ready;const q=document.querySelector('[data-cx-native-capture]');if(!q)return null;if(${video}) (${layoutVideoQuestion.toString()})(q);for(const img of q.querySelectorAll('img')){if(!img.complete)await img.decode().catch(()=>{});if(!img.naturalWidth)throw new Error('question-image-unavailable')}for(const e of [document.documentElement,document.body])e?.style.setProperty('scroll-behavior','auto','important');q.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const fonts=new Map();for(const e of [q,...q.querySelectorAll('*')]){if(e.textContent?.trim()){const font=getComputedStyle(e).font;if(font)fonts.set(font,(fonts.get(font)||'')+e.textContent.slice(0,1000))}}await Promise.all([...fonts].map(([font,text])=>document.fonts.load(font,text.slice(0,4000)).catch(()=>[])));await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return (${measureQuestion.toString()})(q,${video})})()`,true),5000);
   const width=rect?.right-rect?.left,height=rect?.bottom-rect?.top;
   if(!(width>0&&height>0)||rect.left<0||rect.top<0||rect.right>rect.viewportWidth||rect.bottom>rect.viewportHeight)return {ok:false,reason:'题目未完整显示，已停止识别以免漏题'};
   await bounded(mirror.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true}),5000);
   await run(mirror.webContents,'new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
   const image=await bounded(mirror.webContents.capturePage({x:rect.left,y:rect.top,width,height},{stayHidden:false,stayAwake:true}),5000);
   if(image.isEmpty())return {ok:false,reason:'浏览器题目截图为空'};let result=image;const size=image.getSize();if(Math.max(size.width,size.height)>4096){const scale=4096/Math.max(size.width,size.height);result=image.resize({width:Math.floor(size.width*scale),height:Math.floor(size.height*scale)})}
   return {ok:true,dataUrl:result.toDataURL(),width:result.getSize().width,height:result.getSize().height,source:'browser-screenshot'};
  }catch(error){return {ok:false,reason:error.message==='capture-timeout'?'题目截图超时，请重新打开本章习题':'题目页面或图片尚未加载完成，截图已停止'};}finally{mirror?.destroy();if(renderSession)await renderSession.protocol.unhandle('https');busy=false;}
 }
 return {capture,captureCourseCheck:({questionId,frame,expected})=>capture({questionId},{frame,expected})};
}
module.exports={createQuestionCapture};
