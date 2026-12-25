/** Narrower external recall must not reuse a context that already saw old material. */
export function applyLibraryPrivacyUpgrade({data,soul,terminal,native,now=Date.now}){
 if(data.getSetting('codex-library-privacy-version',0)>=2)return;
 const oldAutomatic=soul.db('codex').prepare("SELECT payload FROM soul_entries WHERE status='active'").all().some(raw=>{const row=JSON.parse(raw.payload);return row.portable&&!row.generalApproval;});
 const oldSharing=data.getSetting('cross-group-memory-policy',{audience:'home-only'}).audience!=='home-only';
 const retired=[];
 if(oldAutomatic||oldSharing)for(const group of data.listGroups().filter(g=>g.kind==='temporary')){
  const scope={role:'codex',groupId:group.id,reason:'GPT整库升级收紧外群读取权限'};
  terminal.invalidate(scope);native.invalidate(scope);retired.push(group.id);
 }
 data.setSetting('codex-library-privacy-upgrade',{at:now(),retiredGroups:retired,reason:retired.length?'旧跨群读取可能已进入原生上下文，按权限收紧退役':'未发现需要收紧的旧外群读取'});
 data.setSetting('codex-library-privacy-version',2);
}
