import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { contextFor } from './fixtures.mjs';

const home = 'http://127.0.0.1:8765';
const question = '时光银行只收休息日，两位柜员把星期三存了进去，怎么取出半个周末？';

const ready = {status:'ready', message:'已就绪'};
const withDraft = {deepseek:ready, chatgpt:{status:'draft',message:'输入框有未发送的文字'}};

async function panel(t, {runs=[], job={running:false}, config={}, sites={}, connected=false, sync, check} = {}) {
  const ctx = await contextFor(t, {width:1366,height:768});
  const state = {
    config:{mode:'browser', max_rounds:5, starter:'deepseek', use_memory:true, auto_converge:true,
      gemini_search:true, gemini_review:false,...config},
    job, browser:{window_open:connected,sites:{...sites}}, gemini:{}, memory:{}, runs
  };
  const choices = {deepseek:[{id:'a1',category:'事件',text:'把一颗星星寄存在当铺。'}],
    chatgpt:[{id:'b1',category:'设定',text:'擅长给流星开迟到证明。'}]};
  const posts = [], errors = [];
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('**/*', async route => {
    const req = route.request(), {origin, pathname} = new URL(req.url());
    if (origin !== home) return route.abort();
    if (pathname === '/api/state') return route.fulfill({json:state});
    if (req.method() === 'POST') {
      const body = req.postDataJSON();
      posts.push([pathname, body]);
      if (pathname === '/api/config') {
        Object.assign(state.config, body);
        return route.fulfill({json:{ok:true, config:state.config}});
      }
      if (pathname === '/api/browser/check' && check) {
        await check(state);
        return route.fulfill({json:{ok:true, sites:state.browser.sites}});
      }
      if (['/api/browser/close','/api/browser/connect','/api/browser/login','/api/browser/extensions'].includes(pathname)) {
        if (pathname.endsWith('/connect')) state.browser.window_open=true;
        if (pathname.endsWith('/close')) state.browser={window_open:false,sites:{}};
        return route.fulfill({json:{ok:true}});
      }
      if (pathname === '/api/gemini/login') return route.fulfill({json:{ok:true}});
      if (pathname === '/api/gemini/preview') return route.fulfill({json:{choices}});
      if (pathname === '/api/gemini/topics') return route.fulfill({json:{topics:[question], sources:[]}});
      if (pathname === '/api/start') return route.fulfill({json:{ok:true}});
      if (pathname === '/api/runs/delete') {
        const i = state.runs.findIndex(r=>r.id===body.id && r.revision===body.revision);
        if (i < 0) return route.fulfill({status:409,json:{ok:false,error:'记录已更新，请重新确认'}});
        state.runs.splice(i,1);
        if (state.job.record_id===body.id) state.job={running:false};
        return route.fulfill({json:{ok:true}});
      }
      if (pathname === '/api/runs/sync') {
        const result = sync ? await sync(state,body) : {ok:true,recovered:null};
        return route.fulfill({status:result.ok ? 200 : 400,json:result});
      }
      if (pathname === '/api/resume') {
        state.job = {running:true,mode:'browser',record_id:body.id,elapsed:0,log:['核对官网']};
        return route.fulfill({json:{ok:true,record_id:body.id}});
      }
      return route.abort();
    }
    if (/^\/api\/runs\/[\d-]+\/stickers\/(?:1|review)\.png$/.test(pathname))
      return route.fulfill({path:fileURLToPath(new URL('../../web/assets/logo.png',import.meta.url))});
    if (!/^\/(?:app\.js|reply\.js|vendor\/(?:markdown-(?:it(?:-cjk-friendly)?|math)\.min\.js|katex\.min\.css|fonts\/KaTeX_[\w-]+\.woff2)|style\.css|assets\/[a-z_]+\.png)?$/.test(pathname)) return route.abort();
    const file = pathname.slice(1) || 'index.html';
    return route.fulfill({path:fileURLToPath(new URL('../../web/' + file, import.meta.url))});
  });
  await page.goto(home);
  const el = selector => page.locator(selector);
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  async function expectText(expected) {
    for (const [id,value] of Object.entries(expected))
      assert.equal(await el('#' + id).textContent(),value,id);
  }
  return {page,el,state,posts,expectText,requests:path=>posts.filter(([url])=>url===path).map(([,body])=>body)};
}

function pending() {
  let release;
  const wait = new Promise(resolve=>release=resolve);
  return {wait,release};
}

const docs = [
  {name:'文档.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF')},
  {name:'数据.csv',mimeType:'text/csv',buffer:Buffer.from('a,b\n1,2')},
  {name:'对照表.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer:Buffer.from([0,1,2,255])}
];
const packed = file=>({name:file.name,type:file.mimeType,data:file.buffer.toString('base64')});

test('开局可多选文件、移除单个、选择双方和开启本局斗图，提交后清空',async t=>{
  const {el,requests,page} = await panel(t);
  assert.equal(await el('#chatFiles').getAttribute('accept'),null);
  const chooser = page.waitForEvent('filechooser');
  await el('#chooseChatFiles').click();
  const c = await chooser;
  assert.ok(c.isMultiple());
  await c.setFiles(docs);
  assert.equal(await el('#chatAttachments .file-chip').count(),3);
  assert.equal(await el('#attachmentScope').inputValue(),'starter');
  assert.match(await el('#attachmentScope option:checked').textContent(),/DeepSeek/);
  await el('#chatAttachments .file-chip button').nth(1).click();
  await el('#attachmentScope').selectOption('both');
  await el('#smartStickers').click();
  await el('#topicInput').fill('请看文件');
  assert.deepEqual(requests('/api/start'),[]);
  await el('#startBtn').click();
  await el('#startBtn:enabled').waitFor();
  assert.deepEqual(requests('/api/start'),[{topic:'请看文件',mode:'browser',starter:'deepseek',
    attachments:[packed(docs[0]),packed(docs[2])],attachment_scope:'both',stickers:'gemini',gemini_review:false}]);
  assert.ok(await el('#chatAttachments').isHidden());
  assert.equal(await el('#smartStickers').getAttribute('aria-pressed'),'false');
  assert.deepEqual(requests('/api/config'),[]);
});

test('前端只提供智能斗图，默认关闭，可切换，提交后重置',async t=>{
  const {page,el,requests}=await panel(t);
  const smart=el('#smartStickers');
  assert.equal(await page.getByRole('button',{name:'本地模板'}).count(),0);
  assert.equal(await smart.getAttribute('aria-pressed'),'false');
  await smart.click();
  assert.equal(await smart.getAttribute('aria-pressed'),'true');
  assert.match(await el('#stickerNote').innerText(),/画面描述发给 Gemini/);
  await smart.click();
  assert.ok(await el('#stickerNote').isHidden());
  await smart.click();
  for (const [width,height] of [[1366,768],[320,568],[844,390]]) {
    await page.setViewportSize({width,height});
    for (const item of [smart,el('#startBtn')]) {
      const box=await item.boundingBox();
      assert.ok(box && box.x>=0 && box.x+box.width<=width+1 && box.y>=0 && box.y+box.height<=height+1,
        JSON.stringify({box,width,height}));
    }
  }
  await el('#topicInput').fill('摸鱼');
  await el('#startBtn').click();
  await el('#startBtn:enabled').waitFor();
  assert.deepEqual(requests('/api/start'),[{topic:'摸鱼',mode:'browser',stickers:'gemini',gemini_review:false}]);
  assert.equal(await smart.getAttribute('aria-pressed'),'false');
  assert.deepEqual(requests('/api/config'),[]);
});

test('生图期间可读正文，画面描述可在本地单独展开，转义网页文字',async t=>{
  const run={id:'20261214-123456',topic:'摸鱼',mode:'browser',starter:'deepseek',status:'running',
    max_rounds:2,stickers:'gemini',messages:[{speaker:'user',text:'摸鱼',round:0},
      {speaker:'deepseek',round:1,text:'我没偷吃！\n【表情：被发现了】',
        sticker_scene:'【画面：鲸尾藏着饼干<img src=x>】',sticker:{status:'generating',caption:'被发现了'}}]};
  const {el}=await panel(t,{runs:[run]});
  assert.match(await el('.sticker-caption').innerText(),/正在画/);
  assert.doesNotMatch(await el('.msg-bubble').innerText(),/饼干/);
  assert.equal(await el('.sticker img,.sticker-scene img').count(),0);
  await el('.sticker-scene summary').click();
  assert.match(await el('.sticker-scene').innerText(),/鲸尾藏着饼干<img src=x>/);
});

