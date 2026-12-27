import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const src=readFileSync(new URL('../worker/catalogs-ui.js',import.meta.url),'utf8');
const html=readFileSync(new URL('../worker/catalogs.html',import.meta.url),'utf8');
class El {
 constructor(){this.value='';this.options=[];this.hidden=false;this.disabled=false;this.dataset={};this.innerHTML='';this.textContent='';this.open=false;this.attrs={};const set=new Set();this.classList={toggle(k,forced){const on=forced===undefined?!set.has(k):!!forced;on?set.add(k):set.delete(k);return on;},remove(...keys){keys.forEach(k=>set.delete(k));},contains:k=>set.has(k)};}
 replaceChildren(...items){this.options=items;this.value=this.options[0]?.value||'';}
 add(o){this.options.push(o);if(this.options.length===1)this.value=o.value;}
 addEventListener(name,fn){this['on'+name]=fn;}
 querySelectorAll(s){return Object.values(this.buttons||{}).filter(b=>s==='button'||s==='[data-open]'&&b.dataset.open);}
 querySelector(s){return s==='img'?this.img:null;}
 removeAttribute(k){delete this.attrs[k];delete this[k];}
 showModal(){this.open=true;}
 close(){this.open=false;this.onclose?.();}
 scrollIntoView(){}
 closest(){return this;}
}
class Opt{constructor(label,value){this.label=label;this.value=value;}}
test('catalog UI opens offer photo, exact original page and on-demand Russian conditions',async()=>{
 const ids=[...html.matchAll(/id="([^"]+)"/g)].map(x=>x[1]),els=new Map(ids.map(id=>[id,new El()]));
 const el=id=>els.get(id);
 for(const id of ['kd-catalog-phase','kd-offer-phase','kd-offer-kind'])el(id).value='all';
 el('kd-sort').value='page';
 const image='https://content-media.bonial.biz/abc/main.jpg',pageImage='https://content-media.bonial.biz/abc/zoomlarge_page_0.jpg?impolicy=zoomlarge';
 const id='a-b',snap='snapshot-1',offerId='offer-1';
 const start='2026-12-28T00:00:00Z',end='2027-01-03T00:00:00Z';
 const offer={id:offerId,page:1,pages:[1,3],image,products:[{name:'Pringles',brand:'',description:'Je 185 g',category:['Chips'],key:'product',image}],profiles:[{start,end}],deals:[{type:'SPECIAL_PRICE',currency:'EUR',min:133,max:133,unit:'1 kg = 7.19',description:'',conditions:[{loyalty:'',text:'Mit Lidl Plus'}]}]};
 const catalog={id,retailer:'Lidl',title:'Weekly',pages:54,image,start,end,store:'Nürnberg',snapshot:snap,offer_count:1,product_count:1};
 const open=new El();open.dataset.open=id;el('kd-catalog-list').buttons={open};
 const calls=[],events={};
 const reply=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
 let delay, failPage=false;
 const fetch=async(path,opts)=>{
  const u=new URL(path,'https://test.invalid'),route=u.pathname.split('/').at(-1);calls.push({route,body:opts.body?JSON.parse(opts.body):null});
  switch(route){
   case 'status':return reply({enabled:false});
   case 'list':return reply({rows:[catalog]});
   case 'snapshots':return reply({rows:[{id:snap,captured_at:Date.now(),offer_count:1}]});
   case 'offers':return reply({rows:[offer],links:[],next:null});
   case 'page':if(failPage)return new Response(JSON.stringify({error:'catalog_page_missing'}),{status:404,headers:{'content-type':'application/json'}});return reply({page:JSON.parse(opts.body).page,image:JSON.parse(opts.body).page===1?pageImage:pageImage.replace('page_0','page_2')});
   case 'translate':if(delay)await delay;return reply({original:'Mit Lidl Plus',translation:'С картой Lidl Plus'});
   default:assert.fail(route);
  }
 };
 vm.runInNewContext(src,{document:{getElementById:el},window:{addEventListener:(name,fn)=>events[name]=fn},RetailCloud:{records:async()=>[]},URL,URLSearchParams,Option:Opt,Intl,Date,fetch,setTimeout});
 await events['retailomnix:catalogs-open']();
 await open.onclick();
 const list=el('kd-offers').innerHTML;
 assert.match(list,/data-kd-zoom=/);assert.match(list,/data-kd-preview-offer="offer-1"/);assert.match(list,/Страница каталога 1/);assert.match(list,/Страница каталога 3/);assert.match(list,/Перевести на русский/);assert.match(list,/kd-price-card/);assert.match(list,/С Lidl Plus/);assert.match(list,/7,19\s*€ \/ кг/);
 assert.equal(calls.some(c=>c.route==='translate'||c.route==='page'),false);
 const click=async(dataset,img)=>{const button=new El();button.dataset=dataset;button.img=img;await el('catalogs').onclick({target:button});};
 await click({kdZoom:image,kdPreviewOffer:offerId},{alt:'Pringles'});
 assert.equal(el('kd-preview').open,true);assert.equal(el('kd-preview-image').src,image);assert.equal(el('kd-preview-original').href,pageImage);assert.notEqual(el('kd-preview-original').href,el('kd-preview-image').src);assert.match(el('kd-preview-original').textContent,/страницы 1/);
 el('kd-preview-image').onload();assert.equal(el('kd-preview-zoom').hidden,false);
 el('kd-preview-zoom').onclick();assert.equal(el('kd-preview-scroller').classList.contains('kd-zoom-large'),true);
 el('kd-preview-close').onclick();assert.equal(el('kd-preview').open,false);
 await click({kdOffer:offerId,kdPage:'1'});
 assert.equal(el('kd-preview-image').src,pageImage);assert.equal(el('kd-preview-scroller').classList.contains('kd-page-view'),true);
 assert.deepEqual(calls.find(c=>c.route==='page').body,{snapshot:snap,offer:offerId,page:1});assert.equal(calls.filter(c=>c.route==='page').length,1);
 el('kd-preview-close').onclick();
 // A failed full-page lookup must not silently point to a crop or stale page.
 failPage=true;await click({kdOffer:offerId,kdPage:'3'});
 assert.equal(el('kd-preview-original').hidden,true);assert.equal(el('kd-preview-original').href,undefined);
 el('kd-preview-close').onclick();failPage=false;
 await click({kdOffer:offerId,kdPage:'3'});
 assert.equal(el('kd-preview-original').href,pageImage.replace('page_0','page_2'));
 el('kd-preview-close').onclick();
 await click({kdTranslate:offerId});
 assert.equal(el('kd-preview-translation').textContent,'С картой Lidl Plus');assert.equal(el('kd-preview-source').textContent,'Mit Lidl Plus');
 assert.equal(el('kd-preview-image').hidden,true);
 assert.deepEqual(calls.find(c=>c.route==='translate').body,{snapshot:snap,offer:offerId});
 el('kd-preview-close').onclick();
 // A late translation response cannot overwrite a subsequently opened image.
 let release;delay=new Promise(r=>release=r);
 const pending=click({kdTranslate:offerId});el('kd-preview-close').onclick();
 await click({kdZoom:image,kdPreviewOffer:offerId},{alt:'Pringles'});
 release();await pending;assert.equal(el('kd-preview-image').src,image);assert.equal(el('kd-preview-translation').textContent,'');
});
