const {createHash} = require('node:crypto');
const {isAllowedNavigationUrl} = require('./browser-policy.cjs');
const {readFrame} = require('./playback-deadline.cjs');
const {courseCheckEntry,readCourseCheckClock} = require('./course-check-entry.cjs');

// Runs only in the open page. The adapter expects semantic question groups
// and explicit Next controls, independent of the label used in the course list.
function courseCheckPage(action, expected, answers) {
  const visible = node => node.getClientRects().length > 0 &&
    !node.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const blocked = [...document.querySelectorAll('[data-independent-work],[data-proctored],[data-security-challenge],[role="dialog"]')]
    .some(node => visible(node) &&
      (!node.matches('[role="dialog"]') || /安全验证|人脸验证|独立作答|监考|禁止使用.*(?:AI|外部工具)/i.test(node.innerText || '')));
  if (blocked) return {ok:false,error:'页面要求本人验证或独立作答'};
  const forms = [...document.querySelectorAll('[data-course-check],form[data-practice]')].filter(visible);
  if (!forms.length) return {ok:false,reason:'no-adapter'};
  if (forms.length !== 1) return {ok:false,error:'当前页面有多个检测区，无法确定题目'};
  const [form] = forms;
  const instructions = [...form.querySelectorAll('[data-course-check-rules]')].filter(visible)
    .map(node=>node.innerText || node.textContent).join(' ');
  if (/独立作答|禁止.*(?:AI|外部工具|辅助)|开启监考/i.test(instructions)) {
    return {ok:false,error:'页面规则要求独立作答'};
  }
  const groups = [...form.querySelectorAll('[data-course-check-question],fieldset[data-question-id]')].filter(visible);
  if (groups.length !== 1) return {ok:false,error:'无法确认当前题目'};
  const [group] = groups;
  const pageText=document.body?.innerText || '';
  if (group.querySelector('iframe,[data-personal-info]') ||
      document.querySelector('[data-watermark],.watermark,[data-personal-info]') ||
      (/姓名\s*[：:]/.test(pageText) && /学号\s*[：:]/.test(pageText))) {
    return {ok:false,error:'题目区域可能含身份信息或嵌套页面，已停止截图'};
  }
  const normalized = node => (node?.textContent || '').replace(/\s+/g,' ').trim();
  const id = group.dataset.questionId || group.dataset.courseCheckQuestion;
  const stem = normalized(group.querySelector('legend,[data-question-stem]'));
  const inputs = [...group.querySelectorAll('input[type=radio],input[type=checkbox]')].filter(visible);
  const options = inputs.map(input=>{
    const label = input.labels?.[0];
    return {letter:input.dataset.option || '',text:normalized(label),selected:input.checked};
  });
  const letters = options.map(option=>option.letter);
  if (!id || (!stem && !group.querySelector('img,svg,canvas')) || stem.length>1000 || inputs.length<2 || inputs.length>8 ||
      inputs.some(input=>input.disabled || input.type!==inputs[0].type) ||
      new Set(letters).size!==letters.length ||
      options.some((option,index)=>!/^[A-H]$/.test(option.letter) ||
        (!option.text && !inputs[index].labels?.[0]?.querySelector('img,svg,canvas')) || option.text.length>300)) {
    return {ok:false,error:'当前题型或选项格式需要人工处理'};
  }
  const type = inputs[0].type==='checkbox' ? 'multiple' : group.dataset.type==='judge' ? 'judge' : 'single';
  const next = [...form.querySelectorAll('button[type=button][data-course-check-next]')]
    .find(node=>visible(node) && !node.disabled && /^(?:下一题|下一页|Next(?: question)?)$/i.test(normalized(node)));
  const imageSources=[...group.querySelectorAll('img')].map(image=>image.currentSrc || image.src);
  const signature = JSON.stringify([performance.timeOrigin,id,stem,type,imageSources,options.map(({letter,text})=>[letter,text])]);
  const selected = options.filter(option=>option.selected).map(option=>option.letter);
  if (action==='read') return {ok:true,signature,stem,type,options,selected,hasNext:!!next};
  if (signature!==expected.signature || JSON.stringify(selected)!==JSON.stringify(expected.selected)) {
    return {ok:false,error:'题目或勾选状态已变化'};
  }
  if (action==='capture') return group;
  if (action==='next' && next && selected.length) {
    next.click();
    return {ok:true};
  }
  if (action!=='apply' || selected.length || !Array.isArray(answers) || !answers.length ||
      (type!=='multiple' && answers.length!==1) || answers.some(letter=>!letters.includes(letter))) {
    return {ok:false,error:'当前答案不能安全填写'};
  }
  const wanted = new Set(answers);
  for (const [index,input] of inputs.entries()) {
    if (!input.isConnected) return {ok:false,error:'填写时页面发生变化'};
    if (wanted.has(letters[index]) && !input.checked) input.click();
  }
  if (inputs.some((input,index)=>!input.isConnected || input.checked!==wanted.has(letters[index]))) {
    return {ok:false,error:'页面未确认所选答案'};
  }
  return {ok:true};
}

