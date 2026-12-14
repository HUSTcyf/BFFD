// 复用项目的正式渲染入口，所有请求仅在本机回环地址进行。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderer } from '../../browser/stickers.mjs';

const output = mkdtempSync(join(tmpdir(), 'bffd-stickers-'));
process.env.MEME_HOME = output;
writeFileSync(join(output, 'config.toml'), [
  '[font]', 'use_local_fonts = false', 'default_font_families = ["Noto Sans SC"]',
  '[resource]', 'download_fonts = false',
].join('\n'));
const renderSticker = await renderer();
const cases = [
  { speaker: 'deepseek', name: 'whale', caption: '我先潜了' },
  { speaker: 'chatgpt', name: 'dragon', caption: '你又想摸鱼？' },
  { speaker: 'gemini', name: 'cat', caption: '两位都没打卡' },
];
function checkPng(png) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 500);
  assert.equal(png.readUInt32BE(20), 500);
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashes = new Map();
console.log('Node', process.version, '临时输出', output);
for (const { speaker, name, caption } of cases) {
  const png = renderSticker({ speaker, caption });
  checkPng(png);
  hashes.set(speaker, digest(png));
  writeFileSync(join(output, name + '.png'), png);
  console.log(speaker, caption, png.length, 'bytes', digest(png));
}

// 三张底图各预热一次。计时只覆盖同步渲染，校验和文件写入不计时。
const phrases = [...cases.map(c => c.caption), '这也在计划之中？', '嗯', '我先缓缓'];
const times = [], sizes = [];
for (let repeat = 0; repeat < 5; repeat++) {
  for (const caption of phrases) {
    for (const { speaker } of cases) {
      const t0 = performance.now();
      const png = renderSticker({ speaker, caption });
      times.push(performance.now() - t0);
      sizes.push(png.length);
      checkPng(png);
    }
  }
}
times.sort((a, b) => a - b);
const percentile = p => times[Math.ceil(p * times.length) - 1].toFixed(2);
console.log(times.length, '次生成，P50 / P95 (ms)', percentile(.5), percentile(.95),
  '字节范围', Math.min(...sizes), Math.max(...sizes));

// 仅在自测期间短暂监听本机随机端口。没有云端密钥和真实会话。
const path = '/api/stickers/render';
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== path || req.headers.origin ||
      req.headers['content-type'] !== 'application/json') return res.writeHead(400).end();
  let body = '';
  req.setEncoding('utf8');
  try {
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 512) return res.writeHead(413).end();
    }
    const png = renderSticker(JSON.parse(body));
    if (!png) return res.writeHead(400).end();
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(png);
  } catch {
    res.writeHead(400).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const url = 'http://127.0.0.1:' + server.address().port + path;
  const post = body => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let directions = 0;
  for (const { speaker, caption } of cases) {
    const response = await post({ speaker, caption });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    const png = Buffer.from(await response.arrayBuffer());
    assert.equal(digest(png), hashes.get(speaker));
    for (const target of cases) {
      if (target.speaker === speaker) continue;
      // 只对图片字段做 JSON 往返，无请求发往模型服务。
      const data = png.toString('base64');
      const part = { name: speaker + '.png', type: 'image/png', data };
      const payload = JSON.parse(JSON.stringify(part)).data;
      assert.equal(digest(Buffer.from(payload, 'base64')), hashes.get(speaker));
      directions++;
    }
  }
  assert.equal(directions, 6);
  const invalid = [
    { speaker: 'unknown', caption: '你好' }, { speaker: 'chatgpt', caption: '' },
    { speaker: 'gemini', caption: '123456789' }, { speaker: 'deepseek', caption: '测试', url: 'mock' },
  ];
  for (const request of invalid) assert.equal((await post(request)).status, 400);
  console.log('本机 HTTP 测试通过，3 个合法请求、4 个非法请求、6 个方向的图片编码校验。');
} finally {
  server.close();
  server.closeAllConnections();
}