test('附件按手动草稿、Gemini 出题和选中题目隔离，重置释放文件',async t=>{
  const {el,requests} = await panel(t);
  await el('#chatFiles').setInputFiles(docs[0]);
  await el('#smartStickers').click();
  await el('[data-kind=gemini]').click();
  await el('#topicUseMemory').uncheck();
  await el('#topicFiles').setInputFiles(docs[1]);
  assert.match(await el('#topicDisclosure').textContent(),/两次/);
  await el('#generateTopics').click();
  await el('#topicOptions button').click();
  assert.deepEqual(requests('/api/gemini/topics'),[{use_memory:false,web_search:true,attachments:[packed(docs[1])]}]);
  assert.ok(await el('#chatAttachments').isHidden());
  await el('#startBtn').click();
  await el('[data-kind=manual]:enabled').waitFor();
  assert.equal(requests('/api/start')[0].attachments,undefined);
  assert.equal(requests('/api/start')[0].stickers,undefined);
  await el('[data-kind=manual]').click();
  assert.match(await el('#chatAttachments').textContent(),/文档.pdf/);
  await el('#resetChatBtn').click();
  assert.ok(await el('#chatAttachments').isHidden());
  assert.equal(await el('#smartStickers').getAttribute('aria-pressed'),'false');
});

test('文件限制、换模式和小屏文件布局',async t=>{
  const {page,el,requests} = await panel(t);
  await el('#chatFiles').setInputFiles([...docs,...docs]);
  await el('#toast.is-err').filter({hasText:'5'}).waitFor();
  assert.ok(await el('#chatAttachments').isHidden());
  await el('#chatFiles').setInputFiles([...docs,{...docs[1],name:'超长文件名'.repeat(10)+'.csv'}]);
  for(const [width,height] of [[1366,768],[320,568],[844,390]]) {
    await page.setViewportSize({width,height});
    for(const selector of ['#startBtn','#attachmentScope','#chooseChatFiles','#smartStickers']) {
      const box = await el(selector).boundingBox();
      assert.ok(box && box.x>=0 && box.x+box.width<=width+1 && box.y>=0 && box.y+box.height<=height+1,
        JSON.stringify({selector,box,width,height}));
    }
  }
  await el('#navSettings').click();
  await el('#cfgMode [data-val=adb]').click();
  await el('#hintMode').filter({hasText:'手机'}).waitFor({state:'attached'});
  await el('#cfgMode [data-val=browser]').click();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor({state:'attached'});
  await el('#navChat').click();
  assert.ok(await el('#chatAttachments').isHidden());
  assert.deepEqual(requests('/api/start'),[]);
});

test('本地表情可下载，点评与玩家显示图片，文字兜底保留台词',async t=>{
  const run = {id:'20261214-123456',topic:'游泳',mode:'browser',starter:'deepseek',status:'done',
    end_reason:'max_rounds',max_rounds:2,stickers:true,
    messages:[{speaker:'deepseek',round:1,text:'冲吧。\n【表情：起飞】',sticker:{status:'sent',caption:'起飞',source:'template'}},
      {speaker:'chatgpt',round:2,text:'等等我。\n【表情：哇】',sticker:{status:'text',caption:'哇'}}],
    review:{status:'done',text:'真精彩！\n【表情：赞】',sticker:{status:'local',caption:'赞'}}};
  const {el,posts} = await panel(t,{runs:[run]});
  assert.deepEqual(await el('.msg-bubble').allTextContents(),['冲吧。','等等我。\n【表情：哇】']);
  assert.equal(await el('.cat-review p').innerText(),'真精彩！');
  assert.equal(await el('#stream .sticker a[download] img').count(),2);
  assert.equal(await el('.msg--deepseek .sticker img').getAttribute('src'),'/api/runs/'+run.id+'/stickers/1.png');
  assert.match(await el('.msg--deepseek .sticker-caption').innerText(),/本地模板/);
  assert.match(await el('.cat-review .sticker img').getAttribute('alt'),/赞/);
  assert.deepEqual(posts,[]);
});

function answerRun(text,layout) {
  return {id:'20261214-123456',topic:'阶段报告',mode:'browser',starter:'chatgpt',status:'done',
    end_reason:'max_rounds',max_rounds:1,messages:[{speaker:'chatgpt',round:1,text,layout}]};
}

test('回答按安全 Markdown 显示，原始 HTML、外部图片和代码中的评分示例不执行',async t=>{
  const text = ['## 结论','**粗体**、_斜体_、`示例`','', '- 一','- 二','','> 摘录','',
    '| 等级 | 值 |','|---|---|','|甲|1|','', '```txt','测试成绩50%','10/20 分','甲','2/10','乙','8/10','```',
    '<img src=x onerror=alert(1)> ![外部图](https://example.org/tracker.png) [坏链接](javascript:alert(1))'].join('\n');
  const {el,posts} = await panel(t,{runs:[answerRun(text)]});
  for(const selector of ['h2','strong','em','code','blockquote','pre code','table td'])
    assert.ok(await el('.msg-bubble '+selector).count(),selector);
  assert.equal(await el('.msg-bubble li').count(),2);
  assert.equal(await el('.msg-bubble img,.msg-bubble script,.msg-bubble a[href^="javascript:"],.score-card').count(),0);
  assert.match(await el('.msg-bubble').innerText(),/<img src=x/);
  assert.deepEqual(posts,[]);
});

test('Markdown 在中文标点后紧接正文时加粗，网页列表、点评和原文切换一致',async t=>{
  const item='**外貌：**蓝紫渐变长发。';
  const text=item+'\n**性格：**热情。';
  const run=answerRun(text,[['ul',0,text.length],['li',0,item.length],['li',item.length+1,text.length]]);
  run.review={status:'done',text:'**点评：**很有趣。'};
  const {el,posts}=await panel(t,{runs:[run]});
  const bubble=el('.msg-bubble');
  assert.deepEqual(await bubble.locator('li strong').allTextContents(),['外貌：','性格：']);
  assert.equal(await el('.cat-review strong').innerText(),'点评：');
  await el('.reply-source').click();
  assert.equal(await bubble.textContent(),text);
  await el('.reply-source').click();
  assert.equal(await bubble.locator('strong').count(),2);
  assert.doesNotMatch(await bubble.innerText(),/\*\*/);
  assert.deepEqual(posts,[]);
});

test('行内引用可悬停、键盘聚焦并打开来源，普通数字与原文不变',async t=>{
  const text='🌊第 4 年，-2。来源-4-6-11，普通文本。';
  const start=text.indexOf('-4');
  const url='https://example.org/article?x=1&y=2';
  const title='来源 <img src=bad> "测试"';
  const run=answerRun(text,[
    ['cite',start,start+2,url,title],
    ['cite',start+2,start+4,'https://example.net/',''],
    ['cite',start+4,start+7,'javascript:alert(1)',''],
    ['cite',text.indexOf('普通'),text.indexOf('普通')+2,url,'']]);
  run.messages[0].speaker='deepseek';
  const {el,page,posts}=await panel(t,{runs:[run]});
  const links=el('a.answer-cite'),tip=el('.answer-source');
  assert.deepEqual(await el('.answer-cite').allTextContents(),['4','6','11']);
  assert.equal(await links.count(),2);
  assert.equal(await links.first().getAttribute('href'),url);
  assert.equal(await links.first().getAttribute('target'),'_blank');
  assert.match(await links.first().getAttribute('rel'),/noopener/);
  assert.match(await el('.msg-bubble').innerText(),/第 4 年，-2。/);
  await links.first().hover();
  assert.equal(await tip.textContent(),title+'\nexample.org');
  assert.equal(await el('.answer-source img').count(),0);
  await el('.stream').dispatchEvent('scroll');
  assert.equal(await tip.count(),1);
  await page.keyboard.press('Escape');
  assert.equal(await tip.count(),0);
  await page.mouse.move(0,0);
  await links.last().focus();
  assert.equal(await tip.innerText(),'example.net');
  await page.setViewportSize({width:360,height:760});
  await links.first().hover();
  assert.ok(await tip.evaluate(t=>t.getBoundingClientRect().right<=innerWidth && t.getBoundingClientRect().left>=0));
  await el('.reply-source').click();
  assert.equal(await el('.msg-bubble').textContent(),text);
  assert.equal(await links.count(),0);
  await el('.reply-source').click();
  assert.equal(await links.count(),2);
  // The entire context is offline. Intercept only the mock destination.
  await page.context().route(url,route=>route.fulfill({contentType:'text/html',body:'<title>source</title>'}));
  const opened=page.context().waitForEvent('page',{timeout:4000});
  await links.first().click();
  const source=await opened;
  await source.waitForLoadState();
  assert.equal(source.url(),url);
  assert.equal(await source.title(),'source');
  assert.equal(await source.evaluate(()=>window.opener===null && !document.referrer),true);
  await source.close();
  assert.deepEqual(posts,[]);
});

