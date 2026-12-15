import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {open,assertSent,contextFor} from './fixtures.mjs';
import {workspace} from '../worker.mjs';
import {checkFiles,failureReport} from '../driver.mjs';
import {bindGemini} from '../extension/gemini.mjs';
import {installUploads} from '../extension/uploads.mjs';
import {installChatGptPickers,installMockUploads,mockGeminiArt} from './upload-fixture.mjs';

const pdf = {name:'题目 与答案.pdf',type:'application/pdf',data:'JVBERgAB/w=='};
const bin = {name:'样本.dat',type:'application/octet-stream',data:'AAEC/w=='};
const prompt = '请按附件回答';
const png = {name:'bffd-deepseek-1.png',type:'image/png',data:'iVBORw0KGgo='};
const sticker = caption=>({...png,data:execFileSync(process.execPath,
  [fileURLToPath(new URL('../stickers.mjs',import.meta.url))],
  {input:JSON.stringify({speaker:'deepseek',caption}),timeout:10000}).toString('base64')});

test('Gemini 试图只读匹配的图片回复，拒绝原附件、其他提问、多图和对话文字中的模型名',async t=>{
  const tab=await open(t,'gemini');
  const {page}=tab;
  await page.evaluate(installMockUploads);
  assert.equal((await tab.evaluate({op:'probe',sticker:true})).status,'preview');
  await tab.send(prompt,[png]);
  await page.locator('.send-button[aria-label="发送消息"]').waitFor();
  const capture=sticker=>page.evaluate(bindGemini,{home:tab.provider.home,path:'/app/abc123',
    sticker:{text:prompt,...sticker}});
  await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=512;
    const img=new Image();
    img.src=canvas.toDataURL();
    document.querySelector('user-query').append(img);
    await img.decode();
    document.querySelector('model-response .markdown').innerHTML='<span aria-label="Nano Banana 3">Nano Banana 3</span>';
  });
  assert.equal((await capture({})).reason,'noImage');
  await page.evaluate(async()=>{
    const frame=document.createElement('generated-image');
    const img=document.querySelector('user-query img').cloneNode();
    frame.append(img);
    document.querySelector('model-response').append(frame);
    document.querySelector('message-actions').remove();
    await img.decode();
  });
  assert.equal((await capture({text:'其他'})).status,'changed');
  assert.equal((await capture({})).reason,'decode');
  await new Promise(resolve=>setTimeout(resolve,1250));
  const ready=await capture({});
  assert.equal(ready.status,'ready');
  assert.equal(ready.model,undefined);
  const result=await capture({capture:true,width:512,height:512});
  assert.equal(result.status,'image');
  assert.ok(result.png.startsWith('iVBOR'));
  await page.evaluate(async()=>{
    const frame=document.querySelector('generated-image');
    const img=frame.firstChild.cloneNode();
    frame.append(img);
    await img.decode();
  });
  assert.equal((await capture({})).status,'multipleImages');
  await assertSent(page,prompt);
});

test('智能斗图成功或报错均不打断接力，开局文件仍只交给指定后手',async t=>{
  const ctx=await contextFor(t);
  const events=[];
  const run=workspace(ctx,({progress})=>events.push(progress.stage));
  const id='20261215-100000-011101';
  await run({op:'stage',id,sites:['chatgpt'],attachments:[pdf]});
  await run({op:'open',newRun:true,uploadKey:id});
  const pages=ctx.pages();
  for (const page of pages) await page.evaluate(installMockUploads);
  await run({op:'send',site:'deepseek',text:prompt});
  await run({op:'read',site:'deepseek',timeout:8});
  ctx.ensurePage=async(site,path)=>{
    assert.equal(site,'gemini');
    assert.equal(path,'/app');
    const page=await ctx.newPage();
    await page.goto('https://gemini.google.com/app');
    await page.evaluate(installUploads);
    await page.evaluate(installMockUploads);
    await page.evaluate(mockGeminiArt);
    page.id=77;
    page.document=async()=>({doc:'img-doc',status:200});
    page.call=(op,{command,path})=>{
      assert.equal(op,'stickerResult');
      return page.evaluate(bindGemini,{home:'https://gemini.google.com',path,sticker:command});
    };
    return page;
  };
  const image={op:'gemini',action:'sticker',text:'鳍耳贴低，鲸尾藏着饼干。',attachments:[png],timeout:30};
  const result=await run(image);
  assert.equal(result.status,'image');
  assert.equal(events.filter(s=>s==='submitting').length,1);
  const gemini=ctx.pages().at(-1);
  await assertSent(gemini,image.text);
  assert.deepEqual(await gemini.evaluate(()=>window.uploads[0].items.map(f=>f.name)),[png.name]);
  await assert.rejects(run({...image,attachments:[pdf]}),/PNG/);
  await run({op:'send',site:'chatgpt',text:'还没吃！',attachments:[png]});
  await run({op:'read',site:'chatgpt',timeout:8});
  const peer=pages.find(p=>p.url().includes('chatgpt.com'));
  await assertSent(peer,'还没吃！');
  assert.deepEqual(await peer.evaluate(()=>window.uploads[0].items.map(f=>f.name)),[pdf.name,png.name]);
  assert.equal(ctx.pages().length,3);
});

