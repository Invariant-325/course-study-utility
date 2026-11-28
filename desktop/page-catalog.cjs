const {readChapterProgress,readPlatformHtml,catalogRequestUrl}=require('./catalog-progress.cjs');
const {cleanChapterTitle} = require('./chapter-title.cjs');

function catalogChapterId(node) {
  if (!node) return '';
  const explicit = node.getAttribute('data-knowledge-id');
  if (/^\d+$/.test(explicit || '')) return explicit;
  return /^cur(\d+)$/.exec(node.id)?.[1] || '';
}

function catalogRowTitle(node, clean, fallback = '') {
  const label = node.querySelector('.chapter-title,.catalog_name,.catalog_title,.posCatalog_name,.chapter_name,.chapter-name');
  const normalize = value => clean(String(value || '').replace(/\s+/g,' ').trim().replace(/^\d+\s+(?=\d+[.．]\d+)/,''));
  const visible = normalize(label?.textContent || node.textContent);
  const title = normalize(label?.getAttribute('title') || fallback);
  const number = visible.match(/^\d+(?:[.．]\d+)+(?=\s|[^\d.．])/);
  if (!title) return visible;
  return number && !/^\d+(?:[.．]\d+)+/.test(title) ? number[0]+' '+title : title;
}

// Runs in each platform frame, including the course landing page before the
// userscript mounts. Click existing DOM controls; never synthesize signed URLs.
function inspectCatalog(clean, action = null, doc = document, readProgress = readChapterProgress, readTitle = catalogRowTitle, readId = catalogChapterId) {
  const text = e => String(e?.textContent || '').replace(/\s+/g,' ').trim();
  const clickable = e => e.matches('a[href],[onclick],[role=button]') ? e : e.querySelector('a[href],[onclick],[role=button]');
  let nodes = [...doc.querySelectorAll('.posCatalog_select:not(.posCatalog_first),.chapter_item,.chapter-item,.chapter_unit,.chapter-unit,.catalog_item,.catalog-item')];
  nodes = nodes.filter(e => !nodes.some(other => other !== e && e.contains(other)));
  if (!nodes.length) {
    if(!/\/mycourse\/|\/course\//i.test(location.pathname))return {ok:false,reason:'not-course-page',items:[]};
    nodes = [...doc.querySelectorAll('a[href],[onclick],[role=button]')].filter(e => {
      const title = e.getAttribute('title') || text(e);
      return /^(?:\d+\s+)?\d+(?:[.．]\d+)+\s*\S/.test(title) && title.length < 240;
    });
    nodes = nodes.filter(e => !nodes.some(other => other !== e && e.contains(other)));
  }
  if(!nodes.length&&/暂无章节|暂无课程内容|还没有章节|暂无目录/.test(doc.body?.textContent||''))return {ok:true,source:'course-page',items:[],jobs:[],emptyCatalog:true};
  const rows = nodes.flatMap((node,index) => {
    const target=clickable(node);
    if (node.matches('.posCatalog_first,.firstLayer,.chapter-heading,.chapter_head')) return [];
    const title = readTitle(node,clean,target?.getAttribute('title'));
    if (!title) return [];
    const progress=readProgress(node);
    const locked=target?.getAttribute('aria-disabled')==='true'||node.matches('.locked,.disabled')||!!node.querySelector('.icon-lock,.chapter-lock');
    return [{node,target,index,title,chapterId:readId(node),...progress,locked}];
  });
  const fresh=window.__cxLandingProgress;
  if(doc===document&&fresh?.url===location.href&&Date.now()-fresh.at<45000){for(const row of rows){const item=fresh.data.items.find(i=>row.chapterId ? i.chapterId===row.chapterId : !i.chapterId&&i.title===row.title);if(item&&row.pending!==0&&fresh.baseline?.[row.chapterId?'id:'+row.chapterId:row.title]===JSON.stringify(readProgress(row.node))){Object.assign(row,{...item,node:row.node,target:row.target,index:row.index});}}}
  if (action) {
    const actionable=rows.filter(row=>row.target&&!row.locked);
    const skipped=new Set(Array.isArray(action.skipTitles)?action.skipTitles:[]);
    let row;
    if(action.title){
      row=action.key?.startsWith('knowledge-')
        ? actionable.find(r=>r.chapterId && 'knowledge-'+r.chapterId===action.key)
        : actionable.find(r=>(!action.key||action.key.startsWith('tree-')||'chapter-'+r.index===action.key)&&r.title===action.title);
    }else{
      const available=actionable.filter(r=>!skipped.has(r.title));
      row=available.find(r=>r.pending>0)||available.find(r=>r.complete!==true);
    }
    if(!row){
      const incomplete=rows.some(r=>r.complete!==true);
      return {ok:false,reason:!rows.length?'no-catalog':incomplete?'no-actionable-chapter':'no-pending-chapter'};
    }
    const href=row.target.getAttribute('href')||'';
    if (/^(?:https?:|\/)/i.test(href)) {
      let url;try{url=new URL(href,location.href)}catch{return {ok:false,reason:'invalid-link'}}
      if(!/^https?:$/.test(url.protocol)||!/(^|\.)(chaoxing|xuexitong)\.com$/i.test(url.hostname))return {ok:false,reason:'blocked-link'};
    } else if(href && !/^(?:#|javascript:)/i.test(href)) return {ok:false,reason:'blocked-link'};
    row.target.click();return {ok:true,title:row.title};
  }
  const walker=doc.createTreeWalker(doc.body,4),parts=[];while(walker.nextNode())parts.push(walker.currentNode.nodeValue);
  const body=String(doc===document&&doc.body?.innerText?doc.body.innerText:parts.join(' '));
  const sum=body.match(/已完成任务点\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/);
  const summary=doc===document&&fresh?.url===location.href&&Date.now()-fresh.at<45000&&fresh.data.summary?fresh.data.summary:sum&&Number(sum[1])<=Number(sum[2])?{done:Number(sum[1]),total:Number(sum[2])}:null;
  return {ok:rows.length>0,source:'course-page',items:rows.map(({node,target,index,...item})=>({key:item.chapterId?'knowledge-'+item.chapterId:'chapter-'+index,...item})),summary,
    progress:{items:rows.map(r=>({title:r.title,text:r.title,chapterId:r.chapterId,pending:r.pending,active:r.node.matches('.posCatalog_active,.active')}))},jobs:[],cursor:null};
}
function catalogCode(action) {return '('+inspectCatalog.toString()+')('+cleanChapterTitle.toString()+','+JSON.stringify(action||null)+',document,'+readChapterProgress.toString()+','+catalogRowTitle.toString()+','+catalogChapterId.toString()+')';}
function refreshCatalogCode(force=false){return `(async()=>{const previous=window.__cxLandingProgress;if(!${!!force}&&previous?.url===location.href&&Date.now()-previous.at<30000)return {ok:true,cached:true};const url=location.href;const readId=${catalogChapterId.toString()};const baseline=Object.fromEntries([...document.querySelectorAll('.posCatalog_select,.chapter_item,.chapter-item,.catalog_item,.catalog-item')].map(e=>[readId(e)?'id:'+readId(e):(${catalogRowTitle.toString()})(e,${cleanChapterTitle.toString()}),JSON.stringify((${readChapterProgress.toString()})(e))]));try{const res=await fetch((${catalogRequestUrl.toString()})(),{credentials:'include',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(6000)});if(!res.ok||location.href!==url)return{ok:false};const doc=new DOMParser().parseFromString(await (${readPlatformHtml.toString()})(res),'text/html');const data=(${inspectCatalog.toString()})(${cleanChapterTitle.toString()},null,doc,${readChapterProgress.toString()},${catalogRowTitle.toString()},${catalogChapterId.toString()});if(!data.ok||location.href!==url)return{ok:false};window.__cxLandingProgress={url,at:Date.now(),data,baseline};return{ok:true};}catch{return{ok:false};}})()`;}
// Some platform views prefix the author's chapter number with their own.
function catalogTitleAlias(title) {
  return title.replace(/^\d+(?:[.．]\d+)*\s+(?=\d+(?:[.．]\d+)+[\s\p{L}])/u, '');
}

function uniqueMatches(items, keyOf) {
  const matches = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (key) matches.set(key, matches.has(key) ? null : item);
  }
  return matches;
}

function distinctChapters(items) {
  const seen = new Set();
  return items.filter(item => {
    if (!item.chapterId) return true;
    if (seen.has(item.chapterId)) return false;
    seen.add(item.chapterId);
    return true;
  });
}

// Match the same chapter across the course landing and learning directories.
function mergeCatalogProgress(learning, landing) {
  if (!learning?.ok || !learning.items?.length) {
    return landing?.ok ? {...landing, items:distinctChapters(landing.items || [])} : landing || learning;
  }
  const liveItems = distinctChapters(learning.items);
  if (!landing?.ok || !landing.items?.length) return {...learning, items:liveItems};

  const landingItems = distinctChapters(landing.items);
  const titleOf = item => cleanChapterTitle(item.title);
  const aliasOf = item => catalogTitleAlias(titleOf(item));
  const liveById = uniqueMatches(liveItems, item => item.chapterId);
  const pairs = new Map();
  const pairedLive = new Set();
  function pair(fallback, live) {
    if (!live || pairs.has(fallback) || pairedLive.has(live)) return;
    if (fallback.chapterId && live.chapterId && fallback.chapterId !== live.chapterId) return;
    pairs.set(fallback, live);
    pairedLive.add(live);
  }
  for (const item of landingItems) pair(item, liveById.get(item.chapterId));
  for (const keyOf of [titleOf, aliasOf]) {
    const remainingLive = uniqueMatches(liveItems.filter(item => !pairedLive.has(item)), keyOf);
    const remainingLanding = uniqueMatches(landingItems.filter(item => !pairs.has(item)), keyOf);
    for (const [key, item] of remainingLanding) if (item) pair(item, remainingLive.get(key));
  }

  const mergedByLive = new Map();
  for (const [fallback, live] of pairs) {
    const result = {...live};
    const alias = aliasOf(fallback);
    if (alias === aliasOf(live) && titleOf(live) !== alias && titleOf(fallback) === alias) result.title = fallback.title;
    const chapterId = live.chapterId || fallback.chapterId;
    if (chapterId) Object.assign(result, {chapterId, key:'knowledge-'+chapterId});
    else if (fallback.key) result.key = fallback.key;
    for (const field of ['pending', 'total', 'completed', 'videoDone', 'quizDone']) {
      if (result[field] == null && fallback[field] != null) result[field] = fallback[field];
    }
    if (result.pending != null) result.complete = result.pending === 0;
    mergedByLive.set(live, result);
  }
  const liveRows = liveItems.map(item => mergedByLive.get(item) || item);
  const items = landingItems.length > liveItems.length
    ? [...landingItems.map(item => mergedByLive.get(pairs.get(item)) || item), ...liveItems.filter(item => !pairedLive.has(item))]
    : [...liveRows, ...landingItems.filter(item => !pairs.has(item))];
  return {...learning, items, summary: learning.summary || landing.summary};
}
module.exports={inspectCatalog,catalogCode,refreshCatalogCode,mergeCatalogProgress,catalogChapterId};