test('排版详情晚到和历史轮询不会退出原文，切回排版可用本轮结构',{timeout:15000},async t=>{
  const text='**原文**';
  const run=answerRun(text,[['card',0,text.length]]);
  run.revision='1'.repeat(64);
  run.messages[0].has_frames=true;
  const {el,page,state}=await panel(t,{connected:true});
  const detail=pending();
  const frame={start:0,end:text.length,width:260,height:30,
    styles:[{display:'flex'}],tree:['section',0,[['text',0,text.length]]]};
  await page.route(home+'/api/runs/'+run.id,route=>detail.release(route),{times:1});
  state.runs.push(run);
  const refresh=()=>page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await refresh();
  await el('.reply-source').click();
  const route=await detail.wait;
  await route.fulfill({json:{id:run.id,messages:[{...run.messages[0],frames:[frame]}]}});
  // Wait for an actual redraw to check the selected display mode.
  state.runs.push({...answerRun('另一局'),id:'20261214-121212'});
  await refresh();
  await el('[data-run="20261214-121212"]').waitFor({state:'attached'});
  assert.equal(await el('.reply-source').getAttribute('aria-pressed'),'true');
  assert.equal(await el('.msg-bubble').textContent(),text);
  await el('.reply-source').click();
  await el('.msg-bubble .web-native section').waitFor();
  assert.equal(await el('.msg-bubble').textContent(),text);
});

test('普通 Markdown 保留代码、转义星号和未闭合标记',async t=>{
  const text='**要点：**正文\n\n`**代码：**示例`\n\n\\*\\*原样\\*\\*\n\n**未闭合';
  const {el}=await panel(t,{runs:[answerRun(text)]});
  assert.deepEqual(await el('.msg-bubble strong').allTextContents(),['要点：']);
  assert.equal(await el('.msg-bubble code').innerText(),'**代码：**示例');
  assert.match(await el('.msg-bubble').innerText(),/\*\*原样\*\*[\s\S]*\*\*未闭合/);
});

