'use strict';

const {distance, hour, median, quality} = require('./load-profile.cjs');
const {estimate, margin} = require('./load-cloud.cjs');

function profiles(db) {
 const rows = db.prepare(`SELECT r.device,r.program,r.phase,r.signature,r.end-r.start AS duration,d.kind,c.phases
  FROM load_run r JOIN load_device d ON d.id=r.device LEFT JOIN load_cloud c ON c.run=r.id
  WHERE r.state='learned' AND r.signature IS NOT NULL AND d.channel IS NULL
   AND r.end-r.start BETWEEN 150000 AND 43200000 ORDER BY r.end DESC`).all();
 const groups = new Map();
 for (const row of rows) {
  const phases = row.phase ? [row.phase] : JSON.parse(row.phases || '[]');
  if (!phases.length) continue;
  const key = JSON.stringify([row.device,row.program,phases]);
  if (!groups.has(key)) groups.set(key,[]);
  const runs = groups.get(key);
  if (runs.length < 24) runs.push({...row,phases,bins:JSON.parse(row.signature)});
 }
 const result = [];
 for (const runs of groups.values()) {
  // Distinct operating modes can coexist under the same program name.
  let remaining = runs;
  while (remaining.length >= 3) {
   let cluster = [];
   for (const reference of remaining) {
    const peers = remaining.filter(r=>Math.abs(r.duration/reference.duration-1)<=0.22 && distance(r.bins,reference.bins)<=0.22);
    if (peers.length > cluster.length) cluster = peers;
   }
   if (cluster.length < 3) break;
   const representative = cluster[0];
   result.push({...representative,examples:cluster.length,duration:median(cluster.map(r=>r.duration)),
    bins:representative.bins.map((_,i)=>median(cluster.map(r=>r.bins[i])))});
   remaining = remaining.filter(r=>!cluster.includes(r));
  }
 }
 return result;
}

function multiPhaseShape(rows,start,end,phases) {
 const windows=[[start-margin,start],[start,end],[end,end+margin]].map(([a,b])=>{
  const samples=rows.filter(p=>p.t>=a && p.t<b);
  return quality(samples,a,b) && samples.every(p=>p.v.every(Number.isFinite)) ? samples : null;
 });
 if(windows.includes(null))return {issue:'Phasenmessungen unvollständig.'};
 return estimate({start,end},windows,phases);
}

// Compare completed time bins only. An in-progress match is never written to the run ledger.
function running(profile,rows,now) {
 const last=rows.at(-1);
 if(!last || now-last.t>75000)return null;
 const {duration,bins,phases}=profile,width=duration/bins.length;
 const minSpan=Math.max(90000,4*width), firstBin=bins[0];
 if(firstBin<8)return null;
 let best=null;
 for(let i=1;i<rows.length;i++){
  const start=rows[i].t,span=last.t-start;
  if(span<minSpan || span>=duration)continue;
  const value=p=>phases.reduce((n,k)=>n+(p.v[k-1]??NaN),0);
  const edge=value(rows[i])-value(rows[i-1]);
  if(!(edge>=Math.max(5,firstBin*.3)))continue;
  const before=rows.slice(Math.max(0,i-100),i).filter(p=>p.t>=start-margin);
  if(!quality(before,start-margin,start))continue;
  const baseline=median(before.map(value));
  const noise=Math.max(...before.map(p=>Math.abs(value(p)-baseline)));
  if(!(edge>noise*4))continue;
  const on=rows.slice(i);
  if(!quality(on,start,last.t)||on.some(p=>!Number.isFinite(value(p))))continue;
  if(phases.length>1 && !phases.every(k=>{
   const base=median(before.map(p=>p.v[k-1]));
   const noise=Math.max(2,...before.map(p=>Math.abs(p.v[k-1]-base)));
   return on.some(p=>p.v[k-1]-base>4*noise);
  }))continue;
  const full=Math.floor(span/width),measured=Array(full).fill(0),segments=[];
  let wh=0;
  for(let j=0;j<on.length-1;j++){
   const a=on[j].t,b=on[j+1].t,watts=Math.max(0,value(on[j])-baseline);
   segments.push({start:a,end:b,watts});
   wh+=watts*(b-a)/hour;
   for(let k=Math.floor((a-start)/width);k<full && start+k*width<b;k++){
    measured[k]+=watts*(Math.min(b,start+(k+1)*width)-Math.max(a,start+k*width))/width;
   }
  }
  const score=distance(measured,bins.slice(0,full));
  if(score>.18 || best && score>=best.score)continue;
  best={device:profile.device,program:profile.program,examples:profile.examples,score,start,at:last.t,
   watts:Math.max(0,value(last)-baseline),wh,segments};
 }
 return best;
}
module.exports={profiles,multiPhaseShape,running};
