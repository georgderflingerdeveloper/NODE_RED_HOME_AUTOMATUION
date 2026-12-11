'use strict';
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {randomUUID} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {homedir} = require('node:os');
const path = require('node:path');
const dgram = require('node:dgram');
const exec = promisify(execFile);

const laptop = {id:'laptop', name:'Georgslaptop', ip:'192.168.0.131'};
const pis = [
  {id:'pieast', name:'PIEAST', ip:'192.168.0.104'},
  {id:'piwest', name:'PIWEST', ip:'192.168.0.105'},
  {id:'piante', name:'PIANTE_', ip:'192.168.0.125'},
  {id:'picenter2', name:'PICENTER2', ip:'192.168.0.150'},
  {id:'pientry', name:'PIENTRY', ip:'192.168.0.190'}
];
const hosts = [...pis,laptop];
const ethernetMac = 'c8:0a:a9:be:16:5f';
const laptopMacs = [ethernetMac,'00:23:14:a8:82:70'];
const localIps = ['127.0.0.1','::1','192.168.0.149'];
const vpnAddress = '100.104.246.30';
const dashboardHosts = new Set([
  '127.0.0.1', 'localhost', '[::1]', '192.168.0.149', '192.168.1.236',
  'georgshomepc-m7', 'georgshomepc-m7.local', vpnAddress, 'georgshomepc-m7.tail767bcd.ts.net'
]);

function socketAddress(address) { return (address || '').replace(/^::ffff:/, ''); }
function peer(req) { return socketAddress(req.socket.remoteAddress); }
// Das bestätigte iPhone darf schalten. Die Freigabe weiterer Browser bleibt den Stammgeräten vorbehalten.
const iphoneVpnAddress = '100.120.5.23';
const iphoneStableId = 'nNQbwCoGtX11CNTRL';

async function lookupVpnNode(address) {
  const {stdout} = await exec('tailscale', ['whois', '--json', address], {timeout: 1500, maxBuffer: 128 * 1024});
  return JSON.parse(stdout).Node?.StableID;
}

async function vpnController(req, lookup = lookupVpnNode) {
  if (peer(req) !== iphoneVpnAddress || socketAddress(req.socket.localAddress) !== vpnAddress) return null;
  try {
    return await lookup(iphoneVpnAddress) === iphoneStableId ? iphoneStableId : null;
  } catch {
    return null;
  }
}
function canControl(req) {
  const ip = peer(req);
  if (localIps.includes(ip)) return true;
  if (!/^192\.168\.0\.\d+$/.test(ip)) return false;
  return readFileSync('/proc/net/arp','utf8').split('\n').some(line => {
    const [addr,,flags,mac,,device] = line.trim().split(/\s+/);
    return addr === ip && flags === '0x2' && device === 'enp1s0' && laptopMacs.includes(mac);
  });
}
function sameOrigin(req) {
  try {
    const origin = new URL(req.headers.origin);
    return dashboardHosts.has(origin.hostname) && origin.host === req.headers.host?.toLowerCase()
      && ['http:','https:'].includes(origin.protocol) && req.headers['content-type']?.split(';')[0] === 'application/json';
  } catch { return false; }
}
function magicPacket(mac) {
  const address = Buffer.from(mac.replaceAll(':',''),'hex');
  return Buffer.concat([Buffer.alloc(6,255), ...Array(16).fill(address)]);
}
async function wakeLaptop() {
  const sock=dgram.createSocket('udp4');
  try {
    await new Promise((resolve,reject) => {sock.once('error',reject);sock.bind(0,'192.168.0.149',resolve);});
    sock.setBroadcast(true);
    await new Promise((resolve,reject) => sock.send(magicPacket(ethernetMac),9,'192.168.0.255',err=>err?reject(err):resolve()));
  } finally {sock.close();}
}
async function remote(host, check) {
  const options = {timeout:15000,maxBuffer:32768};
  if (host === laptop) {
    return exec('ssh',['-i',path.join(homedir(),'.ssh/id_ed25519_georg_laptop_power'),
      '-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','ConnectTimeout=4','-o','StrictHostKeyChecking=yes',
      'georg@'+host.ip,check?'check':'poweroff'],options);
  }
  const command = 'test "$(hostname -s | tr A-Z a-z)" = '+host.name.toLowerCase()+
    (check?' && sudo -n -l /sbin/reboot >/dev/null && echo bereit':' && sudo -n /sbin/reboot');
  return exec(process.execPath,[path.join(homedir(),'Homeautomation-Recovery/remote.cjs'),host.ip,command],options);
}
function reason(err) {
  const s=String(err.stderr || '');
  if (/Permission denied|authentication|password is required|nicht erlaubt/i.test(s)) return 'SSH erreichbar · Anmeldung oder sudo-Recht fehlt';
  if (/closed by|reset by/i.test(s)) return 'SSH-Verbindung beendet';
  if (/host key/i.test(s)) return 'SSH-Hostschlüssel prüfen';
  if (/refused/i.test(s)) return 'SSH-Verbindung abgelehnt';
  if (/No route|timed out|unreachable/i.test(s) || err.killed) return 'Über SSH nicht erreichbar';
  return 'Geräteidentität oder Berechtigung unbestätigt';
}
function fail(code,message) { const err=new Error(message);err.status=code;throw err; }

