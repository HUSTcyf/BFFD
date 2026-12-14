// 一次性渲染进程。只允许三张随项目分发的底图，无外部插件、路径和网络资源。
import {mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const bases = {deepseek:'whale', chatgpt:'dragon', gemini:'cat'};
export function validSticker(input) {
  return !!input && Object.keys(input).sort().join(',') === 'caption,speaker' &&
    typeof input.speaker === 'string' && Object.hasOwn(bases,input.speaker) &&
    typeof input.caption === 'string' && /^[\u3400-\u4dbf\u4e00-\u9fffA-Za-z0-9，。！？…!?]{1,8}$/u.test(input.caption);
}

export async function renderer() {
  const {getMeme} = await import('@memecrafters/meme-generator');
  const meme = getMeme('universal');
  const images = new Map();
  return request => {
    if (!validSticker(request)) return null;
    const {speaker,caption} = request;
    if (!images.has(speaker)) images.set(speaker,
      readFileSync(new URL('./stickers/' + bases[speaker] + '-base.png',import.meta.url)));
    const result = meme.generate([{name:'base',data:images.get(speaker)}],[caption],{
      position:{type:'String',field0:'bottom'},
      size:{type:'Integer',field0:[...caption].length > 6 ? 52 : 66},
      bold:{type:'Boolean',field0:true},
      color:{type:'String',field0:'#163549'},
      stroke_color:{type:'String',field0:'#FFFFFF'},
      stroke_width:{type:'Integer',field0:8},
    });
    return result.type === 'Ok' ? result.field0 : null;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input;
  try { input = JSON.parse(readFileSync(0,'utf8')); } catch {}
  if (!validSticker(input)) {
    process.exitCode = 2;
  } else {
    // 不读取用户已有的 meme 配置（可加载第三方动态库）。目录内仅有固定字体配置。
    const home = process.env.MEME_HOME = mkdtempSync(join(tmpdir(),'bffd-render-'));
    const config = join(home,'config.toml');
    try {
      writeFileSync(config,'[font]\nuse_local_fonts = false\n' +
        'default_font_families = ["Noto Sans SC","Microsoft YaHei","PingFang SC","Noto Sans CJK SC"]\n' +
        '[resource]\ndownload_fonts = false\n');
      const render = await renderer();
      const png = render(input);
      if (!png) throw Error();
      process.stdout.write(png);
    } catch {
      process.exitCode = 1;
    } finally {
      try { unlinkSync(config); rmdirSync(home); } catch {}
    }
  }
}