test('本地 KaTeX 解析两种分隔符，代码保留原样且公式不能请求外部图片',async t=>{
  const text=['行内 $x_i$ 与 \\(x^2\\)。','$$\\sum_{k=1}^{n} k$$','\\[\\frac{1}{2}\\]',
    '`$x^2$`','```tex\n\\(y\\)\n```','\\(\\includegraphics{https://example.org/a.png}\\)'].join('\n\n');
  const {el,page}=await panel(t,{runs:[answerRun(text)]});
  const bubble=el('.msg-bubble');
  assert.deepEqual((await bubble.locator('.katex annotation').allTextContents()).slice(0,4).map(s=>s.trimEnd()),
    ['x_i','x^2','\\sum_{k=1}^{n} k','\\frac{1}{2}']);
  assert.equal(await bubble.locator('.katex-display').count(),2);
  assert.equal(await bubble.locator('img,script,iframe').count(),0);
  assert.match(await bubble.locator('pre').textContent(),/\\\(y\\\)/);
  await page.setViewportSize({width:360,height:760});
  assert.ok(await bubble.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
});

test('旧记录按官网公式边界仅显示一份，缺卡片外层时保留同轮其他表格及原文',async t=>{
  const prefix='🐟甲', tex='Y=X\\oplus U';
  const text=prefix+'Y=X⊕U'+tex+'。\n维度\t结果\n评测\t通过\n甲\n3/5\n乙\n1/5\n累计成绩\n4/10';
  const a=text.indexOf(tex),end=a+tex.length,table=text.indexOf('维度'),stop=text.indexOf('\n甲\n');
  const run=answerRun(text,[['math',prefix.length,end,a,end],['math',0,1,0,88],
    ['table',table,stop],['tr',table,stop],['td',table,stop],
    ...['3/5','1/5'].map((row,i)=>['bar',text.indexOf(row),text.indexOf(row),i?20:60,null])]);
  const {el}=await panel(t,{runs:[run]});
  assert.deepEqual(await el('.msg-bubble .katex annotation').allTextContents(),[tex]);
  assert.equal(await el('.msg-bubble table').count(),1);
  assert.equal(await el('.score-card meter').count(),2);
  assert.equal(await el('.msg-bubble meter').count(),2);
  assert.doesNotMatch(await el('.msg-bubble').evaluate(node=>node.firstElementChild.firstChild.textContent),/Y=X/);
  await el('.reply-source').click();
  assert.equal(await el('.msg-bubble').textContent(),text);
});

test('旧记录的总分、分项、说明和制表符表格在原位呈现，窄屏不撑破气泡',async t=>{
  const rows = ['推理','建模','算法','判断'].map((name,i)=>name+'\n\n'+[12,6,10,18][i]+'/20').join('\n\n\n\n');
  const text='前文。\n阶段测试（四项）57.5%\n\n46/80 分\n\n'+rows+'\n\n\n\n\n下一项尚未进行，不计入总分。\n随后是验收表。\n维度\n\t评价\n\t\n计算\n\t待改进\n\t\n推理\n\t良好\n\t\n\n后文。';
  const run=answerRun(text);
  const {page,el,posts}=await panel(t,{runs:[run]});
  const card=el('.score-card');
  assert.equal(await card.count(),1);
  assert.match(await card.innerText(),/阶段测试（四项）/);
  assert.equal(await card.locator('.score-percent').textContent(),'57.5%');
  assert.match(await card.locator('.score-note').textContent(),/不计入总分/);
  assert.deepEqual(await card.locator('meter').evaluateAll(ms=>ms.map(m=>m.value/m.max)),[.6,.3,.5,.9]);
  assert.deepEqual(await el('.msg-bubble th').allTextContents(),['维度','评价']);
  assert.deepEqual(await el('.msg-bubble td').allTextContents(),['计算','待改进','推理','良好']);
  assert.match(await el('.msg-bubble').innerText(),/前文。[\s\S]+随后是验收表。[\s\S]+后文。/);
  for(const width of [1366,390,320]){
    await page.setViewportSize({width,height:720});
    assert.ok(await card.evaluate(c=>c.scrollWidth<=c.clientWidth+1));
    assert.ok(await el('.msg-bubble').evaluate(c=>c.scrollWidth<=c.clientWidth+1));
  }
  assert.equal(run.messages[0].text,text);
  assert.deepEqual(posts,[]);
});

test('总分在末尾仍识别分项；不把普通分数和不一致的数据画成评分卡',async t=>{
  const rows='逻辑\n\n12/20\n\n\n\n概率\n\n6/20\n\n\n\n代码\n\n10/20';
  const text=rows+'\n\n\n\n\n当前累计成绩\n\n28/60\n\n\n下一轮。\n普通分数 1/2 和 3/4。\n成绩50%\n10/20 分\n甲\n15/10\n乙\n5/10';
  const {el}=await panel(t,{runs:[answerRun(text)]});
  assert.equal(await el('.score-card').count(),1);
  assert.equal(await el('.score-card meter').count(),3);
  assert.match(await el('.score-card').innerText(),/28\/60/);
  assert.match(await el('.msg-bubble').innerText(),/1\/2 和 3\/4/);
});

test('只用公开文字的结构位置绘制网页卡片，未知标签和非法颜色不能注入页面',async t=>{
  const text='验收报告\n当前进度\n已完成七项\n后文';
  const layout=[['h2',0,4],['card',5,15],['bar',15,15,70,0x209876],['script',0,4],
    ['bar',15,15,90,'red;background:url(https://example.org)']];
  const {el}=await panel(t,{runs:[answerRun(text,layout)]});
  assert.equal(await el('.msg-bubble h2').textContent(),'验收报告');
  assert.equal(await el('.answer-card meter').count(),1);
  assert.equal(await el('.answer-card meter').evaluate(m=>m.value/m.max),.7);
  assert.equal(await el('.msg-bubble script,.msg-bubble [style*="url("]').count(),0);
  assert.match(await el('.msg-bubble').innerText(),/后文/);
});

test('未安装渲染依赖时在开始前说明只能发台词，原文件选择仍可用',async t=>{
  const {page,state,el,requests} = await panel(t);
  state.browser.sticker_installed = false;
  await page.reload();
  await el('#smartStickers').click();
  assert.match(await el('#stickerNote').textContent(),/仅.*文字.*npm/);
  await el('#chatFiles').setInputFiles(docs[0]);
  assert.ok(await el('#chatAttachments').isVisible());
  assert.deepEqual(requests('/api/start'),[]);
});

test('选择后请求失败保留文件供核对，不重发，移除后仅提交文字',async t=>{
  const {page,el,requests} = await panel(t);
  await page.route(home+'/api/start',route=>route.fulfill({status:400,json:{ok:false,error:'模拟拒绝'}}),{times:1});
  await el('#topicInput').fill('查阅文档');
  await el('#chatFiles').setInputFiles(docs[0]);
  await el('#startBtn').click();
  await el('#toast').filter({hasText:'模拟拒绝'}).waitFor();
  assert.ok(await el('#chatAttachments').isVisible());
  await el('#chatAttachments button').click();
  assert.ok(await el('#chatAttachments').isHidden());
  await el('#startBtn').click();
  await el('#startBtn:enabled').waitFor();
  assert.deepEqual(requests('/api/start'),[{mode:'browser',topic:'查阅文档',gemini_review:false}]);
});

function duplicatedTail() {
  return {id:'failed',topic:'周末',starter:'deepseek',status:'failed',ended:'原时间',max_rounds:2,
    messages:[{speaker:'user',round:0,text:'周末'},{speaker:'deepseek',round:1,text:'休息'},
      {speaker:'chatgpt',round:2,text:'休息'}]};
}

function deletionRows() {
  const row={id:'failed',revision:'a'.repeat(64),mode:'browser',topic:'同题 <b>标题</b>',starter:'deepseek',
    status:'failed',max_rounds:10,started:'2026-12-13 01:12:37',messages:[{speaker:'user',text:'同题',round:0}]};
  return [{...row,id:'done',revision:'b'.repeat(64),status:'done',started:'2026-12-13 01:36:42',
    messages:[...row.messages,{speaker:'deepseek',text:'新局回复',round:1}]},row];
}

test('删除只作用于确认的本地历史，取消、Esc、同题、旧日志和待发草稿相互独立', async t => {
  const job={running:false,record_id:'done',log:['最新的运行日志']};
  const {page,el,posts}=await panel(t,{runs:deletionRows(),connected:true,job});
  await el('#topicInput').fill('保留我的草稿');
  const remove=el('[data-delete="failed"]');
  await remove.click();
  const dialog=el('#deleteDialog');
  assert.equal(await dialog.isVisible(),true);
  assert.match(await dialog.innerText(),/同题 <b>标题<\/b>/);
  assert.equal(await el('#deleteTopic b').count(),0);
  assert.match(await dialog.innerText(),/01:12:37.*0 轮.*失败/);
  assert.match(await dialog.innerText(),/官网.*记忆/);
  assert.equal(await el('#deleteCancel').evaluate(el=>document.activeElement===el),true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await remove.click();
  await el('#deleteCancel').click();
  assert.deepEqual(posts,[]);
  assert.equal(await el('.hist-item.is-active').getAttribute('data-run'),'done');
  await remove.click();
  await el('#deleteConfirm').evaluate(b=>{b.click();b.click()});
  await remove.waitFor({state:'detached'});
  assert.deepEqual(posts,[['/api/runs/delete',{id:'failed',revision:'a'.repeat(64)}]]);
  assert.equal(await el('#stream .msg-bubble').innerText(),'新局回复');
  assert.equal(await el('#topicInput').inputValue(),'保留我的草稿');
  await el('[data-delete="done"]').click();
  await el('#deleteConfirm').click();
  await el('.hist-empty').waitFor();
  assert.equal(await el('#topicTitle').innerText(),'新建对话');
  assert.equal(await el('#topicInput').inputValue(),'保留我的草稿');
  assert.equal(await el('#logbar').isVisible(),false);
  assert.equal(await el('#resumeBtn').isVisible(),false);
  assert.equal(posts.length,2);
});

test('删除不触发同步，记录变化要重新确认，运行中的会话禁止删除', async t => {
  const runs=deletionRows();
  runs[1].messages.push({speaker:'deepseek',round:1,text:'可恢复的历史'});
  const {el,page,posts,state}=await panel(t,{runs,connected:true});
  await page.setViewportSize({width:320,height:568});
  await el('[data-delete=failed]').click();
  assert.ok(await el('#deleteDialog').evaluate(n=>n.scrollWidth<=n.clientWidth && n.getBoundingClientRect().right <= innerWidth));
  runs[1].revision='c'.repeat(64);
  await el('#deleteConfirm').click();
  await el('#toast.is-err').filter({hasText:'重新确认'}).waitFor();
  assert.deepEqual(posts,[['/api/runs/delete',{id:'failed',revision:'a'.repeat(64)}]]);
  assert.equal(await el('.hist-item').count(),2);
  assert.equal(await el('#deleteDialog').isVisible(),false);
  state.job={running:true,record_id:'done',elapsed:1};
  runs[0].status='running';
  await page.reload();
  await el('#stopBtn').waitFor();
  assert.equal(await el('[data-delete=done]:enabled').count(),0);
  assert.equal(posts.length,1);
});

test('先发后到的状态响应不能把已经完成的对话和日志改回上一轮', async t => {
  const {page, el, state, posts} = await panel(t,{connected:true});
  const {wait, release} = pending();
  await page.route(home + '/api/state', route => release(route), {times:1});
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refresh();
  const stale = await wait;
  state.runs = deletionRows();
  await refresh();
  await el('#runStateText').filter({hasText:'已完成'}).waitFor();
  const done = page.waitForEvent('requestfinished', r => r === stale.request());
  await stale.fulfill({json:{...state, runs:[], job:{running:true,elapsed:2,log:['旧日志']}}});
  await done;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal(await el('#runStateText').innerText(),'已完成');
  assert.equal(await el('#logbar').isVisible(),false);
  assert.deepEqual(posts,[]);
});

test('新局还未写入历史时显示本局主题和零轮，随后接入真实记录', async t => {
  const old = {id:'earlier',topic:'上一局题目',mode:'browser',starter:'chatgpt',status:'done',
    max_rounds:2,messages:[{speaker:'chatgpt',round:2,text:'上一局内容'}]};
  const {el,state,expectText} = await panel(t,{runs:[old]});
  await el('#newBtn').click();
  await el('#topicInput').fill('新局标题');
  state.job = {running:true,mode:'browser',elapsed:0};
  await el('#startBtn').click();
  await el('#toast.is-ok').waitFor();
  await expectText({topicTitle:'新局标题', statRounds:'0 / 5'});
  assert.equal(await el('#history .is-active').count(),0);
  assert.match(await el('#stream').textContent(),/新局标题/);
  assert.doesNotMatch(await el('#stream').textContent(),/上一局内容/);
  state.runs.unshift({...old,id:'later',topic:'新局标题',starter:'deepseek',max_rounds:5,
    messages:[{speaker:'deepseek',round:1,text:'本局已回复'}]});
  state.job.running = false;
  await el('#stream').filter({hasText:'本局已回复'}).waitFor();
  assert.equal(await el('#statRounds').textContent(),'1 / 5');
  assert.equal(await el('#history .is-active').getAttribute('data-run'),'later');
  await el('[data-run=earlier]').click();
  assert.equal(await el('#topicTitle').textContent(),'上一局题目');
});

test('新建对话清空上一局日志，保留草稿，刷新状态后只显示下一局的输出', async t => {
  const job = {running:true,mode:'browser',elapsed:1,log:['上一局输出']};
  const {page,el,state,posts,expectText} = await panel(t,{connected:true,job});
  await el('#logBody').filter({hasText:'上一局输出'}).waitFor();
  state.job = {running:false,exit:1,log:['上一局错误']};
  await el('#logBody').filter({hasText:'上一局错误'}).waitFor();
  await el('#toggleLogBtn').click();
  await el('#topicInput').fill('下一局草稿');
  await el('#newBtn').click();
  await expectText({logBody:'', logTitle:''});
  assert.equal(await el('#logbar').isVisible(),false);
  assert.equal(await el('#topicInput').inputValue(),'下一局草稿');
  state.config.max_rounds = 7;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await el('#hintRounds').filter({hasText:'7'}).waitFor();
  assert.equal(await el('#logbar').isVisible(),false);
  assert.equal(await el('#logBody').textContent(),'');
  assert.deepEqual(posts,[]);
  state.job = {running:true,mode:'browser',elapsed:0,log:['下一局输出']};
  await el('#startBtn').click();
  await el('#logBody').filter({hasText:'下一局输出'}).waitFor();
  assert.equal(await el('#logBody').textContent(),'下一局输出');
});

test('运行中新建对话清空日志，仍可停止，后续轮询不会把旧输出带回草稿', async t => {
  const job = {running:true,mode:'browser',elapsed:1,log:['旧任务正在执行']};
  const {el,state,posts} = await panel(t,{job});
  await el('#logBody').filter({hasText:'旧任务正在执行'}).waitFor();
  await el('#newBtn').click();
  assert.equal(await el('#logBody').textContent(),'');
  assert.equal(await el('#stopBtn').isVisible(),true);
  assert.equal(await el('#startBtn').isDisabled(),true);
  state.job.elapsed = 3;
  state.job.log.push('旧任务的新增输出');
  await el('#runStateText').filter({hasText:'3s'}).waitFor();
  assert.equal(await el('#logBody').textContent(),'');
  await el('#toggleLogBtn').click();
  await el('#logBody').filter({hasText:'旧任务的新增输出'}).waitFor();
  await el('#newBtn').click();
  state.job = {running:false,exit:0,log:['旧任务结束']};
  await el('#startBtn:enabled').waitFor();
  assert.equal(await el('#logbar').isVisible(),false);
  assert.equal(await el('#logBody').textContent(),'');
  assert.deepEqual(posts,[]);
});

test('预检被官网草稿拦下时解释未发送，查看设置不发起任务', async t => {
  const run = {id:'held',topic:'我的题目',mode:'browser',starter:'deepseek',status:'failed',max_rounds:10,
    use_memory:true,preflight_blocked:{chatgpt:'输入框有未发送的文字，已保留，请先手动处理'},
    messages:[{speaker:'user',text:'我的题目',round:0}]};
  const {page,el,posts,state,expectText} = await panel(t,{runs:[run],connected:true,sites:withDraft});
  await expectText({runStateText:'未发送', statMemory:'未注入'});
  assert.match(await el('#stream').textContent(),/ChatGPT.*未发送的文字/);
  assert.equal(await el('#resumeBtn').isVisible(),false);
  await el('#hintMode').click();
  assert.match(await el('#webNotice').textContent(),/草稿/);
  assert.match(await el('[data-site=chatgpt] button').textContent(),/查看草稿/);
  assert.doesNotMatch(await el('[data-site=deepseek] button').textContent(),/草稿/);
  // 日志是可截断的自由文本。只有结构化预检结果能证明没有发送。
  delete run.preflight_blocked;
  state.job = {record_id:run.id,running:false,log:['  [browser] 预检未通过，未发送任何消息。']};
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await el('#statMemory').textContent(),'开启');
  assert.doesNotMatch(await el('#runStateText').textContent(),/未发送/);
  assert.doesNotMatch(await el('#stream').textContent(),/未发送的文字/);
  assert.deepEqual(posts,[]);
});

test('设置页说明开局保留草稿，展示本身不会清理或发送', async t => {
  const {page,state,el,posts} = await panel(t,{connected:true,sites:withDraft});
  await el('#navSettings').click();
  await el('#webNotice').filter({hasText:'开始对话'}).waitFor();
  assert.match(await el('#webNotice').textContent(),/保留草稿.*待发附件/);
  assert.match(await el('#device').textContent(),/请处理官网草稿/);
  assert.equal(await el('#device.is-off').count(),1);
  state.browser.sites.deepseek={status:'login',message:'请登录'};
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await el('#device.is-off').count(),1);
  assert.doesNotMatch(await el('#device').textContent(),/请处理官网草稿/);
  assert.deepEqual(posts,[]);
});