class Management {
  constructor({run=remote,wake=wakeLaptop,now=Date.now}={}) {
    this.run=run;this.wake=wake;this.now=now;this.tickets=new Map();this.busy=new Set();this.cooldowns=new Map();
  }
  async check(host) {
    try {
      const result=await this.run(host,true);
      if (result.stdout.trim() !== 'bereit') throw new Error('check');
      return {...host,ready:true,status:'SSH und Berechtigung bestätigt'};
    } catch(err) {return {...host,ready:false,status:reason(err)};}
  }
  scan(force=false) {
    const cached=this.cache;
    if (cached && (cached.running || (!force && this.now()-cached.finished<60000))) return cached;
    const scan={running:true,finished:null,rows:hosts.map(h=>({...h,ready:false,checking:true,status:'Zugang wird geprüft …'}))};
    this.cache=scan;
    scan.result=Promise.all(hosts.map(async(h,index)=>{
      scan.rows[index]={...await this.check(h),checking:false,checkedAt:this.now()};
    })).then(()=>{
      scan.finished=this.now();scan.running=false;
      return scan.rows;
    });
    return scan;
  }
  async status() {return this.scan().result;}
  progress(force=false) {
    const scan=this.scan(force);
    return {scanning:scan.running,hosts:[...scan.rows],completed:scan.rows.filter(h=>!h.checking).length};
  }
  prepare(client,id,action) {
    const host=hosts.find(h=>h.id===id);
    if (!host || !(host===laptop?['wake','shutdown']:['reboot']).includes(action)) fail(400,'Unbekannte Aktion');
    const now=this.now();
    for (const [key,v] of this.tickets) if (v.expires<=now || (v.client===client && v.host===host)) this.tickets.delete(key);
    const ticket=randomUUID();
    this.tickets.set(ticket,{client,host,action,expires:now+60000});
    return {ticket};
  }
  async execute(client,ticket) {
    const entry=this.tickets.get(ticket);
    if (!entry || entry.client!==client || entry.expires<=this.now()) fail(409,'Bestätigung abgelaufen');
    this.tickets.delete(ticket);
    const {host,action}=entry;
    if (this.busy.has(host.id) || (this.cooldowns.get(host.id)||0)>this.now()) fail(409,'Aktion läuft oder wurde soeben angefordert');
    this.busy.add(host.id);
    try {
      if (action==='wake') {
        await this.wake();
        this.cooldowns.set(host.id,this.now()+15000);
        return {message:'Magic Packet an die Ethernetkarte gesendet. Der Start ist noch unbestätigt.'};
      }
      const check=await this.check(host);
      if (!check.ready) fail(409,check.status);
      this.cooldowns.set(host.id,this.now()+60000);
      try {
        const result=await this.run(host,false);
        if (host===laptop && result.stdout.trim()!=='poweroff-queued') fail(502,'Bestätigung vom Laptop fehlt');
      } catch(err) {fail(502,'Ausführung unbestätigt. '+reason(err));}
      return {message:action==='shutdown'?'Georgslaptop hat das Herunterfahren in vier Sekunden eingeplant.':'Neustartbefehl übergeben. Der Wiederanlauf ist noch unbestätigt.'};
    } finally {this.busy.delete(host.id);this.cache=null;}
  }
}
module.exports={Management,canControl,vpnController,sameOrigin,peer,magicPacket};
