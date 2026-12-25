// A disposable projection of the currently authorized page. No persistence or network.
export function projectPage(role,rows,links=[]){
 const ids=new Map(rows.filter(r=>r.role===role&&(!r.expiresAt||r.expiresAt>Date.now())).map(r=>[r.id,r]));
 const edges=[];
 for(const row of ids.values()){
  for(const ref of [...(row.corrections||[]),...(row.graphRefs||[])]){
   const other=ids.get(ref.targetId);
   if(other&&other!==row&&other.version===ref.targetVersion)
    edges.push({a:row.id,b:other.id,type:ref.type});
  }
 }
 if(role==='codex')for(const link of links){
  const a=ids.get(link.from?.id),b=ids.get(link.to?.id);
  if(a&&b&&a!==b&&a.version===link.from.version&&b.version===link.to.version&&a.sources?.includes(link.evidence)&&
    ['related','cites','follows'].includes(link.type))edges.push({a:a.id,b:b.id,type:link.type,link});
 }
 return {nodes:[...ids.values()],edges};
}
