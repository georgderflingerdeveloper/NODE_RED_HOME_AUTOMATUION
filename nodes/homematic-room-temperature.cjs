'use strict';
const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
const limits={day:{min:18,max:26},night:{min:16,max:24}};
function periodsAt(time){
 const [date,hour]=clock.format(time).split(' ');
 const night=Number(hour)<6;
 const yesterday=new Date(Date.parse(date+'T12:00:00Z')-86400000).toISOString().slice(0,10);
 return {active:night?'night':'day',night:date,day:night?yesterday:date};
}
function roomTemperatures(db,time){
 const periods=periodsAt(time), rooms=new Map();
 const sensors=db.prepare(`SELECT id,rooms,point_name FROM series WHERE kind='temperature' AND
  (point_name IN ('actualTemperature','valveActualTemperature') OR point_name GLOB '*.actualTemperature'
   OR point_name GLOB '*.valveActualTemperature') ORDER BY rooms,id`).all();
 const samples=db.prepare(`SELECT observed_at,value FROM samples WHERE series_id=? AND observed_at BETWEEN ? AND ?
  AND quality='current' AND value IS NOT NULL ORDER BY observed_at`);
 const last=db.prepare(`SELECT observed_at,value FROM samples WHERE series_id=? AND observed_at<=? AND value IS NOT NULL AND quality='current' ORDER BY observed_at DESC LIMIT 1`);
 for(const sensor of sensors){
  const rows=samples.all(sensor.id,time-50*3600000,time);
  if(!rows.length){const saved=last.get(sensor.id,time);if(saved)rows.push(saved);}
  const type=sensor.point_name.endsWith('valveActualTemperature')?'valve':'air';
  for(const name of sensor.rooms.split(',').map(s=>s.trim()).filter(Boolean)){
   if(!rooms.has(name))rooms.set(name,new Map());
   const observations=rooms.get(name);
   for(const row of rows){
    if(!observations.has(row.observed_at))observations.set(row.observed_at,{air:[],valve:[]});
    observations.get(row.observed_at)[type].push(row.value);
   }
  }
 }
 const result=[];
 for(const [name,observations] of rooms){
  const room={name,day:null,night:null,latest:null};
  for(const [at,reading] of observations){
   const slot=periodsAt(at),period=slot.active;
   const valve=!reading.air.length,values=valve?reading.valve:reading.air;
   const value=values.reduce((sum,n)=>sum+n,0)/values.length;
   if(!room.latest||at>room.latest.at)room.latest={at,value,valve,period};
   if(slot[period]!==periods[period])continue;
   const range=room[period] ||= {min:value,max:value,count:0,valve:false};
   range.min=Math.min(range.min,value);range.max=Math.max(range.max,value);range.count++;range.valve ||= valve;
  }
  result.push(room);
 }
 return {periods,limits,rooms:result};
}
function temperatureAlerts(db,report,time){
 const saved=db.prepare("SELECT value FROM metadata WHERE name='temperatureAlerts'").get();
 const states=new Map(Object.entries(JSON.parse(saved?.value||'{}'))),alerts=[];
 for(const room of report.rooms){
  const reading=room.latest;
  if(reading?.at!==time)continue;
  const {min,max}=limits[reading.period];
  const status=reading.value<min?'zu kalt':reading.value>max?'zu warm':'normal';
  if(status!=='normal'&&states.get(room.name)!==status){
   const value=reading.value.toLocaleString('de-AT',{maximumFractionDigits:2});
   alerts.push(room.name+' '+status+' · '+value+' °C'+(reading.valve?' (Ventilmessung)':'')+' · '+(reading.period==='night'?'Nacht':'Tag')+' '+min+'–'+max+' °C');
  }
  states.set(room.name,status);
 }
 db.prepare("INSERT OR REPLACE INTO metadata VALUES ('temperatureAlerts',?)").run(JSON.stringify(Object.fromEntries(states)));
 return alerts;
}
module.exports={periodsAt,roomTemperatures,temperatureAlerts};
