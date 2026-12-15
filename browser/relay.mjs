import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {ChatTab, providers, WebError, failureReport} from './driver.mjs';
import {workspace} from './worker.mjs';
import {listen} from './channel.mjs';

const sites={...providers,gemini:{home:'https://gemini.google.com',title:'Gemini'}};
function atHome(site,url) {
  const path=new URL(url).pathname.replace(/\/$/,'') || '/';
  if (site==='gemini') return /^\/(?:u\/\d+\/)?app$/.test(path);
  return path==='/' || site==='deepseek' && path==='/a/chat';
}

// Only narrow, packaged extension operations cross the loopback channel. No code or login URLs.
class Tab {
  constructor(context,tab,site) {
    this.context=context;
    this.id=tab.id;
    this.site=site;
    this.link=tab.url;
    this.closed=false;
  }
  url(){return this.link;}
  isClosed(){return this.closed;}
  call(op,args={}) {
    if (this.closed) throw new WebError('官网标签已关闭。未自动重发。');
    return this.context.call({op,site:this.site,id:this.id,...args});
  }
  async document() {
    const info=await this.call('document',this.preview ? {preview:true} : {});
    if (info.url) this.link=info.url;
    this.doc=info.doc;
    return info;
  }
  async bringToFront(){
    if (this.justActivated) {this.justActivated=false;return;}
    const emulate=this.context.automation;
    const result=await this.call('focus',{doc:this.doc,foreground:this.context.login === true,emulate});
    if (emulate) {
      this.context.focused=true;
      this.emulated=result.emulated===true;
    }
  }
  async evaluateHandle(_fn,{path}) {
    if (!this.doc) {
      const info=await this.document();
      if (info.challenge || info.status>=400) throw new WebError('原会话暂不可用，请先核对官网访问状态。');
    }
    const doc=this.doc;
    if (!doc) throw new WebError('页面尚未就绪，请先在普通 Chrome 中打开官网。');
    const binding=randomUUID();
    await this.call('bind',{path,doc,binding});
    return {
      evaluate:async (_fn,command)=>{
        const reply=await this.call('evaluate',{doc,binding,command});
        if (reply.path) this.link=sites[this.site].home+reply.path;
        return reply.value;
      },
      dispose:()=>this.call('dispose',{doc,binding})
    };
  }
  sidebar(){return this.call('sidebar');}
  async goto(url) {
    const {pathname,origin}=new URL(url);
    if (origin!==sites[this.site].home || this.site==='gemini') throw new WebError('原会话站点不符');
    const doc=this.doc;
    await this.call('follow',{path:pathname});
    const end=Date.now()+22000;
    while(Date.now()<end) {
      await wait(200);
      const info=await this.document();
      if (info.doc && info.doc!==doc) {
        return {ok:()=>info.url===url && !info.challenge && info.status<400};
      }
    }
    throw new WebError('未能打开原会话，请手动核对官网。');
  }
  async waitForSelector() {
    // Re-use the same checked editor and reply probe as the normal preflight.
    const status=await new ChatTab(this,this.site).open(this.url());
    if(status.status!=='ready') throw new WebError(status.message);
  }
}

class Window {
  constructor(call) {
    this.call=call;
    this.open=new Map();
  }
  pages(){return [...this.open.values()];}
  async refresh(only) {
    const seen=new Set();
    for(const tab of await this.call({op:'list'})) {
      const site=Object.keys(sites).find(s=>tab.url.startsWith(sites[s].home+'/'));
      if (!site || only && site!==only) continue;
      const page=this.open.get(tab.id);
      if (page?.site===site) {
        page.link=tab.url;
        page.doc=undefined;
      } else {
        if (page) page.closed=true;
        this.open.set(tab.id,new Tab(this,tab,site));
      }
      seen.add(tab.id);
    }
    for (const [id,page] of this.open) {
      if (seen.has(id) || only && page.site!==only) continue;
      page.closed=true;
      this.open.delete(id);
    }
  }
  async sitePage(site,link,usedPage) {
    const existing=this.pages().filter(p=>p.site===site);
    if (this.login && existing.length===1) return existing[0];
    const matches=existing.filter(p=>link ? p.url().replace(/\/$/,'')===link : atHome(site,p.url()));
    if (matches.length>1) throw new WebError(sites[site].title+' · 同一窗口中有多个候选标签，请只保留一个。');
    if (matches.length && matches[0]!==usedPage) return matches[0];
    const path=link ? new URL(link).pathname : site==='gemini' ? '/app' : '/';
    return this.ensurePage(site,path);
  }
  async ensurePage(site,path,active=this.login) {
    const tab=await this.call({op:'ensure',site,path,active,select:this.ask===true && site==='gemini'});
    if (tab.blocked) throw new WebError(sites[site].title+' · '+(tab.blocked==='multiple'
      ? '同一窗口中有多个候选标签，请只保留一个。'
      : '原标签有草稿、正在生成或尚未就绪，已保留原页。请先核对官网。'));
    const old=this.open.get(tab.id);
    if (old) old.closed=true;
    const page=new Tab(this,tab,site);
    page.justActivated=active;
    this.open.set(page.id,page);
    return page;
  }
}

const input=createInterface({input:process.stdin,crlfDelay:Infinity});
let channel,run,context;
const write=data=>process.stdout.write(JSON.stringify(data)+'\n');
process.stdin.once('end',()=>channel?.shutdown());
process.once('SIGTERM',()=>{channel?.shutdown();process.stdin.destroy();});
try {
  for await(const line of input) {
    try {
      const cmd=JSON.parse(line);
      if (!channel) {
        if (!['connect','open','login','gemini'].includes(cmd.op)) throw new WebError('请先连接普通 Chrome');
        channel=await listen(()=>{input.close();process.stdin.destroy();});
        write({connect:channel.url});
        await channel.ready;
        context=new Window(channel.call);
        run=workspace(context,write);
      }
      if (cmd.op==='connect') {write({ok:true});continue;}
      // Preserve document identities during send/read. Losing a document aborts the turn.
      context.login=cmd.op==='login';
      context.ask=cmd.op==='gemini' && cmd.action==='ask';
      const freshImage=cmd.op==='gemini' && cmd.action==='sticker' && cmd.tabId===undefined;
      if (!['stage','send','read'].includes(cmd.op)) await context.refresh(freshImage ? 'gemini' : undefined);
      context.automation=['send','read'].includes(cmd.op) ||
        cmd.op==='gemini' && ['ask','sticker'].includes(cmd.action);
      let result;
      try {
        result=await run(cmd);
      } finally {
        // A send and the following read are one turn. Includes failure,
        // timeout and image-only replies. Disconnect is covered by the extension.
        if (context.focused && !(cmd.op==='send' && result)) {
          context.focused=false;
          await channel.call({op:'releaseFocus'}).catch(()=>{});
        }
      }
      write({ok:true,...result});
    } catch(err) {
      write(failureReport(err,'扩展连接中断，请核对官网。不会自动重发。'));
      if(!run) break;
    }
  }
} finally {
  channel?.shutdown();
}
