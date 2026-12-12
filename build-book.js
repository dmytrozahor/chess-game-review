// Builds a compact opening book from lichess-org/chess-openings (CC0).
const fs=require('fs');const {Chess}=require('./lib/chess.js');
const fnv=s=>{let h=0x811c9dc5;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}return h.toString(36);};
const key=fen=>fen.split(' ').slice(0,3).join(' ');
const pos=new Set();const names={};let lines=0;
for(const f of 'abcde'){for(const row of fs.readFileSync(`data/${f}.tsv`,'utf8').trim().split('\n').slice(1)){
  const [eco,name,pgn]=row.split('\t');const c=new Chess();
  const mv=pgn.replace(/\d+\.(\.\.)?/g,' ').trim().split(/\s+/);
  for(const m of mv){if(!c.move(m)){console.error('bad',pgn);break;}pos.add(fnv(key(c.fen())));}
  names[fnv(key(c.fen()))]=eco+' '+name;lines++;}}
const nameList=[...new Set(Object.values(names))];
const nameIdx={};for(const [h,n] of Object.entries(names)) nameIdx[h]=nameList.indexOf(n);
const out={p:[...pos].join(','),n:nameList,m:Object.entries(nameIdx).map(([h,i])=>h+':'+i.toString(36)).join(',')};
fs.writeFileSync('lib/book.json',JSON.stringify(out));
console.log(lines,'lines',pos.size,'positions',nameList.length,'names',fs.statSync('lib/book.json').size,'bytes');