test('DeepSeek 缩略图在 5 秒后才出现，等待解码与稳定，不重复投递',async t=>{
  const tab=await open(t,'deepseek');
  await tab.page.evaluate(installMockUploads,'image-only');
  await tab.page.evaluate(()=>{
    const form=document.querySelector('form');
    const append=form.append.bind(form);
    form.append=image=>setTimeout(()=>{ append(image); window.appeared=Date.now(); },5200);
    window.deliveries=0;
    form.addEventListener('change',()=>window.deliveries++);
    form.querySelector('[aria-disabled]').addEventListener('click',()=>window.stable=Date.now()-window.appeared);
  });
  await tab.send(prompt,[sticker('云朵')]);
  assert.ok(await tab.page.evaluate(()=>window.stable>=350 && window.deliveries===1));
  assert.equal(await tab.read(6),'第1条完整回复，来自DeepSeek');
  await assertSent(tab.page,prompt);
});

for (const mode of ['other-loader','invisible','completed','active','editor','restarted']) {
  test('DeepSeek 区分预览外层的加载标志和真实上传进度 '+mode,async t=>{
    const tab=await open(t,'deepseek');
    tab.uploadTimeoutMs=2600;
    await tab.page.evaluate(installMockUploads,'image-only');
    await tab.page.evaluate(mode=>{
      const form=document.querySelector('form'), root=document.createElement('div');
      const strip=document.createElement('div'), loader=document.createElement('div');
      form.before(root);
      root.append(strip,form);
      form.append=image=>{
        image.alt='bffd-deepseek-1.png';
        strip.append(image);
        loader.className='ds-loading';
        loader.textContent='...';
        if (mode==='other-loader') {
          root.append(loader);
          root.insertAdjacentHTML('beforeend','<div role="progressbar" aria-label="上下文" aria-valuenow="15">15%</div>');
        } else if (mode==='editor') form.prepend(loader);
        else if (mode==='invisible') {
          loader.style.opacity='0';
          strip.append(loader);
        } else if (mode==='completed') strip.insertAdjacentHTML('beforeend','<progress value="1"></progress>');
        else if (mode==='active') strip.dataset.state='uploading';
      };
    },mode);
    if (mode==='restarted') {
      const evaluate=tab.evaluate.bind(tab);
      tab.evaluate=async cmd=>{
        if (cmd.op==='submit') await tab.page.locator('img').evaluate(img=>img.parentElement.setAttribute('aria-busy','true'));
        return evaluate(cmd);
      };
    }
    const ok=['other-loader','invisible','completed'].includes(mode);
    if (ok) await tab.send(prompt,[sticker('云朵')]);
    else await assert.rejects(tab.send(prompt,[sticker('云朵')]),/上传/);
    await assertSent(tab.page,...(ok?[prompt]:[]));
  });
}

