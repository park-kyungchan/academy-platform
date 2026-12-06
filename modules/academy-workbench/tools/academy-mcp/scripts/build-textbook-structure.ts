/** Builds data/textbook-structure.json (academy.textbook-structure/2): the unified printed hierarchy of every catalog sample book
 * (major 대단원, middle 중단원 or study group, minor 소단원), its section components (구성과 특징), per-source unit codes,
 * and text-layer TOC fields (aliases, pdfTitle, noTextToc, toc, tocUnits, outline).
 * Deterministic: records sorted by filename, no clock, no host path.
 * Usage:
 *   bun scripts/build-textbook-structure.ts --raw <dir> [--toc-raw <dir>] [--existing <file>] [--out <file>]
 *   bun scripts/build-textbook-structure.ts --toc-only (--toc-raw <dir> | --raw <dir>) [--existing <file>] [--out <file>] */
import {readdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve} from 'node:path';

type Minor={no:string|null;printedLabel?:string;title:string;page:number|null};
type Middle={no:string|null;printedLabel?:string|null;title:string|null;page?:number|null;pageRange?:string;minors?:Minor[]};
type Chapter={no:string;printedLabel?:string;title:string;middles?:Middle[];minors?:Minor[];assessments?:{title:string;page:number|null}[]};
type Source={sample:string;book:string;filename:string;sourceSha256:string;pdfPages:number;cover:Record<string,unknown>;
  identity:{brand:string;schoolLevel:'elementary'|'middle'|'high';grade:number|null;term:number|null;volume:number|null;subject:string|null};
  hierarchy:Record<string,unknown>;chapters:Chapter[];bookEnd?:{title:string;page:number|null}[];
  sectionComponents:{label:string;canonical:string;group:string|null;pdfPage:number|null;summaryEn:string}[];
  sampleUnitSections?:{minor:string;sequence:string[];pdfPages:string}[];evidence:Record<string,unknown>;uncertain:string[]};
type Basis='proposed_by_analogy'|'teacher_confirmed'|'server_observed'|'printed'|'teacher_directed_toc_mapping'|'unverified'|'pending_teacher_decision';
type Code={code:string|null;basis:Basis};

type RawToc={schoolLevel:'elementary'|'middle'|'high';filename:string;sourceSha256:string;pdfTitle:string|null;
  outline:{page:number|null;text:string}[];tocPages:{pdfPage:number;text:string}[]};
export type TocUnit={chapter:string;chapterTitle:string|null;code:string|null;title:string;pages:string};
export type TocRecord={book:string;aliases:string[];pdfTitle:string|null;schoolLevel:RawToc['schoolLevel'];filename:string;
  sourceSha256:string;noTextToc:boolean;toc:string|null;units:TocUnit[]|null;outline:string[]};
export type TocFields={book:string;aliases:string[];pdfTitle:string|null;schoolLevel:RawToc['schoolLevel'];filename:string;
  sourceSha256:string;noTextToc:boolean;toc:string|null;tocUnits:TocUnit[]|null;outline:string[]};

// The file name's series word is not the brand (`develop` is 가우스); `aliases` keeps the other names.
const elementary:Record<string,{brand:string;aliases:string[]}>={basic:{brand:'가우스',aliases:['발전']},develop:{brand:'가우스',aliases:['발전']},
  ability:{brand:'다빈치',aliases:[]},highest:{brand:'오일러',aliases:['최상위']},sigma:{brand:'개념연산',aliases:['시그마']}};
const brands:Record<string,string>={gauss:'가우스',davinci:'다빈치',euler:'오일러',pascal:'파스칼',sigma:'시그마'};
// High school books keep the catalog's subject name; `stats` is the 2022 revision beside the older `statistics`.
const subjects:Record<string,{name:string;aliases:string[]}>={'10_high':{name:'수학(상)',aliases:[]},'10_low':{name:'수학(하)',aliases:[]},
  '10_one':{name:'공통수학1',aliases:[]},'10_two':{name:'공통수학2',aliases:[]},'11_one':{name:'수학Ⅰ',aliases:['수학1']},'11_two':{name:'수학Ⅱ',aliases:['수학2']},
  '11_statistics':{name:'확률과 통계',aliases:[]},'11_stats':{name:'확률과 통계(22개정)',aliases:['확률과 통계','확률과통계']},
  '11_calculus':{name:'미적분',aliases:[]},'11_calculus1':{name:'미적분1',aliases:['미적분Ⅰ']},'11_calculus2':{name:'미적분2',aliases:['미적분Ⅱ']},
  '11_algebra':{name:'대수',aliases:[]},'11_geometry':{name:'기하',aliases:[]}};
