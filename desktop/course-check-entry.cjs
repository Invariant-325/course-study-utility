// Read the current platform controls. Opening a list or instructions is distinct
// from starting a timed attempt. Only the user interacts with security prompts.
function courseCheckEntry(expected = null) {
  const visible=node=>node.getClientRects().length>0 &&
    !node.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(node).visibility!=='hidden';
  const text=node=>(node.innerText || node.textContent || '').replace(/\s+/g,' ').trim();
  const controls=[...document.querySelectorAll('a,button,[role="button"],[role="tab"],[role="menuitem"]')].filter(visible);
  const notices=[...document.querySelectorAll('[role="dialog"],[data-course-check-rules],.modal-title,.layui-layer-title,h1,h2,h3,h4')].filter(visible);
  const notice=notices.map(text).join(' ');
  if ([...document.querySelectorAll('[data-security-challenge],[data-captcha]')].some(visible) ||
      /请完成安全验证|请完成滑块验证|向右拖动滑块|请完成人脸验证|请进行人脸识别/.test(notice) ||
      /(?:请完成安全验证|向右拖动滑块)(?:。|[\r\n ])/.test(document.body?.innerText || '')) {
    return {kind:'verification'};
  }
  if ([...document.querySelectorAll('[data-independent-work],[data-proctored]')].some(visible) ||
      /必须独立作答|请独立作答|禁止.{0,12}(?:AI|外部工具|辅助)|实时监考/.test(notice)) {
    return {kind:'restricted'};
  }
  const body=(document.body?.innerText || document.body?.textContent || '').slice(0,12000);
  if (controls.some(node=>/^(?:整卷预览|交卷|提交试卷)$/.test(text(node))) &&
      ![...document.querySelectorAll('[data-course-check],form[data-practice]')].some(visible)) {
    return {kind:'unsupported'};
  }
  const startsAttempt=controls.some(node=>/^(?:进入考试|开始考试|确认进入|立即考试|开始作答)$/.test(text(node)));
  if (startsAttempt || /进入考试后开始计时|到时自动交卷|系统(?:将)?自动收卷/.test(body)) return {kind:'confirmation'};

  function safe(node) {
    if (node.matches(':disabled,[aria-disabled="true"]')) return false;
    if (node.closest('form') && (node.tagName!=='BUTTON' || node.type!=='button')) return false;
    if (node.tagName!=='A') return true;
    const href=node.getAttribute('href')||'';
    if (!href || /^#|^javascript:void\(0\);?$/i.test(href)) return true;
    try {
      const url=new URL(href,location.href);
      return url.protocol==='https:' && !url.username && !url.password && (!url.port || url.port==='443') &&
        /(^|\.)(chaoxing|xuexitong)\.com$/i.test(url.hostname);
    } catch { return false; }
  }

  let candidates=controls.filter(node=>node.hasAttribute('data-course-check-enter') &&
    /^(?:作答|开始练习|进入练习|进入检测)$/.test(text(node)));
  if (!candidates.length && /\/mycourse\/(?:stu|studentstudy)(?:\/|$)/i.test(location.pathname)) {
    candidates=controls.filter(node=>/^(?:考试|课程考试|考试列表)$/.test(text(node).replace(/\s+/g,'')));
    if (!candidates.length && /\/mycourse\/studentstudy(?:\/|$)/i.test(location.pathname)) {
      candidates=controls.filter(node=>/^返回课程$/.test(text(node).replace(/\s+/g,'')));
    }
  }
  const list=[...document.querySelectorAll('[data-exam-list],.exam-list,.examList')].some(visible) ||
    /\/(?:exam(?:-ans)?|examination|testpaper)(?:\/|$)/i.test(location.pathname);
  const details=controls.filter(node=>/^(?:查看须知|查看考试须知|考试说明)$/.test(text(node)));
  if (list) candidates=details.length?details:candidates.filter(node=>node.hasAttribute('data-course-check-enter'));
  candidates=candidates.filter(safe);
  if (candidates.length>1) return {kind:'manual'};
  if (!candidates.length) return {kind:list?'manual':'none'};
  const [control]=candidates;
  const signature=JSON.stringify([performance.timeOrigin,location.href,text(control),control.getAttribute('href')||'']);
  if (expected===null) return {kind:'open',signature};
  if (signature!==expected) return {kind:'changed'};
  control.click();
  return {kind:'opened'};
}

function readCourseCheckClock() {
  const visible=node=>node.getClientRects().length>0 &&
    !node.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(node).visibility!=='hidden';
  const marked=[...document.querySelectorAll('[data-course-check-timer]')].filter(visible);
  const exam=/整卷预览|提交试卷/.test(document.body?.innerText || '') ||
    [...document.querySelectorAll('button,a,[role="button"]')].some(node=>
      visible(node) && /^(?:整卷预览|交卷|提交试卷)$/.test(node.textContent.trim()));
  if (!marked.length && !exam) return null;
  const nodes=marked.length?marked:[...document.querySelectorAll('time,span,strong,div')];
  const values=new Set();
  for (const node of nodes) {
    if ((!marked.length && node.children.length>2) || !visible(node)) continue;
    const label=node.textContent.trim().replace(/^剩余(?:时间)?[：:\s]*/,'');
    const minutes=label.match(/^(\d{1,3})\s*['′分]\s*(\d{1,2})\s*(?:["″秒])$/);
    const colon=marked.length ? label.match(/^(\d{1,3}):([0-5]\d)$/) : null;
    const match=minutes || colon;
    if (match && Number(match[2])<60) values.add(Number(match[1])*60+Number(match[2]));
  }
  return values.size===1 ? [...values][0] : null;
}

module.exports={courseCheckEntry,readCourseCheckClock};
