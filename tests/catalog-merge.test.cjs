const assert = require('node:assert/strict');
const {test} = require('node:test');
const {JSDOM} = require('../userscript/node_modules/jsdom');
const {catalogCode, mergeCatalogProgress} = require('../desktop/page-catalog.cjs');

test('later catalog rows without click targets retain their explicit numeric badges', () => {
  const html = '<div class="posCatalog_select"><span class="posCatalog_name" title="7.1 阅读">7.1 阅读 <span class="catalog_points_yi"><span class="orangeNew">0</span></span></span></div>';
  const dom = new JSDOM(html,{url:'https://unit.chaoxing.com/mycourse/studentstudy',runScripts:'outside-only'});
  try {
    const result = dom.window.eval(catalogCode());
    assert.equal(result.items[0].title,'7.1 阅读');
    assert.equal(result.items[0].pending,0);
    assert.equal(dom.window.eval(catalogCode({title:'7.1 阅读'})).ok,false);
  } finally {dom.window.close()}
});

test('combine later chapter progress without replacing the active learning state', () => {
  const learning={ok:true,items:[{title:'7.1 阅读',pending:null},{title:'7.2 视频',pending:0}],jobs:[{type:'video'}]};
  const landing={ok:true,items:[{title:'7.1 阅读',pending:1},{title:'7.2 视频',pending:3},{title:'8.1 回放',pending:2}]};
  const result=mergeCatalogProgress(learning,landing);
  assert.deepEqual(result.items.map(item=>item.pending),[1,0,2]);
  assert.equal(result.jobs,learning.jobs);
  assert.equal(learning.items[0].pending,null);
});

test('auto opens the first known pending leaf ahead of read-only or unknown rows and tries a different leaf next', () => {
  const html = `<div class="posCatalog_select"><span class="posCatalog_name">1 标题</span></div>
    <div class="posCatalog_select"><a href="#" class="posCatalog_name">2.1 未知</a></div>
    <div class="posCatalog_select"><a href="#" class="posCatalog_name">5.5 餐饮工作人员实践</a><span class="catalog_points_yi">1</span></div>
    <div class="posCatalog_select"><a href="#" class="posCatalog_name">5.6 护理员职业实践</a><span class="catalog_points_yi">1</span></div>`;
  const dom = new JSDOM(html,{url:'https://unit.chaoxing.com/mycourse/studentstudy',runScripts:'outside-only'});
  try {
    dom.window.document.addEventListener('click',event=>event.preventDefault());
    const first=dom.window.eval(catalogCode({strategy:'auto'}));
    assert.equal(first.title,'5.5 餐饮工作人员实践');
    const next=dom.window.eval(catalogCode({strategy:'auto',skipTitles:[first.title]}));
    assert.equal(next.title,'5.6 护理员职业实践');
  } finally {dom.window.close()}
});

test('chapter numbers distinguish identical quiz titles even when title attributes omit numbers', () => {
  const dom = new JSDOM('<div class="posCatalog_select"><span class="posCatalog_name" title="章节测验">5.9 章节测验</span></div><div class="posCatalog_select"><span class="posCatalog_name" title="章节测验">6.5 章节测验</span></div>',{url:'https://unit.chaoxing.com/mycourse/studentstudy',runScripts:'outside-only'});
  try { assert.deepEqual(Array.from(dom.window.eval(catalogCode()).items,item=>item.title),['5.9 章节测验','6.5 章节测验']); } finally {dom.window.close()}
});

test('same chapter ID joins differently numbered directories and preserves the live progress', () => {
  const learning={ok:true,items:[{chapterId:'101',key:'knowledge-101',title:'2.1 1.1 新中国的成立',pending:0}]};
  const landing={ok:true,items:[
    {chapterId:'101',key:'knowledge-101',title:'1.1 新中国的成立',pending:2},
    {chapterId:'102',key:'knowledge-102',title:'1.2 新中国人民政权的巩固',pending:2}
  ]};
  const result=mergeCatalogProgress(learning,landing);
  assert.deepEqual(result.items.map(({title,pending})=>[title,pending]),[
    ['1.1 新中国的成立',0],['1.2 新中国人民政权的巩固',2]
  ]);
  assert.equal(result.items[0].key,'knowledge-101');
});

test('alias fallback pairs uniquely but never joins different known IDs or ambiguous names', () => {
  const result = mergeCatalogProgress({ok:true,items:[
    {title:'2.1  1.1 新中国的成立',pending:0},
    {title:'2.2 1.2 同名',chapterId:'21',pending:0},
    {title:'3.1 2.1 测验',pending:0},
    {title:'4.1 2.1 测验',pending:2},
  ]},{ok:true,items:[
    {title:'1.1 新中国的成立',pending:2},
    {title:'1.2 同名',chapterId:'22',pending:2},
    {title:'2.1 测验',pending:2}
  ]});
  assert.equal(result.items.length,6);
  assert.equal(result.items[0].title,'1.1 新中国的成立');
  assert.equal(result.items[0].pending,0);
  assert.deepEqual(result.items.filter(i=>i.chapterId).map(i=>i.chapterId),['21','22']);
});

test('duplicate DOM entries of one ID collapse and opening by ID selects the exact chapter', () => {
  const row = (id,title) => '<div class="posCatalog_select" id="cur'+id+'"><a href="#" class="posCatalog_name">'+title+'</a></div>';
  const dom=new JSDOM(row('201','2.1 章节测验')+row('201','2.1 章节测验')+row('202','2.1 章节测验'),
    {url:'https://unit.chaoxing.com/mycourse/studentstudy',runScripts:'outside-only'});
  try {
    const data=mergeCatalogProgress(null,dom.window.eval(catalogCode()));
    assert.deepEqual(Array.from(data.items,item=>item.key),['knowledge-201','knowledge-202']);
    const clicked=[];
    dom.window.document.addEventListener('click',event=>{event.preventDefault();clicked.push(event.target.parentElement.id);});
    assert.equal(dom.window.eval(catalogCode({key:'knowledge-202',title:'章节测验'})).ok,true);
    assert.deepEqual(clicked,['cur202']);
    assert.equal(dom.window.eval(catalogCode({key:'knowledge-203',title:'2.1 章节测验'})).ok,false);
  } finally {dom.window.close();}
});
