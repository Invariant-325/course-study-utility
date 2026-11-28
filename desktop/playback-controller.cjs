const {readFrame,withDeadline}=require('./playback-deadline.cjs');
const {isPlatformUrl}=require('./browser-policy.cjs');
function inspectPlayback(){
 const a=window.__cxNaturalWatchApp;a?.runner?.reconcilePlayback?.();
 let snap=null;try{snap=a?.runner?.snapshot?.()||null}catch{}
 const videos=[...document.querySelectorAll('video')].filter(v=>v.isConnected&&v.getBoundingClientRect().width>0);
 const video=videos.find(v=>!v.paused&&!v.ended)||videos[0];
 return {runner:snap,video:video?{paused:video.paused,ended:video.ended,currentTime:Number(video.currentTime)||0,duration:Number.isFinite(video.duration)?video.duration:0}:null};
}
function createPlaybackController({browser,portal,resources}){
 let busy=false;
 const score=r=>(r?.jobTitle?100:0)+(r?.running?30:0)+(['playing','paused'].includes(r?.state)?20:['needsReview','blocked','awaitingConfirm'].includes(r?.state)?10:0);
 function frames(){const root=(browser.studyView||browser.view)?.webContents?.mainFrame;if(!root)return [];const all=[],queue=[root];while(queue.length&&all.length<100){const frame=queue.shift();try{if(isPlatformUrl(frame.url))all.push(frame);queue.push(...frame.frames)}catch{}}return all;}
 async function status(){
  const values=(await Promise.all(frames().map(frame=>readFrame(frame,'('+inspectPlayback.toString()+')()')))).filter(Boolean);
  const runner=values.map(v=>v.runner).filter(Boolean).sort((a,b)=>score(b)-score(a))[0]||null;
  const video=values.map(v=>v.video).find(v=>v&&!v.paused&&!v.ended)||values.map(v=>v.video).find(Boolean)||runner?.video||null;
  let resource=resources ? await withDeadline(resources.status(),3500,null).catch(()=>null) : null;
  if(resource?.active&&runner&&['stopped','completed','blocked','needsReview'].includes(runner.state)){await withDeadline(resources.stop(),3500,null).catch(()=>null);resource={active:false};}
  const state=runner?.state||'idle',course=portal.status(),pending=course.pendingStart;
  const popup=state==='quizWait'?runner?.quiz:null;
  const popupWaiting=popup&&['manual','suggested'].includes(popup.phase);
  const mode=popupWaiting?'waiting':state==='quizWait'?'working':video&&!video.paused&&!video.ended?'playing':course.verification?'waiting':course.phase==='manual'?'review':pending?'preparing':['locating','settling','advancing'].includes(state)?'preparing':video?.paused&&!video.ended&&state==='playing'?'paused':state==='playing'?'playing':state==='awaitingConfirm'?'waiting':['blocked','needsReview'].includes(state)?'review':state==='paused'?'paused':state==='quizWait'&&runner?.running?'working':['quizWait','awaitingConfirm'].includes(state)?'waiting':'idle';
  return {ok:true,runner,video:resource?.active?resource.media:video,mode:resource?.active?(resource.paused?'paused':'playing'):mode,busy,reason:resource?.active?resource.reason:course.verification?(course.verification.kind==='face'?'等待人脸验证':'等待登录'):course.phase==='manual'?course.error:popup?.error||(popupWaiting?'视频弹题等待在网页确认':'')||runner?.awaitingReason||runner?.lastError||runner?.completion?.reasons?.join('; ')||runner?.blockedReason||runner?.noteReason||''};
 }
 async function command(action){
  if(busy)return {ok:false,error:'操作正在执行'};
  if(!['start','resume','pause','stop'].includes(action))return {ok:false,error:'无效操作'};
  busy=true;
  try{
   if(action==='pause'||action==='stop'){
    portal.cancelStart();
    if(resources) await withDeadline(action==='stop'?resources.stop():resources.pause(),3500,null).catch(()=>null);
    await Promise.all(frames().map(frame=>readFrame(frame,`(()=>{const r=window.__cxNaturalWatchApp?.runner;if(r){if(${JSON.stringify(action)}==='pause'){if(r.pause?.()===false)r.stop?.();}else r.stop?.();}for(const v of document.querySelectorAll('video'))v.pause();return true})()`,true)));
    return {ok:true};
   }
   const observed=await status();
   const pausedMedia=observed.mode==='paused'||!!observed.video?.paused&&!observed.video?.ended;
   const candidates=(await Promise.all(frames().map(async frame=>({frame,runner:(await readFrame(frame,'('+inspectPlayback.toString()+')()'))?.runner})))).filter(item=>item.runner);
   candidates.sort((a,b)=>score(b.runner)-score(a.runner));
   for(const {frame} of candidates){
    const result=await readFrame(frame, `(()=>{const r=window.__cxNaturalWatchApp?.runner;if(!r)return null;const s=r.snapshot();const method=['paused','blocked','awaitingConfirm','needsReview','quizWait'].includes(s.state)?'resume':'start';if(s.running&&s.state==='playing'){if(${pausedMedia}){if(r.pause()===false)return {ok:false};return {ok:r.resume()!==false};}return {ok:true,alreadyRunning:true};}return {ok:r[method]()!==false};})()`,true);
    if(result)return result.ok?result:{ok:false,error:'当前任务状态不允许启动，先查看异常提示'};
   }
   return await portal.start();
  }finally{busy=false;}
 }
 return {status,command};
}
module.exports={createPlaybackController};