test('重置窗口确认后只移除选中记录，回填完整原题并跨刷新保存编辑', async t => {
  const run = {id:'first',revision:'e'.repeat(64),topic:'保留这条\n' + '原题 <b>完整</b>\n'.repeat(250),mode:'browser',starter:'deepseek',max_rounds:5,
    status:'failed',messages:[{speaker:'user',text:'历史主题',round:0}]};
  const {page,el,posts,state,expectText} = await panel(t,{runs:[{...run,id:'other'},run],connected:true});
  const input = el('#topicInput');
  await input.fill('手动未发草稿');
  await el('[data-kind=gemini]').click();
  await el('#topicUseMemory').uncheck();
  await el('#generateTopics').click();
  await el('#topicOptions button').click();
  await el('#newBtn').click();
  assert.equal(await input.inputValue(),question);
  await el('[data-run=first]').click();
  const before = JSON.stringify({posts,state});
  assert.equal(await el('#resetChatBtn').count(),1);
  await el('#resetChatBtn').click();
  assert.match(await el('#deleteNote').innerText(), /覆盖已有的未发草稿/);
  assert.equal(await el('#deleteTopic').textContent(),run.topic);
  await el('#deleteCancel').click();
  assert.equal(await input.inputValue(),question);
  assert.equal(JSON.stringify({posts,state}),before);
  await el('#resetChatBtn').click();
  await el('#deleteConfirm').click();
  await el('[data-run=first]').waitFor({state:'detached'});
  await expectText({topicTitle:'新建对话', runStateText:'空闲', statRounds:'0 / 0'});
  assert.equal(await el('.round-pip, .hist-item.is-active, .msg--user, .msg, .cat-review').count(),0);
  assert.equal(await el('#logbar').isVisible(),false);
  assert.equal(await el('#logBody').textContent(),'');
  assert.equal(await el('[data-kind=manual]').getAttribute('aria-pressed'),'true');
  assert.equal(await input.inputValue(),run.topic);
  assert.equal(await el('#hintMemory').textContent(),'开');
  assert.equal(await el('#topicOptions button, #cuePreview input').count(),0);
  assert.equal(await el('#topicSources').textContent(),'');
  assert.deepEqual(posts.at(-1),['/api/runs/delete',{id:'first',revision:run.revision}]);
  assert.equal(state.browser.window_open,true);
  assert.equal(await el('.hist-item').count(),1);
  await el('[data-kind=gemini]').click();
  assert.ok(await el('#topicUseMemory').isChecked());
  assert.equal(await input.inputValue(),'');
  await el('#dismissTopics').click();
  await el('[data-kind=manual]').click();
  assert.equal(await input.inputValue(),run.topic);
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await input.inputValue(),run.topic);
  await input.fill('编辑后的原题');
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await el('#topicTitle').textContent(),'新建对话');
  assert.equal(await input.inputValue(),'编辑后的原题');
  await input.fill('');
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await input.inputValue(),'');
  assert.deepEqual(posts.filter(([path])=>path==='/api/start'||path==='/api/stop'),[]);
});

test('标签页无法保存原题时不删除本局', async t => {
  const {page,el,posts}=await panel(t,{runs:deletionRows()});
  await page.evaluate(()=>{ Storage.prototype.setItem=()=>{throw new Error('quota');}; });
  await el('#resetChatBtn').click();
  await el('#deleteConfirm').click();
  await el('#toast.is-err').filter({hasText:'无法在当前标签页保存题目'}).waitFor();
  assert.deepEqual(posts,[]);
  assert.equal(await el('.hist-item').count(),2);
});

test('重置时记录变化保留草稿，重新确认后成功开局释放回填题', async t => {
  const runs=deletionRows();
  const {page,el,requests}=await panel(t,{runs});
  const input=el('#topicInput');
  await input.fill('已有草稿');
  await el('#resetChatBtn').click();
  runs[0].revision='f'.repeat(64);
  await el('#deleteConfirm').click();
  await el('#toast.is-err').filter({hasText:'重新确认'}).waitFor();
  assert.equal(await input.inputValue(),'已有草稿');
  assert.equal(await el('.hist-item').count(),2);
  await el('#resetChatBtn:enabled').click();
  await el('#deleteConfirm').click();
  await el('[data-run=done]').waitFor({state:'detached'});
  assert.equal(await input.inputValue(),runs[0].topic);
  await el('#startBtn:enabled').click();
  await el('#logbar').waitFor();
  assert.equal(requests('/api/start')[0].topic,runs[0].topic);
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await input.inputValue(),'');
});

test('任务运行时禁止重置，完成后重置清除退出日志，刷新不会带回旧日志', async t => {
  const {page,el,state,requests} = await panel(t);
  state.job = {running:true,mode:'browser',elapsed:0,log:['临时日志']};
  await el('#topicInput').fill('模拟任务');
  await el('#startBtn').click();
  await el('#logbar').waitFor();
  assert.equal(await el('#resetChatBtn').count(),1);
  assert.equal(await el('#resetChatBtn').isDisabled(),true);
  state.job = {running:false,exit:1,log:['错误输出']};
  await el('#resetChatBtn:enabled').waitFor();
  assert.equal(await el('#logBody').textContent(),'错误输出');
  await el('#resetChatBtn').click();
  assert.equal(await el('#logBody').textContent(),'');
  assert.equal(await el('#logbar').isVisible(),false);
  await page.reload();
  await el('#hintMode').filter({hasText:'PC 网页'}).waitFor();
  assert.equal(await el('#logBody').textContent(),'');
  assert.equal(requests('/api/start').length,1);
  assert.deepEqual(requests('/api/stop'),[]);
});

test('旧失败记录末轮重复时只展示可确认的发言，核对后按实际发言者显示官网回复', async t => {
  const run = duplicatedTail();
  const {page,el,posts,expectText} = await panel(t,{runs:[run]});
  assert.deepEqual(await el('#stream .msg-bubble').allTextContents(),['休息']);
  assert.match(await el('#stream').textContent(),/ChatGPT.*待核对/);
  await expectText({statRounds:'1 / 2', statChars:'4'});
  Object.assign(run.messages[2],{text:'赞同，去公园。',recovered:true});
  await page.reload();
  await el('#stream .msg--chatgpt .msg-bubble').waitFor();
  assert.equal(await el('#stream .msg--deepseek .msg-bubble').textContent(),'休息');
  assert.equal(await el('#stream .msg--chatgpt .msg-bubble').textContent(),'赞同，去公园。');
  assert.match(await el('#stream .msg--chatgpt .msg-head').textContent(),/官网补回/);
  assert.equal(await el('#statRounds').textContent(),'2 / 2');
  assert.match(await el('#resumeTitle').textContent(),/第 3 轮/);
  assert.deepEqual(posts,[]);
});