const markers=/^(책갈피|EXAM_AREA|OBJ_AREA)$|^정답|_시작$|_끝$|-(end|start)$/;

function naming(raw:RawToc,title:string|null,seriesHasVolumes:Set<string>):{book:string;aliases:string[];series:string}{
  const low=/^g([2-9])_([a-z]+)_sample_([12])_([1-4])\.pdf$/.exec(raw.filename);
  if(low){
    const [,grade,series,term,file]=low,middle=raw.schoolLevel==='middle';
    const name=middle?{brand:brands[series!],aliases:[] as string[]}:elementary[series!];
    if(!name)throw Error('toc_series_unknown:'+raw.filename);
    const gradeTerm=(middle?'중'+(Number(grade)-6):grade)+'-'+term;
    if(title&&!title.replace(/\s/g,'').includes(gradeTerm))throw Error('toc_title_grade_mismatch:'+raw.filename);
    // The volume is written when the title states it; without a usable title, when the series' titled books do.
    const volume=title?/(\d)권/.exec(title)?.[1]:seriesHasVolumes.has(raw.schoolLevel+series)?file:undefined;
    return {book:name.brand+' '+gradeTerm+(volume?'-'+volume:''),aliases:name.aliases,series:raw.schoolLevel+series};
  }
  const high=/^g(1[01])_([a-z0-9]+)_([a-z]+)_sample_(\d)\.pdf$/.exec(raw.filename);
  const subject=high&&subjects[high[1]+'_'+high[2]],brand=high&&brands[high[3]!];
  if(!high||!subject||!brand)throw Error('toc_series_unknown:'+raw.filename);
  return {book:brand+' '+subject.name+(high[3]==='sigma'?'':' '+high[4]+'권'),aliases:subject.aliases,series:'high'+high[3]};
}

// A TOC page: the plan table (`쪽수` and `학습 계획`), or, within the first 12 pages, a page of at least
// three `title  page` lines (dotted leaders allowed) with no exercise wording. A plan grid (`1회차  15`: a count
// per session, not a page) is never a TOC page.
const pageLine=/\S(?:\s{2,}|\s*-{3,}\s*)\d{1,3}(?:\s*~\s*\d{1,3})?$/;
export const tocPage=(page:{pdfPage:number;text:string})=>!/\d\s*회차/.test(page.text)&&(/쪽수/.test(page.text)&&/학습\s*계획/.test(page.text)
  ||page.pdfPage<=12&&page.text.split('\n').filter(l=>pageLine.test(l.trimEnd())).length>=3
    &&!/써넣|구하시오|구하여라|고르시오|구하면|①|하시오|하여라|빈칸|\?/.test(page.text));
function cleanToc(pages:string[]):string{
  return pages.map(text=>text.split('\n').map(line=>line.replace(/(\s+월\s+일)+\s*$/,'').replace(/\s+$/,'')).join('\n')).join('\n\n')
    .replace(/\n{3,}/g,'\n\n').trim();
}

const romanValues:Record<string,number>={'Ⅰ':1,'Ⅱ':2,'Ⅲ':3,'Ⅳ':4,'Ⅴ':5,'Ⅵ':6,'Ⅶ':7,'Ⅷ':8,'Ⅸ':9,'Ⅹ':10};
const page='\\d{1,3}(?:\\s*~\\s*\\d{1,3})?',assessmentWords=/대단원|총괄|Master|만점도전/;
const clean=(s:string)=>s.replace(/\s+/g,' ').trim(),pages=(s:string)=>s.replace(/\s/g,''),firstPage=(u:TocUnit)=>Number(u.pages.split('~')[0]);
const headerLine=/쪽수|학습\s*계획|확인란|지키도록|Contents/;
type TocMinor={line:number;n:number;title:string;pages:string|null;group:number};
type Label={line:number;col:number;text:string};

