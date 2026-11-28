// The dashboard already sends the menus and widget templates to each browser.
export function normalize(text) {
    return String(text || '').toLocaleLowerCase('de').replace(/ä/g,'ae').replace(/ö/g,'oe')
        .replace(/ü/g,'ue').replace(/ß/g,'ss').replace(/[^a-z0-9]+/g,' ').trim();
}
const stopWords = new Set('wo ist sind das die der den ein eine finde finden ich bitte zeige mir suche nach zum zur im von und'.split(' '));
const related = [
    ['anlernen','lernen','lern','gelern','teach','einlernen','koppeln','zuordnen'],
    ['wahrscheinlichkeit','wahrscheinlich','risiko','chance','konfidenz'],
    ['szenario','scenario','szene','effekt'], ['zeitplan','zeitsteuerung','scheduler'],
    ['temperatur','waerme'], ['verbrauch','energiebedarf'], ['helligkeit','dimmung','dimm'],
    ['handy','mobilgeraet','smartphone'], ['geraet','verbraucher'], ['vorhersage','prognose','forecast']
];

// Adjacent transpositions, insertions, omissions and substitutions.
function distance(a,b,limit) {
    if (Math.abs(a.length-b.length)>limit) return limit+1;
    let previous=Array.from({length:b.length+1},(_,i)=>i), before;
    for (let i=1;i<=a.length;i++) {
        const row=[i];
        for (let j=1;j<=b.length;j++) {
            row[j]=Math.min(previous[j]+1,row[j-1]+1,previous[j-1]+Number(a[i-1]!==b[j-1]));
            if (i>1 && j>1 && a[i-1]===b[j-2] && a[i-2]===b[j-1])
                row[j]=Math.min(row[j],before[j-2]+1);
        }
        before=previous; previous=row;
    }
    return previous[b.length];
}
function stem(word) {
    return word.length>5 ? word.replace(/(?:keiten|heiten)$/,s=>s.slice(0,-2)).replace(/(?:ern|en|er|es|em|e|n|s)$/,'') : word;
}
export function matcher(query) {
    const phrase=normalize(query);
    const terms=phrase.split(' ').filter(t=>t && !stopWords.has(t));
    const scorers=terms.map(term=>{
        const root=stem(term), limit=term.length>=9?2:term.length>=4?1:0;
        const synonyms=related.filter(group=>group.some(word=>term===word || root===stem(word) ||
            (word.length>=5 && distance(root,stem(word),limit)<=limit))).flat();
        const cache=new Map();
        return word=>{
            if (cache.has(word)) return cache.get(word);
            let score=0;
            if (word===term) score=12;
            else if (word.startsWith(term)) score=10;
            else if (word.includes(term)) score=8;
            else if (root.length>=4 && word.includes(root)) score=7;
            else if (synonyms.some(s=>word.includes(s))) score=6;
            else if (limit && distance(term,word,limit)<=limit) score=4;
            cache.set(word,score);
            return score;
        };
    });
    return (words,context=[])=>{
        if (!terms.length) return 0;
        let total=0;
        for (const score of scorers) {
            const best=Math.max(0,...words.map(score),...context.map(w=>score(w)*0.35));
            if (!best) return 0;
            total+=best;
        }
        return total+(words.join(' ')===phrase?8:0);
    };
}

const attrs=['aria-label','title','placeholder','alt','data-label','ng-attr-aria-label','ng-attr-placeholder'];
function textLabels(el) {
    const direct=Array.from(el.childNodes).filter(n=>n.nodeType===3).map(n=>n.textContent);
    const strings=[...direct,...attrs.map(a=>el.getAttribute(a))].filter(Boolean);
    const labels=[];
    for (const raw of strings) {
        // Static words around bindings and alternatives in ternaries are user-visible labels.
        const clean=raw.replace(/{{[\s\S]*?}}/g,' ').replace(/\s+/g,' ').replace(/^[ ·–|]+|[ ·–|]+$/g,'').trim();
        if (normalize(clean)) labels.push(clean);
        for (const expr of raw.matchAll(/{{([^}]*\?[^}]*)}}/g)) {
            for (const m of expr[1].matchAll(/(?:\?|:)\s*'([^']+)'/g)) if (normalize(m[1])) labels.push(m[1]);
        }
    }
    return labels;
}
function sectionNames(el) {
    const sections=[];
    for (let parent=el.parentElement; parent; parent=parent.parentElement) {
        const title=parent.matches('details') ? parent.querySelector(':scope > summary') :
            parent.matches('dialog,fieldset') ? parent.querySelector(':scope > legend') : null;
        const label=title ? textLabels(title)[0] : parent.getAttribute('data-search-section') || (parent.matches('dialog') ? parent.getAttribute('aria-label') : '');
        if (label && !sections.includes(label)) sections.unshift(label);
    }
    return sections;
}