test('补回对方的收尾建议后预告直接结束，选中记录不会发送', async t => {
  const run = {id:'ready',topic:'周末',starter:'deepseek',status:'failed',mode:'browser',
    max_rounds:10,auto_converge:true,messages:[{speaker:'user',round:0,text:'周末'},
      {speaker:'deepseek',round:1,text:'休息',suggests_end:true},
      {speaker:'chatgpt',round:2,text:'同意',suggests_end:true,recovered:true}]};
  const {page,state,el,posts}=await panel(t,{runs:[run],connected:true});
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('#resumeTitle').textContent(),/双方.*收尾.*不再转发/);
  assert.match(await el('#resumeHint').textContent(),/不读写记忆.*不点评/);
  assert.deepEqual(posts,[]);
  state.config.auto_converge=false;
  await page.reload();
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('#resumeTitle').textContent(),/第 3 轮/);
});

test('正常记录或已核实的同文回复不会被当作旧剪贴板内容隐藏', async t => {
  for (const fields of [{status:'done'},{status:'failed',mode:'browser'}]) {
    const {el} = await panel(t,{runs:[{...fields,id:'same',starter:'chatgpt',topic:'问候',max_rounds:2,
      messages:[{speaker:'user',round:0,text:'问候'},{speaker:'chatgpt',round:1,text:'你好'},
        {speaker:'deepseek',round:2,text:'你好'}]}]});
    assert.deepEqual(await el('#stream .msg-bubble').allTextContents(),['你好','你好']);
  }
});

test('选中异常历史时自动核对，刷新气泡后仍由用户决定是否恢复', async t => {
  const run = duplicatedTail();
  const {wait,release} = pending();
  const {el,posts} = await panel(t,{connected:true, runs:[{...run,id:'done',status:'done'},run],
    sync:async () => {
      await wait;
      Object.assign(run.messages[2],{text:'好，去公园吧。',recovered:true});
      return {ok:true,recovered:2};
    }});
  await el('[data-run=done]').click();
  await el('#topicInput').fill('保留草稿');
  await el('[data-run=failed]').click();
  await el('#resumeBar').filter({hasText:'正在核对'}).waitFor();
  assert.equal(await el('#resumeBtn').isDisabled(),true);
  assert.equal(await el('#stream .msg--chatgpt .msg-bubble').count(),0);
  release();
  await el('#stream .msg--chatgpt .msg-bubble').filter({hasText:'好，去公园吧。'}).waitFor();
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('#resumeTitle').textContent(),/第 3 轮/);
  assert.equal(await el('#topicInput').inputValue(),'保留草稿');
  assert.deepEqual(posts,[['/api/runs/sync',{id:'failed',ended:'原时间',messages:3}]]);
});

test('明确未发送的表情展示接收方与续聊位置，未知提交仍要求双站核对',async t=>{
  const run={id:'20261214-113355-999999',topic:'周末',starter:'deepseek',mode:'browser',status:'failed',
    peer_pending:true,stickers:true,max_rounds:6,messages:[{round:0,speaker:'user',text:'周末'},
      {round:1,speaker:'deepseek',text:'休息\n【表情：周末】',sticker:{caption:'周末',status:'unsent'}}]};
  const {page,el,posts}=await panel(t,{connected:true,runs:[run]});
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('.sticker-caption').textContent(),/未发送/);
  assert.match(await el('#resumeTitle').textContent(),/第 2 轮.*ChatGPT/);
  assert.match(await el('#resumeHint').textContent(),/表情.*ChatGPT.*不重发给 DeepSeek/);
  delete run.peer_pending;
  run.messages[1].sticker.status='unconfirmed';
  await page.reload();
  await el('#resumeBtn:enabled').waitFor();
  assert.equal(await el('.sticker-caption').textContent(),'提交未确认');
  assert.doesNotMatch(await el('#resumeHint').textContent(),/空白/);
  run.threads={deepseek:'a'.repeat(64),chatgpt:'b'.repeat(64)};
  run.messages[1].sticker.status='sent';
  run.messages.push({round:2,speaker:'chatgpt',text:'去公园\n【表情：走起】',sticker:{caption:'走起',status:'unsent'}});
  await page.reload();
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('#resumeTitle').textContent(),/第 3 轮.*DeepSeek/);
  assert.match(await el('#resumeHint').textContent(),/保留.*草稿.*核对.*不重复上传/);
  assert.deepEqual(posts,[]);
});

test('首轮读回失败时直接显示核对入口，先补回原回答，再由用户点击继续对话',async t=>{
  const topic='这是什么样的猫？';
  const run={id:'first',mode:'browser',starter:'deepseek',topic,max_rounds:10,
    status:'failed',use_memory:true,auto_converge:true,ended:'之前',messages:[{round:0,speaker:'user',text:topic}]};
  const link='https://chat.deepseek.com/a/chat/s/original';
  const {el,page,requests,posts}=await panel(t,{runs:[run],job:{running:false,record_id:run.id},
    config:{max_rounds:10,gemini_review:true},connected:true,sync:(_state,body)=>{
      if (!body.first_url) return {ok:false,error:'有多个会话标签，请粘贴原会话链接'};
      run.messages.push({speaker:'deepseek',round:1,text:'这是一只睡眼惺忪的小猫。',recovered:true});
      run.peer_pending=true;
      run.threads={deepseek:'a'.repeat(64)};
      return {ok:true,recovered:1};
    }});
  assert.equal(await el('#firstCheckBtn').isVisible(),true);
  assert.match(await el('#resumeTitle').textContent(),/DeepSeek/);
  assert.match(await el('#resumeHint').textContent(),/不.*发送/);
  assert.match(await el('#resumeBtn').textContent(),/继续对话/);
  assert.equal(await el('#resumeBtn').isDisabled(),true);
  assert.match(await el('#startBtn').textContent(),/另开新局/);
  assert.deepEqual(posts,[]);
  await el('#topicInput').fill('别发这份草稿');
  await el('#firstCheckBtn').evaluate(el=>{el.click();el.click();});
  await el('#resumeHint').filter({hasText:'多个会话'}).waitFor();
  assert.equal(await el('#resumeBtn').isDisabled(),true);
  assert.deepEqual(requests('/api/runs/sync'),[{id:run.id,ended:'之前',messages:1}]);
  await page.setViewportSize({width:360,height:700});
  assert.ok(await el('#resumeBar').evaluate(bar=>bar.scrollWidth<=bar.clientWidth));
  await el('#firstUrl').fill(link);
  await el('#firstCheckBtn').click();
  await el('#stream .msg--deepseek .msg-bubble').filter({hasText:'睡眼惺忪'}).waitFor();
  await el('#resumeBtn:enabled').waitFor();
  assert.match(await el('#resumeTitle').textContent(),/第 2 轮.*ChatGPT/);
  assert.match(await el('#resumeHint').textContent(),/ChatGPT.*不读写记忆.*正常结束.*公开发言.*Gemini.*点评/);
  assert.equal(await el('#firstCheckBtn').isVisible(),false);
  assert.equal(await el('#firstUrl').inputValue(),'');
  assert.equal(await el('#topicInput').inputValue(),'别发这份草稿');
  assert.deepEqual(requests('/api/runs/sync')[1],{id:run.id,ended:'之前',messages:1,first_url:link});
  assert.equal(posts.length,2);
  await el('#resumeBtn').evaluate(el=>{el.click();el.click();});
  await el('#stopBtn').waitFor();
  assert.deepEqual(requests('/api/resume'),[{id:run.id,ended:'之前',messages:2,mode:'browser',
    max_rounds:10,auto_converge:true,gemini_review:true}]);
  assert.deepEqual(requests('/api/start'),[]);
});

test('首轮核对只适用于普通网页中断记录，切换历史不沿用私人链接',async t=>{
  const row={id:'first',topic:'问题',mode:'browser',starter:'chatgpt',status:'stopped',max_rounds:4,
    messages:[{round:0,speaker:'user',text:'问题'}]};
  const {el,posts}=await panel(t,{runs:[row,{...row,id:'phone',mode:'adb'},
    {...row,id:'game',game:'guess_model'},{...row,id:'done',status:'done'},{...row,id:'other'}]});
  assert.match(await el('#resumeTitle').textContent(),/ChatGPT/);
  assert.equal(await el('#firstCheckBtn').isDisabled(),true);
  for (const id of ['phone','game','done']) {
    await el('[data-run='+id+']').click();
    assert.equal(await el('#resumeBar').isVisible(),false);
    assert.match(await el('#startBtn').textContent(),/开始对话/);
  }
  await el('[data-run=first]').click();
  await el('#firstUrl').fill('https://chatgpt.com/c/first');
  await el('[data-run=other]').click();
  assert.equal(await el('#firstUrl').inputValue(),'');
  assert.deepEqual(posts,[]);
});

