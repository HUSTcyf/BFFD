import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

function generate(body) {
  const program = fileURLToPath(new URL('../stickers.mjs', import.meta.url));
  return spawnSync(process.execPath, [program], {input: JSON.stringify(body), timeout: 10000});
}

test('三位发言人共用同一渲染入口，底图与短句都能改变实际 PNG', () => {
  const images = new Set();
  for (const [speaker, caption] of [['deepseek','我先潜了'],['chatgpt','我先潜了'],
                                   ['gemini','我先潜了'],['deepseek','这也在计划之中？']]) {
    const {status,stdout,stderr} = generate({speaker, caption});
    assert.equal(status, 0, stderr.toString());
    assert.equal(stdout.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(stdout.readUInt32BE(16),500);
    assert.equal(stdout.readUInt32BE(20),500);
    assert.ok(stdout.length > 1024 && stdout.length < 1024*1024);
    images.add(stdout.toString('base64'));
  }
  assert.equal(images.size,4);
});

test('渲染器拒绝不明角色、外部资源和畸形台词，不回显私有输入', () => {
  for (const request of [{speaker:'../private',caption:'好'}, {speaker:'gemini',caption:'123456789'},
    {speaker:'deepseek',caption:'不行\n第二行'}, {speaker:'chatgpt',caption:'行',path:'private'}]) {
    const result = generate(request);
    assert.equal(result.status, 2);
    assert.equal(result.stdout.length, 0);
    assert.doesNotMatch(result.stderr.toString(),/private|123456789/);
  }
});
