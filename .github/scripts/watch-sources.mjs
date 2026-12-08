#!/usr/bin/env node
// Surveillance des zones a risque Ebola - moteur v3
// -------------------------------------------------
// A chaque passage :
//  1. lit la page COREB "Fiches et ressources Ebola" pour trouver les liens EN COURS
//     (fiche COREB Ebola + liste SpF des zones), meme si leur nom de fichier change ;
//  2. extrait de CHAQUE document la liste complete des zones (dictionnaire des 26 provinces
//     de RDC + pays voisins), en ignorant les phrases de retrait ("retire", "plus de 42 jours"...)
//     et de non-ajout ("non ajoute", "pas de transmission communautaire"...) ;
//  3. compare les deux listes :
//       - concordantes  -> remplace la liste du JSON (ajouts ET retraits) + Pull Request a valider ;
//       - discordantes ou illisibles -> ne touche a rien, ouvre un ticket avec les deux listes.
// Le JSON n'est jamais modifie sans relecture : la PR doit etre fusionnee a la main.
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const ZONES_PATH = 'zones-multi-pathogenes.json';
const STATE_PATH = 'watch-state.json';
const SUMMARY_PATH = 'watch-summary.md';           // corps de la PR (non commite)
const PAGE = 'https://www.coreb.infectiologie.com/fr/fiches-et-ressources-ebola.html';
const BASE = 'https://www.coreb.infectiologie.com';
const FALLBACK = {
  coreb: 'https://www.coreb.infectiologie.com/UserFiles/File/procedures/20260817-fiche-coreb-fhv-ebola.pdf',
  spf: 'https://www.coreb.infectiologie.com/UserFiles/File/documentation/spf/20261030-liste-des-zones-de-circulation-virale.pdf'
};

// --- Dictionnaires ---------------------------------------------------------
// nom affiche, chef-lieu, variantes d'ecriture (normalisees : sans accents, minuscules, tirets -> espaces)
export const PROVINCES = [
  ['Ituri','Bunia'],['Nord-Kivu','Goma'],['Sud-Kivu','Bukavu'],['Haut-Uélé','Isiro'],['Bas-Uélé','Buta'],
  ['Tshopo','Kisangani',['tsopo']],['Nord-Ubangi','Gbadolite'],['Sud-Ubangi','Gemena'],['Mongala','Lisala'],
  ['Équateur','Mbandaka',['equateur']],['Tshuapa','Boende'],['Maniema','Kindu'],['Tanganyika','Kalemie'],
  ['Haut-Lomami','Kamina'],['Lualaba','Kolwezi'],['Haut-Katanga','Lubumbashi'],['Lomami','Kabinda'],
  ['Sankuru','Lusambo'],['Kasaï','Tshikapa',['kasai']],['Kasaï-Central','Kananga',['kasai central']],
  ['Kasaï-Oriental','Mbuji-Mayi',['kasai oriental']],['Kwango','Kenge'],['Kwilu','Bandundu'],
  ['Maï-Ndombe','Inongo',['mai ndombe']],['Kongo-Central','Matadi',['kongo central']],['Kinshasa','Kinshasa']
];
export const PAYS = [
  ['Ouganda','Kampala'],['Kenya','Nairobi'],['Rwanda','Kigali'],['Burundi','Gitega'],['Soudan du Sud','Djouba'],
  ['Tanzanie','Dodoma'],['République centrafricaine','Bangui',['republique centrafricaine','centrafrique']],
  ['Congo-Brazzaville','Brazzaville',['republique du congo']],['Angola','Luanda'],['Zambie','Lusaka'],
  ['Éthiopie','Addis-Abeba',['ethiopie']],['Gabon','Libreville'],['Guinée','Conakry',['guinee']],
  ['Sierra Leone','Freetown'],['Libéria','Monrovia',['liberia']]
];
const MOIS = {janvier:1,fevrier:2,mars:3,avril:4,mai:5,juin:6,juillet:7,aout:8,septembre:9,octobre:10,novembre:11,decembre:12};

