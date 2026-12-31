/* Small strict XML reader for the observed EDEKA SOAP responses. No DTD,
   external entities, browser DOM, or network access. Only text and elements. */
export function readXML(xml){
  if(typeof xml!=="string"||xml.length>1024*1024||/<!DOCTYPE|<!ENTITY/i.test(xml))throw Error("edeka_xml_invalid");
  const token=/<\?xml\s+[^?]*\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[A-Za-z_][\w.:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'"<>])*)?\s*\/?>|[^<]+/gy;
  const stack=[],roots=[];let pos=0,count=0;
  const chars=s=>s.replace(/&(#x[\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,(all,k)=>{
    if(k[0]==="#"){const n=k[1]==="x"?parseInt(k.slice(2),16):Number(k.slice(1));if(!Number.isInteger(n)||n<1||n>0x10ffff||(n>=0xd800&&n<=0xdfff))throw Error("edeka_xml_invalid");return String.fromCodePoint(n);}
    return {amp:"&",lt:"<",gt:">",quot:'"',apos:"'"}[k];
  });
  const add=s=>{if(stack.length)stack.at(-1).text+=s;else if(s.trim())throw Error("edeka_xml_invalid");};
  while(pos<xml.length){
    token.lastIndex=pos;const match=token.exec(xml);if(!match)throw Error("edeka_xml_invalid");
    const s=match[0];pos=token.lastIndex;if(++count>100000)throw Error("edeka_xml_invalid");
    if(s.startsWith("<?xml")||s.startsWith("<!--"))continue;
    if(s.startsWith("<![CDATA[")){add(s.slice(9,-3));continue;}
    if(s.startsWith("</")){const name=/^<\/([\w.:-]+)\s*>$/.exec(s)?.[1];if(!name||stack.pop()?.qname!==name)throw Error("edeka_xml_invalid");continue;}
    if(s.startsWith("<")){
      const name=/^<([\w.:-]+)/.exec(s)?.[1];if(!name||stack.length>=32)throw Error("edeka_xml_invalid");
      const node={qname:name,name:name.split(":").at(-1),children:[],text:""};
      (stack.length?stack.at(-1).children:roots).push(node);
      if(!s.endsWith("/>"))stack.push(node);
    }else{
      if(/&(?!(?:#x[\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);)/.test(s))throw Error("edeka_xml_invalid");
      add(chars(s));
    }
  }
  if(stack.length||roots.length!==1)throw Error("edeka_xml_invalid");return roots[0];
}
export const children=(n,name)=>n?.children?.filter(x=>x.name===name)||[];
export function one(n,name){const all=children(n,name);if(all.length!==1)throw Error("edeka_xml_invalid");return all[0];}
export function val(n,name){const all=children(n,name);if(all.length>1)throw Error("edeka_xml_invalid");return all[0]?.text||"";}
export function soapResponse(xml,action){const root=readXML(xml);if(root.name!=="Envelope")throw Error("edeka_xml_invalid");const body=one(root,"Body");if(children(body,"Fault").length)throw Error("edeka_soap_fault");return one(body,action+"Response");}
const escape=s=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&apos;"}[c]));
function fields(object){return Object.entries(object).map(([k,v])=>"<"+k+">"+(v&&typeof v==="object"?fields(v):escape(v))+"</"+k+">").join("");}
export function soapRequest(action,namespace,object){return '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Header/><soap:Body><n:'+action+' xmlns:n="'+namespace+'">'+fields(object)+'</n:'+action+'></soap:Body></soap:Envelope>';}

export function receiptList(xml){
  const data=one(soapResponse(xml,"getAllReceiptsByApp"),"receiptResponse");
  const rows=children(one(data,"receipts"),"receipt");
  if(rows.length>50)throw Error("edeka_format_changed");
  return rows.map(r=>{const id=val(r,"id"),date=val(r,"dateAndTime");if(!/^[1-9]\d{0,19}$/.test(id)||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(date))throw Error("edeka_format_changed");return {id,date};});
}
export function receiptDetail(xml,summary){
  const r=one(one(soapResponse(xml,"getFormattedReceipt"),"formattedReceiptResponse"),"formattedReceipt");
  if(val(r,"id")!==summary.id||val(r,"canceled")==="true")throw Error("edeka_format_changed");
  const currency=val(one(r,"currency"),"symbol");if(currency!=="€"&&currency!=="EUR")throw Error("edeka_format_changed");
  // Keep purchase rows and store metadata only. Exclude receipt footer,
  // tender details, phone, custom fields and all embedded account data.
  const rows=children(one(r,"lineItems"),"item");
  if(!rows.length||rows.length>1000)throw Error("edeka_format_changed");
  return {retailer:"edeka",id:summary.id,date:summary.date,totalAmount:val(r,"sum"),savedAmount:val(r,"savedAmount")||"0",
    store:{id:"edeka:"+val(r,"shopNativeId"),name:val(r,"shopName"),locality:val(r,"shopCity"),address:val(r,"shopStreet"),postalCode:val(r,"shopZipCode")},
    edekaLines:rows.map(x=>({lineType:val(x,"lineType"),leftSide:val(x,"leftSide"),rightSide:val(x,"rightSide")}))};
}
