/** Generate portable RSS and crawlable article copies. node build.mjs --site https://your-domain */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
const root=path.dirname(fileURLToPath(import.meta.url));
const argument=process.argv.indexOf('--site');
const raw=argument>=0?process.argv[argument+1]:'http://127.0.0.1:4173/';
if(!raw)throw new Error('--site requires a full URL');
const base=new URL(raw.endsWith('/')?raw:raw+'/');
if(!['http:','https:'].includes(base.protocol))throw new Error('Site must use HTTP or HTTPS');
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const absolute=p=>new URL(p,base).href;
const context={window:{}};vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(root,'content.js'),'utf8'),context);
vm.runInContext(fs.readFileSync(path.join(root,'authored-posts.js'),'utf8'),context);
const {POSTS,SITE}=context.window;
POSTS.sort((a,b)=>(b.updated||b.date).localeCompare(a.updated||a.date));
const cdata=s=>'<![CDATA['+s.replaceAll(']]>',']]]]><![CDATA[>')+']]>';
const fullBody=p=>p.sections.map((s,i)=>`<section><h2 id="section-${i}">${escape(s.title)}</h2>${s.code?`<div class="code-block"><div class="code-top">${escape(s.code.lang)}</div><pre><code>${escape(s.code.text)}</code></pre></div>`:''}${s.html||''}</section>`).join('');
for(const p of POSTS){const folder=path.join(root,'articles',p.id);fs.mkdirSync(folder,{recursive:true});const body=fullBody(p).replaceAll('src="media/', 'src="../../media/');const html=`<!doctype html>
<html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(p.title)} · ${escape(SITE.name)}</title><meta name="description" content="${escape(p.desc)}"><meta property="og:title" content="${escape(p.title)}"><meta property="og:description" content="${escape(p.desc)}"><meta property="og:type" content="article"><link rel="canonical" href="${escape(absolute('articles/'+p.id+'/'))}"><link rel="stylesheet" href="../../styles.css"><link rel="icon" href="../../assets/favicon.svg"><link rel="alternate" type="application/rss+xml" title="${escape(SITE.name)}" href="../../feed.xml"><script type="application/ld+json">${JSON.stringify({'@context':'https://schema.org','@type':'BlogPosting',headline:p.title,description:p.desc,datePublished:p.date,author:p.authored?{'@type':'Person',name:SITE.author}:undefined,inLanguage:'zh-CN'}).replaceAll('<','\\u003c')}</script></head><body><main style="max-width:840px;padding:40px 24px 70px"><a class="text-link" href="../../index.html?design=singularity#/article/${p.id}">← 进入交互阅读 / 收藏、目录与学习进度</a><div class="page-heading"><div class="eyebrow">${escape(SITE.name)} / ${p.authored?'原创文章':'示例文章'}</div><h1 style="font-size:29px">${escape(p.title)}</h1><p>${escape(p.desc)}</p><div class="card-meta" style="margin-top:18px">${p.authored?escape(SITE.author)+' · ':''}${p.date} · ${p.tags.map(escape).join(' / ')}</div></div><article class="article-content">${body}</article><div class="page-note">${p.authored?'':'示例文章。'}<a href="../../index.html?design=singularity#/articles">继续探索知识库 →</a></div></main></body></html>`;fs.writeFileSync(path.join(folder,'index.html'),html)}
const feed=`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>${escape(SITE.name+' · '+SITE.subtitle)}</title><link>${escape(base.href)}</link><description>${escape(SITE.description)}</description><language>zh-cn</language><atom:link href="${escape(absolute('feed.xml'))}" rel="self" type="application/rss+xml"/>${POSTS.map(p=>`<item>${p.authored?`<dc:creator>${escape(SITE.author)}</dc:creator>`:''}<title>${escape(p.title)}</title><link>${escape(absolute('articles/'+p.id+'/'))}</link><guid isPermaLink="true">${escape(absolute('articles/'+p.id+'/'))}</guid><pubDate>${new Date(p.date+'T09:00:00+08:00').toUTCString()}</pubDate><description>${escape(p.desc)}</description>${p.tags.map(t=>`<category>${escape(t)}</category>`).join('')}<content:encoded>${cdata(fullBody(p).replaceAll('src="media/', 'src="'+escape(absolute('media/'))))}</content:encoded></item>`).join('')}</channel></rss>`;
fs.writeFileSync(path.join(root,'feed.xml'),feed);
fs.writeFileSync(path.join(root,'sitemap.xml'),`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${escape(base.href)}</loc></url>${POSTS.map(p=>`<url><loc>${escape(absolute('articles/'+p.id+'/'))}</loc><lastmod>${p.date}</lastmod></url>`).join('')}</urlset>`);
fs.writeFileSync(path.join(root,'robots.txt'),`User-agent: *\nAllow: /\nSitemap: ${absolute('sitemap.xml')}\n`);
console.log(`Generated ${POSTS.length} readable articles, RSS and sitemap for ${base.href}`);