test('自动核对失败不续聊、不改记录，用户可以重新选中历史核对', async t => {
  const run = {id:'stopped',topic:'周末',starter:'chatgpt',status:'stopped',max_rounds:5,
    messages:[{speaker:'user',round:0,text:'周末'},{speaker:'chatgpt',round:1,text:'天气很好'}]};
  const {page,state,el,posts}=await panel(t,{runs:[run],sync:()=>({ok:false,error:'原会话不匹配'})});
  await el('.hist-item').click();
  assert.deepEqual(posts,[]);
  state.browser.window_open=true;
  await page.reload();
  for (let i=0;i<2;i++) {
    await el('.hist-item').click();
    await el('#resumeHint').filter({hasText:'原会话不匹配'}).waitFor();
  }
  assert.deepEqual(posts.map(([path])=>path),['/api/runs/sync','/api/runs/sync']);
  assert.equal(await el('.msg--chatgpt .msg-bubble').textContent(),'天气很好');
});

test('同步期间切换到已被移除的记录，不能转而反复同步默认历史', async t => {
  const run = {id:'old',topic:'周末',starter:'deepseek',status:'stopped',max_rounds:4,
    messages:[{speaker:'user',round:0,text:'周末'},{speaker:'deepseek',round:1,text:'休息'}]};
  const {wait,release} = pending();
  const {el,requests} = await panel(t,{connected:true, runs:[run,{...run,id:'gone'}],
    sync:async state=>{
      await wait;
      state.runs.length = 1;
      return {ok:true,recovered:null};
    }});
  await el('[data-run=old]').click();
  await el('#resumeBar').filter({hasText:'正在核对'}).waitFor();
  await el('[data-run=gone]').click();
  release();
  await el('[data-run=gone]').waitFor({state:'detached'});
  await el('#resumeBtn:enabled').waitFor({timeout:1500});
  assert.equal(requests('/api/runs/sync').length,1);
});

test('选中旧失败记录点击恢复，只请求一次续聊，自动停在原历史并保留其他草稿', async t => {
  const run = {...duplicatedTail(),use_memory:true};
  const {page,state,el,requests} = await panel(t,{runs:[{...run,id:'newer',status:'done'},run]});
  assert.equal(await el('#resumeBtn').isVisible(),false);
  state.browser.window_open = true;
  Object.assign(state.config, {max_rounds:10,auto_converge:true,gemini_review:true});
  await page.reload();
  await el('[data-run=failed]').click();
  await el('#topicInput').fill('还没发送的新题');
  await el('#resumeBtn:enabled').waitFor();
  const hint = await el('#resumeBar').textContent();
  for (const pattern of [/第 2 轮/, /10 轮/, /不读写记忆.*公开发言.*Gemini.*点评/]) assert.match(hint,pattern);
  await el('#resumeBtn').evaluate(b=>{b.click();b.click();});
  await el('#stopBtn').waitFor();
  assert.deepEqual(requests('/api/resume'),[{id:run.id,mode:'browser',max_rounds:10,auto_converge:true,
    gemini_review:true,ended:'原时间',messages:3}]);
  assert.equal(await el('#topicInput').inputValue(),'还没发送的新题');
  assert.equal(await el('.hist-item.is-active').getAttribute('data-run'),run.id);
  assert.deepEqual(requests('/api/start'),[]);
  state.job.running = false;
  run.messages[2].text='官网读回的真实回复';
  Object.assign(run,{status:'done',max_rounds:10,end_reason:'converged',use_memory:false});
  await el('#stream').filter({hasText:'官网读回的真实回复'}).waitFor();
  assert.equal(await el('#runStateText').textContent(),'已收敛');
  assert.equal(await el('#resumeBtn').isVisible(),false);
  assert.ok(state.config.gemini_review && state.config.use_memory);
});

test('核对后修改点评开关立即更新恢复提示，只随继续请求提交一次',async t=>{
  const run=duplicatedTail();
  const {el,requests,posts}=await panel(t,{runs:[run],connected:true,config:{gemini_review:true}});
  await el('.hist-item').click();
  await el('#resumeHint').filter({hasText:'已核对官网原会话'}).waitFor();
  assert.match(await el('#resumeHint').textContent(),/公开发言.*Gemini.*点评/);
  await el('#navSettings').click();
  await el('label:has(#cfgReview) .toggle-track').click();
  await el('#toast.is-ok').waitFor();
  await el('#navChat').click();
  assert.match(await el('#resumeHint').textContent(),/已核对.*不读写记忆.*不点评/);
  assert.doesNotMatch(await el('#resumeHint').textContent(),/Gemini/);
  await el('#resumeBtn').click();
  await el('#stopBtn').waitFor();
  assert.deepEqual(posts.map(([path])=>path),['/api/runs/sync','/api/config','/api/resume']);
  assert.equal(requests('/api/resume')[0].gemini_review,false);
});

test('选题、编辑和回车不发送，手动与 Gemini 草稿分开，点击才启动', async t => {
  const {el,requests} = await panel(t);
  const input = el('#topicInput');
  await input.fill('人手准备的题');
  await el('[data-kind=gemini]').click();
  await el('#cuePreview [data-site=deepseek]').uncheck();
  assert.equal(await el('#generateTopics').isDisabled(), true);
  await el('#cuePreview [data-site=deepseek]').check();
  await el('#generateTopics').click();
  await el('#topicOptions button').click();
  assert.deepEqual(requests('/api/gemini/topics'), [
    {use_memory:true,web_search:true,selected:{deepseek:['a1'],chatgpt:['b1']}}]);
  assert.equal(await input.inputValue(), question);
  await input.press('Enter');
  await input.fill('修改后的开场');
  await el('[data-kind=manual]').click();
  assert.equal(await input.inputValue(), '人手准备的题');
  await el('[data-kind=gemini]').click();
  await el('#dismissTopics').click();
  assert.equal(await input.inputValue(), '修改后的开场');
  assert.deepEqual(requests('/api/start'), []);
  await el('#startBtn').click();
  await el('#toast.is-ok').waitFor();
  assert.deepEqual(requests('/api/start'), [{topic:'修改后的开场',mode:'browser',use_memory:true,gemini_review:false,share_topic:true}]);
});

test('Gemini 检查断线时提示本地服务，重连只读取状态，不重复操作', async t => {
  const {page,el,posts}=await panel(t);
  await el('#navSettings').click();
  await page.route(home + '/api/state', route => route.abort(), {times:1});
  await el('#geminiCheck').click(); // 未匹配的 POST 由测试环境断开
  await el('#geminiStatus').filter({hasText:/本地服务.*server\.py/}).waitFor();
  assert.ok(await el('#geminiLogin').isDisabled());
  await el('#geminiLogin:enabled').waitFor();
  assert.equal(await el('#geminiStatus').innerText(),'未检查');
  assert.deepEqual(posts,[['/api/gemini/check',{}]]);
});

test('Gemini 在已连接的普通 Chrome 登录，不关闭或锁住其他站点', async t => {
  const {page,el,state,posts}=await panel(t,{connected:true});
  state.gemini={window_open:true,site:{status:'login',message:'需要登录'}};
  await page.reload();
  await el('#navSettings').click();
  await el('#geminiLogin').click();
  await el('#geminiCheck:enabled').waitFor();
  assert.ok(await el('#checkWebBtn').isEnabled());
  assert.deepEqual(posts,[['/api/gemini/login',{}]]);
});

test('无记忆模式不取摘录，变更取材选项后旧题不能冒充新候选', async t => {
  const {el,requests} = await panel(t,{config:{use_memory:false}});
  await el('[data-kind=gemini]').click();
  await el('#generateTopics').click();
  await el('#topicOptions button').waitFor();
  assert.deepEqual(requests('/api/gemini/preview'), []);
  assert.deepEqual(requests('/api/gemini/topics'), [{use_memory:false,web_search:true}]);
  await el('#topicSearch').uncheck();
  assert.equal(await el('#topicOptions button').count(), 0);
  await el('#topicUseMemory').check();
  await el('#cuePreview input:checked').first().waitFor();
  assert.deepEqual(requests('/api/start'), []);
});