for (const mode of ['sibling','background','wrong','extra','replaced','unrelated']) {
  test('DeepSeek 编辑框外层的无标签表情与内容保护 '+mode,async t=>{
    const tab=await open(t,'deepseek');
    tab.uploadTimeoutMs=2900;
    const file=sticker('云朵');
    const other=sticker('晚霞');
    await tab.page.evaluate(installMockUploads,'image-only');
    await tab.page.evaluate(({mode,wrong})=>{
      const area=document.createElement('div'), form=document.querySelector('form');
      form.before(area);
      area.append(form);
      form.append=image=>{
        if (mode==='unrelated') return document.querySelector('main').append(image);
        if (mode==='background') {
          const el=document.createElement('div');
          el.style.cssText='width:56px;height:56px;background-image:url("'+image.src+'")';
          return area.prepend(el);
        }
        if (mode==='wrong') image.src='data:image/png;base64,'+wrong;
        area.prepend(image);
        if (mode==='extra') image.after(image.cloneNode());
      };
    },{mode,wrong:other.data});
    if (mode==='replaced') {
      const evaluate=tab.evaluate.bind(tab);
      tab.evaluate=async cmd=>{
        if (cmd.op==='submit') await tab.page.locator('img').evaluate(el=>el.replaceWith(el.cloneNode()));
        return evaluate(cmd);
      };
    }
    const ok=['sibling','background'].includes(mode);
    if (ok) await tab.send(prompt,[file]);
    else await assert.rejects(tab.send(prompt,[file]),mode==='unrelated'?/没有等到.*预览/:/变化|不符/);
    await assertSent(tab.page,...(ok?[prompt]:[]));
  });
}

test('ChatGPT 只有一张无标签缩略图时，替换成等大不同内容或添加另一张图都不发送',async t=>{
  const file=sticker('云朵');
  for (const mode of ['wrong','extra','changed']) {
    const tab=await open(t,'chatgpt');
    await tab.page.evaluate(installMockUploads,'image-only');
    const other=sticker('晚霞');
    const evaluate=tab.evaluate.bind(tab);
    let swapped=false;
    tab.evaluate=async cmd=>{
      if (!swapped && (mode==='changed' ? cmd.op==='submit' : cmd.op==='canSend')) {
        const img=tab.page.locator('form img');
        await img.waitFor({timeout:2500});
        await img.evaluate(async (el,{mode,data})=>{
          if (mode==='extra') el.after(el.cloneNode());
          else { el.src='data:image/png;base64,'+data; await el.decode(); }
        },{mode,data:other.data});
        swapped=true;
      }
      return evaluate(cmd);
    };
    await assert.rejects(tab.send(prompt,[file]),/附件/);
    assert.equal(swapped,true);
    await assertSent(tab.page);
  }
});

test('已上传到 ChatGPT 的单张表情草稿须显式核对全文与图像，不能重复上传或自动发送',async t=>{
  const actual=sticker('云朵');
  const other=sticker('晚霞');
  for (const mode of ['same','wrong','text','extra']) {
    const tab=await open(t,'chatgpt');
    await tab.page.locator('#prompt-textarea').fill(prompt);
    await tab.page.evaluate(async({mode,data})=>{
      const form=document.querySelector('form');
      window.changes=0;
      for (const event of ['input','change','drop']) form.addEventListener(event,()=>window.changes++);
      const image=new Image();
      image.src='data:image/png;base64,'+data;
      form.append(image);
      await image.decode();
      if (mode==='extra') form.insertAdjacentHTML('beforeend','<div data-testid="attachment-chip">私人.pdf</div>');
    },{mode,data:actual.data});
    assert.deepEqual(await tab.evaluate({op:'probe'}),{status:'draft',kind:'both'});
    const request={text:mode==='text'?'不同草稿':prompt,count:0,attachments:[mode==='wrong'?other:actual],
      until:Date.now()+4000};
    assert.equal((await tab.evaluate({op:'fillFiles',...request})).status,'draft');
    const bound=await tab.evaluate({op:'verifyPngDraft',...request});
    let ready=bound;
    if (ready.status==='filled') {
      for (let i=0;i<10;i++) {
        ready=await tab.evaluate({op:'canSend'});
        if (ready.status!=='uploading') break;
        await tab.page.waitForTimeout(140);
      }
    }
    await assertSent(tab.page);
    assert.equal(await tab.page.evaluate(()=>window.changes),0);
    assert.equal(ready.status==='enabled',mode==='same');
    const result=await tab.evaluate({op:'submit',until:Date.now()+1200});
    assert.equal(result.status==='sent',mode==='same');
    await tab.evaluate({op:'submit',until:Date.now()+1200});
    await assertSent(tab.page,...(mode==='same'?[prompt]:[]));
    if (mode==='same') {
      tab.phase='submitted';
      assert.equal(await tab.read(5),'第1条完整回复，来自ChatGPT');
    }
  }
});

