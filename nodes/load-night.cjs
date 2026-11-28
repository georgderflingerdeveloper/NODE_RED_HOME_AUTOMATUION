'use strict';
const vienna=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Vienna',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function nightKey(now) {
 const [date,time]=vienna.format(now).split(' ');
 // Leave time for the light to turn off and for the meter to capture the trailing baseline.
 return time>='01:00' && time<'03:55' ? date : null;
}
function occupied(db,now) {
 return !!db.prepare(`SELECT 1 FROM load_run WHERE auto_light<>0 OR state IN ('baseline','recording')
  OR (state IN ('review','aborted') AND end>?) LIMIT 1`).get(now-100000);
}
function nightInProgress(db,now) {
 return !!db.prepare(`SELECT 1 FROM load_night_run n JOIN load_run r ON r.id=n.run
  WHERE r.auto_light<>0 OR r.end>? LIMIT 1`).get(now-100000);
}
function setEnabled(db,b) {
 if(typeof b.enabled!=='boolean')throw Error('Bitte Aktivieren oder Deaktivieren wählen.');
 if(b.action==='nightDevice'){
  if(b.enabled)db.prepare('DELETE FROM load_night_excluded WHERE device=?').run(b.device);
  else db.prepare('INSERT OR IGNORE INTO load_night_excluded(device) VALUES(?)').run(b.device);
 }else db.prepare('UPDATE load_night SET enabled=? WHERE id=1').run(Number(b.enabled));
 if(!b.enabled){
  const device=b.action==='nightDevice'?b.device:null;
  const current=db.prepare(`SELECT n.run FROM load_night_run n JOIN load_run r ON r.id=n.run
   WHERE r.auto_light<>0 AND (? IS NULL OR n.device=?)`).all(device,device);
  for(const {run} of current){
   db.prepare('UPDATE load_night_run SET canceled=1 WHERE run=?').run(run);
   db.prepare('UPDATE load_run SET auto_light=2 WHERE id=?').run(run);
  }
 }
}
function status(db) {
 const enabled=!!db.prepare('SELECT enabled FROM load_night WHERE id=1').get().enabled;
 const last=db.prepare(`SELECT n.run,n.canceled,d.room,d.name,r.state,r.start,r.end,r.auto_light,c.status cloud,c.detail
  FROM load_night_run n JOIN load_run r ON r.id=n.run JOIN load_device d ON d.id=n.device
  LEFT JOIN load_cloud c ON c.run=n.run ORDER BY n.run DESC LIMIT 1`).get();
 return {enabled,last};
}
function eligibleDevices(db,date) {
 return db.prepare(`SELECT d.id,d.channel FROM load_device d
  WHERE d.kind='light' AND d.channel IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM load_night_excluded x WHERE x.device=d.id)
  AND NOT EXISTS(SELECT 1 FROM load_night_run n WHERE n.device=d.id AND n.night=?)
  AND NOT EXISTS(SELECT 1 FROM load_run r WHERE r.device=d.id AND r.state='review')
  ORDER BY d.id`).all(date);
}
module.exports={nightKey,occupied,nightInProgress,setEnabled,status,eligibleDevices};
