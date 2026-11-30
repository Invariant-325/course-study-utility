// Runs in an existing course frame. Only reads the visible menu and list.
function readCourseExams() {
  const menuLabel = /^(?:考试|课程考试|考试列表|考试安排|期末考试)$/;
  const examPath = /\/(?:exam(?:-ans)?|examination|testpaper)(?:\/|$)/i;
  const visible = node => node.getClientRects().length > 0 &&
    !node.closest('[hidden], [aria-hidden="true"]') && getComputedStyle(node).visibility !== 'hidden';
  const text = (node, limit = 120) => (node?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, limit);
  const entry = [...document.querySelectorAll('a,button,[role="tab"],[role="menuitem"]')].some(node => {
    if (!visible(node)) return false;
    if (menuLabel.test(text(node).replace(/\s+/g, ''))) return true;
    try {
      const url = new URL(node.getAttribute('href') || '', location.href);
      return node.hasAttribute('href') && examPath.test(url.pathname) &&
        /^(?:https?):$/.test(url.protocol) && /(^|\.)(chaoxing|xuexitong)\.com$/i.test(url.hostname);
    } catch { return false; }
  });
  const items = [];
  const lists = [...document.querySelectorAll('[data-exam-list],.exam-list,.examList')];
  if (examPath.test(location.pathname) &&
      [...document.querySelectorAll('h1,h2,h3')].some(node => visible(node) && /^(考试列表|考试安排)$/.test(text(node)))) {
    lists.push(...document.querySelectorAll('table tbody'));
  }
  const visibleLists = [...new Set(lists)].filter(visible);
  for (const list of visibleLists) {
    for (const row of list.querySelectorAll('tr,li,[data-exam-item],.exam-item')) {
      if (!visible(row)) continue;
      const title = text(row.querySelector('[data-exam-title],.exam-title,.exam-name,.examName,th,td'));
      if (!title || menuLabel.test(title) || /^(?:考试名称|操作|暂无考试)$/.test(title)) continue;
      const notes = text(row.querySelector('[data-exam-status],.exam-status,.examStatus'), 65);
      const rowText = text(row, 260);
      const timing = [...row.querySelectorAll('time,[data-exam-time],.exam-time,.examTime')]
        .map(node => text(node, 75)).filter(Boolean).join(' · ') ||
        (rowText.match(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/g) || []).slice(0,2).join(' 至 ');
      const status = notes || rowText.match(/未开始|可参加|进行中|已交卷|已提交|已结束|已批阅|缺考/)?.[0] || '';
      items.push({title,detail:[timing,status].filter(Boolean).join(' · ')});
      if (items.length >= 30) return {entry:true,items};
    }
  }
  const tree = window.__cxNaturalWatchApp?.tree;
  for (const task of tree?.enumerate?.() || []) {
    if (task.type !== 'exam') continue;
    items.push({title:String(task.title || '章节中的考试').slice(0,120),detail:'章节任务'});
    if (items.length >= 30) break;
  }
  return {entry:entry || visibleLists.length > 0 || items.length > 0,items};
}

module.exports = {readCourseExams};
