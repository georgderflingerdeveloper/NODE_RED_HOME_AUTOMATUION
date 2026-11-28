'use strict';
const {priceSeries}=require('./energy-range.cjs');
const {hour}=require('./load-profile.cjs');

function prices(db,from,to){
 const slots=db.prepare('SELECT valid_from,valid_until,price_ct_kwh FROM tariff_slots WHERE valid_from<? AND valid_until>? ORDER BY valid_from')
  .all(new Date(to).toISOString(),new Date(from).toISOString());
 return priceSeries(slots,from,to);
}

// The same tariff intervals apply to provisional and archived estimates.
function* pricedSegments(segments,slots,from,to){
 let cursor=0;
 for(const s of segments){
  const a=Math.max(s.start,from),b=Math.min(s.end,to);
  if(b<=a)continue;
  while(cursor<slots.length && slots[cursor].to<=a)cursor++;
  let covered=0,eur=0;
  for(let i=cursor;i<slots.length && slots[i].from<b;i++){
   const ms=Math.min(b,slots[i].to)-Math.max(a,slots[i].from);
   covered+=ms;
   eur+=s.watts*ms/hour*slots[i].priceCtKwh/100000;
  }
  yield {segment:s,eur,ms:b-a,pricedWh:s.watts*covered/hour,missing:covered<b-a,priced:covered>0};
 }
}
function add(total,part){
 total.measuredMs=(total.measuredMs||0)+part.ms;total.eur+=part.eur;total.pricedWh=(total.pricedWh||0)+part.pricedWh;
 total.missing ||= part.missing;
 total.priced ||= part.priced;
 return total;
}
function runningPrice(db,segments,from,to){
 const total={eur:0,missing:false,priced:false};
 for(const part of pricedSegments(segments,prices(db,from,to),from,to))add(total,part);
 return total;
}
function archivePrices(db,from,to,onCountedSegment){
 const segments=db.prepare(`SELECT s.*,r.device,r.state FROM load_segment s JOIN load_run r ON r.id=s.run
  WHERE r.state IN ('learned','saved','confirmed','automatic','observed','candidate')
   AND r.start<? AND r.end>? AND s.start<? AND s.end>? ORDER BY s.start`).iterate(to,from,to,from);
 const byRun=new Map(),byDevice=new Map();
 for(const part of pricedSegments(segments,prices(db,from,to),from,to)){
  const {run,device,state}=part.segment;
  byRun.set(run,add(byRun.get(run)||{eur:0},part));
  if(state!=='candidate'){
   byDevice.set(device,add(byDevice.get(device)||{eur:0},part));
   onCountedSegment?.(part.segment);
  }
 }
 return {byRun,byDevice};
}
module.exports={runningPrice,archivePrices,pricedSegments,prices};
