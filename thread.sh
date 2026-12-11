#!/bin/bash
# The conversation around a Buzz message, short: bash thread.sh <channel> <eventId>
bash /c/Staple/buzz.sh messages thread --channel "$1" --event "$2" | node -e '
const n={"1833015f":"Mack","785cadc3":"Marley","f3e4676a":"Hermes","7fff66a2":"Obi","d24dc367":"GPT","9cdc0532":"Carbon","9caf1c51":"Warwick?"};
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>JSON.parse(s).filter(m=>m.kind===9).sort((a,b)=>a.created_at-b.created_at).slice(-15).forEach(m=>console.log(new Date(m.created_at*1000).toISOString().slice(11,16),(n[m.pubkey.slice(0,8)]||m.pubkey.slice(0,8))+":",m.content.replace(/\s+/g," ").slice(0,600))))'
