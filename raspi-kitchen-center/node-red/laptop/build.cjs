"use strict";
const fs=require("node:fs");
const path=require("node:path");
const [source,output]=process.argv.slice(2);
const nodes=JSON.parse(fs.readFileSync(source));
const kitchen=nodes.find(x=>x.type==="ui_tab" && x.name==="KÜCHE");
if (!kitchen) throw Error("KÜCHE fehlt");
const tab="laptop_kitchen_flow",group="laptop_kitchen_group",panel="laptop_kitchen_ui",pi="laptop_kitchen_pi";
const additions=[
    {id:tab,type:"tab",label:"KÜCHE · Laptop",disabled:false,info:"Ein Druck schaltet die sieben Lichtkreise gemeinsam. Ohne Freigabe nur USB-Rücklesung."},
    {id:group,type:"ui_group",tab:kitchen.id,order:1,width:"6",disp:true,collapse:false,name:"Küchenlicht · Raspberry Pi"},
    {id:panel,type:"ui_template",z:tab,name:"Küchentaster und 7 Relais",group,order:1,width:6,height:9,
        format:fs.readFileSync(path.join(__dirname,"panel.html"),"utf8"),
        storeOutMessages:false,fwdInMessages:false,resendOnRefresh:false,templateScope:"local",className:"",
        x:220,y:140,wires:[[pi]]},
    {id:pi,type:"kitchen-button",z:tab,name:"Pi · sieben Lichtkreise",x:580,y:140,wires:[[panel]]}
];
const rackPanel="laptop_kitchen_racks";
for (const [i,rack] of ["ZENTRAL","POWER"].entries()) {
    additions.push({id:"laptop_kitchen_"+rack.toLowerCase(),type:"kitchen-rack",rack,home:false,
        z:tab,x:220,y:240+60*i,wires:[[rackPanel]]});
}
additions.push({...additions.find(n=>n.id===panel),id:rackPanel,name:"EATON · USB und Module",
    order:2,height:3,format:fs.readFileSync(path.join(__dirname,"racks.html"),"utf8"),x:580,y:270,wires:[[]]});
const ids=new Set(additions.map(n=>n.id));
const merged=nodes.filter(n=>!ids.has(n.id));
for (const n of merged) {
    if (n.id==="kitchen_room_group") n.order=2;
    if (n.id==="3dbc8c98.083aa4") n.order=3;
}
merged.push(...additions);
fs.writeFileSync(output,JSON.stringify(merged,null,4)+"\n",{mode:0o600});
