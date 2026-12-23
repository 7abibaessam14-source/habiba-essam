// The small control page the ESP32 serves on the local network (no internet needed).
#pragma once

const char PAGE[] PROGMEM = R"HTML(<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>AmperEC local control</title>
<style>
body{margin:0;background:#0c1220;color:#eef2f8;font:17px system-ui,sans-serif}
main{max-width:440px;margin:auto;padding:22px 16px}
h1{font-size:24px;margin:0 0 4px}
.tag{color:#ffcf70;font-size:14px;margin:0 0 18px}
.lamps{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.lamp{background:#182236;border-radius:12px;padding:12px 4px;text-align:center;font-size:14px}
.dot{width:34px;height:34px;border-radius:50%;background:#ffd75e;margin:0 auto 8px}
.num{font-size:44px;font-weight:700;margin:20px 0 0}
.sub{color:#a9b6cc;margin:2px 0 20px}
button{width:100%;min-height:56px;margin:0 0 10px;border:2px solid #34435f;border-radius:12px;background:#182236;color:#eef2f8;font-size:18px}
button[aria-pressed=true]{background:#2f7df6;border-color:#2f7df6;font-weight:700}
button:focus-visible{outline:3px solid #ffcf70}
#msg{min-height:22px;color:#ffb0a8;font-size:15px}
</style></head><body><main>
<h1>AmperEC</h1>
<p class="tag">Simulated load: each LED stands for a 21 W lamp. Watts are calculated, not measured.</p>
<div class="lamps" id="lamps"></div>
<p class="num"><span id="w">--</span> W</p>
<p class="sub">Saving <b id="s">--</b>% &middot; <b id="a">--</b> A</p>
<button id="save">Save power (lamps 2 and 4 off)</button>
<button id="full">Full light</button>
<button id="auto">Auto (decides by itself)</button>
<p id="msg" role="status"></p>
</main><script>
const $=i=>document.getElementById(i);
$('lamps').innerHTML=[1,2,3,4].map(i=>`<div class="lamp"><div class="dot" id="d${i}"></div>Lamp ${i}<br><span id="p${i}">--</span>%</div>`).join('');
function show(d){
  d.level.forEach((v,i)=>{$('p'+(i+1)).textContent=v;$('d'+(i+1)).style.opacity=Math.max(.12,v/100)});
  $('w').textContent=d.watts.toFixed(1);$('s').textContent=d.saving;$('a').textContent=d.amps.toFixed(2);
  ['save','full','auto'].forEach(m=>$(m).setAttribute('aria-pressed',d.mode===m));
  $('msg').textContent=d.warning?'Warning: lamps 2 and 4 will switch off soon':'';
}
async function call(u,o){
  const c=new AbortController(),t=setTimeout(()=>c.abort(),3000);
  try{const r=await fetch(u,{...o,signal:c.signal,cache:'no-store'});if(!r.ok)throw 0;return await r.json()}
  finally{clearTimeout(t)}
}
async function poll(){
  try{show(await call('/state'))}catch(e){$('msg').textContent='No answer from the board. Same Wi-Fi?'}
  setTimeout(poll,700);
}
['save','full','auto'].forEach(m=>$(m).onclick=()=>call('/set?mode='+m,{method:'POST'}).catch(()=>{$('msg').textContent='The command did not arrive. Try again.'}));
poll();
</script></body></html>)HTML";
