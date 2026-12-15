// Pure preview calculator. No network or order writes.
// Stock is keyed by warehouse + customer + SKU; quantities in mapped source UOM.
export function planRestock({customer, mappings, demands, stock, incomingStock={},allowCascade=true}) {
 const missingStock=new Set();const remaining=new Map(Object.entries(stock)), picks=[], receipts=[], pending=[], errors=[], incoming=new Map(Object.entries(incomingStock));
 const integer=(n)=>Number.isSafeInteger(n)&&n>=0;
 const key=(w,c,s)=>JSON.stringify([w,c,s]);
 const take=(ledger,w,c,s,n,uom,lines)=>{const k=key(w,c,s),available=ledger.get(k);if(!integer(available)){missingStock.add(k);throw Error('Missing stock: '+s);}const qty=Math.min(n,available);ledger.set(k,available-qty);if(qty)lines.push({warehouse:w,customer:c,sku:s,quantity:qty,uom});return n-qty;};
 const bulk=customer.bulk_customer, ec=customer.ecom_customer;
 const seen=new Set();
 for(const demand of demands){
  const sku=demand.sku,n=demand.quantity;
  if(!integer(n)||seen.has(sku)){errors.push({sku,reason:'Invalid or duplicate demand'});continue;}seen.add(sku);if(!n)continue;
  const m=mappings.find(x=>x.ecom_customer===ec&&x.ecom_sku===sku);
  if(!customer.restock_enabled||!m||!['standard','bundle'].includes(m.mapping_type)){errors.push({sku,reason:'Restock not configured'});continue;}
  const x=m.config,v=x.catalogue_validation;
  if(!v||!Array.isArray(v.issues)||v.issues.length){errors.push({sku,reason:'Catalogue review required'});continue;}
  const trial=new Map(remaining), future=new Map(incoming), lines=[], replenishment=[], incomingPicks=[];
  try{
   let output;
   if(m.mapping_type==='standard'){
    if(!integer(x.receiving_quantity)||!x.receiving_quantity)throw Error('Invalid conversion');
    const cartons=Math.ceil(n/x.receiving_quantity);
    let short=take(trial,'b2b',bulk,x.source_sku,cartons,x.source_uom,lines);
    if(short&&x.fallback_source_sku)short=take(trial,'b2b',bulk,x.fallback_source_sku,short,x.source_uom,lines);
    if(short)throw Error('Insufficient source cartons: '+short);
    output=cartons*x.receiving_quantity;
   }else{
    const inc=x.production_increment;if(!integer(inc)||!inc||!Array.isArray(x.components)||x.components.length<2)throw Error('Invalid bundle recipe');
    output=Math.ceil(n/inc)*inc;
    const internal=x.source_warehouse==='ecommerce';
    for(const a of x.components){
     const required=output*a.qty/a.units_per_source_carton;
     if(!integer(required)||!required)throw Error('Recipe requires partial source carton');
     let short=take(trial,internal?'ecommerce':'b2b',internal?ec:bulk,a.sku,required,internal?x.component_uom:'CTN',lines);
     if(short&&!internal){
      const fallback=mappings.find(z=>z.ecom_customer===ec&&z.mapping_type==='standard'&&z.config.source_sku===a.sku&&z.config.fallback_source_sku&&z.config.catalogue_validation?.issues?.length===0);
      if(fallback&&fallback.config.catalogue_validation?.issues?.length===0)short=take(trial,'b2b',bulk,fallback.config.fallback_source_sku,short,'CTN',lines);
     }
     if(short&&internal&&ec==='ORGANICA BEVERAGES ECOMMERCE'&&allowCascade){
      const k=key('ecommerce',ec,a.sku), reserved=Math.min(short,future.get(k)||0);
      if(reserved){future.set(k,(future.get(k)||0)-reserved);incomingPicks.push({warehouse:'ecommerce',customer:ec,sku:a.sku,quantity:reserved,uom:'UNIT'});short-=reserved;}
      if(!short)continue;
      const rule=customer.review_config, source=a.sku.replace(/-BULK$/,'-16'),pallets=Math.ceil(short/rule.output_4packs);
      const cartons=pallets*rule.pallet_cartons, transfer=[];
      if(take(trial,'b2b',bulk,source,cartons,'CTN',transfer))throw Error('Insufficient full B2B pallets: '+source);
      replenishment.push({source:transfer[0],receiving:{warehouse:'ecommerce',customer:ec,sku:a.sku,quantity:pallets*rule.output_4packs,uom:'UNIT'},required:short});
      future.set(k,(future.get(k)||0)+pallets*rule.output_4packs-short);
      incomingPicks.push({warehouse:'ecommerce',customer:ec,sku:a.sku,quantity:short,uom:'UNIT'});
      short=0;
     }
     if(short)throw Error('Insufficient component: '+a.sku+' ('+short+')');
    }
   }
   if(replenishment.length||incomingPicks.length){
    // Reserve existing components and proposed transfers for this preview; no assembly order until received.
    pending.push({sku,quantity:output,assemblyPicks:lines,incomingPicks,replenishment,reason:'Wait for component receipt'});
   }else{picks.push(...lines);receipts.push({warehouse:'ecommerce',customer:ec,sku,quantity:output,uom:x.receiving_uom||'CTN',requested:n});}
   for(const [k,v] of trial)remaining.set(k,v);
   for(const [k,v] of future)incoming.set(k,v);
  }catch(e){errors.push({sku,reason:e.message});}
 }
 const grouped=new Map();for(const line of picks){const k=key(line.warehouse,line.customer,line.sku);const prev=grouped.get(k);if(prev)prev.quantity+=line.quantity;else grouped.set(k,{...line});}
 return {picks:[...grouped.values()],receipts,pending,errors,missingStock:[...missingStock],remaining:Object.fromEntries(remaining),incomingRemaining:Object.fromEntries(incoming),previewOnly:true};
}
