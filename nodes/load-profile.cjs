'use strict';
const minute=60000, hour=3600000, label='GESCHÄTZT';
const iso=t=>new Date(t).toISOString();
const median=a=>{const v=[...a].sort((x,y)=>x-y),m=v.length>>1;return v.length%2?v[m]:(v[m-1]+v[m])/2;};
function meter(db,from,to){
 return db.prepare('SELECT observed_at,power_l1,power_l2,power_l3 FROM smartmeter_samples WHERE observed_at>=? AND observed_at<? ORDER BY observed_at').all(iso(from),iso(to))
 .map(r=>({t:Date.parse(r.observed_at),v:[r.power_l1,r.power_l2,r.power_l3].map(w=>w===null?null:-w)}));
}
function quality(rows,start,end){
 if(rows.length<3 || rows[0].t-start>60000 || end-rows.at(-1).t>60000)return false;
 return rows.every((r,i)=>!i || r.t-rows[i-1].t<=75000);
}
function shape(rows,start,end,kind,requiredPhase){
 const select=(a,b)=>rows.filter(r=>r.t>=a&&r.t<b);
 const pre=select(start-100000,start),on=select(start,end),post=select(end,end+100000);
 if(!quality(pre,start-100000,start)||!quality(post,end,end+100000)||!quality(on,start,end))
  return {issue:'Für die Messung fehlen zusammenhängende Messpunkte vor, während oder nach dem Lauf.'};
 const phases=[];
 for(let i=0;i<3;i++){
  if(requiredPhase && i+1!==requiredPhase)continue;
  if([...pre,...on,...post].some(r=>r.v[i]===null))continue;
  const a=median(pre.map(r=>r.v[i])),b=median(post.map(r=>r.v[i]));
  const noise=Math.max(2,Math.abs(a-b),...pre.map(r=>Math.abs(r.v[i]-a)),...post.map(r=>Math.abs(r.v[i]-b)));
  const values=on.map(r=>r.v[i]-(a+(b-a)*(r.t-start)/(end-start)));
  const peak=[...values].sort((x,y)=>x-y)[Math.floor(values.length*.9)];
  const watts=median(values);
  if(kind==='cycle'?peak<Math.max(150,noise*5):watts<=noise*4||median(values.map(v=>Math.abs(v-watts)))>watts*.2)continue;
  phases.push({phase:i+1,values,peak,watts});
 }
 phases.sort((a,b)=>b.peak-a.peak);
 const p=phases[0];
 if(!p || phases[1]?.peak>p.peak*.4 || requiredPhase && p.phase!==requiredPhase)return {issue:'Messung uneindeutig. Die Last lässt sich keiner einzelnen Phase zuverlässig zuordnen.'};
 const segments=on.map((r,i)=>({start:i?r.t:start,end:on[i+1]?.t??end,watts:Math.max(0,kind==='cycle'?p.values[i]:p.watts)}));
 const bins=Array(16).fill(0),step=(end-start)/bins.length;
 let wh=0;
 for(const s of segments){
  wh+=s.watts*(s.end-s.start)/hour;
  for(let k=0;k<bins.length;k++)bins[k]+=s.watts*Math.max(0,Math.min(s.end,start+(k+1)*step)-Math.max(s.start,start+k*step))/step;
 }
 return {phase:p.phase,watts:wh*hour/(end-start),wh,bins,segments};
}
function distance(a,b){return Math.sqrt(a.reduce((sum,x,i)=>sum+(x-b[i])**2,0)/Math.max(1,b.reduce((sum,x)=>sum+x*x,0)));}
module.exports={meter,shape,distance,quality,hour,minute,label,median};
