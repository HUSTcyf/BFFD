import {createServer} from 'node:http';
import {randomBytes, createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {WebError} from './driver.mjs';

const {key}=JSON.parse(readFileSync(new URL('./extension/manifest.json',import.meta.url)));
const id=createHash('sha256').update(Buffer.from(key,'base64')).digest('hex').slice(0,32)
  .replace(/./g,n=>String.fromCharCode(97+parseInt(n,16)));
const extension='chrome-extension://'+id;
const handoff='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>BFFD · 连接普通 Chrome</title>'+
  '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{max-width:34em;margin:12vh auto;'+
  'padding:2em;font:17px/1.8 system-ui;color:#352e47;background:#fbf8ff}h1{font-size:24px}small{color:#6b607f}</style>'+
  '<h1>BFFD · 普通 Chrome</h1><p id="hint">正在连接本地扩展…</p>'+
  '<p>首次使用请在这个窗口打开 chrome://extensions，启用开发者模式，选择「加载已解压的扩展程序」，'+
  '选择项目下的 browser/extension 文件夹。然后回 BFFD 再点一次「连接 Chrome」。</p>'+
  '<small>本页可以关闭。请保留已登录的官网标签，不需要刷新或重新登录。</small></html>';

function json(res,data,status=200) {
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}

// A random, single-use loopback endpoint per worker. The normal control panel never sees this secret.
export async function listen(disconnected) {
  const token=randomBytes(32).toString('hex');
  const pending=[];
  let host, poll, keepAlive, timer, current, seq=0, closed=false, connected=false;
  let approve, decline;
  const ready=new Promise((resolve,reject)=>{approve=resolve;decline=reject;});
  const lost=new WebError('普通 Chrome 扩展已断开，请重新连接并核对上一条消息。不会自动重发。');
  function shutdown(error=lost) {
    if (closed) return;
    closed=true;
    clearTimeout(timer);
    clearTimeout(keepAlive);
    if (poll) json(poll,{end:true});
    decline(error);
    current?.reject(error);
    for (const job of pending) job.reject(error);
    server.close();
    server.closeAllConnections();
    disconnected();
  }
  function push() {
    if (!poll || current || !pending.length) return;
    current=pending.shift();
    clearTimeout(keepAlive);
    const response=poll;
    poll=null;
    json(response,{seq:current.seq,request:current.request});
  }
  const server=createServer(async (req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','no-referrer');
    const reject=()=>json(res,{},403);
    if (closed || req.headers.host!==host) return reject();
    if (req.method==='GET' && req.url==='/bffd-connect') {
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"});
      return res.end(handoff);
    }
    if (req.method!=='POST' || req.headers.origin!==extension ||
        req.headers.authorization!=='Bearer '+token || req.headers['content-type']!=='application/json' ||
        !['/connect','/poll'].includes(req.url)) return reject();
    let data;
    try {
      let size=0;
      const chunks=[];
      for await (const chunk of req) {
        if ((size+=chunk.length)>8*1024*1024) return reject();
        chunks.push(chunk);
      }
      data=JSON.parse(Buffer.concat(chunks).toString());
      if (!data || Array.isArray(data) || typeof data!=='object') return reject();
    } catch {return reject();}
    if (req.url==='/connect') {
      if (connected || data.version!==1) return reject();
      connected=true;
      clearTimeout(timer);
      timer=setTimeout(shutdown,16000);
      json(res,{ok:true});
      approve();
      return;
    }
    if (!connected || poll || (current ? data.seq!==current.seq : Object.keys(data).length)) return reject();
    clearTimeout(timer);
    timer=setTimeout(shutdown,16000);
    if (current) {
      if (data.failed) current.reject(new WebError('官网标签已关闭、已变化或未授予扩展访问权限。请检查原页。'));
      else current.resolve(data.result);
      current=null;
    }
    poll=res;
    res.once('close',()=>{ if (poll===res) shutdown(); });
    keepAlive=setTimeout(()=>{
      if (poll!==res) return;
      poll=null;
      json(res,{});
    },6500);
    push();
  });
  server.requestTimeout=12000;
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  host='127.0.0.1:'+server.address().port;
  timer=setTimeout(()=>shutdown(new WebError('扩展未连接。请在这个普通 Chrome 中加载 browser/extension 后重新连接。')),9000);
  return {
    url:'http://'+host+'/bffd-connect#'+token,ready,shutdown,
    call(request) {
      if (!connected || closed) return Promise.reject(lost);
      return new Promise((resolve,reject)=>{
        pending.push({seq:++seq,request,resolve,reject});
        push();
      });
    }
  };
}
