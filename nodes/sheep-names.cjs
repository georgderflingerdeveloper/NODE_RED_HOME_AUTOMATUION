'use strict';

const {createHash}=require('node:crypto');
const {InputError,RetryConflict}=require('./sheep-ledger.cjs');

const first=['Wolken','Stern','Klee','Moos','Sonnen','Wiesen','Berg','Mond','Schnee','Nebel','Blüten','Wald','Honig','Regen','Alpen','Flocken'];
const last=['funke','wirbel','tupfen','licht','sprung','flaum','traum','klang','blitz','zauber','punkt','keks','glanz','wind','wölkchen','stern'];
const examples=['Zimt','Mohn','Pünktchen','Keks','Schoko','Schneeflocke','Salbei','Karamell','Flocke','Flaum',
    'Sternchen','Strudel','Toffee','Hopfen','Wolke','Nuss','Funke','Kiesel','Flummi','Samt','Fluse','Krümel',
    'Waffel','Kakao','Kringel','Nougat','Schnuppe','Pusteblume','Kokos','Müsli','Minze','Zucker','Zottel',
    'Wunder','Windspiel','Stups','Haselnuss','Butterblume','Mandel','Quaste','Honig','Schneeball','Knopf',
    'Löwenzahn','Pinsel','Muffin','Sprenkel','Wirbel','Nebel','Locke','Bumerang','Sternschnuppe'];

function initialize(db){
    // Suggested labels never create a sheep, a confirmed sighting or a stock movement.
    db.exec(`CREATE TABLE IF NOT EXISTS stall_example_name(
        frame INTEGER NOT NULL REFERENCES stall_attempt(id), token TEXT NOT NULL,
        name TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(frame,token));
        CREATE TRIGGER IF NOT EXISTS stall_example_add AFTER INSERT ON stall_example_name
            BEGIN UPDATE stall_version SET revision=revision+1; END;
        CREATE TRIGGER IF NOT EXISTS stall_example_edit AFTER UPDATE ON stall_example_name
            BEGIN UPDATE stall_version SET revision=revision+1; END;`);
}

function seed(key){
    return createHash('sha256').update(key).digest().readUInt32LE();
}

function creativeName(db,key){
    const used=new Set(db.prepare('SELECT name FROM stall_animal').all().map(row=>row.name));
    const start=seed(key);
    for(let i=0;i<first.length*last.length;i++){
        const index=start+i;
        const name=first[index%first.length]+last[Math.floor(index/first.length)%last.length];
        if(!used.has(name))return name;
    }
    return 'Wölkchen '+(used.size+1);
}

// Use the same anchor across all alternatives, even if a different photo is sharper.
function attachExamples(db,groups,otherNames=[]){
    if(!groups.length)return groups;
    const lookup=db.prepare('SELECT name,version FROM stall_example_name WHERE frame=? AND token=?');
    const used=new Set(db.prepare("SELECT name FROM stall_animal WHERE name<>''").all().map(row=>row.name));
    for(const name of otherNames)used.add(name);
    const candidates=groups.filter(g=>!g.animal).map(group=>{
        const anchor=group.shots.reduce((a,b)=>a.frame<b.frame?a:b);
        const frame=anchor.frame;
        const token=createHash('sha256').update(JSON.stringify(anchor.box)).digest('hex').slice(0,24);
        const saved=lookup.get(frame,token);
        if(saved)used.add(saved.name);
        return {group,frame,token,saved};
    });
    for(const {group,frame,token,saved} of candidates){
        // Keep the original suggestion reserved so renaming one box does not shift later labels.
        const start=seed(frame+'/'+token);
        let suggestion;
        for(let i=0;i<examples.length;i++){
            const candidate=examples[(start+i)%examples.length];
            if(candidate===saved?.name || !used.has(candidate)){suggestion=candidate;break;}
        }
        let suffix=1;
        while(!suggestion){
            const candidate='Flocke '+suffix++;
            if(!used.has(candidate))suggestion=candidate;
        }
        used.add(suggestion);
        group.example={frame,token,name:saved?.name || suggestion,version:saved?.version || 0};
    }
    return groups;
}

function rename(db,{frame,token,name,version}){
    if(!Number.isSafeInteger(frame) || !Number.isSafeInteger(version) || version<0 ||
        typeof token!=='string' || !/^[0-9a-f]{24}$/.test(token) ||
        typeof name!=='string' || !name.trim() || name.length>100)
        throw new InputError('Bitte Bild und Beispielnamen prüfen.');
    if(!db.prepare('SELECT 1 FROM stall_attempt WHERE id=? AND digest IS NOT NULL').get(frame))
        throw new InputError('Aufnahme nicht gefunden.');
    const value=name.normalize('NFC').trim();
    const result=version===0
        ? db.prepare('INSERT OR IGNORE INTO stall_example_name VALUES(?,?,?,1)').run(frame,token,value)
        : db.prepare('UPDATE stall_example_name SET name=?,version=version+1 WHERE frame=? AND token=? AND version=?')
            .run(value,frame,token,version);
    if(!result.changes)throw new RetryConflict('Name wurde bereits geändert. Bitte neu laden.');
    return version+1;
}
module.exports={initialize,creativeName,attachExamples,rename};
