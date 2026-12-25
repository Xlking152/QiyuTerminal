// The caller supplies a fixed first-party loader. Slot declarations are data
// only. No filename, URL or handler is ever resolved from an installed JSON.
export function managedSlot({load,onChange,onError}){
  let active;
  function close(){
    const prior=active;
    active=null;
    prior?.abort.abort();
  }
  function fail(current,error){
    if(current!==active)return;
    close();
    onError(error);
  }
  function render(activation,state){
    if(!activation){close();return}
    if(active?.activation===activation){
      active.state=state;
      try{active.view?.render(state)}catch(error){fail(active,error)}
      return;
    }
    close();
    const current=active={activation,state,abort:new AbortController()};
    current.pending=Promise.resolve().then(()=>active===current?load():null).then(mount=>{
      if(active!==current)return;
      current.view=mount(current.abort.signal);
      current.view.render(current.state);
      onChange();
    }).catch(error=>fail(current,error));
  }
  return {
    render,close,
    get settled(){return active?.pending},
    get ready(){return Boolean(active?.view)},
    action(name){const actions=active?.view?.actions;return actions&&Object.hasOwn(actions,name)?actions[name]:undefined}
  };
}