test('只保留手动与 Gemini 两个入口，无记忆玩法使用普通题框与开局流程', async t => {
  const {el,requests,state,expectText} = await panel(t);
  assert.deepEqual((await el('.topic-choices button').allTextContents()).map(s=>s.trim()),['手动出题','Gemini 出题']);
  await el('#navSettings').click();
  await el('label:has(#cfgReview) .toggle-track').click();
  await el('#toast.is-ok').waitFor();
  assert.deepEqual(requests('/api/config'), [{gemini_review:true}]);
  await el('#navChat').click();
  await el('#topicInput').fill('人工题目');
  await el('[data-kind=gemini]').click();
  await el('#topicUseMemory').uncheck();
  await el('#generateTopics').click();
  await el('#topicOptions button').click();
  assert.equal(await el('#topicInput').inputValue(), question);
  await expectText({hintRounds:'5', hintMemory:'关', hintConverge:'开'});
  assert.ok(await el('#reviewHint').isVisible());
  await el('#startBtn').click();
  await el('[data-kind=manual]:enabled').waitFor();
  assert.equal(await el('#topicInput').inputValue(), '');
  assert.ok(await el('#startBtn').isDisabled());
  assert.deepEqual(requests('/api/start'), [{topic:question,mode:'browser',use_memory:false,gemini_review:true,share_topic:true}]);
  assert.ok(state.config.use_memory);
  await el('[data-kind=manual]').click();
  assert.equal(await el('#topicInput').inputValue(), '人工题目');
});

test('揭晓与点评各显示一次，点评按纯文本渲染', async t => {
  const run = {id:'game1',topic:'盲猜',mode:'browser',starter:'deepseek',status:'done',game:'guess_model',
    end_reason:'revealed',max_rounds:4,use_memory:false,
    result:{winner:'deepseek',correct:{deepseek:true,chatgpt:false}},
    messages:['第一问','第一答','我的判断：GPT','我的判断：其他'].map((text,i)=>
      ({speaker:i%2?'chatgpt':'deepseek',round:i+1,text,sealed:i>1})),
    review:{status:'done',text:'<em>最后一次试探很巧妙。</em>'}};
  const {el,posts} = await panel(t,{runs:[run]});
  assert.match(await el('#stream .end-note').textContent(), /鲸鱼娘 获胜/);
  assert.equal(await el('.cat-review').count(),1);
  assert.equal(await el('.cat-review p').textContent(),run.review.text);
  assert.equal(await el('.cat-review em').count(),0);
  assert.deepEqual(posts,[]);
});

test('不同大小的 PC 窗口、竖屏与矮屏可使用题框和候选面板', async t => {
  const {page,el} = await panel(t);
  const sized = async s => {
    const ok = await el(s).evaluate(n => {
      const r = n.getBoundingClientRect();
      return r.left >= -1 && r.right <= innerWidth + 1 && r.width > 0 && r.height > 0 &&
        n.scrollWidth <= n.clientWidth + 1;
    });
    assert.ok(ok, JSON.stringify(page.viewportSize()) + ' ' + s);
  };
  for (const [width,height] of [[1920,1080],[1366,768],[1024,600],[844,390],[390,844],[320,568]]) {
    await page.setViewportSize({width,height});
    await el('[data-kind=manual]').click();
    await sized('#topicModes');
    await sized('#startBtn');
    await sized('#resetChatBtn');
    await el('[data-kind=gemini]').click();
    await el('#generateTopics').click();
    await el('#topicOptions button').waitFor();
    await sized('#topicDialog');
    await sized('#topicOptions button');
    await el('#topicOptions button').click();
    await sized('#topicInput');
    await sized('#startBtn');
    await el('#navSettings').click();
    await sized('#musePanel');
    await el('#navChat').click();
  }
});

test('验证时只回普通 Chrome 原标签，三站均不切换驱动、不自动检查', async t => {
  const {el,posts}=await panel(t,{connected:true,sites:{deepseek:ready,chatgpt:{status:'challenge'}}});
  await el('#navSettings').click();
  assert.match(await el('#modeDesc').innerText(),/普通 Chrome/);
  assert.match(await el('#webNotice').innerText(),/原标签/);
  const help=await el('#musePanel details').textContent();
  assert.match(help,/同一.*Chrome/);
  assert.doesNotMatch(help,/确认关闭|退出窗口|登录保存在 .bffd-gemini/);
  await el('[data-site=chatgpt] button').click();
  await el('#checkWebBtn:enabled').waitFor();
  assert.deepEqual(posts,[['/api/browser/login',{site:'chatgpt'}]]);
});

test('点击检查才并行测速，测速失败不改变两站结果', async t => {
  const {wait, release} = pending();
  t.after(release);
  const {page,el,posts}=await panel(t,{check:async s=>{
    await wait;
    s.browser.sites={deepseek:ready,chatgpt:ready};
  }});
  let probes = 0;
  await page.route('https://speed.cloudflare.com/__down?*', r=>{
    assert.equal(r.request().headers().referer,undefined);
    assert.equal(r.request().headers().cookie,undefined);
    if (++probes > 1) return r.abort();
    return r.fulfill({body:Buffer.alloc(524288),headers:{'Access-Control-Allow-Origin':'*'}});
  });
  await el('#navSettings').click();
  assert.equal(probes,0);
  await el('#checkWebBtn').click();
  await el('#netSpeed').filter({hasText:/\d+ ms.*\d+(\.\d+)? Mbps/}).waitFor();
  assert.ok(await el('#checkWebBtn').isDisabled());
  release();
  await el('#checkWebBtn').click();
  await el('#netSpeed').filter({hasText:'测速失败'}).waitFor();
  await el('#device').filter({hasText:'2 / 2 就绪'}).waitFor();
  assert.equal(probes,2);
  assert.deepEqual(posts.map(([p])=>p),['/api/browser/check','/api/browser/check']);
});

test('首次连接展示扩展步骤、断开只解除连接，窄屏不溢出', async t => {
  const {page,el,posts} = await panel(t,{config:{browser_headless:true}});
  await el('#navSettings').click();
  await el('#extensionsBtn').click();
  await el('#connectWebBtn').click();
  await el('#closeWebBtn').waitFor();
  assert.match(await el('#modeDesc').innerText(), /普通 Chrome.*已连接|已连接.*普通 Chrome/);
  assert.equal(await el('#cfgHeadless').count(),0);
  await el('#closeWebBtn').click();
  await el('#connectWebBtn').waitFor();
  assert.deepEqual(posts.map(([p])=>p), ['/api/browser/extensions','/api/browser/connect','/api/browser/close']);
  for (const width of [320, 640, 1366, 1920]) {
    await page.setViewportSize({width, height: 768});
    assert.equal(await el('.settings-scroll').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
});

test('Gemini 等待单独保存，旧配置采用五分钟且不改双站设置', async t => {
  const {page,el,requests}=await panel(t,{config:{wait_timeout:90}});
  await el('#navSettings').click();
  const field=el('#cfgGeminiTimeout');
  assert.equal(await field.count(),1);
  assert.equal(await field.inputValue(),'300');
  for (const [value,expected] of [['450',450],['1200',900],['5',30]]) {
    const saved=page.waitForResponse(home+'/api/config');
    await field.fill(value);
    await field.blur();
    await saved;
    assert.equal(await field.inputValue(),String(expected));
    assert.deepEqual(requests('/api/config').at(-1),{gemini_timeout:expected});
  }
  await page.reload();
  await el('#navSettings').click();
  assert.equal(await field.inputValue(),'30');
  assert.equal(await el('#cfgTimeout').inputValue(),'90');
});

test('调整轮数和外观只保存当前改动，保留另一窗口设置的 Gemini 等待时间', async t=>{
  const {el,page,state,requests}=await panel(t);
  await el('#navSettings').click();
  state.config.gemini_timeout=750;
  state.config.wait_timeout=480;
  for (const [target,value] of [['#cfgRounds','8'],['#cfgBg','45']]) {
    const saved=page.waitForResponse(home+'/api/config');
    await el(target).evaluate((node,n)=>{node.value=n;node.dispatchEvent(new Event('change'))},value);
    await saved;
  }
  assert.deepEqual(requests('/api/config'),[{max_rounds:8},{ui:{bg_strength:.45}}]);
  assert.equal(state.config.wait_timeout,480);
  assert.equal(state.config.gemini_timeout,750);
});

test('Gemini 等待设置保存失败时不会带着旧值出题，核对后才可重试', async t => {
  const {page,el,requests} = await panel(t,{config:{gemini_timeout:360,use_memory:false}});
  await page.route(home + '/api/config', route =>
    route.fulfill({status:400,json:{ok:false,error:'未能写入设置'}}), {times:1});
  await el('#navSettings').click();
  await el('#cfgGeminiTimeout').fill('680');
  await el('#navChat').click();
  await el('[data-kind=gemini]').click();
  const finished = page.waitForResponse(home + '/api/state');
  await el('#generateTopics').click();
  await finished;
  assert.deepEqual(requests('/api/gemini/topics'),[]);
  await el('#topicStatus').filter({hasText:'设置未保存'}).waitFor();
  assert.equal(await el('#cfgGeminiTimeout').inputValue(),'360');
  await el('#generateTopics').click();
  await el('#topicOptions button').waitFor();
  assert.equal(requests('/api/gemini/topics').length,1);
});
