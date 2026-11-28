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