export function parseUnits(toc:string):TocUnit[]|null{
  const lines=toc.split('\n').map(line=>line.replace(/\s*-{3,}\s*/g,'   ').replace(/\s+$/,''));
  const units=lines.some(l=>/(?:^|\s)[1-9]\d?-\d{1,2}\.?\s+\S/.test(l))?codedUnits(lines):planUnits(lines);
  if(!units?.length)return null;
  const codes=units.flatMap(u=>u.code?[u.code]:[]);
  return new Set(codes).size===codes.length?units:null;
}

function codedUnits(lines:string[]):TocUnit[]|null{
  const units:TocUnit[]=[],item=new RegExp('(?:^|\\s)([1-9]\\d?)-(\\d{1,2})\\.?\\s+(\\S.*?)\\s{2,}('+page+')(?=\\s|$)','g');
  for(const line of lines){
    if(headerLine.test(line))continue;
    const found=[...line.matchAll(item)];
    if([...line.matchAll(/(?:^|\s)[1-9]\d?-\d{1,2}\.?\s+\S/g)].length!==found.length)return null;
    for(const m of found)units.push({chapter:m[1]!,chapterTitle:null,code:m[1]+'-'+Number(m[2]),title:clean(m[3]!),pages:pages(m[4]!)});
    let rest=line;for(const m of found)rest=rest.replace(m[0],' '.repeat(m[0].length));
    const a=new RegExp('^\\s*(\\S.*?)\\s{2,}('+page+')$').exec(rest);
    if(a&&assessmentWords.test(a[1]!))units.push({chapter:'',chapterTitle:null,code:null,title:clean(a[1]!),pages:pages(a[2]!)});
  }
  const coded=units.filter(u=>u.code).sort((x,y)=>Number(x.chapter)-Number(y.chapter)||Number(x.code!.split('-')[1])-Number(y.code!.split('-')[1]));
  const ok=coded.length>0&&coded.every((u,i)=>{const n=Number(u.code!.split('-')[1]),before=coded[i-1];
    return (before?.chapter===u.chapter?n===Number(before.code!.split('-')[1])+1:n===1)&&(!before||firstPage(u)>=firstPage(before));});
  if(!ok)return null;
  const ordered:TocUnit[]=[...coded];
  for(const a of units.filter(u=>!u.code)){
    const at=ordered.findLastIndex(u=>firstPage(u)<=firstPage(a));if(at<0)return null;
    ordered.splice(at+1,0,{...a,chapter:ordered[at]!.chapter});
  }
  return ordered;
}

