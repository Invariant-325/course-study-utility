const test = require('node:test');
const assert = require('node:assert/strict');
const {JSDOM} = require('../userscript/node_modules/jsdom');
const {readCourseExams} = require('../desktop/course-exams.cjs');

function read(html, path='/mycourse/stu') {
  const {window} = new JSDOM(html,{runScripts:'outside-only',url:'https://unit.chaoxing.com'+path});
  try {
    window.HTMLElement.prototype.getClientRects=()=>[{}];
    window.HTMLElement.prototype.click=()=>assert.fail('Exam recognition must never click the page');
    return JSON.parse(JSON.stringify(window.eval('('+readCourseExams.toString()+')()')));
  } finally {window.close()}
}

test('recognizes a course exam entry without treating chapter quizzes as exams',()=>{
  assert.deepEqual(read('<button>章节测验</button><a href="/mycourse/exercises">考试复习</a>'),{entry:false,items:[]});
  assert.deepEqual(read('<button>章 节 测 验</button><a href="/exam/list">考试</a>'),{entry:true,items:[]});
});

test('reads visible exam name, time and status from an exam listing',()=>{
  const result=read('<h1>考试列表</h1><table><tbody>'+
    '<tr><th>考试名称</th><th>开始时间</th></tr>'+
    '<tr><td>第八章课程考试</td><td>2026-11-28 14:00</td><td>未开始</td><td><button>开始考试</button></td></tr>'+
    '<tr hidden><td>隐藏考试</td></tr></tbody></table>','/exam/list');
  assert.deepEqual(result,{entry:true,items:[{title:'第八章课程考试',detail:'2026-11-28 14:00 · 未开始'}]});
});

test('does not treat an active exam question table as an exam listing',()=>{
  assert.deepEqual(read('<h1>正在考试</h1><table><tbody><tr><td>第 1 题</td></tr></tbody></table>','/exam/answer'),
    {entry:false,items:[]});
});