export const norm = (s)=>String(s).normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase()
  .replace(/[’'`]/g,"'").replace(/[\-‐-—_/]+/g,' ').replace(/[ \t]+/g,' ');
const variants = (e)=>[norm(e[0]), ...(e[2]||[])].map(v=>v.trim());
const reWord = (v)=>new RegExp('(^|[^a-z])'+v.replace(/ /g,'\\s+')+'(?![a-z])');

// Phrases a ecarter : retraits / non-ajouts / historique
const EXCLU = /retir|supprim|ne (fait|figure) plus|n.est plus|ne sont plus|plus de 42 ?j|42 jours|non ajout|pas ajout|n.(a|ont) pas ete ajout|ne pas ajout|pas de transmission communautaire|sans transmission communautaire|termine|declaree? (terminee|finie)|fin de l.epidemie|depuis le debut de l.epidemie/;
// Ancres qui introduisent la liste des zones
const ANCRES = /zones? de circulation virale|zones? a risque|pays et regions a risque|liste des (pays|zones)|zones? d.endemie|retour d.une zone/g;

// Decoupe en segments : chaque ligne a puce = un segment ; la prose est coupee aux points.
export function segments(text){
  const out=[]; let buf='';
  const flush=()=>{ if(buf.trim()) out.push(buf.trim()); buf=''; };
  for (const raw of text.split(/\r?\n/)){
    const line=raw.trim();
    if(!line){ flush(); continue; }
    if(/^([-•▪●◦o*]|\d+[.)])\s+/.test(line)){ flush(); out.push(line); continue; }
    const parts=line.split(/(?<=[.;])\s+/);
    for(const p of parts){ buf+=(buf?' ':'')+p; if(/[.;]$/.test(p)) flush(); }
  }
  flush(); return out;
}

function findIn(segs, dict){
  const hits=[];
  for (const e of dict){
    const vs=variants(e);
    if (segs.some(s=>vs.some(v=>reWord(v).test(s)))) hits.push(e);
  }
  return hits;
}

// Extrait la liste complete des zones d'un texte de document.
export function parseZones(rawText){
  const text=norm(rawText);
  // 1. trouver l'ancre suivie (dans les 400 caracteres) d'au moins une province
  let start=-1; ANCRES.lastIndex=0; let m;
  while((m=ANCRES.exec(text))){
    const ahead=text.slice(m.index, m.index+400);
    if (PROVINCES.some(e=>variants(e).some(v=>reWord(v).test(ahead)))){ start=m.index; break; }
  }
  if(start<0) return { ok:false, why:'liste des zones introuvable dans le document', zones:[] };
  // 2. passage = 1500 caracteres apres l'ancre, coupe a la premiere rubrique "figure"/"questions cles"
  let passage=text.slice(start, start+1500);
  const stop=passage.slice(30).search(/\n\s*(figure\s*\d|questions? cles|definition de cas|conduite a tenir|references?)\b/);
  if(stop>=0) passage=passage.slice(0, stop+30);
  // 3. segments, sans les phrases de retrait / non-ajout
  const segs=segments(passage).filter(s=>!EXCLU.test(s));
  const prov=findIn(segs, PROVINCES), pays=findIn(segs, PAYS);
  const zones=[
    ...prov.map(e=>({country:'RDC',type:'province',name:e[0],capital:e[1],risk:'high'})),
    ...pays.map(e=>({country:e[0],type:'country',name:e[0],capital:e[1],risk:'high'}))
  ];
  if(!zones.length) return { ok:false, why:'aucune zone reconnue apres l\'ancre', zones };
  return { ok:true, zones };
}

export function parseDate(rawText){
  const t=norm(rawText).slice(0,3000);
  const r=/(\d{1,2})(?:er)?\s+(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)\s+(20\d\d)/;
  const v=t.match(/version du\s+([^\n]{0,40})/); const src=(v&&v[1].match(r))?v[1]:t;
  const d=src.match(r); if(!d) return '';
  return `${String(d[1]).padStart(2,'0')}/${String(MOIS[d[2]]).padStart(2,'0')}/${d[3]}`;
}

const key=(z)=>z.name;
export function diff(oldZ, newZ){
  const o=new Set(oldZ.map(key)), n=new Set(newZ.map(key));
  return { add:[...n].filter(x=>!o.has(x)), del:[...o].filter(x=>!n.has(x)) };
}
const sameSet=(a,b)=>{ const d=diff(a,b); return !d.add.length && !d.del.length; };

// --- Reseau ----------------------------------------------------------------
async function get(url){
  const res=await fetch(url,{ headers:{'User-Agent':'REB-Watch/3.0'} });
  if(!res.ok) throw new Error('HTTP '+res.status+' sur '+url);
  return Buffer.from(await res.arrayBuffer());
}
async function discover(){
  try{
    const html=(await get(PAGE)).toString('utf8');
    const hrefs=[...html.matchAll(/href=["']([^"']+\.pdf)["']/gi)].map(m=>m[1]).map(h=>h.startsWith('http')?h:BASE+(h.startsWith('/')?'':'/')+h);
    const coreb=hrefs.find(h=>/fiche-coreb-fhv-ebola/i.test(h));
    const spf=hrefs.find(h=>/coreb\.infectiologie/i.test(h)&&/(liste-des-zones|zones-de-circulation|zones-a-risque)/i.test(h))
           || hrefs.find(h=>/(liste-des-zones|zones-de-circulation|zones-a-risque)/i.test(h));
    return { coreb:coreb||FALLBACK.coreb, spf:spf||FALLBACK.spf, page:true };
  }catch(e){ console.log('Page COREB illisible ('+e.message+') - liens de secours.'); return { ...FALLBACK, page:false }; }
}
// Extraction du texte : pdftotext (poppler) en priorite, pdf-parse en secours.
async function pdfText(buf){
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  try{
    const f=join(mkdtempSync(join(tmpdir(),'reb-')),'doc.pdf'); writeFileSync(f,buf);
    const t=execFileSync('pdftotext',['-enc','UTF-8',f,'-'],{encoding:'utf8',maxBuffer:32e6});
    if(t.trim()) return t;
  }catch(e){ console.log('pdftotext indisponible ou en echec ('+e.message.split('\n')[0]+') - essai pdf-parse.'); }
  const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
  return (await pdfParse(buf)).text;
}
async function readPdf(url){
  const buf=await get(url);
  return { text:await pdfText(buf), hash:createHash('sha256').update(buf).digest('hex') };
}
async function createIssue(title, body){
  const repo=process.env.GITHUB_REPOSITORY, token=process.env.GITHUB_TOKEN;
  if(!repo||!token){ console.log('[ticket]', title, '\n', body); return; }
  const H={ Authorization:`Bearer ${token}`, Accept:'application/vnd.github+json', 'Content-Type':'application/json' };
  try{ // pas de doublon : meme titre deja ouvert -> on commente
    const open=await (await fetch(`https://api.github.com/repos/${repo}/issues?state=open&labels=surveillance-reb&per_page=50`,{headers:H})).json();
    const ex=Array.isArray(open)&&open.find(i=>i.title===title);
    if(ex){ // deja signale : on ne commente que si le contenu a change
      const coms=await (await fetch(ex.url+'/comments?per_page=100',{headers:H})).json();
      const last=(Array.isArray(coms)&&coms.length)?coms[coms.length-1].body:ex.body;
      if((last||'').trim()!==body.trim()) await fetch(ex.url+'/comments',{method:'POST',headers:H,body:JSON.stringify({body})});
      else console.log('Deja signale a l\'identique - pas de nouveau message.');
      return; }
  }catch{}
  await fetch(`https://api.github.com/repos/${repo}/issues`,{ method:'POST', headers:H,
    body:JSON.stringify({ title, body, labels:['surveillance-reb'] }) }).catch(()=>{});
}
const fmt=(zs)=>zs.length?zs.map(z=>z.name).join(', '):'—';

// --- Programme principal -----------------------------------------------------
async function main(){
  const now=new Date().toISOString(), today=now.slice(0,10);
  const state=JSON.parse(await readFile(STATE_PATH,'utf8').catch(()=> '{}'));
  const zjson=JSON.parse(await readFile(ZONES_PATH,'utf8'));
  const links=await discover();

  const src={};
  for(const k of ['coreb','spf']){
    try{ const {text,hash}=await readPdf(links[k]); src[k]={ url:links[k], hash, date:parseDate(text), ...parseZones(text) }; }
    catch(e){ src[k]={ url:links[k], ok:false, why:e.message, zones:[] }; }
    console.log(k.toUpperCase(), src[k].date||'', src[k].ok?fmt(src[k].zones):('ECHEC : '+src[k].why));
  }
  state.ebola_v3={ checkedAt:now, coreb:{url:src.coreb.url,hash:src.coreb.hash,date:src.coreb.date}, spf:{url:src.spf.url,hash:src.spf.hash,date:src.spf.date} };
  await writeFile(STATE_PATH, JSON.stringify(state,null,2)+'\n');

  const cur=zjson.zones||[];
  const lignes=[
    `- **Fiche COREB Ebola** ${src.coreb.date?'('+src.coreb.date+')':''} : ${src.coreb.ok?fmt(src.coreb.zones):'⚠ '+src.coreb.why}  \n  ${src.coreb.url}`,
    `- **Liste SpF des zones** ${src.spf.date?'('+src.spf.date+')':''} : ${src.spf.ok?fmt(src.spf.zones):'⚠ '+src.spf.why}  \n  ${src.spf.url}`,
    `- **Liste actuelle de l'appli** : ${fmt(cur)}`
  ].join('\n');

  // Cas 1 : les deux sources lisibles et concordantes
  if(src.coreb.ok && src.spf.ok && sameSet(src.coreb.zones, src.spf.zones)){
    const nz=src.spf.zones, d=diff(cur,nz);
    if(!d.add.length && !d.del.length){ console.log('Sources concordantes, liste deja a jour.'); return; }
    zjson.zones=nz; zjson.updated=today;
    zjson.source=`Liste SpF des zones à risque Ebola${src.spf.date?' ('+src.spf.date+')':''} · fiche COREB Ebola${src.coreb.date?' ('+src.coreb.date+')':''}`;
    zjson.source_url=PAGE;
    zjson.source_version=src.spf.date||src.coreb.date||today;
    await writeFile(ZONES_PATH, JSON.stringify(zjson,null,2)+'\n');
    const resume=[ d.add.length?'➕ Ajout : '+d.add.join(', '):'', d.del.length?'➖ Retrait : '+d.del.join(', '):'' ].filter(Boolean).join('\n');
    const body=`Les deux sources concordent. Proposition de mise à jour des zones à risque Ebola :\n\n${resume}\n\n${lignes}\n\nRelire puis **fusionner** la Pull Request pour publier dans l'appli.`;
    await writeFile(SUMMARY_PATH, body+'\n');
    await createIssue('🔔 Zones Ebola modifiées - PR à valider', body);
    console.log(resume);
    return;
  }
  // Cas 2 : sources discordantes ou illisibles -> rien n'est modifie, ticket
  const titre = (src.coreb.ok && src.spf.ok) ? '⚠ Zones Ebola : fiche COREB et liste SpF discordantes'
                                             : '⚠ Zones Ebola : extraction impossible - vérifier à la main';
  await createIssue(titre, `Aucune modification automatique de l'appli.\n\n${lignes}\n\nSi besoin, corriger \`zones-multi-pathogenes.json\` à la main.\nPage de référence : ${PAGE}`);
  console.log(titre);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e=>{ console.error(e); process.exit(1); });
