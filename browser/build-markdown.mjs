// npm run build:markdown. The web app serves these files locally without npm or a CDN.
import {copyFile, mkdir, readFile, readdir, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {build} from 'esbuild';

const require = createRequire(import.meta.url);
const vendor = new URL('../web/vendor/', import.meta.url);
const dest = name => new URL(name, vendor);
const banner = name => `/*! ${name} ${require(name+'/package.json').version} | MIT | see LICENSE.${name} */`;

await mkdir(vendor, {recursive:true});
const dist = await readFile(require.resolve('markdown-it/browser'), 'utf8');
await writeFile(dest('markdown-it.min.js'),
  banner('markdown-it')+'\n'+dist.replace(/^\/\/# sourceMappingURL=.*$/m,'').trimEnd()+'\n');
await build({
  entryPoints:['markdown-it-cjk-friendly'], bundle:true, minify:true, platform:'browser',
  format:'iife', globalName:'markdownitCjkFriendly', target:'es2020',
  banner:{js:banner('markdown-it-cjk-friendly')},
  outfile:'../web/vendor/markdown-it-cjk-friendly.min.js'
});
await build({
  stdin:{contents:"export {katex} from '@mdit/plugin-katex';export {renderToString} from 'katex';",
    resolveDir:process.cwd()},
  bundle:true, minify:true, platform:'browser', format:'iife', globalName:'bffdMath', target:'es2020',
  banner:{js:'/*! KaTeX and @mdit/plugin-katex | MIT | see THIRD-PARTY-NOTICES.md */'},
  outfile:'../web/vendor/markdown-math.min.js'
});
// Only the WOFF2 fonts are needed by the browsers supported by BFFD.
const katex='node_modules/katex/dist';
const css=await readFile(katex+'/katex.min.css','utf8');
await writeFile(dest('katex.min.css'),css.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("[^"]+"\)/g,''));
await mkdir(dest('fonts'),{recursive:true});
for (const font of await readdir(katex+'/fonts')) {
  if (font.endsWith('.woff2')) await copyFile(katex+'/fonts/'+font,dest('fonts/'+font));
}
for (const name of ['markdown-it','markdown-it-cjk-friendly','get-east-asian-width',
    'katex','@mdit/plugin-katex','@mdit/plugin-tex','@mdit/helper']) {
  const license = name==='get-east-asian-width' ? 'license' : 'LICENSE';
  await copyFile(`node_modules/${name}/${license}`, dest('LICENSE.'+name.replace('@','').replace('/','-')));
}