function planUnits(lines:string[]):TocUnit[]|null{
  const columns=new Map<number,number>();
  for(const line of lines){const m=[...line.matchAll(new RegExp('(?:^|\\s)(?=\\d{1,2}\\.\\s+\\S.*\\s{2,}'+page+'$)','g'))].at(-1);
    if(m){const col=m.index!+(m[0].length);columns.set(col,(columns.get(col)??0)+1);}}
  const minorCol=[...columns].sort((a,b)=>b[1]-a[1]||a[0]-b[0])[0]?.[0];
  if(minorCol===undefined)return null;
  const minors:TocMinor[]=[],labels:Label[]=[],romans:Label[]=[],lone:{line:number;pages:string;used:boolean}[]=[],assessments:{line:number;title:string;pages:string}[]=[];
  let previous=0,group=-1;
  for(const [index,line] of lines.entries()){
    if(!line.trim()||headerLine.test(line))continue;
    const section=new RegExp('^\\s*§\\s*(.+?)(?:\\s{2,}('+page+'))?$').exec(line);
    if(section){if(assessmentWords.test(section[1]!)){if(!section[2])return null;assessments.push({line:index,title:clean(section[1]!),pages:pages(section[2])});}continue;}
    const alone=new RegExp('^\\s+('+page+')$').exec(line);
    if(alone){lone.push({line:index,pages:pages(alone[1]!),used:false});continue;}
    let minor:TocMinor|null=null,left=line;
    for(const start of [...line.matchAll(/(?:^|\s)(\d{1,2})\.\s/g)].reverse()){
      const n=Number(start[1]),at=start.index!+(/^\s/.test(start[0])?1:0);if(n!==previous+1&&n!==1)continue;
      const m=new RegExp('^\\d{1,2}\\.\\s+(.+?)\\s{2,}('+page+')$').exec(line.slice(at))??(Math.abs(at-minorCol)<=2?/^\d{1,2}\.\s+(.+)$/.exec(line.slice(at)):null);
      if(!m)continue;
      if(n===1&&previous!==0||group<0)group++;
      minor={line:index,n,title:clean(m[1]!),pages:m[2]?pages(m[2]):null,group};left=line.slice(0,at);previous=n;break;
    }
    if(minor)minors.push(minor);
    else{
      const a=new RegExp('^\\s*(\\S.*?)\\s{2,}('+page+')$').exec(line);
      if(a&&assessmentWords.test(a[1]!)){assessments.push({line:index,title:clean(a[1]!),pages:pages(a[2]!)});continue;}
      if(a)return null;
    }
    const text=left.trim();if(!text)continue;
    (/^[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+\.\s*\S/.test(text)?romans:labels).push({line:index,col:left.length-left.trimStart().length,text});
  }
  for(const m of minors.filter(m=>m.pages===null)){
    const near=lone.filter(p=>Math.abs(p.line-m.line)===1).sort((a,b)=>a.line-b.line)[0];if(!near)return null;
    m.pages=near.pages;near.used=true;
  }
  if(!minors.length||lone.some(p=>!p.used))return null;
  const groups=[...new Set(minors.map(m=>m.group))].map(g=>{const own=minors.filter(m=>m.group===g);
    return {own,first:own[0]!.line,last:own.at(-1)!.line,labels:[] as Label[],romans:[] as Label[]};});
  const distance=(line:number,g:{first:number;last:number})=>line<g.first?g.first-line:line>g.last?line-g.last:0;
  const nearest=(line:number)=>groups.reduce((best,g,i)=>distance(line,g)<distance(line,groups[best]!)?i:best,0);
  for(const label of labels)groups[nearest(label.line)]!.labels.push(label);
  for(const roman of romans){
    const i=roman.col>=minorCol-2?groups.findIndex(g=>g.first>roman.line):nearest(roman.line);if(i<0)return null;
    groups[i]!.romans.push(roman);
  }
  const romanOf=(label:Label)=>{const m=/^([ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+)\.\s*(.+)$/.exec(label.text)!;return {chapter:String(romanValues[m[1]!]),chapterTitle:clean(m[2]!)};};
  const units:TocUnit[]=[];let inherited:Label|null=null;
  const chapterOf=groups.map(g=>{
    if(g.romans.length>1)return null;
    inherited=g.romans[0]??inherited;return inherited;
  });
  for(const [i,g] of groups.entries()){
    let chapters:{chapter:string;chapterTitle:string;code:(n:number)=>string}[]|null=null;
    if(g.romans.length>1){
      chapters=g.own.map(m=>{const r=g.romans.reduce((a,b)=>Math.abs(b.line-m.line)<Math.abs(a.line-m.line)?b:a);return {...romanOf(r),code:(n:number)=>String(n)};});
    }else{
      const roman=chapterOf[i],shared=roman&&chapterOf.filter(r=>r===roman).length>1;
      let c:{chapter:string;chapterTitle:string}|null=null;
      if(roman&&!shared)c=romanOf(roman);
      else{const text=clean(g.labels.map(l=>l.text).join(' ')),m=/^(\d{1,2})\.\s*(.+)$/.exec(text);
        if(m&&g.labels.filter(l=>/^\d{1,2}\.\s/.test(l.text)).length===1)c={chapter:String(Number(m[1])),chapterTitle:m[2]!};}
      if(!c)return null;
      chapters=g.own.map(()=>({...c!,code:(n:number)=>c!.chapter+'-'+n}));
    }
    const end=groups[i+1]?.first??Infinity,entries:{line:number;unit:TocUnit}[]=g.own.map((m,k)=>{const c=chapters![k]!;
      return {line:m.line,unit:{chapter:c.chapter,chapterTitle:c.chapterTitle,code:c.code(m.n),title:m.title,pages:m.pages!}};});
    for(const a of assessments.filter(a=>a.line>g.first&&a.line<end)){const above=entries.filter(e=>e.unit.code&&e.line<a.line).at(-1)!.unit;
      entries.push({line:a.line,unit:{chapter:above.chapter,chapterTitle:above.chapterTitle,code:null,title:a.title,pages:a.pages}});}
    units.push(...entries.sort((x,y)=>x.line-y.line).map(e=>e.unit));
  }
  if(assessments.some(a=>a.line<groups[0]!.first)||units.some((u,i)=>i>0&&firstPage(u)<firstPage(units[i-1]!)))return null;
  return units;
}

function outlineUnits(raw:RawToc):string[]{
  const items=raw.outline.slice(1).map(o=>o.text.trim().replace(/-대단원$/,''))
    .filter(t=>t&&!markers.test(t)&&/^(?:\d{1,2}-\d{1,2}\.?\s+\S|\d{1,2}\.\s*\S|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+\.\s*\S)/.test(t));
  return [...new Set(items)];
}

function extractTocMap(tocRawDir:string):Map<string,TocFields>{
  const raws=readdirSync(tocRawDir).filter(f=>f.endsWith('.pdf.json')).sort().map(f=>JSON.parse(readFileSync(resolve(tocRawDir,f),'utf8')) as RawToc);
  const titleOf=(raw:RawToc)=>{const t=raw.outline[0]?.text.trim()??raw.pdfTitle;return t&&/[가-힣]/.test(t)?t:null;};
  const seriesHasVolumes=new Set(raws.flatMap(raw=>{const m=/^g\d_([a-z]+)_/.exec(raw.filename),t=titleOf(raw);return m&&t&&/\d권/.test(t)?[raw.schoolLevel+m[1]]:[];}));
  const byFile=new Map<string,TocFields>();
  for(const raw of raws){
    const title=titleOf(raw),{book,aliases}=naming(raw,title,seriesHasVolumes);
    const tocPages=raw.tocPages.filter(tocPage).sort((a,b)=>a.pdfPage-b.pdfPage).map(p=>p.text);
    const toc=tocPages.length?cleanToc(tocPages):null,outline=toc?[]:outlineUnits(raw);
    byFile.set(raw.filename,{
      book,aliases,pdfTitle:raw.outline[0]?.text.trim()??raw.pdfTitle,schoolLevel:raw.schoolLevel,
      filename:raw.filename,sourceSha256:raw.sourceSha256,noTextToc:!toc,toc,tocUnits:toc?parseUnits(toc):null,outline,
    });
  }
  return byFile;
}

const defaultTocFields=():Pick<TocFields,'aliases'|'pdfTitle'|'noTextToc'|'toc'|'tocUnits'|'outline'>=>({
  aliases:[],pdfTitle:null,noTextToc:true,toc:null,tocUnits:null,outline:[],
});

const digits=(s:string|null|undefined)=>{if(s==null)return null;const m=/(\d+)(?!.*\d)/.exec(String(s).replace(/-.*$/,''));return m?String(Number(m[1])):null;};
const roman:Record<string,string>={'Ⅰ':'1','Ⅱ':'2','Ⅲ':'3','Ⅳ':'4','Ⅴ':'5','Ⅵ':'6','Ⅶ':'7','Ⅷ':'8','Ⅸ':'9','Ⅹ':'10'};
const majorNo=(c:Chapter)=>roman[String(c.no).trim()]??digits(c.no)??String(c.no);
const seriesOf=(sample:string)=>sample.replace(/_sample.*$/,'').replace(/^g\d+_/,'');

function rule(level:Source['identity']['schoolLevel'],series:string):{unitLevel:'minor'|'middle'|'major';lms:(p:P)=>Code;dailyTest:(p:P)=>Code;dailyRecord:(p:P)=>Code}{
  const u=(code:string|null):Code=>({code,basis:'unverified'});
  const mm=(p:P)=>p.minor?.code??null;
  if(level==='elementary'&&(series==='develop'||series==='basic'))
    return {unitLevel:'minor',lms:p=>({code:mm(p),basis:'server_observed'}),
      dailyTest:p=>({code:p.term&&mm(p)?p.term+'-'+mm(p):null,basis:'teacher_confirmed'}),
      dailyRecord:p=>({code:mm(p)??p.major.no,basis:mm(p)?'teacher_confirmed':'unverified'})};
  if(level==='elementary'&&series==='ability')
    return {unitLevel:'middle',lms:p=>({code:p.middle?.code??null,basis:'server_observed'}),dailyTest:p=>u(null),
      dailyRecord:p=>({code:p.middle?.code??null,basis:'teacher_directed_toc_mapping'})};
  if(level==='middle'&&series==='gauss')
    return {unitLevel:'minor',lms:p=>({code:mm(p),basis:'server_observed'}),dailyTest:p=>({code:mm(p),basis:'server_observed'}),
      dailyRecord:p=>({code:p.middle&&p.minor?p.major.no+'-'+p.middle.no+'-'+p.minor.no:mm(p),basis:'teacher_confirmed'})};
  if(level==='high')
    return {unitLevel:'minor',lms:p=>u(null),dailyTest:p=>u(null),dailyRecord:p=>({code:null,basis:'pending_teacher_decision'})};
  return {unitLevel:p0(series),lms:p=>u(null),dailyTest:p=>u(null),dailyRecord:p=>({code:mm(p)??p.major.no,basis:'teacher_directed_toc_mapping'})};
}
const p0=(series:string)=>series==='highest'?'major' as const:'minor' as const;
type Node={no:string;title:string;code:string};
type P={term:string|null;major:Node;middle:Node|null;minor:Node|null};
const namesOf=(names:(string|null)[])=>names.filter((s):s is string=>!!s&&!!s.trim());
const lead=(label:string|null|undefined)=>{const m=/^\s*(\d+)/.exec(label??'');return m?m[1]!:null;};
const school={elementary:'초등학교',middle:'중학교',high:null} as const;
function bookDisplay(s:Source):{text:string|null;basis:Basis}{
  const i=s.identity,w=school[i.schoolLevel];
  const grade=i.grade&&i.schoolLevel==='middle'&&i.grade>3?i.grade-6:i.grade;
  if(!w||!grade||!i.term)return {text:null,basis:'pending_teacher_decision'};
  const text=s.book.split(' ')[0]+' '+w+' '+grade+'학년 '+i.term+'학기'+(i.volume?'(시리즈 '+i.volume+')':'');
  return {text,basis:'teacher_confirmed'};
}
function unitLabel(level:Source['identity']['schoolLevel'],major:Node,g:Middle|null,m:Minor|null):{text:string|null;groupText:string|null;basis:Basis}{
  if(level==='high')return {text:null,groupText:null,basis:'pending_teacher_decision'};
  const parts=['대단원'+major.no+'.'+major.title];
  if(g){const n=lead(g.printedLabel)??(level==='middle'?digits(g.no):null);parts.push(n?'중단원'+n+'.'+(g.title??''):(g.title??''));}
  const groupText=g?parts.join(' > '):null;
  if(m){const n=lead(m.printedLabel)??(m.no!=null&&!String(m.no).includes('-')?String(m.no):null);parts.push(n?'소단원'+n+'.'+m.title:m.title);}
  return {text:parts.join(' > '),groupText,basis:'teacher_confirmed'};
}

if(import.meta.main){
  const arg=(name:string)=>{const i=process.argv.indexOf(name);return i>0?process.argv[i+1]:undefined;};
  const tocOnly=process.argv.includes('--toc-only');
  const existingPath=arg('--existing');
  const out=resolve(arg('--out')??resolve(import.meta.dir,'../data/textbook-structure.json'));
  const existingMap=new Map<string,Record<string,unknown>>();
  if(existingPath){
    const parsed=JSON.parse(readFileSync(resolve(existingPath),'utf8')) as {records:Record<string,unknown>[]};
    for(const r of parsed.records)if(typeof r.filename==='string')existingMap.set(r.filename,r);
  }
  let records:Record<string,unknown>[]=[];
  if(tocOnly){
    const tocRawDir=arg('--toc-raw')??arg('--raw');
    if(!tocRawDir)throw Error('usage: --toc-only (--toc-raw <dir> | --raw <dir>) [--existing <file>] [--out <file>]');
    const tocMap=extractTocMap(tocRawDir);
    if(existingMap.size>0){
      records=[...existingMap.values()].map(prev=>{
        const fn=prev.filename as string,t=tocMap.get(fn);
        const tocFields=t?{aliases:t.aliases,pdfTitle:t.pdfTitle,noTextToc:t.noTextToc,toc:t.toc,tocUnits:t.tocUnits,outline:t.outline}
          :{aliases:prev.aliases??[],pdfTitle:prev.pdfTitle??null,noTextToc:prev.noTextToc??true,toc:prev.toc??null,tocUnits:prev.tocUnits??null,outline:prev.outline??[]};
        return {...prev,...tocFields};
      });
      for(const [fn,t] of tocMap){
        if(!existingMap.has(fn))records.push({...t,chapters:[],units:[]});
      }
    }else{
      records=[...tocMap.values()].map(t=>({...t,chapters:[],units:[]}));
    }
  }else{
    const rawDir=arg('--raw');
    if(!rawDir)throw Error('usage: --raw <dir> [--toc-raw <dir>] [--existing <file>] [--out <file>]');
    const tocRawDir=arg('--toc-raw');
    const tocMap=tocRawDir?extractTocMap(tocRawDir):null;
    records=readdirSync(rawDir).filter(f=>f.endsWith('.json')).sort().map(f=>{
      const s=JSON.parse(readFileSync(resolve(rawDir,f),'utf8')) as Source;
      const series=seriesOf(s.sample),r=rule(s.identity.schoolLevel,series),term=s.identity.term!=null?String(s.identity.term):null;
      const units:unknown[]=[];
      for(const c of s.chapters){
        const major:Node={no:majorNo(c),title:c.title,code:majorNo(c)};
        const groups:(Middle|null)[]=c.middles&&c.middles.length?c.middles:[null];
        groups.forEach((g,gi)=>{
          const midNo=g?(digits(g.no)??String(gi+1)):null;
          const middle:Node|null=g?{no:midNo!,title:g.title??'',code:major.no+'-'+midNo}:null;
          const minors=g?(g.minors??[]):(c.minors??[]);
          const rows:(Minor|null)[]=minors.length?minors:[null];
          for(const m of rows){
            const raw=m?.no!=null?String(m.no):null;
            const minor:Node|null=m?{no:raw??'',title:m.title,code:raw&&raw.includes('-')?raw:raw?major.no+'-'+raw:''}:null;
            const p:P={term,major,middle,minor};
            units.push({major,middle,minor,page:m?.page??g?.page??null,...(g?.pageRange?{middlePageRange:g.pageRange}:{}),
              printed:{major:c.printedLabel??null,middle:g?.printedLabel??null,minor:m?.printedLabel??null},
              codes:{lms:r.lms(p),dailyTest:r.dailyTest(p),dailyRecord:r.dailyRecord(p)},
              recordUnit:r.unitLevel,names:namesOf([major.title,middle?.title??null,minor?.title??null]),
              recordLabel:unitLabel(s.identity.schoolLevel,major,g,m)});
          }
        });
      }
      const fromToc=tocMap?.get(s.filename),fromExisting=existingMap.get(s.filename);
      const tocFields=fromToc?{aliases:fromToc.aliases,pdfTitle:fromToc.pdfTitle,noTextToc:fromToc.noTextToc,toc:fromToc.toc,tocUnits:fromToc.tocUnits,outline:fromToc.outline}
        :fromExisting?{aliases:fromExisting.aliases??[],pdfTitle:fromExisting.pdfTitle??null,noTextToc:fromExisting.noTextToc??true,toc:fromExisting.toc??null,tocUnits:fromExisting.tocUnits??null,outline:fromExisting.outline??[]}
        :defaultTocFields();
      return {book:s.book,bookDisplay:bookDisplay(s),filename:s.filename,sourceSha256:s.sourceSha256,pdfPages:s.pdfPages,series,schoolLevel:s.identity.schoolLevel,
        identity:s.identity,cover:s.cover,hierarchy:s.hierarchy,
        chapters:s.chapters.map(c=>({no:majorNo(c),title:c.title,printedLabel:c.printedLabel??null,assessments:c.assessments??[]})),
        units,bookEnd:s.bookEnd??[],sectionComponents:s.sectionComponents,sampleUnitSections:s.sampleUnitSections??[],
        evidence:s.evidence,uncertain:s.uncertain,...tocFields};
    });
  }
  records.sort((a,b)=>{const fa=String(a.filename),fb=String(b.filename);return fa<fb?-1:fa>fb?1:0;});
  const data={schemaVersion:'academy.textbook-structure/2',
    source:'catalog sample PDFs: TOC and guide pages read as text and images (2026-12-04); codes per source with their basis; unified text-layer TOC',
    records};
  const tmp=out+'.tmp';writeFileSync(tmp,JSON.stringify(data)+'\n');renameSync(tmp,out);
  console.log(JSON.stringify({records:records.length,units:records.reduce((a,r)=>a+(Array.isArray(r.units)?r.units.length:0),0),out}));
}
