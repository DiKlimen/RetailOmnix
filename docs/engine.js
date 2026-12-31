/* Browser-only receipt parser, adapted from Lidl Plus API Tester v5.
   No HTML is rendered and no network API is called. Money uses exact decimal arithmetic. */
"use strict";
const RetailEngine = (() => {
  const LINE=/^purchase_list_line_(\d+)$/;
  const MONEY=/([-+]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2}|[-+]?\d+\.\d{2})\s*(?:[A-Z])?\s*$/;
  const WEIGHT=/^\d+(?:[,.]\d+)?\s*kg\s*[x×]\s*\d+(?:[,.]\d+)?\s*EUR\s*\/\s*kg\s*$/i;
  const DEPOSIT=/^-?\d+(?:[,.]\d+)?\s*[x×]\s*\d+(?:[,.]\d+)?\s*$/i;
  const DISCOUNTS=new Set(["preisvorteil","lidl plus rabatt","rabattaktion"]);
  const object=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
  function dec(v){
    let s=String(v).trim().replace(/\s/g,"");
    if(s.includes(","))s=s.replace(/\./g,"").replace(",",".");
    const m=/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if(!m||!(m[2]||m[3])||s.length>80)throw Error("Некорректное число.");
    const exp=Number(m[4]||0);
    if(!Number.isInteger(exp)||Math.abs(exp)>30)throw Error("Некорректное число.");
    let n=BigInt((m[2]||"0")+(m[3]||""))*(m[1]==="-"?-1n:1n),p=(m[3]||"").length-exp;
    if(p<0){n*=10n**BigInt(-p);p=0;}
    return [n,p];
  }
  function plain([n,p]){
    const sign=n<0n?"-":"",s=(n<0n?-n:n).toString().padStart(p+1,"0");
    return sign+(p?s.slice(0,-p)+"."+s.slice(-p):s);
  }
  function round(n,d){
    if(d===0n)throw Error("Деление на ноль.");
    const negative=(n<0n)!==(d<0n);n=n<0n?-n:n;d=d<0n?-d:d;
    const r=(n*2n+d)/(2n*d),out=Number(negative?-r:r);
    if(!Number.isSafeInteger(out))throw Error("Слишком большое число.");
    return out;
  }
  function cents(v){const [n,p]=dec(v);return round(n*100n,10n**BigInt(p));}
  function quantity(v){const d=dec(v);if(!d[0])throw Error("Нулевое количество.");return plain(d);}
  function multiply(unit,q){const [n,p]=dec(q);return round(BigInt(unit)*n,10n**BigInt(p));}
  function divide(total,q){const [n,p]=dec(q);return round(BigInt(total)*10n**BigInt(p),n);}
  function equal(a,b){const [n,p]=dec(a),[m,q]=dec(b);return n*10n**BigInt(q)===m*10n**BigInt(p);}
  function sumQuantity(rs){let n=0n,p=0;for(const x of rs){const [m,q]=dec(x.quantity);const k=Math.max(p,q);n=n*10n**BigInt(k-p)+m*10n**BigInt(k-q);p=k;}return plain([n,p]);}
  const euro=v=>(v/100).toFixed(2);
  // Parse only receipt span text and attributes. A tokenizer avoids executing HTML
  // or loading resources, including in browsers. Unknown entities are left literal.
  const ents={amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:"\u00a0",auml:"ä",ouml:"ö",uuml:"ü",Auml:"Ä",Ouml:"Ö",Uuml:"Ü",szlig:"ß",times:"×",euro:"€",ndash:"–",mdash:"—",copy:"©",reg:"®",hellip:"…",shy:"\u00ad",rsquo:"’",lsquo:"‘",bdquo:"„",ldquo:"“",rdquo:"”"};
  function decode(s){return String(s).replace(/&(#x[\da-f]+|#\d+|[A-Za-z][A-Za-z0-9]+);/gi,(all,x)=>{if(x[0]==="#"){const n=x[1].toLowerCase()==="x"?parseInt(x.slice(2),16):Number(x.slice(1));return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):"�";}return Object.hasOwn(ents,x)?ents[x]:all;});}
  function groups(html){
    const map=new Map(),stack=[];
    const tokens=/<!--[\s\S]*?-->|<![^>]*>|<\/?[A-Za-z][\w:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?>|[^<]+|</g;
    const voids=new Set(["area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr"]);
    for(const t of html.matchAll(tokens)){
      const s=t[0];if(s.startsWith("<!"))continue;
      if(/^<\//.test(s)){const tag=/^<\/([\w:-]+)/.exec(s)?.[1].toLowerCase();for(let i=stack.length-1;i>=0;i--)if(stack[i].tag===tag){stack.length=i;break;}continue;}
      const start=/^<([\w:-]+)([\s\S]*?)\/?>$/.exec(s);
      if(start){const tag=start[1].toLowerCase(),attrs=Object.create(null);for(const m of start[2].matchAll(/([^\s=/'"<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+)))?/g))attrs[m[1].toLowerCase()]=decode(m[2]??m[3]??m[4]??"");
        let node=null;
        if(tag==="span"&&LINE.test(attrs.id||"")){node={attrs,text:[]};if(!map.has(attrs.id))map.set(attrs.id,[]);map.get(attrs.id).push(node);}
        if(!voids.has(tag)&&!s.endsWith("/>"))stack.push({tag,node});
        continue;
      }
      if(stack.some(x=>x.tag==="script"||x.tag==="style"))continue;
      for(let i=stack.length-1;i>=0;i--)if(stack[i].node){stack[i].node.text.push(decode(s));break;}
    }
    return [...map.entries()].sort((a,b)=>Number(LINE.exec(a[0])[1])-Number(LINE.exec(b[0])[1]));
  }
  function item(line,art,name,qty,unit,gross,tax,warnings,qtyUnit){
    name=String(name||"").trim();art=String(art||"").trim()||null;
    if(!art)warnings.push(line+": нет артикула.");
    return {line_id:line,art_id:art,name,quantity:qty,unit_cents:unit,gross_cents:gross,tax_type:String(tax||""),kind:/^(pfand|leergut)/i.test(name)?"deposit":"product",quantity_unit:qtyUnit||(equal(qty,Math.trunc(Number(qty)))?"piece":"unknown")};
  }
  function adjustment(line,description,amount,promotion_id=null,linked_line=null,attribution="unallocated",kind="other"){return {line_id:line,description,amount_cents:amount,promotion_id,linked_line,attribution,kind};}
  function parseHTML(html){
    const items=[],adjustments=[],warnings=[];let previousProduct=null,previousArticle=null,previousReturn=null;
    for(const [line,nodes] of groups(html)){
      const text=nodes.map(n=>n.text.join("")).join("").trim(),attrs=nodes.map(n=>n.attrs),a=attrs.find(x=>x["data-art-id"]||x["data-art-description"]),promo=attrs.find(x=>x["data-promotion-id"])?.["data-promotion-id"]||null,match=MONEY.exec(text);
      if(a){
        let qty,unit,expected;
        try{qty=quantity(a["data-art-quantity"]||"1");unit=cents(a["data-unit-price"]);expected=multiply(unit,qty);}catch{warnings.push(line+": не удалось разобрать количество или цену.");previousProduct=previousArticle=previousReturn=null;continue;}
        if(WEIGHT.test(text)){
          if(previousArticle&&previousArticle.art_id===String(a["data-art-id"]||"").trim()&&previousArticle.name===String(a["data-art-description"]||"").trim()&&equal(previousArticle.quantity,qty)&&previousArticle.unit_cents===unit&&Number(LINE.exec(line)[1])===Number(LINE.exec(previousArticle.line_id)[1])+1)previousArticle.quantity_unit="kg";
          else warnings.push(line+": весовая строка без совпадающей основной позиции.");
          previousArticle=previousReturn=null;continue;
        }
        const gross=match?cents(match[1]):expected;
        if(gross!==expected)warnings.push(line+": напечатанная сумма отличается от цены × количество.");
        if(!match)warnings.push(line+": сумма рассчитана из цены и количества.");
        const row=item(line,a["data-art-id"],a["data-art-description"],qty,unit,gross,a["data-tax-type"],warnings);
        items.push(row);previousArticle=row;previousProduct=row.kind==="product"?row:null;previousReturn=null;
      }else if(DEPOSIT.test(text)&&previousReturn){
        const [left,right]=text.split(/[x×]/);let explained;
        try{const [n,p]=dec(left),[m,q]=dec(right);explained=-Math.abs(round(n*m*100n,10n**BigInt(p+q)));}catch{explained=null;}
        if(explained!==previousReturn.amount_cents)warnings.push(line+": детализация возврата Pfand не совпала с суммой.");
        previousProduct=previousArticle=previousReturn=null;
      }else if(match){
        const amount=cents(match[1]),desc=text.slice(0,match.index).trim(),lower=desc.toLocaleLowerCase("de");
        if(/^(pfandrückgabe|pfand-rückgabe|leergutrückgabe)/.test(lower)){previousReturn=adjustment(line,desc,amount,promo,null,"deposit_return","deposit_return");adjustments.push(previousReturn);previousProduct=previousArticle=null;continue;}
        const discount=DISCOUNTS.has(lower)||!!promo||attrs.some(x=>(x.class||"").split(/\s+/).includes("discount"));
        const adjacent=discount&&previousProduct&&amount<0&&DISCOUNTS.has(lower);
        adjustments.push(adjustment(line,desc,amount,promo,adjacent?previousProduct.line_id:null,adjacent?"adjacent_heuristic":"unallocated",discount?"discount":"other"));
        if(!adjacent)previousProduct=null;previousArticle=previousReturn=null;
      }else if(text&&text!=="EUR"&&text!=="€"){warnings.push(line+": нераспознанная строка покупки.");previousProduct=previousArticle=previousReturn=null;}
    }
    if(!items.length)warnings.push("Не найдено товарных строк HTML.");
    return {items,adjustments,warnings};
  }
  function parseNative(rows){
    const items=[],adjustments=[],warnings=[];
    rows.forEach((r,i)=>{
      const line="native_"+(i+1);
      if(!object(r)){warnings.push(line+": неизвестный формат.");return;}
      let qty,unit,gross;
      try{qty=quantity(r.quantity||"1");unit=cents(r.currentUnitPrice);gross=r.originalAmount!=null?cents(r.originalAmount):multiply(unit,qty);}catch{warnings.push(line+": не удалось разобрать цену.");return;}
      items.push(item(line,r.codeInput,r.name,qty,unit,gross,r.taxGroupName,warnings,r.isWeight===true?"kg":"piece"));
      if(r.discounts!=null&&!Array.isArray(r.discounts))warnings.push(line+": неизвестный формат скидок.");
      (Array.isArray(r.discounts)?r.discounts:[]).forEach((d,j)=>{try{adjustments.push(adjustment(line+"_discount_"+(j+1),String(d.description||""),-Math.abs(cents(d.amount)),null,line,"native_item","discount"));}catch{warnings.push(line+": неизвестный формат скидки.");}});
      if(r.deposit!=null&&(!object(r.deposit)&&!Array.isArray(r.deposit)||Object.keys(r.deposit).length))warnings.push(line+": вложенный Pfand требует проверки в исходном JSON.");
    });
    if(!items.length)warnings.push("Не найдено товарных строк NATIVE.");
    return {items,adjustments,warnings};
  }
  // Receipt API uses locality, address, postalCode, and a stable store id.
  // Keep the original name (often a district) for search, not as identity.
  const storeText=v=>typeof v==="string"||typeof v==="number"?String(v).trim():"";
  function storeFields(store,previous={}){
    const st=object(store)?store:{};
    const store_id=storeText(st.id)||storeText(previous.store_id);
    const store_name=storeText(st.name)||storeText(previous.store_name)||"Lidl";
    const store_city=storeText(st.locality)||storeText(previous.store_city);
    const store_address=storeText(st.address)||storeText(previous.store_address);
    const store_postal_code=storeText(st.postalCode)||storeText(previous.store_postal_code);
    const place=store_city||(store_name!=="Lidl"?store_name:"");
    const store_label=[place,store_address].filter(Boolean).join(" – ")||store_name;
    return {store_id,store_name,store_city,store_address,store_postal_code,store_label};
  }
  // Previously imported records retain their raw receipt. Derive the new
  // metadata on read without clearing or rewriting the local database.
  function withStore(record){
    return {...record,receipt:{...record.receipt,...(record.raw?.retailer==="edeka"?edekaStore(record.raw,record.receipt):storeFields(record.raw?.store,record.receipt))}};
  }
  function stores(receipts){
    const byId=new Map();
    for(const r of receipts)if(r.store_id){
      const known=byId.get(r.store_id);
      if(!known||(!known.store_address&&r.store_address))byId.set(r.store_id,r);
    }
    return [...byId.values()].map(r=>({id:r.store_id,label:r.store_label})).sort((a,b)=>a.label.localeCompare(b.label)||a.id.localeCompare(b.id));
  }
  function edekaStore(raw,previous={}){
    const store=storeFields(raw.store,previous);
    store.store_label="EDEKA · "+store.store_label.replace(/^EDEKA · /,"");
    return store;
  }
  function parseEdeka(raw){
    if(!/^[1-9]\d{0,19}$/.test(String(raw.id))||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(raw.date)||!object(raw.store)||!/^edeka:\d+$/.test(raw.store.id)||!Array.isArray(raw.edekaLines)||!raw.edekaLines.length||raw.edekaLines.length>1000)throw Error("Некорректный чек EDEKA.");
    const total=cents(raw.totalAmount),items=[],adjustments=[],warnings=[];
    let pending=null;
    const monetary=s=>/^-?(?:\d{1,3}(?:\.\d{3})+|\d+)[,.]\d{2}\s*(?:€|EUR)?$/.test(s)?cents(s.replace(/\s*(?:€|EUR)$/,"")):null;
    for(const [index,row] of raw.edekaLines.entries()){
      const line="edeka_"+(index+1);
      if(!object(row)||typeof row.lineType!=="string"||typeof row.leftSide!=="string"||typeof row.rightSide!=="string")throw Error("Некорректная строка EDEKA.");
      const kind=row.lineType,name=row.leftSide.trim(),price=row.rightSide.trim();
      if(kind==="SEPARATOR"&&!name&&!price)continue;
      if(kind!=="NORMAL"&&kind!=="DISCOUNT"){warnings.push(line+": неизвестный тип строки.");pending=null;continue;}
      if(!price){
        if(!name)continue;
        const q=/^(\d+(?:[,.]\d+)?)\s*(kg)?\s*[x×]\s*(\d+(?:[,.]\d{2})\s*(?:€|EUR))\s*(?:\/\s*kg)?$/i.exec(name);
        if(q&&kind==="NORMAL"){if(pending)warnings.push(line+": повторная строка количества.");pending={qty:quantity(q[1]),unit:monetary(q[3]),quantity_unit:q[2]?"kg":"piece"};continue;}
        warnings.push(line+": нераспознанная строка без цены.");pending=null;continue;
      }
      const amount=monetary(price);
      if(amount===null||!name){warnings.push(line+": некорректная цена или название.");pending=null;continue;}
      if(kind==="DISCOUNT"){adjustments.push(adjustment(line,name,amount,null,null,"unallocated","discount"));pending=null;continue;}
      if(/^(pfandrückgabe|pfand-rückgabe|leergut|pfand)/i.test(name)&&amount<0){adjustments.push(adjustment(line,name,amount,null,null,"deposit_return","deposit_return"));pending=null;continue;}
      if(amount<0){adjustments.push(adjustment(line,name,amount,null,null,"unallocated","other"));pending=null;continue;}
      const qty=pending?.qty||"1",unit=pending?.unit??amount,qtyUnit=pending?.quantity_unit||"piece";
      if(pending&&multiply(unit,qty)!==amount)warnings.push(line+": цена × количество не совпадает с суммой.");
      const deposit=/^(pfand|leergut)/i.test(name);
      items.push({line_id:line,art_id:null,product_key:"edeka-name:"+name,name,quantity:qty,unit_cents:unit,gross_cents:amount,tax_type:"",kind:deposit?"deposit":"product",quantity_unit:qtyUnit,discount_cents:0,net_cents:amount,net_unit_cents:unit});
      pending=null;
    }
    if(pending)warnings.push("Строка количества без товара.");
    if(!items.length)warnings.push("Не найдены товарные строки.");
    if(adjustments.some(a=>a.attribution==="unallocated"))warnings.push("Скидки/корректировки не привязаны к товарам.");
    const calculated=items.reduce((sum,i)=>sum+i.gross_cents,0)+adjustments.reduce((sum,a)=>sum+a.amount_cents,0),delta=calculated-total;
    if(delta)warnings.push("Сумма строк не совпала с итогом: разница "+euro(delta)+" EUR.");
    const receipt={retailer:"edeka",receipt_id:"edeka:"+raw.id,purchased_at:raw.date,...edekaStore(raw),total_cents:total,calculated_cents:calculated,delta_cents:delta,points:null,status:!warnings.length&&items.length?"ok":"review",warnings:JSON.stringify(warnings)};
    return {receipt,items,adjustments,raw};
  }
  function parse(raw){
    if(raw?.retailer==="edeka")return parseEdeka(raw);
    if(!object(raw)||!raw.id||!["string","number"].includes(typeof raw.id)||!((Array.isArray(raw.itemsLine)&&raw.itemsLine.length)||typeof raw.htmlPrintedReceipt==="string"))throw Error("Нужен исходный подробный JSON чека.");
    const total=cents(raw.totalAmount);
    const {items,adjustments,warnings}=Array.isArray(raw.itemsLine)&&raw.itemsLine.length?parseNative(raw.itemsLine):parseHTML(raw.htmlPrintedReceipt);
    const linked=new Map();
    for(const a of adjustments)if(a.linked_line)linked.set(a.linked_line,(linked.get(a.linked_line)||0)+a.amount_cents);
    for(const i of items){const change=linked.get(i.line_id)||0;i.discount_cents=-change;i.net_cents=i.gross_cents+change;i.net_unit_cents=change?divide(i.net_cents,i.quantity):i.unit_cents;}
    const calculated=items.reduce((s,i)=>s+i.gross_cents,0)+adjustments.reduce((s,a)=>s+a.amount_cents,0),delta=calculated-total;
    if(delta)warnings.push("Сумма строк не совпала с итогом: разница "+euro(delta)+" EUR.");
    if(adjustments.some(a=>a.attribution==="unallocated"))warnings.push("Есть нераспределённые корректировки; цена товара не включает общую скидку.");
    const receipt={receipt_id:String(raw.id),purchased_at:String(raw.date||""),...storeFields(raw.store),total_cents:total,calculated_cents:calculated,delta_cents:delta,points:raw.collectingModel?.points??null,status:!warnings.length&&items.length?"ok":"review",warnings:JSON.stringify(warnings)};
    return {receipt,items,adjustments,raw};
  }
  function filtered(records,start="",end=""){
    if(start&&end&&start>end)throw Error("Начальная дата позже конечной.");
    return records.filter(({receipt:r})=>(!start||r.purchased_at.slice(0,10)>=start)&&(!end||r.purchased_at.slice(0,10)<=end)).map(withStore);
  }
  const key=i=>JSON.stringify([i.product_key??i.art_id,i.name,i.quantity_unit||"unknown"]);
  function dashboard(records,start,end){
    const all=filtered(records,start,end).slice().sort((a,b)=>a.receipt.purchased_at.localeCompare(b.receipt.purchased_at));
    const groups=new Map(),months=new Map(),discounts=[];
    const stats={total_cents:0,receipts:all.length,reconciled:0,review:0,unique_codes:0,variants:0,lines:0,discount_cents:0,deposit_return_cents:0,absolute_delta_cents:0};
    for(const {receipt:r,items,adjustments} of all){
      stats.total_cents+=r.total_cents;stats.reconciled+=r.status==="ok"?1:0;stats.review+=r.status!=="ok"?1:0;stats.lines+=items.length;stats.absolute_delta_cents+=Math.abs(r.delta_cents);
      const month=r.purchased_at.slice(0,7)||"unknown",v=months.get(month)||{month,total_cents:0,receipts:0};v.total_cents+=r.total_cents;v.receipts++;months.set(month,v);
      for(const a of adjustments)if(a.amount_cents<0){if(a.kind==="discount")stats.discount_cents-=a.amount_cents;if(a.kind==="deposit_return")stats.deposit_return_cents-=a.amount_cents;}
      for(const i of items)if(i.kind==="product"&&(i.art_id||i.product_key)){const k=key(i);if(!groups.has(k))groups.set(k,[]);groups.get(k).push({...i,...r});}
    }
    const products=[];
    for(const list of groups.values()){
      const first=list[0],trusted=list.filter(i=>i.status==="ok"&&Number(i.quantity)>0&&i.net_unit_cents!=null),last=trusted.at(-1),prices=trusted.map(i=>i.net_unit_cents);
      products.push({art_id:first.art_id,...(first.product_key?{product_key:first.product_key,retailer:"edeka"}:{}),name:first.name,unit:first.quantity_unit||"unknown",quantity:sumQuantity(list),receipts:new Set(list.map(r=>r.receipt_id)).size,lines:list.length,spent_cents:list.reduce((s,r)=>s+r.net_cents,0),last_cents:last?.net_unit_cents??null,last_before_cents:last?.unit_cents??null,latest:last?.purchased_at??null,min_cents:prices.length?prices.reduce((a,b)=>Math.min(a,b)):null,max_cents:prices.length?prices.reduce((a,b)=>Math.max(a,b)):null});
    }
    stats.unique_codes=new Set(products.map(p=>p.product_key??p.art_id)).size;stats.variants=products.length;
    return {stats,products:products.sort((a,b)=>b.spent_cents-a.spent_cents||a.name.localeCompare(b.name)),receipts:all.map(x=>x.receipt).reverse(),months:[...months.values()].sort((a,b)=>a.month.localeCompare(b.month))};
  }
  function history(records,art,name,unit,start,end){
    return filtered(records,start,end).flatMap(({receipt:r,items})=>items.filter(i=>i.kind==="product"&&(i.art_id||i.product_key)===art&&i.name===name&&(i.quantity_unit||"unknown")===unit).map(i=>({...i,purchased_at:r.purchased_at,store_id:r.store_id,store_name:r.store_name,store_label:r.store_label,account_id:r.account_id,account_label:r.account_label,status:r.status}))).sort((a,b)=>a.purchased_at.localeCompare(b.purchased_at));
  }
  // The horizontal axis represents consecutive purchases, not elapsed days.
  // Allocate enough real pixels for every date even when the chart scrolls.
  function priceHistoryLayout(history,availableWidth=640){
    const prices=history.filter(h=>h.status==="ok"&&Number.isFinite(h.net_unit_cents));
    if(!prices.length)return null;
    const parts=prices.map(h=>/^(\d{4})-(\d{2})-(\d{2})/.exec(String(h.purchased_at||"")));
    const multiYear=new Set(parts.filter(Boolean).map(m=>m[1])).size>1;
    const labels=parts.map(m=>m?m[3]+"."+m[2]+(multiYear?"."+m[1].slice(-2):""):"—");
    const left=68,right=multiYear?35:27,spacing=multiYear?65:48;
    const viewport=Number.isFinite(availableWidth)&&availableWidth>0?Math.floor(availableWidth):640;
    const width=Math.max(280,viewport,left+right+(prices.length-1)*spacing);
    const min=prices.reduce((m,h)=>Math.min(m,h.net_unit_cents),Infinity);
    const max=prices.reduce((m,h)=>Math.max(m,h.net_unit_cents),-Infinity);
    const span=width-left-right;
    const points=prices.map((h,i)=>({
      x:left+(prices.length===1?span/2:span*i/(prices.length-1)),
      y:max===min?63:20+(max-h.net_unit_cents)/(max-min)*85,
      label:labels[i],date:String(h.purchased_at||""),price:h.net_unit_cents
    }));
    return {width,height:151,min,max,points};
  }
  function unpack(payload){const list=Array.isArray(payload)?payload:Array.isArray(payload?.receipts)?payload.receipts:[payload];if(!list.length||list.length>10000)throw Error("Нужно от 1 до 10000 чеков в файле.");return list;}
  return {parse,dashboard,history,unpack,cents,quantity,withStore,stores,priceHistoryLayout};
})();
if(typeof module!=="undefined"&&module.exports)module.exports=RetailEngine;