const includes=new Map();
async function templateRows(html, add, parents=[], ancestors=[]) {
    // An inert template does not create live widgets, load images, or execute dashboard actions.
    const template=document.createElement('template');
    template.innerHTML=html;
    for (const el of template.content.querySelectorAll('script,style,noscript')) el.remove();
    const nested=[];
    for (const el of template.content.querySelectorAll('*')) {
        const labels=textLabels(el);
        const include=el.getAttribute('ng-include')?.match(/^'([/][^']+\.html)'$/)?.[1];
        if (!labels.length && !include) continue;
        const sections=parents.concat(sectionNames(el));
        for (const label of labels) add(label,sections,el.matches('summary,h1,h2,h3,h4,legend,button,a,th,label')?2:0);
        if (include && include.startsWith('/home-automation/') && !ancestors.includes(include)) {
            if (!includes.has(include)) includes.set(include,fetch(include).then(r=>r.ok?r.text():'').catch(()=>''));
            nested.push(includes.get(include).then(source=>templateRows(source,add,sections,[...ancestors,include])));
        }
    }
    await Promise.all(nested);
}

let lastMenu, lastNames, catalog;
const visited=new Map();
const activeLabels='option,summary,button,[role=button],legend,h2,h3,h4,[ng-repeat] strong';
function rememberControls(list) {
    const menuItems=Array.from(list.querySelectorAll('md-list-item'));
    const index=menuItems.findIndex(el=>el.classList.contains('nr-menu-item-active'));
    const page=menuItems[index]?.querySelector('button')?.getAttribute('aria-label');
    if (!page) return;
    const rows=[];
    for (const card of document.querySelectorAll('.masonry-container md-card[node-id]')) {
        const id=card.getAttribute('node-id');
        // Search navigation captions only. Form values and credential displays stay outside the catalog.
        if (!card.getClientRects().length || card.querySelector('.vault')) continue;
        const group=card.closest('ui-card-panel')?.querySelector('.nr-dashboard-cardtitle')?.textContent.trim() || '';
        for (const el of card.querySelectorAll(activeLabels)) {
            if (el.closest('dialog:not([open]),[hidden],.ng-hide')) continue;
            const label=(el.getAttribute('aria-label') || el.textContent).replace(/\s+/g,' ').trim();
            if (!label || label.length>90 || !/[a-zäöüß]/i.test(label)) continue;
            const sections=sectionNames(el), path=[...new Set([page,group,...sections,label].filter(Boolean))];
            rows.push({index,id,group,sections,label,path,weight:1,words:normalize(label).split(' '),
                context:normalize(path.slice(0,-1).join(' ')).split(' ')});
        }
    }
    if (rows.length) visited.set(index,rows);
}
function getCatalog(list) {
    const menu=window.angular?.element(document.body).controller('ngController')?.menu;
    if (!Array.isArray(menu) || !menu.length) return Promise.resolve([]);
    const buttons=Array.from(list.querySelectorAll('md-list-item')).map(el=>el.querySelector('button'));
    const names=buttons.map(b=>b?.getAttribute('aria-label') || '').join('|');
    if (lastMenu===menu && lastNames===names) return catalog;
    if (lastMenu && lastMenu!==menu) visited.clear();
    lastMenu=menu; lastNames=names;
    const rows=[], seen=new Set(), pending=[];
    menu.forEach((tab,index)=>{
        if (tab.hidden || tab.disabled || !buttons[index]) return;
        const page=buttons[index].getAttribute('aria-label') || tab.header;
        function add(label,group='',id='',sections=[],weight=0) {
            const path=[...new Set([page,group,...sections,label].filter(Boolean))];
            const key=JSON.stringify([index,id,path,label]);
            if (!normalize(label) || seen.has(key)) return;
            seen.add(key);
            rows.push({index,id,group,sections,label,path,weight,words:normalize(label).split(' '),
                context:normalize([tab.header,...path.slice(0,-1)].join(' ')).split(' ')});
        }
        add(page,'','',[],5);
        for (const group of tab.items || []) {
            const name=group.header?.name || '';
            if (name && name!==page) add(name,name,group.items?.[0]?.id,[],3);
            for (const widget of group.items || []) {
                const addWidget=(label,sections,weight)=>add(label,name,widget.id,sections,weight);
                if (widget.label) addWidget(widget.label,[],2);
                for (const option of widget.options || []) if (typeof option.label==='string') addWidget(option.label,[],1);
                if (widget.type==='template' && typeof widget.format==='string')
                    pending.push(templateRows(widget.format,addWidget));
            }
        }
    });
    catalog=Promise.all(pending).then(()=>rows);
    return catalog;
}