test('ChatGPT 四个入口有三个接受 PNG，仅用专收图片的入口，忽略拍照和混合入口',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads);
  await tab.page.evaluate(installChatGptPickers);
  const {png:info}=await tab.evaluate({op:'probe',forUpload:true,checkPng:true});
  assert.deepEqual(info,{total:4,usable:3,eligible:3,unrestricted:1,images:1,multiple:3,dedicated:0,route:'image'});
  await tab.send(prompt,[png]);
  await tab.read(6);
  assert.deepEqual(await tab.page.evaluate(()=>window.pickerChanges),['image']);
  await assertSent(tab.page,prompt);
});

test('ChatGPT 有多个图片入口时不猜测',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads);
  await tab.page.evaluate(installChatGptPickers);
  await tab.page.evaluate(()=>document.querySelector('[capture]').removeAttribute('capture'));
  await assert.rejects(tab.send(prompt,[png]),/多个.*附件入口/);
  assert.deepEqual(await tab.page.evaluate(()=>window.pickerChanges),[]);
  await assertSent(tab.page);
});

test('ChatGPT 多入口下 PDF 与表情混合时仅选择明确同时接受两种格式的入口',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads);
  await tab.page.evaluate(installChatGptPickers);
  await tab.page.evaluate(()=>{
    const general=document.querySelector('input[accept*=".pdf"]');
    const photo=document.querySelector('input[accept="image/*"]:not([capture])');
    general.addEventListener('change',()=>{
      for (const file of general.files) {
        const preview=document.createElement('div');
        preview.dataset.testid='file-thumbnail';
        preview.textContent=file.name;
        general.after(preview);
      }
    });
    photo.onchange=()=>{ throw Error('错误的入口'); };
  });
  await tab.send(prompt,[pdf,png]);
  assert.deepEqual(await tab.page.evaluate(()=>window.pickerChanges),['mixed']);
  await assertSent(tab.page,prompt);
});

test('ChatGPT 中文移除图片按钮和稍后载入的真实缩略图可作预览，不能提前提交',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(()=>{
    const form=document.querySelector('form');
    const input=document.createElement('input');
    input.type='file';
    form.append(input);
    input.onchange=()=>{
      input.value='';
      const preview=document.createElement('div');
      preview.innerHTML='<div><button type="button" aria-label="移除图片">×</button></div>';
      form.append(preview);
      setTimeout(()=>{
        const thumb=new Image();
        thumb.alt='上传的图片';
        thumb.src='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
        preview.prepend(thumb);
        window.previewAt=Date.now();
      },650);
    };
    document.querySelector('[aria-label="Send prompt"]').addEventListener('click',()=>{
      window.delay=Date.now()-window.previewAt;
    });
  });
  await tab.send(prompt,[png]);
  assert.ok(await tab.page.evaluate(()=>window.delay>=350));
  await assertSent(tab.page,prompt);
});

test('ChatGPT 的普通文件和图片入口同时接受 PNG 时只交给唯一图片入口，探测不填表',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads);
  await tab.page.evaluate(()=>{
    const photo = document.querySelector('input[type=file]');
    const general = photo.cloneNode();
    general.onchange=()=>window.otherUpload=true;
    photo.before(general);
    photo.accept='image/png, image/jpeg,.webp';
    window.changes=0;
    photo.addEventListener('change',()=>window.changes++);
  });
  const probe=await tab.evaluate({op:'probe',forUpload:true,checkPng:true});
  assert.equal(await tab.page.evaluate(()=>window.changes),0);
  assert.equal(await tab.page.locator('#prompt-textarea').textContent(),'');
  await tab.send(prompt,[png]);
  assert.equal(probe.png?.eligible,2);
  assert.equal(probe.png?.route,'image');
  assert.equal(await tab.page.evaluate(()=>window.changes),1);
  assert.equal(await tab.page.evaluate(()=>window.otherUpload),undefined);
  assert.equal(await tab.page.evaluate(()=>window.uploads[0].items[0].name),png.name);
  await assertSent(tab.page,prompt);
});

for (const [attr,reason] of [['',/多个.*附件入口/],['accept=".pdf"',/附件.*类型/],['disabled',/附件入口.*不可用/]]) {
  test('ChatGPT 在填写正文前区分附件入口故障 '+attr,async t=>{
    const tab = await open(t,'chatgpt');
    await tab.page.locator('form').evaluate((area,attr)=>{
      area.insertAdjacentHTML('beforeend',('<input type=file '+attr+'>').repeat(2));
    },attr);
    await assert.rejects(tab.send(prompt,[png]),reason);
    assert.equal(await tab.page.locator('#prompt-textarea').textContent(),'');
    await assertSent(tab.page);
  });
}

