const fs=require('fs');const {Chess}=require('../lib/chess.js');const F=require('../lib/core.js');
const book=F.loadBook(JSON.parse(fs.readFileSync(__dirname+'/../lib/book.json')));
const games=JSON.parse(fs.readFileSync(__dirname+'/games.json'));
const want=process.argv[2]||'great';let n=0,tot=0;
for(const g of games){const s=g.pgn?F.parsePgn(g.pgn).sans:g.moves.split(/\s+/);const an=JSON.parse(fs.readFileSync(`${__dirname}/cache/${g.uuid}-d16.json`));
 const {plies}=F.buildPlies(Chess,s);const mv=F.classifyGame(Chess,{plies},an,{},book);tot+=mv.length;
 for(const m of mv) if(m.cls===want){n++; const l=an[m.ply].lines; console.log(g.uuid.slice(0,8),m.ply,m.color,m.san.padEnd(7),'best',F.fmtCp(m.bestCp),'2nd',l[1]?F.fmtCp(l[1].cp):'-','after',F.fmtCp(m.afterCp),m.great,'|',m.reason);}}
console.log(n,'of',tot,'plies');
