const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Execute bridge probe checks sequentially with a stagger gap and 1 quiet retry per failure.
 * Keeps cold-starting Codex/DSH/AGY processes from competing for CPU/locks simultaneously.
 */
export async function runSequentialProbes({
  items,
  probeOne,
  onItemDone = () => {},
  gapMs = 600,
  retryDelayMs = 800,
  sleep = defaultSleep,
} = {}) {
  let okCount = 0;
  let retriedCount = 0;
  const fails = [];

  for (let i = 0; i < items.length; i++) {
    if (i > 0 && gapMs > 0) await sleep(gapMs);
    const item = items[i];
    let lastResult = null;
    let passed = false;
    let retried = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1) {
        retried = true;
        if (retryDelayMs > 0) await sleep(retryDelayMs);
      }
      try {
        const res = await probeOne(item, attempt);
        if (res?.ok) {
          passed = true;
          lastResult = res;
          break;
        }
        lastResult = res;
        if (res === false || res?.cancelled) break;
      } catch (err) {
        lastResult = { ok: false, detail: err?.message || '检查失败' };
      }
    }

    if (passed) {
      okCount++;
      if (retried) retriedCount++;
    } else {
      const detail = lastResult === false ? '已取消' : (lastResult?.detail || '检查未通过');
      fails.push({ item, detail });
    }
    try { onItemDone(item, { ok: passed, retried, detail: lastResult?.detail || '' }); } catch {}
  }

  return { okCount, retriedCount, fails };
}

// Separate native homes can probe concurrently. Keep shared clients and API
// origins in a single lane, including retries. Never save or transmit keys here.
function lane(item){
 const b=item.bindings.find(x=>x.id===item.selected);
 if(!b||b.legacy)return 'legacy';
 if(b.adapterId==='builtin.codex')return 'codex:'+item.id;
 if(b.adapterId==='local.api'){
  try{return 'api:'+new URL(b.url).origin}catch{return 'api'}
 }
 return b.adapterId;
}
export async function runBatchProbes({items,probeOne,onItemDone,sleep,retryDelayMs=800}){
 const lanes=new Map(),order=new Map();
 for(const item of items){
  if(order.has(item.id))continue;
  order.set(item.id,order.size);
  const key=lane(item);
  if(!lanes.has(key))lanes.set(key,[]);
  lanes.get(key).push(item);
 }
 const queue=[...lanes.values()],summary={okCount:0,retriedCount:0,fails:[]};
 async function worker(){
  while(queue.length){
   const list=queue.shift();
   const result=await runSequentialProbes({items:list,probeOne,onItemDone,gapMs:0,sleep,retryDelayMs});
   summary.okCount+=result.okCount;
   summary.retriedCount+=result.retriedCount;
   summary.fails.push(...result.fails);
  }
 }
 await Promise.all(Array.from({length:Math.min(3,queue.length)},worker));
 summary.fails.sort((a,b)=>order.get(a.item.id)-order.get(b.item.id));
 return summary;
}

/**
 * Start or reconnect QQ runtime accounts sequentially.
 * Waits until the previous account reaches `webReady` or `online` (up to `waitReadyMs`)
 * and enforces at least `gapMs` between launches; retries once on error.
 */
export async function runStaggeredQqStart({
  accounts,
  startOne,
  connectOne,
  readAccount,
  gapMs = 1500,
  waitReadyMs = 6000,
  pollMs = 400,
  retryDelayMs = 1000,
  sleep = defaultSleep,
  now = Date.now,
} = {}) {
  let started = 0;
  let reconnected = 0;
  const fails = [];
  let prevId = null;
  let prevStartedAt = 0;

  for (let i = 0; i < accounts.length; i++) {
    if (i > 0 && prevId) {
      const deadline = prevStartedAt + Math.max(gapMs, waitReadyMs);
      const minNext = prevStartedAt + gapMs;
      while (true) {
        const elapsed = now() - prevStartedAt;
        let ready = false;
        if (typeof readAccount === 'function') {
          try {
            const snap = await readAccount(prevId);
            ready = Boolean(snap?.webReady || snap?.online);
          } catch {}
        }
        if ((ready && elapsed >= gapMs) || now() >= deadline) break;
        const step = Math.max(50, Math.min(pollMs, (ready ? minNext : deadline) - now()));
        await sleep(step);
      }
    }

    const a = accounts[i];
    const shouldReconnect = Boolean(a.running && !a.online);
    prevId = a.id;
    prevStartedAt = now();
    let ok = false;
    let lastError = '';

    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt === 1 && retryDelayMs > 0) await sleep(retryDelayMs);
      try {
        if (shouldReconnect) await connectOne(a, attempt);
        else await startOne(a, attempt);
        ok = true;
        break;
      } catch (err) {
        lastError = err?.message || (shouldReconnect ? '补连失败' : '启动失败');
      }
    }

    if (ok) {
      if (shouldReconnect) reconnected++;
      else started++;
    } else {
      fails.push({ account: a, detail: lastError });
    }
  }

  return { started, reconnected, fails };
}