test('12 MiB 的二进制原样上传，开局文件不能挤占表情余量',async t=>{
  const size=12*1024*1024;
  const bytes = Buffer.alloc(size,0xab);
  const large = {...bin,data:bytes.toString('base64')};
  checkFiles([large],5,12);
  assert.throws(()=>checkFiles([large,pdf],5,12),/附件/);
  assert.throws(()=>checkFiles([{...bin,data:Buffer.alloc(size+1).toString('base64')}],5,12),/附件/);
  assert.throws(()=>checkFiles([large,{...pdf,data:Buffer.alloc(1024*1024+1).toString('base64')}]),/附件/);
  const tab = await open(t,'deepseek');
  await tab.page.evaluate(installMockUploads);
  await tab.send(prompt,[large]);
  await tab.read(7);
  await assertSent(tab.page,prompt);
  assert.deepEqual(await tab.page.evaluate(()=>window.uploads[0].items[0]),
    {name:bin.name,type:bin.type,bytes:[...bytes.subarray(0,16)],size,sha256:createHash('sha256').update(bytes).digest('hex')});
});

test('开局附件按记录与站点一次性领取，跨局、历史及错配均不复用',async t=>{
  const context = await contextFor(t);
  const run = workspace(context);
  const id = '20261214-123456-234567';
  const stage = {op:'stage',id,sites:['deepseek'],attachments:[pdf]};
  await run(stage);
  await assert.rejects(run({op:'open',newRun:true,uploadKey:id+'1'}),/附件/);
  await assert.rejects(run({op:'open',newRun:true,uploadKey:id}),/附件/);
  await run(stage);
  await assert.rejects(run({op:'open',histories:{},uploadKey:id}),/附件/);
  await run(stage);
  await run({op:'open',newRun:true,uploadKey:id});
  for (const page of context.pages()) await page.evaluate(installMockUploads);
  for (const site of ['deepseek','chatgpt','deepseek']) {
    await run({op:'send',site,text:prompt});
    await run({op:'read',site,timeout:6});
  }
  for (const page of context.pages()) {
    const sent = await page.evaluate(()=>window.uploads.map(item=>item.items.map(f=>f.name)));
    assert.deepEqual(sent,page.url().includes('deepseek') ? [[pdf.name],[]] : [[]]);
  }
});

for (const site of ['chatgpt','deepseek','gemini']) {
  test(site+' 文件与同一条正文只提交一次，等待两张预览就绪，文件名不干扰回显',async t=>{
    const tab = await open(t,site);
    await tab.page.evaluate(installMockUploads);
    await tab.send(prompt,[pdf,bin]);
    await tab.read(6);
    await assertSent(tab.page,prompt);
    assert.deepEqual(await tab.page.evaluate(()=>window.uploads),[{busy:false,items:[
      {name:pdf.name,type:pdf.type,bytes:[37,80,68,70,0,1,255]},
      {name:bin.name,type:bin.type,bytes:[0,1,2,255]},
    ]}]);
    if(site !== 'gemini') {
      await tab.send('第二条');
      await tab.read(6);
      await assertSent(tab.page,prompt,'第二条');
      assert.deepEqual(await tab.page.evaluate(()=>window.uploads[1].items),[]);
    }
  });
}
test('没有 file input 时仅投递给编辑器，必须由站点接收并显示预览',async t=>{
  const tab = await open(t,'gemini');
  await tab.page.evaluate(installMockUploads,'drop');
  await tab.send(prompt,[pdf]);
  await assertSent(tab.page,prompt);
  assert.equal(await tab.page.evaluate(()=>window.uploads[0].items[0]?.name),pdf.name);
});

