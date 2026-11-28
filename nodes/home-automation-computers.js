const path=require('node:path');
const {Management,canControl,sameOrigin,peer}=require('./computer-management-core.cjs');
const {ComputerPairing,browserId,mobileLan}=require('./computer-pairing.cjs');

module.exports=function(RED){
  const management=new Management();
  function Computers(config){
    RED.nodes.createNode(this,config);
    const pairing=new ComputerPairing(path.join(RED.settings.userDir,'computerverwaltung-browsers.sqlite'));
    this.on('close',()=>pairing.close());
    this.on('input',async (msg,send,done)=>{
      const req=msg.req;
      msg.headers={'Cache-Control':'no-store'};
      try {
        const address=peer(req),trusted=canControl(req),mobile=mobileLan(address);
        const id=mobile ? browserId(req) : null;
        const access={control:trusted||pairing.authorized(id),canApprove:trusted,canPair:mobile&&!trusted};
        const client=trusted ? address : id;
        if (req.method==='GET') {
          if (req.query?.access==='1') msg.payload=access;
          else if (req.query?.progress==='1') msg.payload={...access,...management.progress(req.query.refresh==='1')};
          else msg.payload={...access,hosts:await management.status()};
        } else if (!sameOrigin(req)) {
          msg.statusCode=403;msg.payload={message:'Bitte die direkte Dashboard-Adresse im Hausnetz verwenden.'};
        } else if (req.params.step==='pair' && access.canPair && !access.control) {
          const {code,expires,cookie}=pairing.request(req,address);
          if (cookie) msg.headers['Set-Cookie']=cookie;
          msg.payload={code,expires};
        } else if (req.params.step==='approve' && trusted) {
          pairing.approve(req.body?.code);
          msg.payload={message:'Mobilgerät für die Computerverwaltung freigegeben.'};
        } else if (!access.control || req.params.step==='approve') {
          msg.statusCode=403;msg.payload={message:'Für diese Aktion fehlt die Gerätefreigabe.'};
        } else if (req.params.step==='prepare') msg.payload=management.prepare(client,req.body?.id,req.body?.action);
        else if (req.params.step==='execute') msg.payload=await management.execute(client,req.body?.ticket);
        else {msg.statusCode=404;msg.payload={message:'Unbekannte Anfrage'};}
      } catch(err) {
        msg.statusCode=err.status||500;
        msg.payload={message:err.status?err.message:'Verwaltungsdienst konnte die Anfrage nicht abschließen.'};
      }
      send(msg);done();
    });
  }
  RED.nodes.registerType('home-automation-computers',Computers);
};
