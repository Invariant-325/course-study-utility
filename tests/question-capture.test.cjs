const {app,BrowserWindow,WebContentsView,session,nativeImage}=require('electron');
const assert=require('node:assert/strict');
const {createQuestionCapture}=require('../desktop/question-capture.cjs');
app.whenReady().then(async()=>{
 let win;
 try{
  const ses=session.fromPartition('native-capture-fixture');
  const colors=['#00ff00','#ff0000','#0000ff'];
  const html='<style>html{scroll-behavior:smooth}@font-face{font-family:missing-decoration;src:url(/missing.woff2)}.decoration{font-family:missing-decoration,monospace}.TiMu{padding:24px;margin-bottom:1400px;font:24px monospace;background:#fff}</style>'+colors.map((color,i)=>'<div class="TiMu"><p>Question '+(i+1)+'</p><p>A. First B. Second</p><span class="decoration">optional decoration</span><br><svg width="120" height="80"><rect width="120" height="80" fill="'+color+'"/></svg></div>').join('');
  await ses.protocol.handle('https',req=>req.url.endsWith('.woff2')?new Response('',{status:404}):new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8'}}));
  win=new BrowserWindow({show:false});const view=new WebContentsView({webPreferences:{session:ses,backgroundThrottling:false}});win.contentView.addChildView(view);view.setBounds({x:0,y:0,width:900,height:700});
  await view.webContents.loadURL('https://unit.chaoxing.com/work/doHomeWorkNew');
  await view.webContents.executeJavaScript('window.__cxChapterQuiz={parse:()=>({questions:[...document.querySelectorAll(".TiMu")].map((el,i)=>({key:"fixture-"+i,el}))})};true');
  const capture=createQuestionCapture({browser:{view}}),before=view.getBounds();
  for(let round=0;round<2;round++)for(let q=0;q<3;q++){
   const result=await capture.capture({questionId:'fixture-'+q,...(round?{minWidth:1600}:{})});assert(result.ok,result.reason);assert.equal(result.source,'browser-screenshot');
   const bitmap=nativeImage.createFromDataURL(result.dataUrl).toBitmap();let matching=0;const channel=[1,2,0][q];
   for(let n=0;n<bitmap.length;n+=4)if(bitmap[n+channel]>200&&[0,1,2].filter(c=>c!==channel).every(c=>bitmap[n+c]<40))matching++;
   assert(matching>100,'capture must contain the selected question diagram, not a stale or blank crop');assert.deepEqual(view.getBounds(),before);assert.equal(await view.webContents.executeJavaScript('scrollY'),0);
  }
  // A hidden player clone retains the overlay's offscreen transform and clipped
  // height unless the native capture lays out the question on its own.
  await view.webContents.executeJavaScript(`(() => {
    const question = document.querySelectorAll('.TiMu')[1];
    const player = document.createElement('div');
    player.style.cssText = 'height:90px;overflow:hidden;position:relative';
    question.before(player);
    player.append(question);
    question.style.cssText = 'position:absolute;width:110%;transform:translateX(-70px);height:80px;overflow:auto;color:#fff;background:transparent';
    const topic = document.createElement('div');
    topic.className = 'tkTopic';
    topic.style.cssText = 'position:absolute;inset:0;height:0';
    const content = document.createElement('div');
    content.className = 'tkTopic_con';
    content.style.cssText = 'position:absolute;inset:12px 0 0;height:0;overflow:hidden';
    content.append(...question.childNodes);
    topic.append(content);
    question.append(topic);
    const options = question.querySelector('p:nth-child(2)');
    options.style.cssText = 'position:absolute;top:250px;left:24px';
    question.querySelector('svg').style.cssText = 'position:absolute;top:285px;left:24px';
    window.__cxVideoQuiz = {parse: () => ({ok:true,hash:'test-video',root:question})};
  })()`);
  const video=await capture.capture({questionId:'video-quiz:test-video'});assert(video.ok,video.reason);assert.equal(video.source,'browser-screenshot');
  const bitmap=nativeImage.createFromDataURL(video.dataUrl).toBitmap();
  let matching=0, backdrop=0;
  for(let n=0;n<bitmap.length;n+=4){
    if(bitmap[n+2]>200&&bitmap[n+1]<40&&bitmap[n]<40)matching++;
    if(bitmap[n]===28&&bitmap[n+1]===25&&bitmap[n+2]===23)backdrop++;
  }
  assert(backdrop>100,'white question text needs a dark backdrop without video');
  assert(matching>100,'video screenshot must include the question diagram below the overlay fold');
  assert.equal(await view.webContents.executeJavaScript('document.querySelectorAll(".TiMu")[1].style.transform'),'translateX(-70px)');
  assert.equal((await capture.capture({questionId:'video-quiz:stale'})).ok,false);
  assert.equal((await capture.capture({questionId:'missing-question'})).ok,false);
  console.log('PASS six chapter crops and detached-position video overlay with visible dark backdrop; original viewport, scroll and overlay unchanged; unknown ID rejected');
 }catch(e){console.error(e.stack);process.exitCode=1}finally{win?.destroy();app.exit(process.exitCode||0)}
});