for (const mode of ['form-link','upload-files','retained','remove-only','legacy','extra','changed-file']) {
  test('站点文件选择与草稿保护 '+mode, async t=>{
    const tab = await open(t,'chatgpt');
    await tab.page.evaluate(installMockUploads);
    await tab.page.evaluate(mode=>{
      const form = document.querySelector('form');
      const input = form.querySelector('input');
      input.accept='.txt, .PDF, image/*';
      if (mode==='form-link') {
        form.id='composer';
        input.setAttribute('form',form.id);
        document.body.append(input);
      } else if(mode==='upload-files') {
        input.id='upload-files';
        document.body.append(input);
        const other = document.createElement('input');
        other.type='file';
        other.onchange=()=>window.sentElsewhere=true;
        document.body.prepend(other);
      } else if(mode==='retained' || mode==='changed-file') {
        input.onchange = () => {
          const preview = document.createElement('div');
          preview.dataset.testid='file-thumbnail';
          preview.textContent=input.files[0].name;
          form.append(preview);
        };
      } else if(mode==='remove-only') {
        input.addEventListener('change',()=>{
          const chip = document.querySelector('[data-testid=attachment-chip]');
          chip.removeAttribute('data-testid');
          chip.insertAdjacentHTML('beforeend','<button aria-label="Remove file" type="button">×</button>');
        });
      }
    },mode);
    const evaluate = tab.evaluate.bind(tab);
    tab.evaluate = async command=>{
      if(mode==='legacy' && command.forUpload) return {status:'ready',count:0};
      if(command.op==='submit' && mode==='extra') await tab.page.locator('form').evaluate(area=>{
        area.insertAdjacentHTML('beforeend','<span data-testid="attachment-added">后来添加的.txt</span>');
      });
      if(command.op==='submit' && mode==='changed-file') await tab.page.locator('input').evaluate(el=>{
        const dt=new DataTransfer();
        dt.items.add(new File(['other'],el.files[0].name,{type:el.files[0].type}));
        el.files=dt.files;
      });
      return evaluate(command);
    };
    if(['legacy','extra','changed-file'].includes(mode)) {
      await assert.rejects(tab.send(prompt,[pdf]),/附件/);
      await assertSent(tab.page);
    } else {
      await tab.send(prompt,[pdf]);
      await assertSent(tab.page,prompt);
      assert.equal(await tab.page.evaluate(()=>window.sentElsewhere),undefined);
    }
  });
}

test('混合文档与只有缩略图的图片，无标题图片不能替代文档',async t=>{
  const tab = await open(t,'deepseek');
  await tab.page.evaluate(installMockUploads);
  await tab.page.locator('input[type=file]').evaluate(input=>{
    input.addEventListener('change',()=>{
      const first=document.querySelector('.ds-file-card');
      first.innerHTML='<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">';
    });
  });
  await tab.send(prompt,[{name:'a.gif',type:'image/gif',data:'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='},pdf]);
  await assertSent(tab.page,prompt);
});

for (const site of ['deepseek','chatgpt','gemini']) {
  test(site+' 上传期间短暂锁定相同编辑器，解锁后再核对发送',async t=>{
    const tab = await open(t,site);
    await tab.page.evaluate(installMockUploads);
    await tab.page.locator('input[type=file]').evaluate(input=>{
      input.addEventListener('change',()=>{
        const editor=document.querySelector('[contenteditable],textarea');
        editor.setAttribute('aria-disabled','true');
        setTimeout(()=>editor.removeAttribute('aria-disabled'),650);
      });
    });
    await tab.send(prompt,[bin]);
    await assertSent(tab.page,prompt);
    assert.equal(await tab.page.locator('[contenteditable],textarea').getAttribute('aria-disabled'),null);
  });
}

