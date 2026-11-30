// Run with Electron and a dedicated --user-data-dir. Both phases use a local protocol fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {app, BrowserWindow, dialog, session, webContents} = require('electron');
const portal = 'https://i.chaoxing.com/base';
const passport = 'https://passport2.chaoxing.com/login';
const phase = process.env.CX_LOGOUT_PHASE || 'logout';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
dialog.showErrorBox = (_title, detail) => console.error(detail);

async function until(read) {
  for (let i=0; i<150; i++) {
    const value = await read();
    if (value) return value;
    await sleep(100);
  }
  assert.fail('Timed out waiting for desktop state');
}

app.whenReady().then(async () => {
  const platform = session.fromPartition('persist:chaoxing');
  platform.protocol.handle('https', async ({url}) => {
    if (url === portal && !(await platform.cookies.get({name:'_uid'})).length) return Response.redirect(passport);
    const html = url === portal ? '<span id="personalName">Test account</span>' :
      '<p>扫码登录</p><canvas id="qrcode" width="160" height="160"></canvas>';
    return new Response('<meta charset="utf-8">' + html, {headers:{'Content-Type':'text/html; charset=utf-8'}});
  });
  const snapshot = path.join(app.getPath('userData'), 'login-session.bin');
  if (phase === 'logout') {
    await platform.cookies.set({url:portal,name:'_uid',value:'fixture',domain:'.chaoxing.com',secure:true});
    await platform.cookies.set({url:passport,name:'fixture-long',value:'fixture',secure:true,expirationDate:Date.now()/1000+600});
  }
  require('../main.js');
  const panel = await until(() => BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('file:'))?.webContents);
  const evalPanel = code => panel.executeJavaScript(code, true);
  await until(() => evalPanel('!!window.__cxApp && document.readyState === "complete"'));
  if (phase === 'logout') {
    const before = await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === portal));
    await before.executeJavaScript(`localStorage.setItem('fixture','old');sessionStorage.setItem('fixture','old')`);
    await platform.cookies.set({url:portal,name:'fixture-session',value:'fixture',secure:true});
    await until(() => fs.existsSync(snapshot));
    await until(() => evalPanel(`document.querySelector('#accName').textContent==='Test account'`));
    await evalPanel(`document.querySelector('#accUser').click();document.querySelector('[data-mi="logout"]').click();document.querySelector('#dlgOk').click();`);
    await until(() => evalPanel(`document.querySelector('#snackText')?.textContent.includes('已退出登录') || !document.querySelector('#verificationPanel').hidden`));
    assert.equal(before.isDestroyed(), true);
    assert.equal(await evalPanel(`document.querySelector('#accName').textContent`), '未读取账户');
    assert.equal((await evalPanel('window.__cxApp.coursesList()')).courses.length, 0);
    await evalPanel(`window.__cxApp.goto(${JSON.stringify(portal+'?fixture=storage')})`);
    const after = await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === portal+'?fixture=storage'));
    assert.equal(await after.executeJavaScript(`localStorage.getItem('fixture') || sessionStorage.getItem('fixture')`), null);
  } else {
    await until(() => evalPanel(`!document.querySelector('#verificationPanel').hidden`));
    assert.deepEqual(await platform.cookies.get({}), []);
    assert.equal(fs.existsSync(snapshot), false);
    await platform.cookies.set({url:portal,name:'_uid',value:'new-account',domain:'.chaoxing.com',secure:true});
    await evalPanel('window.__cxApp.home()');
    await until(() => evalPanel(`document.querySelector('#accName').textContent==='Test account'`));
    await evalPanel('window.__cxApp.logout()');
  }
  assert.deepEqual(await platform.cookies.get({}), []);
  assert.equal(fs.existsSync(snapshot), false);
  console.log('PASS '+phase);
  await evalPanel(`window.__cxApp.windowControl('quit')`).catch(()=>{});
}).catch(error => { console.error(error); app.exit(1); });
