export function materialCategory(item,kind){
 const name=String(item.filename||item.name||item.path||'').toLowerCase();
 if(/\.(?:psd|ai|fig|sketch|svg|blend|step|stl)$/.test(name))return '设计素材';
 if(/\.(?:py|[mc]?js|tsx?|css|html|cpp|cs|ps1|bat|sh|java|rs|go|c|h)$/.test(name))return '代码与工具';
 if(/\.(?:csv|tsv|xlsx?|jsonl?|parquet|mat|log)$/.test(name))return '数据与验收';
 if(/\.(?:pdf|docx?|txt|md|pptx?|rtf)$/.test(name))return '文档与规范';
 if(kind==='media'||/\.(?:png|jpe?g|webp|mp[34]|gif|wav|webm|mov)$/.test(name))return '媒体与附件';
 return '任务交付';
}
