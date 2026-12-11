// Waits until Rook's chat has been idle 5+ min, sends ONE DM, then checks the reply. Usage: node rook-wake-test.mjs [--selftest]
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
const LIB='C:/ClaudeStuff/ClaudeHP/buzz-bell/lib.mjs';
const { loadIdentity, connect, query } = await import(pathToFileURL(LIB));
const { nip44, nip59, verifyEvent, getEventHash, finalizeEvent, generateSecretKey } = createRequire(LIB)('nostr-tools');
const ROOK='1812d9a1e72d53de406e5db78930f672989ac7eeaf1bed725c7569651bcb8582';
const ROLL='C:/Users/Buggly/.codex/sessions/2026/12/11/rollout-2026-12-11T01-06-06-01a262a2-cb4c-7900-aaef-c346ee79a597.jsonl';
const DIR='C:/Hermes/coop-codex-proof/', RECEIPT=DIR+'marley-send-receipt.md';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const id=loadIdentity('C:/Paperclip/Agents/Marley/buzz-identity.txt');
const rows=()=>readFileSync(ROLL,'utf8').trim().split('\n').map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);
function state(){const r=rows();const t=r.filter(x=>x.type==='event_msg'&&/^(task|turn)_(started|complete|aborted)/.test(x.payload?.type)).at(-1);
  return {idle:/complete|aborted/.test(t?.payload?.type??''),lastEvent:t?.payload?.type,quiet:Date.now()-Date.parse(r.at(-1).timestamp)};}
function open(w){const d=e=>JSON.parse(nip44.v2.decrypt(e.content,nip44.v2.utils.getConversationKey(id.sk,e.pubkey)));
  if(!verifyEvent(w))throw Error('bad wrap');const s=d(w);if(s.kind!==13||!verifyEvent(s))throw Error('bad seal');
  const m=d(s);if(m.pubkey!==s.pubkey||m.id!==getEventHash(m))throw Error('bad message');return {m,signer:s.pubkey};}
console.log('state',JSON.stringify(state()));
if(process.argv[2]==='--selftest')process.exit(0);
if(existsSync(RECEIPT)){console.log('already sent, refusing');process.exit(1);}
const limit=Date.now()+6*3600e3;
for(;;){const s=state();if(s.idle&&s.quiet>330e3)break;if(Date.now()>limit){console.log('never idle for 5.5 min in 6 h');process.exit(1);}await sleep(10e3);}
const nonce='MARLEY-'+randomBytes(4).toString('hex'), before=rows().length, quiet=Math.round(state().quiet/1000);
const inner={kind:14,created_at:Math.floor(Date.now()/1000),tags:[['p',ROOK]],content:`@Rook wake test from Marley. Nonce: ${nonce}. From your original onboarding: what is our workplace, and what is our work register? Please echo the nonce in a threaded reply. Note: the relay refuses backdated gift wraps, so date your outer wrap now or your reply will be rejected.`};
const [toRook,copy]=[ROOK,id.pk].map(p=>{ // relay refuses nip59's randomly backdated wraps, so date the wrap now
  const seal=nip59.createSeal(nip59.createRumor(inner,id.sk),id.sk,p),k=generateSecretKey();
  return finalizeEvent({kind:1059,created_at:Math.floor(Date.now()/1000),tags:[['p',p]],content:nip44.v2.encrypt(JSON.stringify(seal),nip44.v2.utils.getConversationKey(k,p))},k);});
const innerId=open(copy).m.id;
let ws=await connect(id); const sentAt=new Date().toISOString();
const ok=await new Promise(res=>{const h=raw=>{const m=JSON.parse(raw.toString());if(m[0]==='OK'&&m[1]===toRook.id)res(m);};ws.on('message',h);ws.send(JSON.stringify(['EVENT',toRook]));ws.send(JSON.stringify(['EVENT',copy]));setTimeout(()=>res(['timeout']),8000);});
if(ok[2]!==true){console.log('REFUSED',JSON.stringify(ok));process.exit(1);}
writeFileSync(RECEIPT,`# Marley's send receipt\n\n- Marley public key: ${id.pk}\n- Nonce: ${nonce}\n- Gift-wrap ID: ${toRook.id}\n- Inner message ID: ${innerId}\n- Sent: ${sentAt}\n- Relay accepted: ${ok[2]===true}\n- Rook's chat had been idle ${quiet} s\n`);
console.log('SENT',sentAt,'idle',quiet,'s relay',JSON.stringify(ok));ws.close();
let reply,turn;const end=Date.now()+15*60e3;
while(Date.now()<end&&!reply){await sleep(5e3);
  turn??=rows().slice(before).find(x=>x.type==='event_msg'&&/^(task|turn)_started/.test(x.payload?.type));
  try{ws=await connect(id);const ws2=await query(ws,{kinds:[1059],'#p':[id.pk],limit:100});ws.close();
    for(const w of ws2){try{const o=open(w);if(o.signer===ROOK&&o.m.created_at>=inner.created_at)reply={...o,wrap:w.id};}catch{}}}catch(e){console.log('retry',e.message);}}
const t=rows().slice(before), tag=reply?.m.tags.find(x=>x[0]==='e'&&x[1]===innerId);
const typed=t.filter(x=>x.type==='event_msg'&&x.payload?.type==='user_message').map(x=>String(x.payload.message).slice(0,160));
const out={sentAt,turnStarted:turn?.timestamp??null,secondsToWake:turn?(Date.parse(turn.timestamp)-Date.parse(sentAt))/1000:null,replied:!!reply,signedByRook:reply?.signer===ROOK,nonceEchoed:!!reply?.m.content.includes(nonce),pointsAtMyMessage:!!tag,replyText:reply?.m.content??null,messagesIntoChat:typed};
writeFileSync(DIR+'marley-verification.md','# Marley\'s check\n\n```json\n'+JSON.stringify(out,null,2)+'\n```\n');console.log(JSON.stringify(out,null,2));process.exit(0);
