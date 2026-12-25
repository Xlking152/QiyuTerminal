import {retrievalTerms} from './retrieval-engine.mjs';

/** Extract bounded, inspectable questions locally; never silently keep only the prefix. */
export function focusRetrievalQuery(value) {
  const original=String(value||'').normalize('NFKC').replace(/```[\s\S]*?```/g,' ').trim();
  const parts=original.split(/\n+|(?<=[。！？!?；;])\s*/u).map(s=>s.trim()).filter(Boolean);
  const scored=parts.map((text,index)=>({text,index,score:(/[？?]|哪|怎么|如何|为何|是否|什么时候|记得|之前|原话|提过|找|查/.test(text)?5:0)+(/[“「"].+[”」"]/.test(text)?2:0)+(/\d|codex|dsh|gpt/i.test(text)?1:0)+index/Math.max(1,parts.length)}));
  const limit=original.length<=600?16:3;
  const selected=scored.sort((a,b)=>b.score-a.score).slice(0,limit).sort((a,b)=>a.index-b.index).map(r=>r.text);
  const queries=[];let omitted=parts.length-selected.length;
  for(const text of selected){
    if(text.length<=600){queries.push(text);continue;}
    // Preserve distributed identifiers/quoted subjects when one unpunctuated input is huge.
    const anchors=[...text.matchAll(/[“「"]([^”」"\n]{2,180})[”」"]|\b[a-zA-Z][\w.-]{1,80}\b|\d{1,4}[年月日/.-]\d{1,2}(?:[月日/.-]\d{1,2})?/gu)].map(m=>m[1]||m[0]);
    const bands=Array.from({length:6},(_,index)=>text.slice(Math.floor(text.length*index/6),Math.floor(text.length*(index+1)/6)));
    const representatives=bands.flatMap(band=>retrievalTerms(band).slice(0,5));
    queries.push([...new Set([...anchors.slice(-24),...representatives])].join(' '));omitted++;
  }
  const bounded=[...new Set(queries.filter(Boolean))];
  return {text:bounded.join('\n'),queries:bounded,terms:retrievalTerms(bounded.join(' ')),reduced:original!==bounded.join('\n'),omitted,method:'local-question-and-anchor-extraction-v1'};
}
