/* Pure catalog matching. Never coerce article codes to numbers. */
(function(root,factory){const api=factory();if(typeof module==="object"&&module.exports)module.exports=api;else root.RetailOfferModel=api;})(globalThis,function(){
  "use strict";
  function preferences(records){
    const map=new Map();
    for(const row of records){
      const r=row.receipt;
      for(const i of row.items||[]){
        if(i.kind!=="product"||typeof i.art_id!=="string"||!i.art_id)continue;
        let x=map.get(i.art_id);
        if(!x){x={receipts:new Set(),names:new Set(),prices:new Map()};map.set(i.art_id,x);}
        x.receipts.add(r.receipt_id);x.names.add(i.name);
        if(r.status!=="ok"||!(Number(i.quantity)>0)||!Number.isFinite(i.net_unit_cents))continue;
        const unit=i.quantity_unit||"unknown",old=x.prices.get(unit);
        if(!old||String(r.purchased_at)>=old.date)x.prices.set(unit,{date:String(r.purchased_at),price:i.net_unit_cents,name:i.name});
      }
    }
    return map;
  }
  function match(offer,prefs){
    const matched=(offer.productIds||[]).filter(id=>prefs.has(id)), receipts=new Set();
    for(const id of matched)for(const r of prefs.get(id).receipts)receipts.add(r);
    const unit=offer.symbol==="€/kg"?"kg":offer.symbol==="€"?"piece":null;
    const one=offer.productIds?.length===1&&matched.length===1?prefs.get(matched[0]):null;
    const last=one&&unit?one.prices.get(unit)||null:null;
    // A group offer, variant weights, multi-buy or percent-only offer is not
    // directly comparable with a single purchased item. The old price is never
    // treated as the user's own price or automatically as the normal price.
    const variant=/(?:\d\s*\/\s*\d|\bsortiment\b|\bverschiedene\b)/i.test([offer.title,offer.packaging,offer.pricePerUnit].join(" "));
    const conditions=/(?:\bab\s+\d|\bje\s+\d+\s*\+|\d\s*\+\s*\d|\bnur\s+mit\b|\bbeim\s+kauf\b)/i.test([offer.discount,offer.packaging,offer.priceText].join(" "));
    const comparable=!!last&&one.names.size===1&&offer.type==="StoreSpecialPriceDiscount"&&Number.isFinite(offer.priceCents)&&!variant&&!conditions;
    return {matched,receipts:receipts.size,last,unit,comparable,delta:comparable?offer.priceCents-last.price:null};
  }
  function validity(offer,now=Date.now()){
    return Date.parse(offer.end)<now?"expired":Date.parse(offer.start)>now?"future":"active";
  }
  function splitByValidity(offers,now=Date.now()){
    const groups={active:[],future:[],expired:[]};
    for(const o of offers)groups[validity(o,now)].push(o);
    return groups;
  }
  function mergeArchive(existing,rows){
    const unique=new Map();
    for(const o of [...existing,...rows]){
      const key=JSON.stringify(o);
      if(!unique.has(key))unique.set(key,o);
    }
    return [...unique.values()];
  }
  return {preferences,match,validity,splitByValidity,mergeArchive};
});
