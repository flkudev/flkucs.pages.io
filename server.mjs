import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { createReadStream } from 'node:fs';
import { randomBytes } from 'node:crypto';

const rooms = new Map();
const index = new URL('./index.html', import.meta.url);
const port = Number(process.env.PORT || 8080);
const identifier = /^[a-z0-9_]{1,24}$/;
const fail = message => { throw new Error(message); };

function remove(room, token) {
  const player=room.members.get(token);
  if(room.winner && player)room.finalPlayers.set(player.id,player);
  room.members.delete(token);
  if (!room.members.size) rooms.delete(room.code);
}
setInterval(() => {
  for (const room of rooms.values())
    for (const [token, p] of room.members)
      if (Date.now() - p.seen > 45000) remove(room, token);
}, 5000).unref();

function join(data) {
  const code = String(data.code || '').toUpperCase();
  if (!/^[A-Z0-9-]{1,16}$/.test(code) || !identifier.test(data.map)) fail('Niepoprawny kod lub mapa.');
  let room = rooms.get(code);
  if (!room) {
    if (rooms.size >= 128) fail('Serwer jest pełny.');
    room = {code, map:data.map, members:new Map(), next:1, end:0, winner:null, finalPlayers:new Map()};
    rooms.set(code, room);
  }
  if (room.winner || room.members.size >= 12) fail('Pokój zakończony lub pełny.');
  const id = room.next++, token = randomBytes(24).toString('hex');
  room.members.set(token, {id, team:data.team === 'T' ? 'T' : 'CT', pose:null, hp:100, armor:100, kills:0, deaths:0, life:1, ackHit:0, seq:0, seen:Date.now(), shield:Date.now()+2000});
  return {code, token, id, map:room.map};
}
function sync(room, p, data) {
  const now = Date.now();
  p.seen = now;
  const players = [...room.members.values()];
  if (room.end && now >= room.end && !room.winner) room.winner = players.reduce((a,b)=>a.kills >= b.kills ? a : b).id;
  if (!room.winner && Number.isSafeInteger(data.seq) && data.seq > p.seq) {
    p.seq = data.seq;
    const s = data.pose;
    if (p.hp && data.life === p.life && Array.isArray(s) && s.length === 12 &&
        s.slice(0,10).every(n=>Number.isFinite(n) && Math.abs(n)<100000) && identifier.test(s[10]) && Number.isSafeInteger(s[11])) {
      if (p.pose && s[11] !== p.pose[11]) p.shield = 0;
      p.pose = s;
      for (const h of (Array.isArray(data.hits) ? data.hits.slice(0,32) : [])) {
        // A newer pose may arrive first and carry the same unacknowledged hits.
        if (h?.event !== undefined) {
          if (!Number.isSafeInteger(h.event) || h.event <= p.ackHit) continue;
          p.ackHit = h.event;
        }
        const v = players.find(m=>m.id===h.id);
        if (!v || v===p || !v.pose || !v.hp || v.shield>now || h.life!==v.life || !Number.isFinite(h.dmg) || !Number.isFinite(h.pen)) continue;
        const raw = Math.max(0,Math.min(500,h.dmg));
        const dealt = v.armor ? raw*Math.max(0,Math.min(1,h.pen)) : raw;
        v.armor = Math.max(0,v.armor-Math.round((raw-dealt)/2));
        v.hp = Math.max(0,v.hp-Math.round(dealt));
        v.attacker = p.id;
        if (!v.hp) { v.deaths++; p.kills++; v.respawn=now+2200; if (p.kills>=25) {room.winner=p.id;break;} }
      }
    }
    if (!p.hp && now>=p.respawn) { p.life++; p.hp=100; p.armor=100; p.pose=null; p.shield=now+2000; }
  }
  if (!room.end && players.filter(m=>m.pose).length >= 2) room.end = now + 300000;
  return {ackHit:p.ackHit,timer:room.end ? Math.max(0,(room.end-now)/1000) : 300, winner:room.winner, players:[...players,...room.finalPlayers.values()].map(({id,team,pose,hp,armor,kills,deaths,life,attacker,respawn})=>({respawnIn:Math.max(0,((respawn||0)-now)/1000),id,team,pose,hp,armor,kills,deaths,life,attacker}))};
}

const server = http.createServer(async (req,res)=>{
  const path = req.url.split('?')[0];
  if (req.method==='GET' && path==='/health') {res.writeHead(200).end('ok');return;}
  if (req.method==='GET' && ['/', '/index.html'].includes(path)) {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    createReadStream(index).on('error',()=>res.destroy()).pipe(res); return;
  }
  if (req.method!=='POST' || !['/join','/sync','/leave'].includes(path)) {res.writeHead(404).end();return;}
  res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store');
  try {
    if (req.headers.origin && new URL(req.headers.origin).host!==req.headers.host) fail('Niepoprawne źródło.');
    let body='';
    for await (const chunk of req) {body+=chunk;if(body.length>16384) fail('Za duża wiadomość.');}
    const data=JSON.parse(body);
    if(path==='/join') {res.end(JSON.stringify(join(data)));return;}
    const room=rooms.get(data.code), p=room?.members.get(data.token);
    if(!p) fail('Pokój wygasł. Dołącz ponownie.');
    if(path==='/leave') {remove(room,data.token);res.end('{}');return;}
    res.end(JSON.stringify(sync(room,p,data)));
  } catch(e) {res.writeHead(400).end(JSON.stringify({error:e.message}));}
});
server.on('error',e=>{console.error(e.message);process.exitCode=1;});
server.listen(port,'0.0.0.0',()=>{
  console.log('Strike Zone 2 | Host: http://localhost:'+port);
  for(const entry of Object.values(networkInterfaces()).flat())
    if(entry.family==='IPv4' && !entry.internal && !entry.address.startsWith('169.254.')) console.log('Adres dla znajomych: http://'+entry.address+':'+port);
});