test('页面没有接受当前批次时不会重试其他投递方式，也不重复提交',async t=>{
  const tab = await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads,'wrong');
  await tab.page.evaluate(()=>{
    window.attempts=0;
    for (const type of ['change','drop']) document.addEventListener(type,()=>window.attempts++);
  });
  await assert.rejects(tab.send(prompt,[pdf]),e=>failureReport(e).uploadBlocked===true && /附件/.test(e.message));
  await assert.rejects(tab.send(prompt,[pdf]),/变化/);
  await assertSent(tab.page);
  assert.equal(await tab.page.evaluate(()=>window.attempts),1);
});
test('提交后回执丢失不返回附件未发送标记，也不点击第二次',async t=>{
  const tab=await open(t,'chatgpt');
  await tab.page.evaluate(installMockUploads);
  const evaluate=tab.evaluate.bind(tab);
  tab.evaluate=async cmd=>{
    const result=await evaluate(cmd);
    return cmd.op==='submit'?{status:'closed'}:result;
  };
  await assert.rejects(tab.send(prompt,[pdf]),e=>failureReport(e).uploadBlocked===undefined && /关闭/.test(e.message));
  await assert.rejects(tab.send(prompt,[pdf]),/变化/);
  await assertSent(tab.page,prompt);
});
for (const mode of ['error','root-error','wrong','ignored','ambiguous','unsupported','replaced','unavailable']) {
  test('附件异常时不提交文字或重试 '+mode,async t=>{
    const tab = await open(t,'chatgpt');
    if (mode==='ignored') tab.uploadTimeoutMs=850;
    if(mode!=='unavailable') await tab.page.evaluate(installMockUploads,mode);
    if(mode==='root-error') await tab.page.locator('input').evaluate(input=>
      input.addEventListener('change',()=>input.form.dataset.state='error'));
    if(mode==='ambiguous') await tab.page.evaluate(()=>{
      const el = document.querySelector('input[type=file]'); el.after(el.cloneNode());
    });
    if(mode==='unsupported') await tab.page.locator('input[type=file]').evaluate(el=>el.accept='image/*,.doc');
    if(mode==='replaced') {
      const evaluate = tab.evaluate.bind(tab);
      tab.evaluate = async command=>{
        if(command.op==='submit') await tab.page.locator('[data-testid=attachment-chip]').evaluate(el=>el.replaceWith(el.cloneNode(true)));
        return evaluate(command);
      };
    }
    await assert.rejects(tab.send(prompt,[pdf]),mode==='ignored'?/没有等到.*预览/:/附件/);
    await assertSent(tab.page);
  });
}
test('不允许路径、链接、超量或损坏的二进制记录',async t=>{
  const tab = await open(t,'deepseek');
  await tab.page.evaluate(installMockUploads);
  for(const item of [{...pdf,name:'../a'}, {...pdf,path:'a'}, {...pdf,url:'https://example.org/'},
    {...pdf,data:'坏'}, {...pdf,type:'text/path\nX'}, {...pdf,data:''}]) {
    await assert.rejects(tab.send(prompt,[item]),/附件/);
  }
  await assert.rejects(tab.send(prompt,Array(7).fill(pdf)),/附件/);
  await assertSent(tab.page);
  assert.equal(await tab.page.locator('textarea').inputValue(),'');
});

test('Gemini 生图草稿仅在原提问及附件像素一致时允许清理，不提交',async t=>{
  const {page,provider}=await open(t,'gemini');
  const text='请直接生成一张正方形的无字聊天梗图，只输出这一张图。测试动作';
  const data=await page.evaluate(async text=>{
    document.querySelector('.ql-editor').textContent=text;
    const card=document.createElement('file-preview');
    card.innerHTML='<img><button type="button" aria-label="移除文件">移除</button>';
    document.querySelector('input-area-v2').append(card);
    card.querySelector('button').onclick=()=>card.remove();
    const img=card.querySelector('img');
    img.src=document.createElement('canvas').toDataURL();
    await img.decode();
    return img.src.split(',')[1];
  },text);
  const file={name:'dragon_full.png',type:'image/png',data};
  const check=(clear,edits={})=>page.evaluate(bindGemini,{home:provider.home,path:'/app',
    cleanup:{text,file,clear,until:Date.now()+5000,...edits}});
  assert.equal((await check(true,{text:text+'改动'})).status,'preserved');
  assert.equal((await check(true,{file:{...file,data:png.data}})).status,'preserved');
  assert.equal((await check(false)).status,'verified');
  assert.equal(await page.locator('file-preview').count(),1);
  assert.equal((await check(true)).status,'removed');
  assert.equal(await page.locator('file-preview').count(),0);
  assert.equal((await page.locator('.ql-editor').innerText()).trim(),'');
  await assertSent(page);
});

test('Gemini 生图会话地址延迟时只用原绑定匹配图片',async t=>{
  const tab=await open(t,'gemini');
  await tab.page.evaluate(installMockUploads);
  await tab.page.evaluate(mockGeminiArt);
  await tab.page.evaluate(()=>{history.pushState=()=>{};});
  await tab.send(prompt,[png]);
  await tab.page.waitForTimeout(1000);
  const probe=await tab.evaluate({op:'read',image:{}});
  assert.equal(probe.reason,'decode');
  await tab.page.waitForTimeout(1300);
  const read=await tab.evaluate({op:'read',image:{capture:true,width:512,height:512}});
  assert.equal(read.status,'image');
  assert.equal(new URL(tab.page.url()).pathname,'/app');
  await assertSent(tab.page,prompt);
});