function createCourseCheck({browser,askVision,captureQuestion,onStage,showPage,getCourse=()=>'',sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}) {
  let running=null;
  const execute=(frame,action,expected=null,answers=null)=>readFrame(frame,
    '('+courseCheckPage.toString()+')('+JSON.stringify(action)+','+JSON.stringify(expected)+','+JSON.stringify(answers)+')',action!=='read');

  async function locate(token) {
    const visited=new Set();
    let waiting=false,previousStage='';
    for (let attempt=0;attempt<150 && !token.stopped && token.course===getCourse();attempt++) {
      const view=browser.view;
      const root=view?.webContents?.mainFrame;
      if (!root || !isAllowedNavigationUrl(root.url)) return {error:'请先选一门课程'};
      const queue=[root], entries=[], ready=[];
      let questionError='';
      for (let count=0;queue.length && count<80 && !token.stopped;count++) {
        const frame=queue.shift();
        if (isAllowedNavigationUrl(frame.url)) {
          const entry=await readFrame(frame,'('+courseCheckEntry.toString()+')()');
          if (entry?.kind==='restricted') return {error:'页面规则要求本人完成'};
          if (entry && entry.kind!=='none') entries.push({frame,...entry});
          const current=await execute(frame,'read');
          if (current?.ok) ready.push({frame,current});
          else if (current?.error) questionError=current.error;
        }
        queue.push(...frame.frames);
      }
      if (token.stopped || token.course!==getCourse()) break;
      if (browser.view!==view) {waiting=true;await sleep(500);continue;}
      const handoff=['verification','confirmation'].find(kind=>entries.some(entry=>entry.kind===kind));
      if (!handoff) {
        if (ready.length>1) return {error:'当前页面有多个检测区，无法确定题目'};
        if (questionError) return {error:questionError};
        if (ready.length) return {view,root,...ready[0]};
        if (entries.some(entry=>entry.kind==='unsupported')) {
          return {error:'已进入答题页，当前题目结构尚不兼容'};
        }
      }
      if (!onStage) return {error:questionError || '请打开有兼容题目结构的课程检测页面'};
      const targets=entries.filter(entry=>entry.kind==='open');
      const target=targets.length===1?targets[0]:null;
      let stage=handoff;
      if (!stage && target && !visited.has(target.signature)) {
        const outcome=await readFrame(target.frame,'('+courseCheckEntry.toString()+')('+JSON.stringify(target.signature)+')',true);
        if (outcome?.kind==='opened') visited.add(target.signature);
        stage='opening';
      } else if (!stage && (targets.length>1 || entries.some(entry=>entry.kind==='manual') || (target && visited.has(target.signature)))) {
        stage=previousStage==='opening'&&target?'opening':'manual';
      }
      if (stage && stage!==previousStage) {
        onStage(stage);
        if (stage!=='opening') showPage?.();
        previousStage=stage;
      }
      if (!stage && !waiting) return {error:'当前网页未找到可识别的课程检测入口'};
      waiting=true;
      await sleep(1600);
    }
    return {error:token.stopped || token.course!==getCourse()?'检测已停止或课程已切换':'等待验证或答题页超时'};
  }

  async function run() {
    if (running) return {ok:false,error:'已有检测任务在运行'};
    const token={stopped:false,course:getCourse()};
    running=token;
    let filled=0, skipped=0;
    const visited=new Set();
    const stop=error=>({ok:false,error,filled,skipped});
    try {
      const located=await locate(token);
      if (located.error) return stop(located.error);
      const {view,root,frame}=located;
      let current=located.current;
      const origin=root.url;
      const active=()=>!token.stopped && token.course===getCourse() && browser.view===view && root.url===origin &&
        isAllowedNavigationUrl(origin) && (!frame || isAllowedNavigationUrl(frame.url));
      onStage?.('filling');
      for (let index=0;index<100;index++) {
        if (!active()) return stop('检测已停止或页面已切换');
        if (visited.has(current.signature)) return stop('下一题未加载');
        visited.add(current.signature);
        if (current.selected.length) {
          skipped++;
        } else {
          const id='course-check:'+createHash('sha256').update(current.signature).digest('hex');
          const screenshot=await captureQuestion({frame,expected:current,questionId:id});
          if (!active()) return stop('检测已停止或页面已切换');
          if (!screenshot?.ok || !screenshot.dataUrl) return stop(screenshot?.reason || '当前题目截图失败');
          const checked=await execute(frame,'read');
          if (!checked?.ok || checked.signature!==current.signature || checked.selected.length || !active()) {
            return stop('识别前题目已变化');
          }
          const result=await askVision({questionId:id,imageBase64:screenshot.dataUrl,allowedLetters:current.options.map(option=>option.letter)});
          if (!active()) return stop('检测已停止或页面已切换');
          const type=result?.type==='true_false'?'judge':result?.type;
          if (!result?.ok || result.questionId!==id || type!==current.type || !result.answers?.length) {
            return stop('模型未返回和当前题目匹配的答案');
          }
          const applied=await execute(frame,'apply',current,result.answers);
          if (!applied?.ok) return stop(applied?.error || '填写状态未确认');
          filled++;
          const signature=current.signature;
          current=await execute(frame,'read');
          if (!current?.ok || current.signature!==signature) return stop('填写后页面已变化');
        }
        if (!current.hasNext) return {ok:true,filled,skipped};
        if (!active()) return stop('检测已停止或页面已切换');
        if (!(await execute(frame,'next',current))?.ok) return stop('无法安全进入下一题');
        let next=null;
        for (let wait=0;wait<12 && active();wait++) {
          await sleep(250);
          const status=await execute(frame,'read');
          if (status?.ok && status.signature!==current.signature) {next=status;break;}
        }
        if (!next) return stop('下一题未加载或检测已停止');
        current=next;
      }
      return stop('已到达单次处理上限');
    } catch {
      return stop('课程检测页面或模型暂时不可用');
    } finally {
      running=null;
    }
  }
  async function clock() {
    const view=browser.view;
    const root=view?.webContents?.mainFrame;
    if (!root || !isAllowedNavigationUrl(root.url)) return null;
    const queue=[root],frames=[];
    while (queue.length && frames.length<80) {
      const frame=queue.shift();
      try {
        if (isAllowedNavigationUrl(frame.url)) frames.push(frame);
        queue.push(...frame.frames);
      } catch { /* The original page can navigate during inspection. */ }
    }
    const times=await Promise.all(frames.map(frame=>readFrame(frame,'('+readCourseCheckClock.toString()+')()')));
    const values=[...new Set(times.filter(Number.isFinite))];
    return view===browser.view && values.length===1?values[0]:null;
  }
  return {run,clock,stop(){if(running)running.stopped=true;},busy:()=>!!running};
}

module.exports={courseCheckPage,createCourseCheck};
