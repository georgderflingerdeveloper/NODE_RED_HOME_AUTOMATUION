"use strict";

// Der Editor ist ausschließlich direkt auf dem Pi erreichbar.
// Im Heimnetz ist die Bedienoberfläche ohne Abhängigkeit vom HOME-PC erreichbar.
const local=ip=>ip==="127.0.0.1" || ip==="::1";
function dashboard(req) {
    const ip=req.socket.remoteAddress;
    if (local(ip)) return true;
    const host=req.headers.host;
    return /^192\.168\.0\.\d+$/.test(ip) && host==="192.168.0.150:1881" &&
        (!req.headers.origin || req.headers.origin==="http://"+host);
}
module.exports={
    uiHost:process.env.PICENTER_DASHBOARD==="lan"?"0.0.0.0":"127.0.0.1",
    uiPort:1881,
    httpAdminRoot:"/editor",
    httpAdminMiddleware:(req,res,next)=>local(req.socket.remoteAddress)?next():res.sendStatus(403),
    ui:{
        path:"ui",
        middleware:(req,res,next)=>dashboard(req)?next():res.sendStatus(403),
        ioMiddleware:(socket,next)=>next(dashboard(socket.request)?undefined:Error("Nur im Hausnetz"))
    },
    flowFile:"flows.json",
    editorTheme:{page:{title:"PICENTER2 · Licht"},projects:{enabled:false}},
    externalModules:{autoInstall:false,palette:{allowInstall:false}},
    logging:{console:{level:"info",metrics:false,audit:false}}
};
