import {test} from 'node:test';
import assert from 'node:assert/strict';
import {listen} from '../channel.mjs';

test('本地配对拒绝网页、错误口令、重复连接和迟到回执，断开不重发', async t=>{
  const relay=await listen(()=>{});
  t.after(()=>relay.shutdown());
  const url=new URL(relay.url);
  const headers={'Content-Type':'application/json',Origin:'chrome-extension://mbeohimboajoaafdbbpfeallnhafkmaj',
    Authorization:'Bearer '+url.hash.slice(1)};
  function post(path,data,extra={}) {
    return fetch(url.origin+path,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)});
  }
  for (const extra of [{Origin:url.origin},{Origin:'https://chatgpt.com'},{Authorization:'Bearer wrong'}])
    assert.equal((await post('/connect',{version:1},extra)).status,403);
  assert.equal((await post('/connect',{version:2})).status,403);
  assert.equal((await post('/connect',{version:1})).status,200);
  await relay.ready;
  assert.equal((await post('/connect',{version:1})).status,403);
  const first=relay.call({op:'list'});
  const job=await (await post('/poll',{})).json();
  assert.equal(job.request.op,'list');
  assert.equal((await post('/poll',{})).status,403);
  const second=relay.call({op:'focus'});
  const next=await (await post('/poll',{seq:job.seq,result:[]})).json();
  assert.deepEqual(await first,[]);
  assert.equal(next.request.op,'focus');
  assert.notEqual(next.seq,job.seq);
  assert.equal((await post('/poll',{seq:job.seq,result:[]})).status,403);
  relay.shutdown();
  await assert.rejects(second,/断开/);
  await assert.rejects(relay.call({op:'list'}),/断开/);
});
