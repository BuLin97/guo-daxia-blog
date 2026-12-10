// Build the reader-facing site in dist/ using its final public URL.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const root=path.dirname(fileURLToPath(import.meta.url));
const arg=process.argv.indexOf('--site');
if (arg<0 || !process.argv[arg+1]) throw new Error('请用 --site 指定站点完整网址（包含项目子路径）');
const base=new URL(process.argv[arg+1]);
if (!['http:','https:'].includes(base.protocol) || base.search || base.hash) throw new Error('网址需使用 HTTP 或 HTTPS，且不包含查询或片段');
const destination=path.join(root,'dist');
const marker='.data-beyond-export';
if (fs.existsSync(destination) && !fs.existsSync(path.join(destination,marker))) throw new Error('dist 已存在且不属于本站构建，请先移走该目录');
const stage=fs.mkdtempSync(path.join(root,'.build-'));
try {
  const files=['index.html','content.js','authored-posts.js','app.js','designs.js','motion.js','theme.js','styles.css','designs.css','appearance.css','.nojekyll','assets','build.mjs'];
  if (fs.existsSync(path.join(root,'media'))) files.push('media');
  for (const file of files) fs.cpSync(path.join(root,file),path.join(stage,file),{recursive:true});
  execFileSync(process.execPath,[path.join(stage,'build.mjs'),'--site',base.href],{stdio:'inherit'});
  fs.unlinkSync(path.join(stage,'build.mjs'));
  fs.writeFileSync(path.join(stage,marker),'Data & Beyond static site\n');
  const backup=stage+'-previous';
  const existed=fs.existsSync(destination);
  if (existed) fs.renameSync(destination,backup);
  try {fs.renameSync(stage,destination);}
  catch(error) {if(existed)fs.renameSync(backup,destination);throw error;}
  if (existed) fs.rmSync(backup,{recursive:true});
  console.log('阅读站点已生成至 '+destination);
} finally {fs.rmSync(stage,{recursive:true,force:true});}
