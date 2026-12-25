import {anchor,packAnchor} from './recall-policy.mjs';
import {evidenceAllowed} from './retrieval-engine.mjs';
import {privateSignaturesForRole} from './retrieval-adapter.mjs';
import {personalContextDetails} from './personal-context.mjs';
import {roleNotes,libraryHome} from './role-memory-library.mjs';
/** One material builder for QQ and the local plugin; origin changes visibility, never identity. */
export function roleMemoryMaterials({data,memory,soul,policy},{role,groupId,projectId='',audience='qq',...scope}){
 const minimal=({refs,text})=>{
  return {cards:[],personal:{text:'',provenance:{}},privateMemory:{text,provenance:{memories:refs},truncated:false},
   extras:{text:'',version:'anchor-only',provenance:{},dependencies:[],historyDependencies:[],expiresAt:Infinity},
   formalDependencies:refs.map(ref=>soul.formalReference(ref,role)).filter(Boolean)};
 }
 const light=audience==='qq'&&scope.detailed===false;
 if(light&&String(groupId)===String(data.mainGroupId))return minimal(anchor({data,soul,policy},role,groupId,audience));
 if(light&&!data.getGroup(String(groupId))?.enabled)return minimal({refs:[],text:''});
 const access={role,groupId,audience,home:libraryHome(soul,role,groupId,audience),privateSignatures:privateSignaturesForRole(soul,role)};
 const allowedNote=note=>evidenceAllowed({...note,text:note.content,recordType:'memory',libraryType:note.role==='owner'?'card':note.libraryType,groupId:note.groupId||groupId,generalApproved:note.scope==='global',visibility:note.scope==='main'?'owner':undefined},access);
 const cards=soul.contextCards(role,groupId,audience).filter(allowedNote);
 if(light)return minimal(packAnchor(cards.filter(c=>c.scope==='global'&&!c.legacy&&c.role===role),role));
 if(libraryHome(soul,role,groupId,audience))for(const note of roleNotes(soul,{role,groupId,audience}).filter(note=>note.personaCore))cards.push({...note,kind:'core',scope:'main',sourceScope:note.scope});
 const personal=personalContextDetails({data,memory,policy,role,groupId,mainGroupId:data.mainGroupId,extraCards:cards});
 const privateMemory=memory.buildContextDetails({role,groupId,mainGroupId:data.mainGroupId,projectId,...scope,maxCharacters:8000,excludedIds:personal.excludedIds,excludeOwnerRelated:true,noteFilter:allowedNote,coreCards:cards.filter(c=>c.kind==='core')});
 const excludedIds=[...new Set([...(personal.excludedIds||[]),...(privateMemory.provenance.memories||[]).map(r=>r.id)])];
 const extras=scope.detailed===false?{text:'',version:'no-recall',provenance:{},dependencies:[],historyDependencies:[],expiresAt:Infinity}:soul.context({role,groupId,projectId,...scope,audience,excludedIds});
 extras.expiresAt=Math.min(extras.expiresAt??Infinity,...cards.flatMap(card=>(card.sourceRefs||[]).map(ref=>ref.expiresAt??Infinity)));
 const refs=[...(privateMemory.provenance.memories||[]),...(personal.provenance.profileCards||[]),...(personal.provenance.understandings||[]),...(extras.provenance.confirmedMemoryReferences||[])];
 if(personal.text&&data.getPersonal().text)refs.push({id:'legacy-personal',version:personal.provenance.personalVersion});
 const formalDependencies=[...new Map(refs.map(ref=>soul.formalReference(ref,role)).filter(Boolean).map(ref=>[ref.id,ref])).values()];
 return {cards,personal,privateMemory,extras,formalDependencies};
}
