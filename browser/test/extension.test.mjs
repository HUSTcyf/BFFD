// Chrome for Testing only. No personal profile, login data or live provider requests.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {chromium} from 'playwright-core';
import {offline,catHome} from './offline.mjs';

const executablePath = process.env.BFFD_EXTENSION_CHROME;
const dir = fileURLToPath(new URL('../extension', import.meta.url));
const home = 'https://chatgpt.com/';

test('真实扩展 · 原窗口接入、三站预检、长文转发、原会话恢复、刷新中止、独立出题、断开保留网页', {
  skip:!executablePath, timeout:95000
}, async t => {
  const ctx = await chromium.launchPersistentContext('', {executablePath, headless:true, chromiumSandbox:true,
    args:['--proxy-server=http://127.0.0.1:1','--disable-extensions-except='+dir, '--load-extension='+dir, '--disable-background-mode']});
  t.after(()=>ctx.close());
  await offline(ctx);
  // Allow only the loopback connector. All other requests still hit the mock above.
  await ctx.setOffline(false);
  await ctx.route(/^http:\/\/127\.0\.0\.1:\d+\/(?:bffd-connect|connect|poll)/, r=>r.continue());
  const tab = ctx.pages()[0] || await ctx.newPage();
  await tab.goto(home);
  await (await ctx.newPage()).goto('https://chat.deepseek.com/');
  await tab.evaluate(()=>window.keepMe=true);
  const proc=spawn(process.execPath,[fileURLToPath(new URL('../relay.mjs',import.meta.url))],
    {stdio:['pipe','pipe','inherit']});
  t.after(()=>proc.kill());
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  const next=async()=>{
    const line=await lines.next();
    assert.equal(line.done,false,'驱动应保持连接');
    return JSON.parse(line.value);
  };
  async function cmd(op,args={},expectOk=true) {
    proc.stdin.write(JSON.stringify({op,...args})+'\n');
    let result=await next();
    if (result.connect) {
      assert.match(result.connect,/^http:\/\/127\.0\.0\.1:\d+\/bffd-connect#/);
      const page=await ctx.newPage();
      await page.goto(result.connect).catch(e=>{ if(!page.isClosed())throw e; });
      result=await next();
    }
    while(result.progress) result=await next();
    assert.equal(result.ok,expectOk,result.error || op);
    return result;
  }
  const sites=(await cmd('open')).sites;
  assert.deepEqual([sites.deepseek.status,sites.chatgpt.status],['ready','ready']);
  assert.equal(await tab.evaluate(()=>window.keepMe),true);
  if (process.env.BFFD_EXTENSION_IDLE === '1') {
    // Longer than Chrome's normal extension service worker idle period.
    await new Promise(resolve=>setTimeout(resolve,36000));
    assert.equal(proc.exitCode,null,'空闲时扩展连接不应退出');
    assert.equal((await cmd('open')).sites.chatgpt.status,'ready');
    assert.equal(await tab.evaluate(()=>window.keepMe),true);
  }
  // Missing site: the extension must open and focus it even when the first load is still pending.
  const added=ctx.waitForEvent('page');
  await cmd('login',{site:'gemini'});
  const gemini=await added;
  await gemini.goto(catHome);
  await cmd('login',{site:'gemini'});
  assert.equal((await cmd('gemini',{action:'check'})).site.status,'ready');
  assert.equal(ctx.pages().filter(p=>p.url()===catHome).length,1);
  assert.equal(ctx.pages().filter(p=>p.url()===home).length,1);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[]);
  // A second candidate appearing after the first check must not be bypassed by a cached tab.
  const duplicate=await ctx.newPage();
  await duplicate.goto(home);
  await duplicate.locator('#prompt-textarea').fill('另一个标签的草稿');
  assert.match((await cmd('open',{newRun:true},false)).error,/多个候选/);
  assert.equal(await duplicate.locator('#prompt-textarea').innerText(),'另一个标签的草稿');
  await duplicate.close();
  const topic='长文';
  await cmd('open',{newRun:true});
  await cmd('send',{site:'chatgpt',text:topic});
  const reply=await cmd('read',{site:'chatgpt',timeout:7});
  assert.equal(reply.text,'白鹭🌊 & <字面量>\n'.repeat(1800)+'完卷');
  assert.match(reply.thread,/^[a-f0-9]{64}$/);
  await cmd('send',{site:'deepseek',text:reply.text});
  const peer=await cmd('read',{site:'deepseek',timeout:7});
  assert.match(peer.text,/完整回复，来自DeepSeek/);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic]);
  assert.deepEqual(await ctx.pages().find(p=>p.url().startsWith('https://chat.deepseek.com/')).evaluate(()=>window.submitted),[reply.text]);
  const record={topic,starter:'chatgpt',turns:[reply.text],threads:{chatgpt:reply.thread,deepseek:peer.thread}};
  assert.equal((await cmd('sync',record)).extra,peer.text);
  assert.equal((await cmd('resume',record)).extra,peer.text);
  await cmd('send',{site:'chatgpt',text:peer.text});
  const resumed=await cmd('read',{site:'chatgpt',timeout:7});
  assert.equal(resumed.thread,reply.thread);
  assert.equal(resumed.text,'第2条完整回复，来自ChatGPT');
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic,peer.text]);
  const draft=await cmd('gemini',{action:'ask',text:'测试出题',timeout:8});
  assert.ok(draft.text);
  assert.equal(ctx.pages().length,3);
  // A same-URL reload of either tab invalidates the preflight before filling the peer.
  // Preload mock homepages so their first navigation also goes through offline routing.
  const second=await ctx.newPage(), other=await ctx.newPage();
  await Promise.all([second.goto(home),other.goto('https://chat.deepseek.com/')]);
  await other.locator('textarea').fill('要保留到开局的草稿');
  assert.equal((await cmd('open')).sites.deepseek.status,'draft');
  assert.equal(await other.locator('textarea').inputValue(),'要保留到开局的草稿');
  const nextSites=(await cmd('open',{newRun:true})).sites;
  assert.deepEqual([nextSites.chatgpt.status,nextSites.deepseek.status],['ready','ready']);
  assert.equal(ctx.pages().length,5);
  await second.reload();
  const failed=await cmd('send',{site:'deepseek',text:'页面变化后不得提交'},false);
  assert.match(failed.error,/刷新|已变化|关闭/);
  assert.deepEqual(await other.evaluate(()=>[window.submitted,document.querySelector('textarea').value]),[[],'']);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic,peer.text]);
  proc.stdin.end();
  await new Promise(resolve=>proc.once('exit',resolve));
  assert.equal(tab.isClosed(),false);
});
