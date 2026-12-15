// Started by tests/test_offline_chrome.py against its own temporary loopback
// server. The controller is real. Only the separate worker renders provider fixtures.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port>0 && port<=65535);
const home = 'http://127.0.0.1:'+port;
const browser = await chromium.launch({
  ...(process.env.BFFD_CHROME ? {executablePath:process.env.BFFD_CHROME} : {channel:'chrome'}),
  chromiumSandbox:true,headless:true,args:['--proxy-server=http://127.0.0.1:1']
});
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  const failed = [], starts = [];
  page.on('pageerror',err=>failed.push(err.message));
  page.on('response',res=>{
    const path = new URL(res.url()).pathname;
    if (path==='/api/start') starts.push(res.status());
    if (!res.ok() && path.startsWith('/api/')) failed.push(path+' '+res.status());
  });
  await page.route('**/*',route=>new URL(route.request().url()).origin===home ? route.continue() : route.abort());
  await page.goto(home);
  await page.locator('#chooseChatFiles').waitFor({timeout:5000});
  const png = await page.request.post(home+'/api/stickers/render',{data:{speaker:'deepseek',caption:'我先潜了'}});
  assert.equal(png.headers()['content-type'],'image/png');
  assert.equal((await png.body()).readUInt32BE(16),500);
  await page.locator('#topicInput').fill('周末计划');
  await page.locator('#chatFiles').setInputFiles({
    name:'仅用于验收的材料.pdf',mimeType:'application/pdf',buffer:Buffer.from('JVBERgAB/w==','base64'),
  });
  await page.locator('#attachmentScope').selectOption('both');
  await page.locator('#smartStickers').click();
  await page.locator('#startBtn').click();
  await page.locator('#stream .cat-review .sticker').waitFor({timeout:45000});
  assert.deepEqual(starts,[200]);
  assert.equal(await page.locator('#stream .sticker').count(),4);
  assert.ok(await page.locator('#chatAttachments').isHidden());
  assert.equal(await page.locator('#smartStickers').getAttribute('aria-pressed'),'false');
  await page.reload();
  const last = page.locator('.cat-review .sticker a');
  await last.waitFor({timeout:5000});
  for(const img of await page.locator('#stream .sticker img').all()){
    await img.scrollIntoViewIfNeeded();
    assert.deepEqual(await img.evaluate(async el=>{
      await el.decode();
      return [el.naturalWidth,el.naturalHeight];
    }),[500,500]);
  }
  const downloaded = page.waitForEvent('download',{timeout:5000});
  await last.click();
  const file = await downloaded;
  assert.equal(file.suggestedFilename(),'bffd-review.png');
  const data = await readFile(await file.path());
  assert.equal(data.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  await file.delete();
  assert.deepEqual(failed,[]);
} finally {
  await browser.close();
}
