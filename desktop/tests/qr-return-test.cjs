// Isolated Electron test. All test URLs are mocked or resolved to loopback.
const assert = require('node:assert/strict');
const {app, BrowserWindow, WebContentsView, session} = require('electron');
const {createCourseBrowser} = require('../course-browser.cjs');
const {securePortalReturn} = require('../browser-policy.cjs');
const login = 'https://passport2.chaoxing.com/login';
const callback = 'http://i.chaoxing.com/base?code=fixture%2Bvalue&next=%2Fcourse%3Fx%3D4';
const secure = callback.replace('http:', 'https:');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.chaoxing.com 127.0.0.1');
app.commandLine.appendSwitch('no-proxy-server');

app.whenReady().then(async () => {
  assert.equal(securePortalReturn(callback, login), secure);
  for (const url of ['http://i.chaoxing.com/other', 'http://i.chaoxing.com:8080/base', 'http://i.chaoxing.com.evil.test/base', 'http://x@i.chaoxing.com/base']) {
    assert.equal(securePortalReturn(url, login), null);
  }
  assert.equal(securePortalReturn(callback, 'https://example.test'), null);
  const ses = session.fromPartition('qr-return-fixture');
  const win = new BrowserWindow({show:false});
  let plainRequests = 0;
  const events = [];
  const result = 'https://i.chaoxing.com/base';
  ses.webRequest.onSendHeaders({urls:['http://i.chaoxing.com/*']}, () => { plainRequests++; });
  ses.protocol.handle('https', ({url}) => new Response(url === login ? `<script>window.go=()=>location.href=${JSON.stringify(callback)}</script>` : 'portal', {headers:{'Content-Type':'text/html'}}));
  const browser = createCourseBrowser({win,WebContentsView,ses,inject:()=>{},log:event=>events.push(event)});
  assert.equal((await browser.goto(login)).ok, true);
  const wc = browser.view.webContents;
  await wc.executeJavaScript('window.go()');
  for (let i=0; i<70 && !wc.getURL().startsWith(result); i++) await new Promise(resolve => setTimeout(resolve,100));
  assert.equal(wc.getURL(), secure);
  assert.ok(events.includes('login-return-upgraded'));
  assert.equal(plainRequests, 0);
  console.log('PASS QR return uses HTTPS and preserves query parameters');
  browser.close();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
