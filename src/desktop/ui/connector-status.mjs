// A declarative Connector must never unlock the bundled account controls.
export const bundledId='qiyu.connector.qq';
export function channelRunning(state){
 return state?.service==='connected'&&state.extensions?.some(e=>
   e.id===bundledId&&e.type==='Connector'&&e.installed===true&&e.running===true)===true;
}

export function channelActivation(state){
 if(!channelRunning(state))return null;
 const row=state.extensions.find(e=>e.id===bundledId);
 if(!state.extensionSlots?.some(s=>s.id===bundledId&&s.type==='Connector'&&s.slot==='connection'))return null;
 return row.activation||null;
}