function reveal(el) {
    for (let detail=el.closest('details'); detail; detail=detail.parentElement?.closest('details')) detail.open=true;
    el.classList.add('dashboard-element-match');
    el.scrollIntoView({block:'center'});
    el.setAttribute('tabindex',el.getAttribute('tabindex') || '-1');
    el.focus({preventScroll:true});
}
let navigation=0;
function go(row,list,form) {
    const token=++navigation;
    const button=list.querySelectorAll('md-list-item')[row.index]?.querySelector('button');
    if (!button) return;
    form.querySelector('button[aria-expanded=true]')?.click();
    button.click();
    let attempts=0, opened=false;
    function locate() {
        if (token!==navigation) return;
        const card=row.id && document.querySelector('md-card[node-id="'+CSS.escape(row.id)+'"]');
        if (row.id && !card && ++attempts<30) { setTimeout(locate,80); return; }
        if (!card) { document.querySelector('.page-search-toggle')?.focus(); return; }
        // Only explicitly marked navigation buttons may open a dialog from a result.
        const opener=Array.from(card.querySelectorAll('[data-search-opens]')).find(el=>
            row.sections.includes(el.dataset.searchOpens) && !el.disabled && el.getClientRects().length);
        if (!opened && opener && !card.querySelector('dialog[open]')) {
            opened=true; opener.click(); setTimeout(locate,80); return;
        }
        const elements=Array.from(card.querySelectorAll('*')).filter(e=>!e.closest('script,style,dialog:not([open]),[hidden],[aria-hidden=true],.ng-hide'));
        const label=normalize(row.label);
        const candidates=elements.filter(e=>textLabels(e).some(s=>normalize(s)===label));
        const target=candidates.find(e=>row.sections.every(s=>sectionNames(e).includes(s))) || candidates[0]
            || elements.find(e=>e.matches(activeLabels) && normalize(e.textContent)===label);
        const summary=row.sections.slice().reverse().map(s=>elements.find(e=>e.matches('summary') && e.textContent.trim()===s)).find(Boolean);
        document.querySelectorAll('.dashboard-element-match').forEach(e=>e.classList.remove('dashboard-element-match'));
        if (!target && !summary && row.label!==row.group && ++attempts<12) {setTimeout(locate,90);return;}
        reveal(target || summary || card);
        if (!target && row.label!==row.group) {
            const status=document.querySelector('#dashboard-page-search [role=status]');
            if (status) status.textContent=row.label+' · je nach Auswahl oder Gerätezustand sichtbar';
        }
    }
    requestAnimationFrame(locate);
}

// Both magnifiers use the same catalog. Only the displayed result buttons are created.
export function attachResults(form,list,{submit=false}={}) {
    const input=form.querySelector('input'), results=document.createElement('div');
    results.className='gh-search-results'; results.hidden=true;
    form.append(results);
    let request=0, matches=[], shown=0;
    function appendPage() {
        results.querySelector('.gh-search-more')?.remove();
        const end=Math.min(shown+25,matches.length);
        for (;shown<end;shown++) {
            const row=matches[shown].row, button=document.createElement('button');
            button.type='button'; button.textContent=row.path.join(' › ');
            button.addEventListener('click',()=>go(row,list,form)); results.append(button);
        }
        if (shown<matches.length) {
            const more=document.createElement('button'); more.type='button'; more.className='gh-search-more';
            more.textContent='Weitere Treffer ('+(matches.length-shown)+')';
            more.addEventListener('click',appendPage); results.append(more);
        }
    }
    async function update() {
        const token=++request, query=input.value.trim();
        results.replaceChildren(); results.hidden=true; matches=[]; shown=0;
        const status=form.querySelector('[role=status]');
        if (submit) status.textContent='';
        list.querySelectorAll('.dashboard-search-match').forEach(el=>el.classList.remove('dashboard-search-match'));
        if (!query) return;
        const rows=await getCatalog(list);
        if (token!==request || !form.isConnected) return;
        rememberControls(list);
        const score=matcher(query);
        const seen=new Set();
        const candidates=rows.concat(...visited.values()).filter(row=>{
            const key=JSON.stringify([row.index,row.path]);
            if(seen.has(key))return false;
            seen.add(key); return true;
        });
        matches=candidates.map(row=>({row,score:score(row.words,row.context)})).filter(hit=>hit.score>0);
        matches.sort((a,b)=>(b.score+b.row.weight*0.25)-(a.score+a.row.weight*0.25) || a.row.path.length-b.row.path.length || a.row.words.length-b.row.words.length || a.row.label.localeCompare(b.row.label,'de'));
        if (submit) {
            status.textContent=matches.length ? matches.length+' Treffer' : 'Kein Treffer';
            const items=list.querySelectorAll('md-list-item');
            for (const index of new Set(matches.map(m=>m.row.index))) items[index]?.classList.add('dashboard-search-match');
        }
        if (matches.length) {
            if (!submit) {
                const count=document.createElement('small');
                count.textContent=matches.length+' Treffer im Haus'; results.append(count);
            }
            appendPage(); results.hidden=false;
        }
    }
    input.addEventListener('input',update);
    if (submit) form.addEventListener('submit',event=>{event.preventDefault(); if(matches[0])go(matches[0].row,list,form);});
    if (submit) list.addEventListener('click',()=>rememberControls(list),true);
    if (input.value) update();
}
