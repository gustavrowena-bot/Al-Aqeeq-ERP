/* ============================= STORAGE ============================= */
const STORE_KEY = 'mrp_state_v2';
let state = null;
let saveTimer = null;

function blankState(){
  return { items:{}, recipes:{}, workers:{}, admins:{}, orders:{}, jobs:{}, requests:{}, schedule:{}, categories:{}, txlog:[], seq:1, initialized:false };
}
function nid(prefix){ state.seq=(state.seq||1)+1; return prefix+'-'+state.seq.toString(36); }

const SESSION_KEY = 'floor_ledger_session';
function saveSession(){
  try{
    localStorage.setItem(SESSION_KEY, JSON.stringify({ role: ui.role, adminId: ui.adminId, workerId: ui.workerId }));
  }catch(e){ /* localStorage unavailable — session just won't persist, non-fatal */ }
}
function clearSession(){
  try{ localStorage.removeItem(SESSION_KEY); }catch(e){}
}
function restoreSession(){
  let saved;
  try{ saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); }catch(e){ saved = null; }
  if(!saved) return;
  if(saved.role==='admin' && saved.adminId && state.admins[saved.adminId]){
    ui.role='admin'; ui.adminLoggedIn=true; ui.adminId=saved.adminId;
  } else if(saved.role==='worker' && saved.workerId && state.workers[saved.workerId]){
    ui.role='worker'; ui.workerLoggedIn=true; ui.workerId=saved.workerId;
  } else {
    clearSession(); // stale reference (admin/worker was removed) — drop it
  }
}

async function loadState(){
  let res;
  try{
    res = await window.storage.get(STORE_KEY, true);
  }catch(e){
    // A genuinely failed request (network blip, timeout, transient 500) —
    // NOT the same as "no data exists yet". Do not fall back to a blank/
    // reseeded state here: that state would look normal, and the next
    // save would silently overwrite the real saved data with it. Show an
    // explicit retry instead of guessing.
    console.error('loadState: failed to reach storage', e);
    document.getElementById('layout').innerHTML =
      '<div class="card" style="margin:24px;max-width:480px;">' +
      '<h3 style="color:var(--red);">Couldn\'t load your data</h3>' +
      '<p class="hint" style="margin:8px 0 14px;">The connection to the database failed. ' +
      'Nothing has been changed or overwritten — it\'s safe to just retry.</p>' +
      '<button class="btn primary" onclick="location.reload()">Retry</button></div>';
    return;
  }
  try{
    state = res && res.value ? JSON.parse(res.value) : blankState();
  }catch(e){
    console.error('loadState: saved data is corrupted', e);
    document.getElementById('layout').innerHTML =
      '<div class="card" style="margin:24px;max-width:480px;">' +
      '<h3 style="color:var(--red);">Saved data looks corrupted</h3>' +
      '<p class="hint" style="margin:8px 0 14px;">This needs a look before continuing — nothing has been overwritten.</p></div>';
    return;
  }
  // seedDemo() resets `state` internally (state = blankState(); ...), so it
  // must run BEFORE the admin migration below — otherwise, on a brand-new
  // empty store, seeding would wipe out the default admin we just created.
  if((!state.items || Object.keys(state.items).length===0) && !state.initialized){ seedDemo(); }
  if(!state.admins || Object.keys(state.admins).length===0){
    // upgrade path for states saved before multi-admin existed
    state.admins = { 'admin-default': { id:'admin-default', name:'Admin', password: state.adminPassword || 'admin123' } };
  }
  if(!state.schedule) state.schedule = {}; // upgrade path for states saved before scheduling existed
  if(!state.categories || Object.keys(state.categories).length===0){
    // starter set — fully editable/deletable, just avoids an empty palette on first use
    state.categories = {
      'cat-cutting':  { id:'cat-cutting',  name:'Cutting',  color:'#F2B705' },
      'cat-assembly': { id:'cat-assembly', name:'Assembly', color:'#5B9BB0' },
      'cat-packing':  { id:'cat-packing',  name:'Packing',  color:'#5FA777' },
      'cat-cleaning': { id:'cat-cleaning', name:'Cleaning', color:'#9B7FD4' },
      'cat-other':    { id:'cat-other',    name:'Other',    color:'#8A9096' },
    };
  }
  Object.values(state.jobs).forEach(j=>{ if(!j.scheduleBlocks) j.scheduleBlocks = []; }); // upgrade path for jobs created before scheduling existed
  restoreSession();
  renderAll();
}
function queueSave(){
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async ()=>{
    try{ await window.storage.set(STORE_KEY, JSON.stringify(state), true); }
    catch(e){ toast('Save failed — changes may not persist.', true); }
  }, 250);
}
function log(text){
  state.txlog.unshift({ts:new Date().toLocaleString(), text});
  if(state.txlog.length>400) state.txlog.length=400;
}

function todayStr(){ return new Date().toISOString().slice(0,10); }

function timeToMinutes(hhmm){ const [h,m] = hhmm.split(':').map(Number); return h*60+m; }
function minutesToLabel(mins){
  const h = Math.floor(mins/60), m = mins%60;
  const ap = h>=12 ? 'PM':'AM'; const h12 = h%12===0?12:h%12;
  return `${h12}:${String(m).padStart(2,'0')} ${ap}`;
}
function minutesToHHMM(mins){
  mins = Math.max(0, Math.min(23*60+59, mins));
  const h = Math.floor(mins/60), m = mins%60;
  return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`;
}

function saveTask(task){
  // task: {id?, workerId, date, startTime, endTime, title, recipeId, detail, notes, producedQty, producedUnit}
  if(task.endTime<=task.startTime){ return {ok:false, error:'End time must be after start time.'}; }
  if(!task.title || !task.title.trim()){ return {ok:false, error:'Title is required.'}; }
  if(task.id){
    const existing = state.schedule[task.id];
    if(!existing) return {ok:false, error:'Task not found.'};
    Object.assign(existing, task);
  } else {
    task.id = nid('task');
    state.schedule[task.id] = task;
  }
  log(`Scheduled: ${task.title} — ${state.workers[task.workerId]?state.workers[task.workerId].name:'?'} ${task.startTime}-${task.endTime} on ${task.date}.`);
  queueSave();
  return {ok:true, id:task.id};
}
// Handles assigning ONE task to MULTIPLE workers at once. If editing an
// existing task, the first selected worker updates that same record (so
// its history/id is preserved); any additional selected workers get their
// own new copy of the same task. Each worker still logs their own output
// independently — this just avoids re-typing the same task N times.
function saveTaskForWorkers(taskBase, workerIds){
  if(!workerIds || workerIds.length===0) return {ok:false, error:'Select at least one worker.'};
  const results = [];
  workerIds.forEach((wid, idx)=>{
    const useExistingId = idx===0 && taskBase.id;
    const payload = Object.assign({}, taskBase, { workerId: wid, id: useExistingId ? taskBase.id : null });
    const res = saveTask(payload);
    results.push(res);
  });
  const failed = results.find(r=>!r.ok);
  if(failed) return failed;
  return {ok:true, ids:results.map(r=>r.id)};
}
// Creates a brand-new item on the fly (used when a task produces something
// not yet in the system). Returns the new item's id.
function createItemQuick(name, type, unit){
  const id = nid('item');
  state.items[id] = { id, name, type: type||'component', family:name, variant:'', unit: unit||'pcs', qty:0, category:'' };
  log(`New item created from task logging: ${name} (${type||'component'}).`);
  return id;
}

// Logging output on a task has three possible effects, depending on how
// the task is set up:
//  - recipeId set  → real production, identical math to completeJob(): the
//    recipe's inputs are deducted (respecting the same stock-reservation
//    rules Jobs already use) and the recipe's output item is credited.
//  - outputItemId set (no recipe) → that item's stock is simply credited —
//    there's no known BOM for it yet, so nothing is deducted.
//  - neither set → purely descriptive (e.g. "Cleaning"); no inventory effect.
function logTaskOutput(taskId, qty){
  const t = state.schedule[taskId];
  if(!t) return {ok:false, error:'Task not found.'};
  if(isNaN(qty) || qty<0) return {ok:false, error:'Enter a valid quantity.'};

  if(t.recipeId && state.recipes[t.recipeId]){
    const r = state.recipes[t.recipeId];
    if(r.isCutting){
      return {ok:false, error:'This task is linked to a cutting recipe — log cutting runs from the Jobs tab instead, since cutting needs a beams-used entry too.'};
    }
    for(const inp of r.inputs){
      const avail = availableQty(inp.itemId);
      const needed = inp.qty*qty;
      if(needed>avail){
        const itemName = state.items[inp.itemId]?state.items[inp.itemId].name:inp.itemId;
        return {ok:false, error:`Not enough ${itemName} — need ${needed}, only ${avail} available.`};
      }
    }
    r.inputs.forEach(inp=>{ state.items[inp.itemId].qty -= inp.qty*qty; });
    state.items[r.outputItemId].qty += qty;
    t.producedQty = qty;
    log(`${t.title} (${state.workers[t.workerId]?state.workers[t.workerId].name:'?'}): +${qty} ${state.items[r.outputItemId].name} — inputs deducted per recipe.`);
  } else if(t.outputItemId && state.items[t.outputItemId]){
    state.items[t.outputItemId].qty += qty;
    t.producedQty = qty;
    log(`${t.title} (${state.workers[t.workerId]?state.workers[t.workerId].name:'?'}): +${qty} ${state.items[t.outputItemId].name} added to stock.`);
  } else {
    t.producedQty = qty;
    log(`${t.title} (${state.workers[t.workerId]?state.workers[t.workerId].name:'?'}): logged ${qty}${t.producedUnit?' '+t.producedUnit:''} — descriptive only, no linked item.`);
  }
  queueSave();
  return {ok:true};
}

// Reverses exactly what logTaskOutput did, then clears the logged qty —
// lets a mistake be corrected instead of stacking double-counted stock.
function clearTaskOutput(taskId){
  const t = state.schedule[taskId];
  if(!t || t.producedQty===null || t.producedQty===undefined) return {ok:false, error:'Nothing logged yet.'};
  const qty = t.producedQty;
  if(t.recipeId && state.recipes[t.recipeId]){
    const r = state.recipes[t.recipeId];
    r.inputs.forEach(inp=>{ if(state.items[inp.itemId]) state.items[inp.itemId].qty += inp.qty*qty; });
    if(state.items[r.outputItemId]) state.items[r.outputItemId].qty -= qty;
  } else if(t.outputItemId && state.items[t.outputItemId]){
    state.items[t.outputItemId].qty -= qty;
  }
  t.producedQty = null;
  log(`${t.title}: output log cleared, inventory reversed.`);
  queueSave();
  return {ok:true};
}
function deleteTask(taskId){
  const t = state.schedule[taskId];
  if(!t) return false;
  delete state.schedule[taskId];
  log(`Schedule task deleted: ${t.title}`);
  queueSave();
  return true;
}

function saveCategory(cat){
  // cat: {id?, name, color}
  if(!cat.name || !cat.name.trim()) return {ok:false, error:'Name is required.'};
  if(!cat.color) cat.color = '#8A9096';
  if(cat.id){
    const existing = state.categories[cat.id];
    if(!existing) return {ok:false, error:'Category not found.'};
    existing.name = cat.name.trim(); existing.color = cat.color;
  } else {
    cat.id = nid('cat');
    cat.name = cat.name.trim();
    state.categories[cat.id] = cat;
  }
  queueSave();
  return {ok:true, id:cat.id};
}
function deleteCategory(catId){
  if(!state.categories[catId]) return false;
  delete state.categories[catId];
  // tasks referencing this category just fall back to uncategorized (grey) — not deleted
  Object.values(state.schedule).forEach(t=>{ if(t.categoryId===catId) t.categoryId = null; });
  queueSave();
  return true;
}

function changeAdminPassword(){
  const admin = state.admins[ui.adminId];
  if(!admin){ toast('Sign in again to change your password.', true); return; }
  const current = prompt('Enter your current password to confirm:');
  if(current===null) return;
  if(current!==admin.password){ toast('Incorrect current password.', true); return; }
  const next = prompt('Enter your new password (min 4 characters):');
  if(next===null) return;
  if(next.trim().length<4){ toast('Password too short — use at least 4 characters.', true); return; }
  admin.password = next.trim();
  log(`Admin password changed — ${admin.name}.`);
  queueSave();
  toast('Password updated.');
}

function clearAllData(){
  if(!confirm('This permanently deletes every item, recipe, order, job, request, and worker. This cannot be undone. Continue?')) return;
  const keepAdmins = state.admins;
  const keepAdminId = ui.adminId;
  state = blankState();
  state.initialized = true; // prevents demo data from silently coming back on next load
  if(keepAdmins) state.admins = keepAdmins;
  log('All data cleared by admin — ready for a fresh import.');
  queueSave();
  ui = { role:'admin', tab:'log', workerId:null, workerLoggedIn:false, workerLoginError:'', adminLoggedIn:true, adminId:keepAdminId, adminLoginError:'',
    recipeSearch:'', recipeFamily:'all', recipeCategory:'all', recipeCollapsed:{},
    invSearch:'', invType:'all', invCategory:'all', invFamily:'all', invSortKey:'name', invSortDir:'asc',
    invBuildProductId:null, invBuildQty:1, invBuildDismissed:false, jobsStatus:'active', jobsFrom:'', jobsTo:'',
    reportsFrom: new Date(Date.now()-6*24*60*60*1000).toISOString().slice(0,10), reportsTo: new Date().toISOString().slice(0,10), reportsView:'overview', scheduleDate: new Date().toISOString().slice(0,10) };
  renderAll();
  toast('All data cleared.');
}

/* ============================= SEED DEMO DATA ============================= */
function seedDemo(){
  state = blankState();
  state.initialized = true;
  const mkItem = (id,name,type,family,variant,unit,qty,category)=>{ state.items[id]={id,name,type,family,variant,unit,qty,category:category||''}; };

  mkItem('beam-6m','Beam 6m','raw','Beam','6m','pcs',24);

  const railLens = [2,3,4,5,6,7,8,9];
  const railStock = {2:0,3:6,4:6,5:4,6:2,7:0,8:0,9:0};
  railLens.forEach(l=> mkItem(`rail-${l}m`, `Rail ${l}m`, 'component','Rail',`${l}m`,'pcs',railStock[l]||0));

  mkItem('rung-std','Rung','component','Rung','Standard','pcs',40);

  const punchedLens = [3,4,5,6];
  punchedLens.forEach(l=> mkItem(`rail-${l}m-punched`, `Rail ${l}m (punched)`, 'component','Punched Rail',`${l}m`,'pcs',0));

  const steps = [2,3,4,5];
  const railForStep = {2:3,3:4,4:5,5:6};
  steps.forEach(s=>{
    mkItem(`front-${s}step`, `Front Part ${s}-Step`, 'component','Front Part',`${s}-step`,'pcs',0,'Ladder');
    mkItem(`back-${s}step`, `Back Part ${s}-Step`, 'component','Back Part',`${s}-step`,'pcs',0,'Ladder');
    mkItem(`ladder-${s}step`, `Ladder ${s}-Step`, 'product','Ladder',`${s}-step`,'pcs',0,'Ladder');
  });

  const mkRecipe = (id,name,outputItemId,inputs,isCutting)=>{ state.recipes[id]={id,name,outputItemId,inputs,isCutting}; };

  mkRecipe('rc-cut','Cut Beam → Rail','rail-3m',[{itemId:'beam-6m',qty:1}], true);

  punchedLens.forEach(l=>{
    mkRecipe(`rc-punch-${l}m`, `Punch Rail ${l}m`, `rail-${l}m-punched`, [{itemId:`rail-${l}m`,qty:1}], false);
  });

  steps.forEach(s=>{
    const rl = railForStep[s];
    mkRecipe(`rc-front-${s}`, `Assemble Front Part ${s}-Step`, `front-${s}step`,
      [{itemId:`rail-${rl}m-punched`,qty:2},{itemId:'rung-std',qty:s}], false);
    mkRecipe(`rc-back-${s}`, `Assemble Back Part ${s}-Step`, `back-${s}step`,
      [{itemId:`rail-${rl}m-punched`,qty:2},{itemId:'rung-std',qty:s}], false);
    mkRecipe(`rc-ladder-${s}`, `Final Assembly — Ladder ${s}-Step`, `ladder-${s}step`,
      [{itemId:`front-${s}step`,qty:1},{itemId:`back-${s}step`,qty:1}], false);
  });

  const mkW=(id,name,pin)=>{ state.workers[id]={id,name,pin}; };
  mkW('w-1','Arun','1111'); mkW('w-2','Deepak','2222'); mkW('w-3','Faisal','3333');

  log('Demo dataset loaded — Rail (2–9m), Rung, Ladder (2–5 step) families with per-variant recipes.');
  queueSave();
}

/* ============================= FAMILY HELPERS ============================= */
function familyOf(item){ return (item.family && item.family.trim()) || item.name; }
function variantOf(item){ return (item.variant && item.variant.trim()) || 'Standard'; }
function categoryOf(item){ return (item.category && item.category.trim()) || 'Uncategorized'; }

function groupItemsByFamily(items){
  const groups = {};
  items.forEach(i=>{ const f=familyOf(i); (groups[f]=groups[f]||[]).push(i); });
  Object.values(groups).forEach(list=> list.sort((a,b)=> variantOf(a).localeCompare(variantOf(b), undefined, {numeric:true})));
  return groups;
}

/* Generic two-level cascade picker: pool = [{id,label,group}] */
function mkCascadeSelect(pool, selectedId, onChange){
  const wrap = document.createElement('div'); wrap.className='cascade';
  if(pool.length===0){ wrap.innerHTML='<span class="hint">No eligible items — create one in Inventory first.</span>'; return wrap; }
  const groups = {};
  pool.forEach(p=>{ (groups[p.group]=groups[p.group]||[]).push(p); });
  const groupNames = Object.keys(groups).sort();
  const selGroup = document.createElement('select');
  const selVariant = document.createElement('select');
  let curItem = pool.find(p=>p.id===selectedId) || pool[0];
  let curGroup = curItem ? curItem.group : groupNames[0];
  function fillGroup(){ selGroup.innerHTML = groupNames.map(g=>`<option value="${escapeHtml(g)}" ${g===curGroup?'selected':''}>${escapeHtml(g)}</option>`).join(''); }
  function fillVariant(){
    const opts = (groups[curGroup]||[]).slice().sort((a,b)=>a.label.localeCompare(b.label,undefined,{numeric:true}));
    selVariant.innerHTML = opts.map(o=>`<option value="${o.id}" ${curItem&&o.id===curItem.id?'selected':''}>${escapeHtml(o.label)}</option>`).join('');
  }
  fillGroup(); fillVariant();
  selGroup.onchange = ()=>{
    curGroup = selGroup.value;
    curItem = (groups[curGroup]||[])[0];
    fillVariant();
    if(curItem) onChange(curItem.id);
  };
  selVariant.onchange = ()=>{
    curItem = pool.find(p=>p.id===selVariant.value);
    if(curItem) onChange(curItem.id);
  };
  wrap.appendChild(selGroup); wrap.appendChild(selVariant);
  return wrap;
}
function itemPool(items){ return items.map(i=>({id:i.id, label:variantOf(i), group:familyOf(i)})); }
function recipePool(recipes){
  return recipes.map(r=>{
    const out = state.items[r.outputItemId];
    return {id:r.id, label:r.name, group: out?familyOf(out):'Other'};
  });
}

/* ============================= BOM ENGINE ============================= */
function recipeForOutput(itemId){ return Object.values(state.recipes).find(r=>r.outputItemId===itemId) || null; }

function itemInUseReason(itemId){
  if(recipeForOutput(itemId)) return 'a recipe outputs this item';
  if(Object.values(state.recipes).some(r=>r.inputs.some(inp=>inp.itemId===itemId))) return 'a recipe uses this item as an input';
  if(Object.values(state.jobs).some(j=>{ const r=j.recipeSnapshot; return r && (r.outputItemId===itemId || r.inputs.some(inp=>inp.itemId===itemId)); })) return 'a job references this item';
  return null;
}

// How much of an item is already committed to OTHER open (non-done) assembly
// jobs' remaining work. Cutting jobs aren't included — their material draw
// is decided per cutting run, not reserved in advance.
// Reservation totals are cached per render (invalidated at the top of
// renderAll) since this gets queried once per input per job per render —
// recomputing a full job scan every single call gets expensive as job
// counts grow.
let _reservedCache = null;
function computeReservedCache(){
  const cache = {};
  Object.values(state.jobs).forEach(j=>{
    if(j.status==='done') return;
    const r = j.recipeSnapshot;
    if(!r || r.isCutting) return;
    const remaining = j.targetQty - j.completedQty;
    if(remaining<=0) return;
    r.inputs.forEach(inp=>{ cache[inp.itemId] = (cache[inp.itemId]||0) + inp.qty*remaining; });
  });
  return cache;
}
function reservedQty(itemId, excludeJobId){
  if(!_reservedCache) _reservedCache = computeReservedCache();
  let total = _reservedCache[itemId] || 0;
  if(excludeJobId){
    const job = state.jobs[excludeJobId];
    if(job && job.status!=='done'){
      const r = job.recipeSnapshot;
      if(r && !r.isCutting){
        const remaining = job.targetQty - job.completedQty;
        if(remaining>0){ r.inputs.forEach(inp=>{ if(inp.itemId===itemId) total -= inp.qty*remaining; }); }
      }
    }
  }
  return Math.max(0, total);
}
function availableQty(itemId, excludeJobId){
  const item = state.items[itemId];
  if(!item) return 0;
  return Math.max(0, item.qty - reservedQty(itemId, excludeJobId));
}
// Cumulative amount of a raw item consumed across all jobs, ever — derived
// from job history so it stays accurate through undos automatically.
function materialUsedTotal(itemId){
  let total = 0;
  Object.values(state.jobs).forEach(j=>{
    (j.history||[]).forEach(entry=>{
      if(entry.type==='complete'){ entry.inputsUsed.forEach(u=>{ if(u.itemId===itemId) total+=u.qty; }); }
      else if(entry.type==='cut'){ if(entry.rawItemId===itemId) total += entry.beamsUsed; }
    });
  });
  return total;
}

function explodeOrder(productItemId, orderQty){
  // Classic low-level-coded MRP netting: process the tree top-down, and
  // only push demand onto an item's own inputs for the SHORTFALL that
  // remains after checking that item's stock — not its raw gross demand.
  // This stops phantom jobs for sub-components (e.g. rails, beams) when
  // the parent (e.g. front/back parts) already has enough stock on hand.
  const lowLevel = {};
  function computeLevels(itemId, level){
    lowLevel[itemId] = Math.max(lowLevel[itemId]||0, level);
    const r = recipeForOutput(itemId);
    if(r && !r.isCutting){ r.inputs.forEach(inp=> computeLevels(inp.itemId, level+1)); }
  }
  computeLevels(productItemId, 0);

  const grossDemand = {}; grossDemand[productItemId] = orderQty;
  const plan = [];
  Object.keys(lowLevel).sort((a,b)=>lowLevel[a]-lowLevel[b]).forEach(itemId=>{
    const item = state.items[itemId]; if(!item) return;
    const need = grossDemand[itemId]||0;
    const have = availableQty(itemId), net = Math.max(0, need-have);
    const recipe = recipeForOutput(itemId);
    plan.push({itemId, need, have, net, recipe});
    if(net>0 && recipe && !recipe.isCutting){
      recipe.inputs.forEach(inp=>{ grossDemand[inp.itemId] = (grossDemand[inp.itemId]||0) + inp.qty*net; });
    }
  });
  return plan;
}

function createJob(recipeId, targetQty, orderId){
  const r = state.recipes[recipeId];
  const job = {
    id: nid('job'), recipeId, orderId: orderId||null,
    targetQty, completedQty:0, materialUsed:0, assignedWorkerId:null, status:'open',
    isCutting: !!r.isCutting, createdAt:new Date().toISOString(),
    recipeSnapshot: JSON.parse(JSON.stringify(r)), // versioned: this job always executes against these numbers
    scheduleBlocks: [], // {id, workerId, date, startTime, endTime} — what puts this job on the Schedule grid
    history: []
  };
  state.jobs[job.id]=job;
  return job;
}

// Adding/removing a schedule block is what makes "assign a worker with a
// time constraint" show up on the Schedule tab automatically — the grid
// reads directly from job.scheduleBlocks, there's no separate copy to keep
// in sync. Multiple blocks on one job (different workers, same or
// different times) is how co-working a job is represented.
function addJobScheduleBlock(jobId, workerId, date, startTime, endTime){
  const job = state.jobs[jobId];
  if(!job) return {ok:false, error:'Job not found.'};
  if(endTime<=startTime) return {ok:false, error:'End time must be after start time.'};
  if(!job.scheduleBlocks) job.scheduleBlocks = [];
  const block = {id:nid('sblk'), workerId, date, startTime, endTime};
  job.scheduleBlocks.push(block);
  log(`Job ${job.id} scheduled: ${state.workers[workerId]?state.workers[workerId].name:'?'} ${startTime}-${endTime} on ${date}.`);
  queueSave();
  return {ok:true, id:block.id};
}
function updateJobScheduleBlock(jobId, blockId, patch){
  const job = state.jobs[jobId];
  if(!job) return {ok:false, error:'Job not found.'};
  const block = (job.scheduleBlocks||[]).find(b=>b.id===blockId);
  if(!block) return {ok:false, error:'Schedule block not found.'};
  const merged = Object.assign({}, block, patch);
  if(merged.endTime<=merged.startTime) return {ok:false, error:'End time must be after start time.'};
  Object.assign(block, patch);
  queueSave();
  return {ok:true};
}
function removeJobScheduleBlock(jobId, blockId){
  const job = state.jobs[jobId];
  if(!job) return false;
  job.scheduleBlocks = (job.scheduleBlocks||[]).filter(b=>b.id!==blockId);
  queueSave();
  return true;
}

function maxCompletable(job){
  const r = job.recipeSnapshot;
  const remaining = job.targetQty - job.completedQty;
  if(r.isCutting){
    const rawAvail = availableQty(r.inputs[0].itemId);
    return rawAvail>0 ? remaining : 0;
  }
  let maxByStock = Infinity;
  r.inputs.forEach(inp=>{
    const avail = availableQty(inp.itemId, job.id);
    maxByStock = Math.min(maxByStock, Math.floor(avail/inp.qty));
  });
  return Math.max(0, Math.min(remaining, maxByStock));
}

// Used from the worker's own completion buttons — if someone else is also
// scheduled on this job, offer to credit them too instead of silently only
// crediting whoever happened to click. No prompt at all if it's just you.
function creditWorkersForJob(job){
  const scheduled = new Set((job.scheduleBlocks||[]).map(b=>b.workerId));
  scheduled.add(ui.workerId);
  const others = Array.from(scheduled).filter(id=>id!==ui.workerId);
  if(others.length===0) return [ui.workerId];
  const otherNames = others.map(id=>state.workers[id]?state.workers[id].name:id).join(', ');
  const includeOthers = confirm(`${otherNames} ${others.length>1?'are':'is'} also scheduled on this job. Credit them too for this completion?`);
  return includeOthers ? Array.from(scheduled) : [ui.workerId];
}

function completeJob(jobId, qty, workerIds){
  const job = state.jobs[jobId];
  const r = job.recipeSnapshot;
  const cap = maxCompletable(job);
  qty = Math.min(qty, cap);
  if(qty<=0) return false;
  const inputsUsed = r.inputs.map(inp=>({itemId:inp.itemId, qty:inp.qty*qty}));
  inputsUsed.forEach(u=> state.items[u.itemId].qty -= u.qty);
  state.items[r.outputItemId].qty += qty;
  job.completedQty += qty;
  const wasDone = job.completedQty>=job.targetQty;
  if(wasDone) job.status='done';
  const wids = Array.isArray(workerIds) ? workerIds.filter(Boolean) : (workerIds?[workerIds]:[]);
  job.history.push({ts:new Date().toISOString(), type:'complete', qty, inputsUsed, outputItemId:r.outputItemId, outputQty:qty, closedJob:wasDone, workerIds:wids});
  const names = wids.map(id=>state.workers[id]?state.workers[id].name:id).join(' + ') || 'nobody credited';
  log(`Job ${job.id} (${r.name}): +${qty} ${state.items[r.outputItemId].name} completed by ${names}.`);
  queueSave();
  return true;
}

function submitCuttingRun(jobId, beamsUsed, outputs, scrapNote, workerIds){
  const job = state.jobs[jobId];
  const r = job.recipeSnapshot;
  const rawItemId = r.inputs[0].itemId;
  const rawItem = state.items[rawItemId];
  if(beamsUsed>rawItem.qty) return false;
  rawItem.qty -= beamsUsed;
  const appliedOutputs = [];
  outputs.forEach(o=>{ if(o.qty>0 && state.items[o.itemId]){ state.items[o.itemId].qty += o.qty; appliedOutputs.push({itemId:o.itemId, qty:o.qty}); } });
  // Progress toward the job's target is measured by pieces of the target
  // output produced, not by beams consumed — a beam can yield several
  // target pieces (or none, if this run was cutting a different length).
  const producedTarget = appliedOutputs.filter(o=>o.itemId===r.outputItemId).reduce((s,o)=>s+o.qty,0);
  job.completedQty += producedTarget;
  job.materialUsed = (job.materialUsed||0) + beamsUsed;
  const wasDone = job.completedQty>=job.targetQty;
  if(wasDone) job.status='done';
  const wids = Array.isArray(workerIds) ? workerIds.filter(Boolean) : (workerIds?[workerIds]:[]);
  job.history.push({ts:new Date().toISOString(), type:'cut', beamsUsed, rawItemId, outputs:appliedOutputs, producedTarget, note:scrapNote||'', closedJob:wasDone, workerIds:wids});
  log(`Job ${job.id} (cutting): -${beamsUsed} ${rawItem.name}; produced ${appliedOutputs.map(o=>o.qty+' '+state.items[o.itemId].name).join(', ')||'nothing'}.${scrapNote?' Note: '+scrapNote:''}`);
  queueSave();
  return true;
}

function undoLastEntry(jobId){
  const job = state.jobs[jobId];
  if(!job.history || job.history.length===0) return false;
  const entry = job.history.pop();
  if(entry.type==='complete'){
    entry.inputsUsed.forEach(u=>{ if(state.items[u.itemId]) state.items[u.itemId].qty += u.qty; });
    if(state.items[entry.outputItemId]) state.items[entry.outputItemId].qty -= entry.outputQty;
    job.completedQty -= entry.qty;
  } else if(entry.type==='cut'){
    if(state.items[entry.rawItemId]) state.items[entry.rawItemId].qty += entry.beamsUsed;
    entry.outputs.forEach(o=>{ if(state.items[o.itemId]) state.items[o.itemId].qty -= o.qty; });
    job.completedQty -= (entry.producedTarget||0);
    job.materialUsed = Math.max(0, (job.materialUsed||0) - entry.beamsUsed);
  }
  if(entry.closedJob) job.status='open';
  log(`Undo on job ${job.id}: reversed last entry, inventory rolled back.`);
  queueSave();
  return true;
}

function deleteJob(jobId){
  const job = state.jobs[jobId];
  if(!job) return false;
  (job.history||[]).slice().reverse().forEach(entry=>{
    if(entry.type==='complete'){
      entry.inputsUsed.forEach(u=>{ if(state.items[u.itemId]) state.items[u.itemId].qty += u.qty; });
      if(state.items[entry.outputItemId]) state.items[entry.outputItemId].qty -= entry.outputQty;
    } else if(entry.type==='cut'){
      if(state.items[entry.rawItemId]) state.items[entry.rawItemId].qty += entry.beamsUsed;
      entry.outputs.forEach(o=>{ if(state.items[o.itemId]) state.items[o.itemId].qty -= o.qty; });
    }
  });
  Object.values(state.orders).forEach(o=>{ o.jobIds = (o.jobIds||[]).filter(id=>id!==jobId); });
  const hadHistory = job.history && job.history.length>0;
  const name = job.recipeSnapshot.name;
  delete state.jobs[jobId];
  log(`Job ${jobId} (${name}) deleted.${hadHistory?' Inventory effects from its history were reversed.':''}`);
  queueSave();
  return true;
}

function setJobTargetQty(jobId, newQty){
  const job = state.jobs[jobId];
  if(!job || newQty<job.completedQty) return false;
  const old = job.targetQty;
  job.targetQty = newQty;
  job.status = job.completedQty>=job.targetQty ? 'done' : 'open';
  log(`Job ${jobId} target changed: ${old} → ${newQty}.`);
  queueSave();
  return true;
}

/* ============================= UI STATE ============================= */
let ui = { role:'admin', tab:'inventory', workerId:null, workerLoggedIn:false, workerLoginError:'', adminLoggedIn:false, adminId:null, adminLoginError:'',
  recipeSearch:'', recipeFamily:'all', recipeCategory:'all', recipeCollapsed:{},
  invSearch:'', invType:'all', invCategory:'all', invFamily:'all', invSortKey:'name', invSortDir:'asc',
  invBuildProductId:null, invBuildQty:1, invBuildDismissed:false,
  jobsStatus:'active', jobsFrom:'', jobsTo:'',
  reportsFrom: new Date(Date.now()-6*24*60*60*1000).toISOString().slice(0,10), reportsTo: new Date().toISOString().slice(0,10), reportsView:'overview', scheduleDate: new Date().toISOString().slice(0,10) };

function toast(msg, isErr){
  const root = document.getElementById('toast-root');
  const el = document.createElement('div'); el.className='toast'+(isErr?' err':''); el.textContent=msg;
  root.appendChild(el); setTimeout(()=>el.remove(), 3200);
}
document.getElementById('btn-admin').onclick = ()=>{ ui.role='admin'; ui.tab='inventory'; renderAll(); };
document.getElementById('btn-worker').onclick = ()=>{ ui.role='worker'; renderAll(); };

/* ============================= RENDER: ROOT ============================= */
function renderAll(){
  _reservedCache = null;
  document.getElementById('btn-admin').classList.toggle('active', ui.role==='admin');
  document.getElementById('btn-worker').classList.toggle('active', ui.role==='worker');
  renderTicker();
  const layout = document.getElementById('layout');
  // Capture these BEFORE clearing the DOM below — wiping layout.innerHTML
  // synchronously fires a native blur event on whatever's currently
  // focused, which would otherwise flip these flags to false right before
  // we check them, silently breaking focus restoration on every render.
  const wasRecipeSearchFocused = ui.recipeSearchFocused;
  const wasInvSearchFocused = ui.invSearchFocused;
  layout.innerHTML='';
  if(ui.role==='admin'){ layout.appendChild(renderAdmin()); }
  else{ layout.appendChild(renderWorker()); }
  if(ui.role==='admin' && ui.tab==='recipes' && wasRecipeSearchFocused){
    const si = layout.querySelector('.search-bar input');
    if(si){ si.focus(); const v=si.value; si.setSelectionRange(v.length, v.length); ui.recipeSearchFocused=true; }
  }
  if(ui.role==='admin' && ui.tab==='inventory' && wasInvSearchFocused){
    const si = layout.querySelector('.search-bar input');
    if(si){ si.focus(); const v=si.value; si.setSelectionRange(v.length, v.length); ui.invSearchFocused=true; }
  }
}
function renderTicker(){
  const low = Object.values(state.items).filter(i=> i.type!=='product' && lowStockThreshold(i));
  const wrap = document.getElementById('ticker-wrap'); const track = document.getElementById('ticker-track');
  if(low.length===0){ wrap.classList.add('hidden'); return; }
  wrap.classList.remove('hidden');
  const items = low.map(i=>`<span>${escapeHtml(i.name)} — ${i.type==='raw'?i.qty:availableQty(i.id)} ${i.unit} ${i.type==='raw'?'on hand':'available'}</span>`);
  track.innerHTML = items.join('') + items.join('');
}
function lowStockThreshold(item){ return availableQty(item.id) <= 3; }
function escapeHtml(s){ return String(s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* ============================= ADMIN SHELL ============================= */
function renderAdmin(){
  if(!ui.adminLoggedIn){ return renderAdminLogin(); }
  const wrap = document.createElement('div'); wrap.style.display='flex'; wrap.style.flex='1';
  const tabs = document.createElement('div'); tabs.className='tabs';

  const sessionBox = document.createElement('div'); sessionBox.style.cssText='padding:0 18px 12px;border-bottom:1px solid var(--line);margin-bottom:10px;';
  const currentAdmin = state.admins[ui.adminId];
  sessionBox.innerHTML = `<div class="hint" style="margin-bottom:6px;">Signed in as ${escapeHtml(currentAdmin?currentAdmin.name:'Admin')}</div>`;
  const signOutBtn = document.createElement('button'); signOutBtn.className='btn small ghost'; signOutBtn.textContent='Sign Out';
  signOutBtn.onclick = ()=>{ ui.adminLoggedIn=false; ui.adminId=null; clearSession(); renderAll(); };
  sessionBox.appendChild(signOutBtn);
  tabs.appendChild(sessionBox);

  const tabDefs = [
    ['inventory','Inventory', Object.keys(state.items).length],
    ['recipes','Recipes', Object.keys(state.recipes).length],
    ['orders','Orders', Object.keys(state.orders).length],
    ['jobs','Jobs', Object.values(state.jobs).filter(j=>j.status==='open').length],
    ['requests','Requests', Object.values(state.requests).filter(r=>r.status==='open').length],
    ['reports','Reports', null],
    ['schedule','Schedule', null],
    ['workers','Workers', Object.keys(state.workers).length],
    ['admins','Admins', Object.keys(state.admins).length],
    ['log','Activity Log', null],
  ];
  tabDefs.forEach(([key,label,count])=>{
    const b = document.createElement('button'); b.className = ui.tab===key?'active':'';
    b.innerHTML = label + (count?`<span class="count">${count}</span>`:'');
    b.onclick = ()=>{ ui.tab=key; renderAll(); };
    tabs.appendChild(b);
  });
  wrap.appendChild(tabs);
  const main = document.createElement('div'); main.className='main';
  const renderers = { inventory:renderInventoryPanel, recipes:renderRecipesPanel, orders:renderOrdersPanel, jobs:renderJobsPanel, requests:renderRequestsPanel, reports:renderReportsPanel, schedule:renderSchedulePanel, workers:renderWorkersPanel, admins:renderAdminsPanel, log:renderLogPanel };
  main.appendChild(renderers[ui.tab]());
  wrap.appendChild(main);
  return wrap;
}

function renderAdminLogin(){
  const wrap = document.createElement('div'); wrap.className='main'; wrap.style.width='100%';
  const box = document.createElement('div'); box.className='login-screen';
  const adminList = Object.values(state.admins);
  box.innerHTML = `<h2 style="margin-bottom:14px;">Admin Sign In</h2>
    <div class="card">
      <div class="hint mb">This console controls inventory, recipes, and orders — kept separate from the Worker Floor.</div>
      <div class="field"><label>Name</label><select id="admin-name">${adminList.map(a=>`<option value="${a.id}">${escapeHtml(a.name)}</option>`).join('')}</select></div>
      <div class="field"><label>Password</label><input type="password" id="admin-pw" maxlength="60" placeholder="••••••••"></div>
      ${ui.adminLoginError?`<div class="hint" style="color:var(--red);">${escapeHtml(ui.adminLoginError)}</div>`:''}
      <button class="btn primary" id="admin-submit" style="width:100%;margin-top:8px;">Sign In</button>
    </div>`;
  wrap.appendChild(box);
  setTimeout(()=>{
    const pwField = document.getElementById('admin-pw');
    const submit = ()=>{
      const aid = document.getElementById('admin-name').value;
      const admin = state.admins[aid];
      if(admin && pwField.value===admin.password){ ui.adminLoggedIn=true; ui.adminId=aid; ui.adminLoginError=''; saveSession(); renderAll(); }
      else { ui.adminLoginError='Incorrect password.'; renderAll(); }
    };
    document.getElementById('admin-submit').onclick = submit;
    pwField.addEventListener('keydown', e=>{ if(e.key==='Enter') submit(); });
    pwField.focus();
  },0);
  return wrap;
}

/* ---------- Inventory Panel (grouped by family) ---------- */
function itemMatchesSearch(i, q){
  if(!q) return true;
  q = q.toLowerCase();
  return i.name.toLowerCase().includes(q) || familyOf(i).toLowerCase().includes(q) ||
    variantOf(i).toLowerCase().includes(q) || categoryOf(i).toLowerCase().includes(q);
}
function compareItems(a,b,key,dir){
  let cmp;
  if(key==='qty'){ cmp = a.qty-b.qty; }
  else {
    const getters = {name:i=>i.name, category:categoryOf, family:familyOf, variant:variantOf, type:i=>i.type};
    const va = String(getters[key](a)), vb = String(getters[key](b));
    cmp = va.localeCompare(vb, undefined, {numeric:true});
  }
  return dir==='asc' ? cmp : -cmp;
}

function renderInventoryPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Inventory</h2><p>Search, filter, and sort however you need — by class, category, stage/type, or free text — regardless of which product line an item belongs to.</p></div>`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ New Item';
  addBtn.onclick = ()=>openItemModal();
  const importBtn = document.createElement('button'); importBtn.className='btn'; importBtn.textContent='⇪ Import from Excel'; importBtn.style.marginLeft='8px';
  importBtn.onclick = ()=>openImportExcelModal();
  const headBtns = document.createElement('div');
  headBtns.appendChild(addBtn); headBtns.appendChild(importBtn);
  head.appendChild(headBtns);
  el.appendChild(head);

  const allItems = Object.values(state.items);
  if(allItems.length===0){ el.appendChild(emptyState('No items yet','Add your first raw material, component, or product.')); return el; }

  // ---- Build Check: "what does it take to make N of this?" ----
  const buildCandidates = allItems.filter(i=>i.type==='product'||i.type==='component');
  if(buildCandidates.length>0){
    const buildCard = document.createElement('div'); buildCard.className='card';
    buildCard.innerHTML = `<h3>Check parts for a build</h3><div class="hint mb">Pick a product (or sub-assembly) and see everything it needs, all the way down to raw material, checked against current stock.</div>`;
    const row = document.createElement('div'); row.className='row'; row.style.alignItems='flex-end';
    const pickerWrap = document.createElement('div'); pickerWrap.style.flex='2';
    const pickerLabel = document.createElement('label'); pickerLabel.textContent='Product / assembly'; pickerWrap.appendChild(pickerLabel);
    const cascadeHolder = document.createElement('div'); pickerWrap.appendChild(cascadeHolder);
    cascadeHolder.appendChild(mkCascadeSelect(itemPool(buildCandidates), ui.invBuildProductId, id=>{ ui.invBuildProductId=id; renderAll(); }));
    row.appendChild(pickerWrap);
    const qtyWrap = document.createElement('div'); qtyWrap.style.flex='0 0 90px';
    qtyWrap.innerHTML = `<label>Qty</label>`;
    const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='1'; qtyInput.value=ui.invBuildQty;
    qtyInput.onchange = ()=>{ ui.invBuildQty = Math.max(1, parseInt(qtyInput.value)||1); renderAll(); };
    qtyWrap.appendChild(qtyInput);
    row.appendChild(qtyWrap);
    if(!ui.invBuildProductId && !ui.invBuildDismissed) ui.invBuildProductId = buildCandidates[0].id;
    if(ui.invBuildProductId){
      const clearBtn = document.createElement('button'); clearBtn.className='btn small ghost'; clearBtn.textContent='✕ Clear';
      clearBtn.style.flex='0 0 auto';
      clearBtn.onclick = ()=>{ ui.invBuildProductId=null; ui.invBuildDismissed=true; renderAll(); };
      row.appendChild(clearBtn);
    }
    buildCard.appendChild(row);

    if(ui.invBuildProductId){
      const plan = explodeOrder(ui.invBuildProductId, ui.invBuildQty);
      const shortages = plan.filter(p=>p.net>0);
      const banner = document.createElement('div'); banner.style.marginTop='12px';
      if(shortages.length===0){
        banner.innerHTML = `<div class="hint" style="color:var(--green);font-weight:600;">✅ Fully covered — every part needed is already in stock.</div>`;
      } else {
        banner.innerHTML = `<div class="hint" style="color:var(--red);font-weight:600;">⚠ ${shortages.length} part${shortages.length>1?'s':''} short — can't build ${ui.invBuildQty} right now without more cutting/assembly.</div>`;
      }
      buildCard.appendChild(banner);

      const sorted = plan.slice().sort((a,b)=>{
        if((a.net>0)!==(b.net>0)) return a.net>0?-1:1;
        return state.items[a.itemId].name.localeCompare(state.items[b.itemId].name);
      });
      const tbl = document.createElement('table'); tbl.style.marginTop='8px';
      tbl.innerHTML = `<tr><th>Part</th><th>Class</th><th>Required</th><th>In Stock</th><th>Status</th></tr>` +
        sorted.map(p=>{
          const it = state.items[p.itemId];
          const ok = p.net<=0;
          const statusHtml = ok ? `<span style="color:var(--green);">✅ OK</span>` : `<span style="color:var(--red);">⚠ Short ${p.net}</span>`;
          return `<tr${ok?'':' style="background:rgba(225,91,79,0.06);"'}><td>${escapeHtml(it.name)}</td><td><span class="tag ${it.type}">${it.type}</span></td><td>${p.need}</td><td>${p.have}</td><td>${statusHtml}</td></tr>`;
        }).join('');
      buildCard.appendChild(tbl);
    }
    el.appendChild(buildCard);
  }

  // ---- toolbar: search ----
  const toolbar = document.createElement('div'); toolbar.className='toolbar-row';
  const searchWrap = document.createElement('div'); searchWrap.className='search-bar';
  const searchInput = document.createElement('input'); searchInput.type='text'; searchInput.placeholder='Search name, stage/type, variant, or category…'; searchInput.value=ui.invSearch;
  searchInput.addEventListener('focus', ()=>{ ui.invSearchFocused=true; });
  searchInput.addEventListener('blur', ()=>{ ui.invSearchFocused=false; });
  searchWrap.appendChild(searchInput);
  if(ui.invSearch){ const clearBtn=document.createElement('button'); clearBtn.className='clear-x'; clearBtn.textContent='✕'; clearBtn.onclick=()=>{ ui.invSearch=''; renderAll(); }; searchWrap.appendChild(clearBtn); }
  toolbar.appendChild(searchWrap);

  const stageSelect = document.createElement('select'); stageSelect.style.maxWidth='220px';
  toolbar.appendChild(stageSelect);

  const clearAllBtn = document.createElement('button'); clearAllBtn.className='btn small ghost'; clearAllBtn.textContent='Clear filters';
  clearAllBtn.onclick = ()=>{ ui.invSearch=''; ui.invType='all'; ui.invCategory='all'; ui.invFamily='all'; renderAll(); };
  toolbar.appendChild(clearAllBtn);
  el.appendChild(toolbar);

  let debounceTimer;
  searchInput.addEventListener('input', e=>{
    clearTimeout(debounceTimer);
    const val = e.target.value;
    debounceTimer = setTimeout(()=>{ ui.invSearch = val; renderAll(); }, 180);
  });

  // ---- class (raw/component/product) pills ----
  const typePillRow = document.createElement('div'); typePillRow.className='pill-row';
  const typeDefs = [['all','All'],['raw','Raw Material'],['component','Components'],['product','Finished Products']];
  typeDefs.forEach(([key,label])=>{
    const count = key==='all' ? allItems.length : allItems.filter(i=>i.type===key).length;
    const b = document.createElement('button'); b.className = ui.invType===key?'active':'';
    b.innerHTML = `${label} <span class="pcount">${count}</span>`;
    b.onclick = ()=>{ ui.invType=key; ui.invFamily='all'; renderAll(); };
    typePillRow.appendChild(b);
  });
  el.appendChild(typePillRow);

  // ---- category pills (only if any item actually has a category set) ----
  const allCategories = [...new Set(allItems.map(categoryOf))].sort((a,b)=> a==='Uncategorized'?1:(b==='Uncategorized'?-1:a.localeCompare(b)));
  if(allCategories.some(c=>c!=='Uncategorized')){
    const catPillRow = document.createElement('div'); catPillRow.className='pill-row';
    const typeScoped = ui.invType==='all' ? allItems : allItems.filter(i=>i.type===ui.invType);
    const allCatBtn = document.createElement('button'); allCatBtn.className = ui.invCategory==='all'?'active':'';
    allCatBtn.innerHTML = `All Categories <span class="pcount">${typeScoped.length}</span>`;
    allCatBtn.onclick = ()=>{ ui.invCategory='all'; ui.invFamily='all'; renderAll(); };
    catPillRow.appendChild(allCatBtn);
    allCategories.forEach(cat=>{
      const count = typeScoped.filter(i=>categoryOf(i)===cat).length;
      if(count===0) return;
      const b = document.createElement('button'); b.className = ui.invCategory===cat?'active':'';
      b.innerHTML = `${escapeHtml(cat)} <span class="pcount">${count}</span>`;
      b.onclick = ()=>{ ui.invCategory = (ui.invCategory===cat?'all':cat); ui.invFamily='all'; renderAll(); };
      catPillRow.appendChild(b);
    });
    el.appendChild(catPillRow);
  }

  // ---- filter pipeline ----
  const q = ui.invSearch.trim();
  let filtered = allItems.filter(i=>{
    if(ui.invType!=='all' && i.type!==ui.invType) return false;
    if(ui.invCategory!=='all' && categoryOf(i)!==ui.invCategory) return false;
    return itemMatchesSearch(i, q);
  });

  // stage/family dropdown, options scoped to type+category filter (so it always shows relevant choices)
  const stageScoped = allItems.filter(i=> (ui.invType==='all'||i.type===ui.invType) && (ui.invCategory==='all'||categoryOf(i)===ui.invCategory));
  const stageFamilies = [...new Set(stageScoped.map(familyOf))].sort();
  stageSelect.innerHTML = `<option value="all">All Stages / Types (${stageScoped.length})</option>` +
    stageFamilies.map(f=>`<option value="${escapeHtml(f)}" ${ui.invFamily===f?'selected':''}>${escapeHtml(f)} (${stageScoped.filter(i=>familyOf(i)===f).length})</option>`).join('');
  if(!stageFamilies.includes(ui.invFamily)) ui.invFamily='all';
  stageSelect.value = ui.invFamily;
  stageSelect.onchange = ()=>{ ui.invFamily = stageSelect.value; renderAll(); };
  if(ui.invFamily!=='all') filtered = filtered.filter(i=>familyOf(i)===ui.invFamily);

  filtered.sort((a,b)=> compareItems(a,b, ui.invSortKey, ui.invSortDir));

  const summary = document.createElement('div'); summary.className='hint mb';
  summary.textContent = `${filtered.length} of ${allItems.length} item${allItems.length===1?'':'s'} shown`;
  el.appendChild(summary);

  if(filtered.length===0){ el.appendChild(emptyState('No matching items','Try clearing a filter or broadening your search.')); return el; }

  // ---- sortable table ----
  const cols = [['name','Item'],['category','Category'],['family','Stage / Type'],['variant','Variant'],['type','Class'],['qty','Stock']];
  const table = document.createElement('table');
  const thead = document.createElement('tr');
  cols.forEach(([key,label])=>{
    const th = document.createElement('th'); th.style.cursor='pointer'; th.style.userSelect='none';
    const arrow = ui.invSortKey===key ? (ui.invSortDir==='asc'?' ▲':' ▼') : '';
    th.textContent = label+arrow;
    th.onclick = ()=>{
      if(ui.invSortKey===key){ ui.invSortDir = ui.invSortDir==='asc'?'desc':'asc'; }
      else { ui.invSortKey=key; ui.invSortDir = key==='qty'?'desc':'asc'; }
      renderAll();
    };
    thead.appendChild(th);
  });
  table.appendChild(thead);
  filtered.forEach(i=>{
    const tr = document.createElement('tr'); tr.style.cursor='pointer';
    let stockCell;
    if(i.type==='raw'){
      stockCell = `<span class="qty ok">${materialUsedTotal(i.id)}</span> <span class="hint">${escapeHtml(i.unit)} used</span>`;
    } else {
      const reserved = reservedQty(i.id);
      const avail = Math.max(0, i.qty-reserved);
      stockCell = `<span class="qty ${lowStockThreshold(i)?'low':'ok'}">${avail}</span> <span class="hint">${escapeHtml(i.unit)}</span>` +
        (reserved>0 ? ` <span class="hint" style="display:block;">(${i.qty} on hand · ${reserved} reserved)</span>` : '');
    }
    tr.innerHTML = `<td>${escapeHtml(i.name)}</td>
      <td>${categoryOf(i)==='Uncategorized'?'<span class="hint">—</span>':escapeHtml(categoryOf(i))}</td>
      <td>${escapeHtml(familyOf(i))}</td>
      <td>${escapeHtml(variantOf(i))}</td>
      <td><span class="tag ${i.type}">${i.type}</span></td>
      <td>${stockCell}</td>`;
    tr.onclick = ()=>openItemModal(i);
    table.appendChild(tr);
  });
  const tableCard = document.createElement('div'); tableCard.className='card'; tableCard.appendChild(table);
  el.appendChild(tableCard);
  return el;
}

function mkSmallBtn(label, onclick, cls){
  const b = document.createElement('button'); b.className='btn small'+(cls?' '+cls:''); b.textContent=label; b.onclick=onclick; return b;
}

function openItemModal(existing){
  const isNew = !existing;
  const existingFamilies = [...new Set(Object.values(state.items).map(familyOf))].sort();
  const existingCategories = [...new Set(Object.values(state.items).map(i=>i.category).filter(Boolean))].sort();
  const body = document.createElement('div');
  body.innerHTML = `
    <h3>${isNew?'New Inventory Item':'Adjust — '+escapeHtml(existing.name)}</h3>
    <div class="field"><label>Category <span class="hint" style="text-transform:none;display:inline;">(optional — e.g. "Ladder", "Scaffold")</span></label><input type="text" id="f-category" list="cat-list" value="${existing?escapeHtml(existing.category||''):''}" placeholder="Leave blank for shared hardware"></div>
    <datalist id="cat-list">${existingCategories.map(c=>`<option value="${escapeHtml(c)}">`).join('')}</datalist>
    <div class="row">
      <div class="field"><label>Type (e.g. "DP Ladder")</label><input type="text" id="f-family" list="fam-list" value="${existing?escapeHtml(familyOf(existing)):''}" placeholder="e.g. Rail"></div>
      <div class="field"><label>Variant</label><input type="text" id="f-variant" value="${existing?escapeHtml(variantOf(existing)):''}" placeholder="e.g. 4m or 3-step"></div>
    </div>
    <datalist id="fam-list">${existingFamilies.map(f=>`<option value="${escapeHtml(f)}">`).join('')}</datalist>
    <div class="field"><label>Display name (auto-filled, editable)</label><input type="text" id="f-name" value="${isNew?'':escapeHtml(existing.name)}" placeholder="Family + Variant"></div>
    <div class="row">
      <div class="field"><label>Type</label>
        <select id="f-type">
          <option value="raw" ${existing&&existing.type==='raw'?'selected':''}>Raw Material</option>
          <option value="component" ${existing&&existing.type==='component'?'selected':''}>Component</option>
          <option value="product" ${existing&&existing.type==='product'?'selected':''}>Finished Product</option>
        </select>
      </div>
      <div class="field"><label>Unit</label><input type="text" id="f-unit" value="${existing?existing.unit:'pcs'}"></div>
    </div>
    <div class="field"><label>Stock on hand${isNew?'':' (edit to correct a count)'}</label><input type="number" id="f-qty" value="${existing?existing.qty:0}" min="0"></div>
    <div class="hint">${isNew?'Group variants under the same Family (e.g. Family "Rail", Variant "4m") so they sit together in Inventory and appear as one dropdown-with-sizes everywhere you pick a Rail.':'Manual edits are logged for traceability.'}</div>
    <div class="modal-actions">
      ${existing?'<button class="btn danger" id="f-del">Delete</button>':'<span></span>'}
      <button class="btn ghost" id="f-cancel">Cancel</button>
      <button class="btn primary" id="f-save">Save</button>
    </div>`;
  openModal(body);
  function syncName(){
    const fam = document.getElementById('f-family').value.trim();
    const varr = document.getElementById('f-variant').value.trim();
    const nameField = document.getElementById('f-name');
    if(!nameField.dataset.touched){ nameField.value = [fam,varr].filter(Boolean).join(' '); }
  }
  document.getElementById('f-family').addEventListener('input', syncName);
  document.getElementById('f-variant').addEventListener('input', syncName);
  document.getElementById('f-name').addEventListener('input', e=> e.target.dataset.touched='1');
  document.getElementById('f-cancel').onclick = closeModal;
  if(existing){
    document.getElementById('f-del').onclick = ()=>{
      const reason = itemInUseReason(existing.id);
      if(reason){ toast(`Cannot delete — ${reason}.`, true); return; }
      delete state.items[existing.id];
      log(`Item removed: ${existing.name}`);
      queueSave();
      closeModal(); renderAll();
    };
  }
  document.getElementById('f-save').onclick = ()=>{
    const category = document.getElementById('f-category').value.trim();
    const family = document.getElementById('f-family').value.trim();
    const variant = document.getElementById('f-variant').value.trim();
    let name = document.getElementById('f-name').value.trim();
    if(!name) name = [family,variant].filter(Boolean).join(' ');
    const type = document.getElementById('f-type').value;
    const unit = document.getElementById('f-unit').value.trim()||'pcs';
    const qty = parseFloat(document.getElementById('f-qty').value)||0;
    if(!name){ toast('Name is required.', true); return; }
    if(qty<0){ toast('Stock can\'t be negative.', true); return; }
    if(isNew){
      const id = nid('item');
      state.items[id] = {id,name,type,family,variant,category,unit,qty};
      log(`New item created: ${name} (${qty} ${unit})`);
    } else {
      const delta = qty - existing.qty;
      existing.name=name; existing.family=family; existing.variant=variant; existing.category=category; existing.type=type; existing.unit=unit; existing.qty=qty;
      log(`Manual stock correction — ${name}: ${delta>=0?'+':''}${delta} ${unit} (now ${qty})`);
    }
    closeModal(); queueSave(); renderAll();
  };
}

/* ---------- Recipes Panel ---------- */
function recipeMatchesSearch(r, out, q){
  if(!q) return true;
  q = q.toLowerCase();
  if(r.name.toLowerCase().includes(q)) return true;
  if(out && out.name.toLowerCase().includes(q)) return true;
  if(out && familyOf(out).toLowerCase().includes(q)) return true;
  if(out && categoryOf(out).toLowerCase().includes(q)) return true;
  return r.inputs.some(inp=>{
    const it = state.items[inp.itemId];
    return it && it.name.toLowerCase().includes(q);
  });
}
function highlightMatch(text, q){
  if(!q) return escapeHtml(text);
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if(idx===-1) return escapeHtml(text);
  return escapeHtml(text.slice(0,idx)) + '<mark>' + escapeHtml(text.slice(idx,idx+q.length)) + '</mark>' + escapeHtml(text.slice(idx+q.length));
}

function renderRecipesPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Recipes</h2><p>Each recipe is a conversion rule: given these inputs, one job run produces this output. Jobs snapshot their recipe on creation, so editing here never changes jobs already in progress.</p></div>`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ New Recipe';
  addBtn.onclick = ()=>openRecipeModal();
  const importBtn = document.createElement('button'); importBtn.className='btn'; importBtn.textContent='⇪ Import from Excel'; importBtn.style.marginLeft='8px';
  importBtn.onclick = ()=>openImportExcelModal();
  const headBtns = document.createElement('div');
  headBtns.appendChild(addBtn); headBtns.appendChild(importBtn);
  head.appendChild(headBtns);
  el.appendChild(head);

  const list = Object.values(state.recipes);
  if(list.length===0){ el.appendChild(emptyState('No recipes yet','Define how raw material becomes components, and components become products.')); return el; }

  // build family + category maps once
  const famOf = {}; const catOf = {};
  list.forEach(r=>{ const out=state.items[r.outputItemId]; famOf[r.id] = out?familyOf(out):'Other'; catOf[r.id] = out?categoryOf(out):'Uncategorized'; });
  const allCategories = [...new Set(Object.values(catOf))].sort((a,b)=> a==='Uncategorized'?1:(b==='Uncategorized'?-1:a.localeCompare(b)));

  // toolbar: search + family pills
  const toolbar = document.createElement('div'); toolbar.className='toolbar-row';
  const searchWrap = document.createElement('div'); searchWrap.className='search-bar';
  const searchInput = document.createElement('input'); searchInput.type='text'; searchInput.placeholder='Search recipes, outputs, or ingredients…'; searchInput.value=ui.recipeSearch;
  searchInput.addEventListener('focus', ()=>{ ui.recipeSearchFocused=true; });
  searchInput.addEventListener('blur', ()=>{ ui.recipeSearchFocused=false; });
  searchWrap.appendChild(searchInput);
  if(ui.recipeSearch){
    const clearBtn = document.createElement('button'); clearBtn.className='clear-x'; clearBtn.textContent='✕';
    clearBtn.onclick = ()=>{ ui.recipeSearch=''; renderAll(); };
    searchWrap.appendChild(clearBtn);
  }
  toolbar.appendChild(searchWrap);
  const expandAllBtn = document.createElement('button'); expandAllBtn.className='btn small ghost'; expandAllBtn.textContent='Expand all';
  expandAllBtn.onclick = ()=>{ allFamilies.forEach(f=> ui.recipeCollapsed[f]=false); renderAll(); };
  const collapseAllBtn = document.createElement('button'); collapseAllBtn.className='btn small ghost'; collapseAllBtn.textContent='Collapse all';
  collapseAllBtn.onclick = ()=>{ allFamilies.forEach(f=> ui.recipeCollapsed[f]=true); renderAll(); };
  toolbar.appendChild(expandAllBtn); toolbar.appendChild(collapseAllBtn);
  el.appendChild(toolbar);

  let debounceTimer;
  searchInput.addEventListener('input', e=>{
    clearTimeout(debounceTimer);
    const val = e.target.value;
    debounceTimer = setTimeout(()=>{ ui.recipeSearch = val; renderAll(); }, 180);
  });

  const q = ui.recipeSearch.trim();
  const categoryFiltered = ui.recipeCategory==='all' ? list : list.filter(r=>catOf[r.id]===ui.recipeCategory);
  const allFamilies = [...new Set(categoryFiltered.map(r=>famOf[r.id]))].sort();

  // category filter pills
  if(allCategories.length>1){
    const catPillRow = document.createElement('div'); catPillRow.className='pill-row';
    const allCatBtn = document.createElement('button'); allCatBtn.className = ui.recipeCategory==='all'?'active':'';
    allCatBtn.innerHTML = `All Categories <span class="pcount">${list.length}</span>`;
    allCatBtn.onclick = ()=>{ ui.recipeCategory='all'; ui.recipeFamily='all'; renderAll(); };
    catPillRow.appendChild(allCatBtn);
    allCategories.forEach(cat=>{
      const count = list.filter(r=>catOf[r.id]===cat).length;
      const b = document.createElement('button'); b.className = ui.recipeCategory===cat?'active':'';
      b.innerHTML = `${escapeHtml(cat)} <span class="pcount">${count}</span>`;
      b.onclick = ()=>{ ui.recipeCategory = (ui.recipeCategory===cat?'all':cat); ui.recipeFamily='all'; renderAll(); };
      catPillRow.appendChild(b);
    });
    el.appendChild(catPillRow);
  }

  // family filter pills
  const pillRow = document.createElement('div'); pillRow.className='pill-row';
  const allBtn = document.createElement('button'); allBtn.className = ui.recipeFamily==='all'?'active':'';
  allBtn.innerHTML = `All Types <span class="pcount">${categoryFiltered.length}</span>`;
  allBtn.onclick = ()=>{ ui.recipeFamily='all'; renderAll(); };
  pillRow.appendChild(allBtn);
  allFamilies.forEach(fam=>{
    const count = categoryFiltered.filter(r=>famOf[r.id]===fam).length;
    const b = document.createElement('button'); b.className = ui.recipeFamily===fam?'active':'';
    b.innerHTML = `${escapeHtml(fam)} <span class="pcount">${count}</span>`;
    b.onclick = ()=>{ ui.recipeFamily = (ui.recipeFamily===fam?'all':fam); renderAll(); };
    pillRow.appendChild(b);
  });
  el.appendChild(pillRow);

  // filter + group
  const visible = categoryFiltered.filter(r=>{
    if(ui.recipeFamily!=='all' && famOf[r.id]!==ui.recipeFamily) return false;
    return recipeMatchesSearch(r, state.items[r.outputItemId], q);
  });

  if(visible.length===0){
    el.appendChild(emptyState('No matching recipes', 'Try a different search term, or clear the family filter.'));
    return el;
  }

  const groups = {};
  visible.forEach(r=>{ (groups[famOf[r.id]]=groups[famOf[r.id]]||[]).push(r); });

  Object.keys(groups).sort().forEach(fam=>{
    const isSearching = !!q;
    const collapsed = isSearching ? false : (ui.recipeCollapsed[fam]===true);
    const section = document.createElement('div'); section.className='acc-section';
    const headEl = document.createElement('div'); headEl.className='acc-head'+(collapsed?'':' open');
    headEl.innerHTML = `<span class="fname">${escapeHtml(fam)} <span class="hint" style="text-transform:none;">${groups[fam].length} recipe${groups[fam].length>1?'s':''}</span></span>`;
    const headRight = document.createElement('div'); headRight.style.display='flex'; headRight.style.alignItems='center'; headRight.style.gap='8px';
    const tableBtn = mkSmallBtn('Edit as table', (e)=>{ e.stopPropagation(); openFamilyTemplateModal(fam); }, 'ghost');
    const chev = document.createElement('span'); chev.className='chev'; chev.textContent='▶';
    headRight.appendChild(tableBtn); headRight.appendChild(chev);
    headEl.appendChild(headRight);
    headEl.onclick = ()=>{ ui.recipeCollapsed[fam] = !collapsed; renderAll(); };
    section.appendChild(headEl);

    const bodyEl = document.createElement('div'); bodyEl.className='acc-body'+(collapsed?' collapsed':'');
    groups[fam].sort((a,b)=>a.name.localeCompare(b.name)).forEach(r=>{
      const out = state.items[r.outputItemId];
      const row = document.createElement('div'); row.className='recipe-row';
      const inputsSummary = r.isCutting
        ? `Consumes ${state.items[r.inputs[0].itemId]?state.items[r.inputs[0].itemId].name:'?'} — variable yield, entered by worker`
        : r.inputs.map(i=>{ const it=state.items[i.itemId]; return `${i.qty}× ${it?it.name:'?'}`; }).join(', ');
      const main = document.createElement('div'); main.className='rr-main';
      main.innerHTML = `<div class="rr-name">${highlightMatch(r.name,q)} ${r.isCutting?'<span class="tag cut">cutting</span>':''}</div>
        <div class="rr-sub">→ ${out?highlightMatch(out.name,q):'?'} &nbsp;·&nbsp; ${highlightMatch(inputsSummary,q)}</div>`;
      row.appendChild(main);
      const actions = document.createElement('div'); actions.className='rr-actions';
      actions.appendChild(mkSmallBtn('Edit', (e)=>{ e.stopPropagation(); openRecipeModal(r); }));
      actions.appendChild(mkSmallBtn('Delete', (e)=>{ e.stopPropagation(); delete state.recipes[r.id]; log(`Recipe deleted: ${r.name}`); queueSave(); renderAll(); }, 'danger'));
      row.appendChild(actions);
      bodyEl.appendChild(row);
    });
    section.appendChild(bodyEl);
    el.appendChild(section);
  });
  return el;
}

function emptyState(title, sub){
  const d = document.createElement('div'); d.className='empty'; d.innerHTML = `<div class="disp">${title}</div><div>${sub}</div>`; return d;
}

function extractNumber(label){
  const m = String(label).match(/[\d.]+/);
  return m ? parseFloat(m[0]) : null;
}

/* ---------- Family Template Editor ---------- */
/* Lets an admin fill in every variant's recipe from one table instead of N separate
   modals. It still writes ordinary per-variant recipes underneath (state.recipes),
   so the BOM engine, job snapshots, and everything downstream is untouched. */
function openFamilyTemplateModal(outputFamily){
  const outputItems = Object.values(state.items).filter(i=> i.type!=='raw' && familyOf(i)===outputFamily)
    .sort((a,b)=>{
      const na=extractNumber(variantOf(a)), nb=extractNumber(variantOf(b));
      if(na!=null && nb!=null) return na-nb;
      return variantOf(a).localeCompare(variantOf(b), undefined, {numeric:true});
    });
  if(outputItems.length===0){ toast('No items in this family.', true); return; }
  const anyCutting = outputItems.some(i=>{ const r=recipeForOutput(i.id); return r && r.isCutting; });
  if(anyCutting){ toast('This family includes a cutting recipe (variable yield) — edit it individually instead.', true); return; }
  if(outputItems.length<2){ toast('Only one variant in this family — edit its recipe directly.', true); return; }

  const rowData = {};
  outputItems.forEach(it=>{ const r = recipeForOutput(it.id); rowData[it.id] = r ? r.inputs.map(x=>({...x})) : []; });
  let columnCount = Math.max(1, ...outputItems.map(it=>rowData[it.id].length));
  const inputPool = itemPool(Object.values(state.items).filter(i=>i.type!=='product'));

  const body = document.createElement('div');
  body.style.maxWidth='680px';
  body.innerHTML = `<h3>${escapeHtml(outputFamily)} — recipes as a table</h3>
    <div class="hint mb">One row per variant. Saving still writes an ordinary recipe per row — nothing about jobs or orders changes.</div>`;
  const toolbarTop = document.createElement('div'); toolbarTop.className='row'; toolbarTop.style.marginBottom='10px';
  const addColBtn = document.createElement('button'); addColBtn.className='btn small'; addColBtn.type='button'; addColBtn.textContent='+ Add input column';
  addColBtn.onclick = ()=>{ columnCount++; outputItems.forEach(it=> rowData[it.id].push({itemId:inputPool[0]?inputPool[0].id:'', qty:0})); drawTable(); };
  toolbarTop.appendChild(addColBtn);
  body.appendChild(toolbarTop);

  const tableWrap = document.createElement('div'); tableWrap.style.overflowX='auto';
  body.appendChild(tableWrap);

  function ensureCell(it, ci){ if(!rowData[it.id][ci]) rowData[it.id][ci] = {itemId:inputPool[0]?inputPool[0].id:'', qty:0}; }

  function drawTable(){
    tableWrap.innerHTML='';
    const table = document.createElement('table');
    const thead = document.createElement('tr');
    thead.innerHTML = `<th>Variant</th>` + Array.from({length:columnCount}).map((_,ci)=>`<th>Input ${ci+1}</th>`).join('');
    table.appendChild(thead);

    const actionRow = document.createElement('tr');
    actionRow.appendChild(document.createElement('td')).innerHTML = `<span class="hint">Bulk-fill</span>`;
    for(let ci=0; ci<columnCount; ci++){
      const td = document.createElement('td'); td.style.whiteSpace='nowrap';
      td.appendChild(mkSmallBtn('Auto-match', ()=> smartMatchColumn(ci)));
      td.appendChild(mkSmallBtn('Set qty', ()=> smartQtyColumn(ci)));
      if(columnCount>1) td.appendChild(mkSmallBtn('Remove', ()=>{ columnCount--; outputItems.forEach(it=> rowData[it.id].splice(ci,1)); drawTable(); }, 'danger'));
      actionRow.appendChild(td);
    }
    table.appendChild(actionRow);

    outputItems.forEach(it=>{
      const tr = document.createElement('tr');
      const nameTd = document.createElement('td'); nameTd.innerHTML = `<b>${escapeHtml(variantOf(it))}</b><div class="hint">${escapeHtml(it.name)}</div>`;
      tr.appendChild(nameTd);
      for(let ci=0; ci<columnCount; ci++){
        ensureCell(it, ci);
        const td = document.createElement('td');
        const cellWrap = document.createElement('div'); cellWrap.style.display='flex'; cellWrap.style.gap='4px'; cellWrap.style.minWidth='230px';
        const cascadeWrap = document.createElement('div'); cascadeWrap.style.flex='2';
        cascadeWrap.appendChild(mkCascadeSelect(inputPool, rowData[it.id][ci].itemId, id=> rowData[it.id][ci].itemId=id));
        const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.value=rowData[it.id][ci].qty; qtyInput.style.width='58px'; qtyInput.style.flexShrink='0';
        qtyInput.onchange = e=> rowData[it.id][ci].qty = parseFloat(e.target.value)||0;
        cellWrap.appendChild(cascadeWrap); cellWrap.appendChild(qtyInput);
        td.appendChild(cellWrap);
        tr.appendChild(td);
      }
      table.appendChild(tr);
    });
    tableWrap.appendChild(table);
  }

  function smartMatchColumn(ci){
    const families = [...new Set(inputPool.map(p=>p.group))].sort();
    const fam = prompt(`Auto-match column ${ci+1} against which input family?\n\nAvailable: ${families.join(', ')}`, families[0]||'');
    if(!fam) return;
    const pool = inputPool.filter(p=>p.group.toLowerCase()===fam.trim().toLowerCase());
    if(pool.length===0){ toast('No items found in that family — check spelling.', true); return; }
    const offset = parseFloat(prompt(`Offset to add to each row's variant number before matching?\n(e.g. a 4-step ladder needing a 5m rail → offset 1. Leave 0 for an exact match.)`, '0'))||0;
    let matched=0; const failed=[];
    outputItems.forEach(it=>{
      const n = extractNumber(variantOf(it));
      if(n==null){ failed.push(variantOf(it)); return; }
      const found = pool.find(p=> extractNumber(p.label)===n+offset);
      ensureCell(it, ci);
      if(found){ rowData[it.id][ci].itemId = found.id; matched++; } else failed.push(variantOf(it));
    });
    drawTable();
    toast(`Matched ${matched}/${outputItems.length} rows.${failed.length?' No match for: '+failed.join(', '):''}`, failed.length>0);
  }
  function smartQtyColumn(ci){
    const val = prompt(`Quantity for every row in this column?\nLeave blank to use each row's own variant number (e.g. a 4-step ladder → qty 4).`, '');
    outputItems.forEach(it=>{
      ensureCell(it, ci);
      if(val===''||val===null){ const n=extractNumber(variantOf(it)); rowData[it.id][ci].qty = n!=null?n:0; }
      else rowData[it.id][ci].qty = parseFloat(val)||0;
    });
    drawTable();
  }

  drawTable();

  const actions = document.createElement('div'); actions.className='modal-actions';
  const cancelBtn = document.createElement('button'); cancelBtn.className='btn ghost'; cancelBtn.textContent='Cancel'; cancelBtn.onclick=closeModal;
  const saveBtn = document.createElement('button'); saveBtn.className='btn primary'; saveBtn.textContent='Save all recipes';
  saveBtn.onclick = ()=>{
    let created=0, updated=0, skipped=0;
    outputItems.forEach(it=>{
      const inputs = (rowData[it.id]||[]).filter(x=>x.qty>0 && x.itemId);
      if(inputs.length===0){ skipped++; return; }
      const existing = recipeForOutput(it.id);
      if(existing){ existing.inputs = inputs; updated++; }
      else { const id=nid('recipe'); state.recipes[id]={id, name:`Assemble ${it.name}`, outputItemId:it.id, inputs, isCutting:false}; created++; }
    });
    log(`Recipe table saved for "${outputFamily}" — ${created} created, ${updated} updated${skipped?', '+skipped+' left blank':''}.`);
    closeModal(); queueSave(); renderAll();
    toast(`Saved — ${created} created, ${updated} updated${skipped?', '+skipped+' left blank':''}.`);
  };
  actions.appendChild(cancelBtn); actions.appendChild(saveBtn);
  body.appendChild(actions);
  openModal(body);
  const modalEl = document.querySelector('#modal-root .modal');
  if(modalEl) modalEl.style.maxWidth = '760px';
}

function openRecipeModal(existing){
  const isNew = !existing;
  let inputs = existing ? existing.inputs.map(i=>({...i})) : [];
  let outputItemId = existing ? existing.outputItemId : (Object.values(state.items)[0]||{}).id;
  let cutRawId = existing && existing.isCutting ? existing.inputs[0].itemId : (Object.values(state.items).find(i=>i.type==='raw')||{}).id;

  const body = document.createElement('div');
  body.innerHTML = `<h3>${isNew?'New Recipe':'Edit — '+escapeHtml(existing.name)}</h3>
    <div class="field"><label>Recipe name</label><input type="text" id="f-name" value="${existing?escapeHtml(existing.name):''}" placeholder="e.g. Assemble Back Part 4-Step"></div>
    <div class="field"><label>Output item (what one run produces)</label><div id="f-out-wrap"></div></div>
    <div class="field"><label><input type="checkbox" id="f-cutting" ${existing&&existing.isCutting?'checked':''} style="width:auto;margin-right:6px;"> This is a cutting job (variable yield — worker reports actual output each run)</label></div>
    <div id="f-inputs-wrap"></div>
    <div class="modal-actions">
      ${existing?'<button class="btn danger" id="f-del">Delete</button>':'<span></span>'}
      <button class="btn ghost" id="f-cancel">Cancel</button>
      <button class="btn primary" id="f-save">Save</button>
    </div>`;
  openModal(body);

  const outWrap = document.getElementById('f-out-wrap');
  outWrap.appendChild(mkCascadeSelect(itemPool(Object.values(state.items)), outputItemId, id=> outputItemId=id));

  function renderInputsSection(){
    const wrap = document.getElementById('f-inputs-wrap');
    const cutting = document.getElementById('f-cutting').checked;
    wrap.innerHTML='';
    if(cutting){
      wrap.innerHTML = `<label>Raw material consumed</label><div id="f-cut-raw-wrap"></div><div class="hint">Quantity used is entered by the worker per cutting run, not fixed here.</div>`;
      document.getElementById('f-cut-raw-wrap').appendChild(mkCascadeSelect(itemPool(Object.values(state.items).filter(i=>i.type==='raw')), cutRawId, id=>cutRawId=id));
    } else {
      const label = document.createElement('label'); label.textContent='Inputs consumed per run'; wrap.appendChild(label);
      const lines = document.createElement('div'); wrap.appendChild(lines);
      const addBtn = document.createElement('button'); addBtn.className='btn small'; addBtn.type='button'; addBtn.textContent='+ Add input'; wrap.appendChild(addBtn);
      function drawLines(){
        lines.innerHTML='';
        inputs.forEach((inp,idx)=>{
          const row = document.createElement('div'); row.className='input-line';
          const cascadeWrap = document.createElement('div'); cascadeWrap.style.flex='2';
          cascadeWrap.appendChild(mkCascadeSelect(itemPool(Object.values(state.items).filter(i=>i.type!=='product')), inp.itemId, id=> inputs[idx].itemId=id));
          const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.step='1'; qtyInput.value=inp.qty; qtyInput.style.flex='1';
          qtyInput.onchange = e=> inputs[idx].qty = parseFloat(e.target.value)||0;
          const rm = document.createElement('button'); rm.className='btn small danger'; rm.type='button'; rm.textContent='×';
          rm.onclick = ()=>{ inputs.splice(idx,1); drawLines(); };
          row.appendChild(cascadeWrap); row.appendChild(qtyInput); row.appendChild(rm);
          lines.appendChild(row);
        });
      }
      drawLines();
      addBtn.onclick = ()=>{ const first=Object.values(state.items)[0]; inputs.push({itemId:first?first.id:'', qty:1}); drawLines(); };
    }
  }
  renderInputsSection();
  document.getElementById('f-cutting').onchange = renderInputsSection;
  document.getElementById('f-cancel').onclick = closeModal;
  if(existing){ document.getElementById('f-del').onclick = ()=>{ delete state.recipes[existing.id]; log(`Recipe deleted: ${existing.name}`); queueSave(); closeModal(); renderAll(); }; }
  document.getElementById('f-save').onclick = ()=>{
    const name = document.getElementById('f-name').value.trim();
    const cutting = document.getElementById('f-cutting').checked;
    if(!name){ toast('Name required.', true); return; }
    let finalInputs;
    if(cutting){ finalInputs = [{itemId:cutRawId, qty:1}]; }
    else { if(inputs.length===0){ toast('Add at least one input.', true); return; } finalInputs = inputs; }
    if(isNew){
      const id = nid('recipe');
      state.recipes[id] = {id,name,outputItemId,inputs:finalInputs,isCutting:cutting};
      log(`Recipe created: ${name}`);
    } else {
      existing.name=name; existing.outputItemId=outputItemId; existing.inputs=finalInputs; existing.isCutting=cutting;
      log(`Recipe updated: ${name} (existing in-progress jobs keep their original numbers)`);
    }
    closeModal(); queueSave(); renderAll();
  };
}

/* ---------- Orders Panel ---------- */
function deleteOrder(orderId){
  const order = state.orders[orderId];
  if(!order) return false;
  const jobCount = (order.jobIds||[]).length;
  (order.jobIds||[]).forEach(jobId=>{ if(state.jobs[jobId]) deleteJob(jobId); });
  delete state.orders[orderId];
  log(`Order ${orderId} deleted, along with its ${jobCount} job(s). Any inventory already produced by those jobs was reversed.`);
  queueSave();
  return true;
}

function renderOrdersPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Orders</h2><p>Order a quantity of a finished product. The engine explodes the full BOM tree, nets against stock, and creates exactly the jobs needed.</p></div>`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ New Order';
  addBtn.onclick = ()=>openOrderModal();
  head.appendChild(addBtn);
  el.appendChild(head);

  const orders = Object.values(state.orders).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  if(orders.length===0){ el.appendChild(emptyState('No orders yet','Create an order to auto-generate the jobs needed to build it.')); return el; }
  orders.forEach(o=>{
    const product = state.items[o.productItemId];
    const jobs = o.jobIds.map(id=>state.jobs[id]).filter(Boolean);
    const done = jobs.filter(j=>j.status==='done').length;
    const card = document.createElement('div'); card.className='card';
    card.innerHTML = `<div class="flex-between"><h3>${o.qty} × ${product?escapeHtml(product.name):'?'}</h3><span class="hint">${new Date(o.createdAt).toLocaleString()}</span></div>
      <div class="progress-wrap"><div class="progress-bar"><div class="progress-fill" style="width:${jobs.length?Math.round(done/jobs.length*100):100}%"></div></div>
      <div class="progress-label">${done} / ${jobs.length} jobs complete</div></div>`;
    if(jobs.length>0){
      const tbl = document.createElement('table');
      tbl.innerHTML = `<tr><th>Job</th><th>Qty</th><th>Progress</th><th>Assigned</th><th>Status</th></tr>`;
      jobs.forEach(j=>{
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${escapeHtml(j.recipeSnapshot.name)}</td><td>${j.targetQty}</td><td>${j.completedQty}/${j.targetQty}</td>
          <td></td>
          <td><span class="tag ${j.status==='done'?'product':(j.status==='open'?'cut':'raw')}">${j.status}</span></td>`;
        const assignCell = tr.children[3];
        if(j.status==='done'){
          assignCell.innerHTML = `<span class="hint">${j.assignedWorkerId&&state.workers[j.assignedWorkerId]?escapeHtml(state.workers[j.assignedWorkerId].name):'—'}</span>`;
        } else {
          const sel = document.createElement('select'); sel.style.maxWidth='180px';
          sel.innerHTML = `<option value="">— assign worker —</option>` +
            Object.values(state.workers).map(wk=>`<option value="${wk.id}" ${j.assignedWorkerId===wk.id?'selected':''}>${escapeHtml(wk.name)}</option>`).join('');
          sel.onchange = (e)=>{
            j.assignedWorkerId = e.target.value||null;
            log(`Job ${j.id} assigned to ${j.assignedWorkerId?state.workers[j.assignedWorkerId].name:'nobody'}.`);
            queueSave(); renderAll();
          };
          assignCell.appendChild(sel);
        }
        tbl.appendChild(tr);
      });
      card.appendChild(tbl);
    }
    const delBtn = mkSmallBtn('Delete Order', ()=>{
      const msg = jobs.some(j=>j.history && j.history.length>0)
        ? `Delete this order? Some of its jobs have logged progress — deleting will reverse that inventory too. This can't be undone.`
        : `Delete this order and its ${jobs.length} job(s)? This can't be undone.`;
      if(confirm(msg)){ deleteOrder(o.id); toast('Order deleted.'); renderAll(); }
    }, 'danger');
    delBtn.style.marginTop = '10px';
    card.appendChild(delBtn);
    el.appendChild(card);
  });
  return el;
}

function openOrderModal(){
  const candidates = Object.values(state.items).filter(i=>i.type==='product');
  let prodId = candidates[0] ? candidates[0].id : null;
  const body = document.createElement('div');
  body.innerHTML = `<h3>New Order</h3>
    <div class="hint mb">Orders are for finished products only. Need more of a single component without a full build? Use <b>+ Manual Job</b> on the Jobs tab instead.</div>
    <div class="row">
      <div class="field" style="flex:2;"><label>Product</label><div id="f-prod-wrap"></div></div>
      <div class="field"><label>Quantity</label><input type="number" id="f-qty" value="1" min="1"></div>
    </div>
    <button class="btn small" id="f-preview" type="button">Preview requirements</button>
    <div id="f-preview-out" style="margin-top:12px;"></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-confirm" disabled>Confirm Order</button></div>`;
  openModal(body);
  document.getElementById('f-prod-wrap').appendChild(mkCascadeSelect(itemPool(candidates), prodId, id=>prodId=id));
  let lastPlan = null;
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-preview').onclick = ()=>{
    const qty = parseInt(document.getElementById('f-qty').value)||0;
    if(qty<=0 || !prodId) return;
    lastPlan = explodeOrder(prodId, qty);
    const out = document.getElementById('f-preview-out');
    const needing = lastPlan.filter(p=>p.net>0);
    if(needing.length===0){
      out.innerHTML = `<div class="hint" style="color:var(--green)">Fully covered by existing stock — no new jobs required, order will complete immediately.</div>`;
    } else {
      out.innerHTML = `<table><tr><th>Item</th><th>Need</th><th>Have</th><th>Net (job)</th></tr>` + needing.map(p=>{
        const it = state.items[p.itemId]; const r = p.recipe;
        const jobLabel = r ? (r.isCutting?'cutting job':'assembly job') : '<span style="color:var(--red)">no recipe — raw shortage</span>';
        return `<tr><td>${escapeHtml(it.name)}</td><td>${p.need}</td><td>${p.have}</td><td>${p.net} → ${jobLabel}</td></tr>`;
      }).join('') + `</table>`;
    }
    document.getElementById('f-confirm').disabled = false;
  };
  document.getElementById('f-confirm').onclick = ()=>{
    const qty = parseInt(document.getElementById('f-qty').value)||0;
    if(qty<=0 || !prodId){ toast('Enter a valid quantity.', true); return; }
    const plan = explodeOrder(prodId, qty); // always fresh — don't trust a cached preview if qty changed after previewing
    const orderId = nid('order');
    const jobIds = [];
    plan.filter(p=>p.net>0).forEach(p=>{ if(p.recipe){ const job=createJob(p.recipe.id, p.net, orderId); jobIds.push(job.id); } });
    state.orders[orderId] = {id:orderId, productItemId:prodId, qty, createdAt:new Date().toISOString(), jobIds};
    log(`Order placed: ${qty} × ${state.items[prodId].name} — ${jobIds.length} job(s) created.`);
    closeModal(); queueSave(); ui.tab='orders'; renderAll();
    toast(`Order created — ${jobIds.length} job(s) generated.`);
  };
}

/* ---------- Jobs Panel ---------- */
function renderJobScheduleBlocks(job, wrap){
  wrap.innerHTML = '';
  (job.scheduleBlocks||[]).sort((a,b)=> (a.date+a.startTime).localeCompare(b.date+b.startTime)).forEach(b=>{
    const w = state.workers[b.workerId];
    const chip = document.createElement('span');
    chip.style.cssText = 'display:inline-flex;align-items:center;gap:6px;background:var(--bg-2);border-radius:5px;padding:3px 8px;margin:2px 4px 2px 0;font-size:11px;';
    chip.innerHTML = `📅 ${escapeHtml(w?w.name:'?')} · ${b.date} ${minutesToLabel(timeToMinutes(b.startTime))}–${minutesToLabel(timeToMinutes(b.endTime))}`;
    const rm = document.createElement('button'); rm.textContent='×'; rm.style.cssText='background:none;border:none;color:var(--red);cursor:pointer;font-size:13px;line-height:1;padding:0;margin-left:2px;';
    rm.onclick = ()=>{ removeJobScheduleBlock(job.id, b.id); renderAll(); };
    chip.appendChild(rm);
    wrap.appendChild(chip);
  });
  const addBtn = document.createElement('button'); addBtn.className='btn small ghost'; addBtn.textContent='+ Schedule';
  addBtn.style.marginTop='2px';
  addBtn.onclick = ()=> openScheduleJobModal(job);
  wrap.appendChild(addBtn);
}

function openScheduleJobModal(job){
  const r = job.recipeSnapshot;
  const body = document.createElement('div');
  body.innerHTML = `<h3>Schedule — ${escapeHtml(r.name)}</h3>
    <div class="hint mb">This puts the job on the Schedule grid. Add another block (different worker or time) if more than one person will work on it together.</div>
    <div class="field"><label>Worker</label><select id="f-sched-worker">${Object.values(state.workers).map(w=>`<option value="${w.id}" ${job.assignedWorkerId===w.id?'selected':''}>${escapeHtml(w.name)}</option>`).join('')}</select></div>
    <div class="field"><label>Date</label><input type="date" id="f-sched-date" value="${ui.scheduleDate}"></div>
    <div class="row" style="gap:10px;">
      <div class="field" style="flex:1;"><label>Start time</label><input type="time" id="f-sched-start" value="09:00"></div>
      <div class="field" style="flex:1;"><label>End time</label><input type="time" id="f-sched-end" value="10:00"></div>
    </div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save">Add to Schedule</button></div>`;
  openModal(body);
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-save').onclick = ()=>{
    const res = addJobScheduleBlock(job.id,
      document.getElementById('f-sched-worker').value,
      document.getElementById('f-sched-date').value,
      document.getElementById('f-sched-start').value,
      document.getElementById('f-sched-end').value);
    if(!res.ok){ toast(res.error, true); return; }
    closeModal(); toast('Added to schedule.'); renderAll();
  };
}

function renderJobsPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Jobs</h2><p>Every job created by an order, or manually for replenishment. Assign to a worker — completion is gated by live stock. Each job locked in its recipe's numbers the moment it was created.</p></div>`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ Manual Job';
  addBtn.onclick = ()=>openManualJobModal();
  head.appendChild(addBtn);
  el.appendChild(head);

  const allJobs = Object.values(state.jobs).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  if(allJobs.length===0){ el.appendChild(emptyState('No jobs yet','Place an order, or add a manual job.')); return el; }

  const filterBar = document.createElement('div'); filterBar.className='row'; filterBar.style.cssText='align-items:center;gap:10px;margin-bottom:12px;flex-wrap:wrap;';
  const statusSel = document.createElement('select');
  [['active','Open + Blocked'],['open','Open only'],['blocked','Blocked only'],['done','Done only'],['all','All']].forEach(([v,label])=>{
    const o = document.createElement('option'); o.value=v; o.textContent=label; if(ui.jobsStatus===v) o.selected=true; statusSel.appendChild(o);
  });
  statusSel.onchange = e=>{ ui.jobsStatus = e.target.value; renderAll(); };
  const fromField = document.createElement('div'); fromField.innerHTML = `<label class="hint" style="display:block;margin-bottom:2px;">From</label>`;
  const fromInput = document.createElement('input'); fromInput.type='date'; fromInput.value=ui.jobsFrom;
  fromInput.onchange = e=>{ ui.jobsFrom = e.target.value; renderAll(); };
  fromField.appendChild(fromInput);
  const toField = document.createElement('div'); toField.innerHTML = `<label class="hint" style="display:block;margin-bottom:2px;">To</label>`;
  const toInput = document.createElement('input'); toInput.type='date'; toInput.value=ui.jobsTo;
  toInput.onchange = e=>{ ui.jobsTo = e.target.value; renderAll(); };
  toField.appendChild(toInput);
  filterBar.appendChild(statusSel); filterBar.appendChild(fromField); filterBar.appendChild(toField);
  if(ui.jobsFrom||ui.jobsTo||ui.jobsStatus!=='active'){
    const resetBtn = document.createElement('button'); resetBtn.className='btn small ghost'; resetBtn.textContent='Reset filters';
    resetBtn.onclick = ()=>{ ui.jobsStatus='active'; ui.jobsFrom=''; ui.jobsTo=''; renderAll(); };
    filterBar.appendChild(resetBtn);
  }
  el.appendChild(filterBar);

  const jobs = allJobs.filter(j=>{
    const isBlocked = j.status==='open' && maxCompletable(j)<=0;
    if(ui.jobsStatus==='open' && !(j.status==='open' && !isBlocked)) return false;
    if(ui.jobsStatus==='blocked' && !isBlocked) return false;
    if(ui.jobsStatus==='done' && j.status!=='done') return false;
    if(ui.jobsStatus==='active' && j.status==='done') return false;
    const created = j.createdAt.slice(0,10);
    if(ui.jobsFrom && created<ui.jobsFrom) return false;
    if(ui.jobsTo && created>ui.jobsTo) return false;
    return true;
  });
  if(jobs.length===0){ el.appendChild(emptyState('No jobs match this filter','Try widening the status or date range.')); return el; }

  jobs.forEach(j=>{
    const r = j.recipeSnapshot;
    const out = state.items[r.outputItemId];
    const cap = maxCompletable(j);
    const blocked = j.status==='open' && cap<=0;
    const card = document.createElement('div');
    card.className = `ticket status-${j.status==='done'?'done':(blocked?'blocked':'open')}`;
    const w = j.assignedWorkerId?state.workers[j.assignedWorkerId]:null;
    const progLabel = `${j.completedQty} / ${j.targetQty} ${out?escapeHtml(out.name):''}`;
    const materialLine = r.isCutting ? `<div class="hint" style="margin-top:2px;">Material used: ${j.materialUsed||0} × ${escapeHtml(state.items[r.inputs[0].itemId]?state.items[r.inputs[0].itemId].name:'')}</div>` : '';
    card.innerHTML = `<div class="ticket-body">
      <div class="ticket-top">
        <div><h4>${escapeHtml(r.name)}</h4><div class="ticket-id">${j.id} ${j.orderId?'· order '+j.orderId:'· manual'}</div></div>
        <span class="stamp ${j.status==='done'?'done':(blocked?'blocked':'open')}">${j.status==='done'?'DONE':(blocked?'BLOCKED':'OPEN')}</span>
      </div>
      <div class="progress-wrap"><div class="progress-bar"><div class="progress-fill" style="width:${Math.round(j.completedQty/j.targetQty*100)}%"></div></div>
        <div class="progress-label">${progLabel}</div>${materialLine}</div>
      <div class="row" style="align-items:center;">
        <div class="hint">Assigned: ${w?escapeHtml(w.name):'unassigned'}</div>
        <select class="assign-sel" style="max-width:200px;">
          <option value="">— assign worker —</option>
          ${Object.values(state.workers).map(wk=>`<option value="${wk.id}" ${j.assignedWorkerId===wk.id?'selected':''}>${escapeHtml(wk.name)}</option>`).join('')}
        </select>
      </div>
      <div id="sched-blocks-${j.id}" style="margin-top:6px;"></div>
    </div>`;
    card.querySelector('.assign-sel').onchange = (e)=>{
      j.assignedWorkerId = e.target.value||null;
      log(`Job ${j.id} assigned to ${j.assignedWorkerId?state.workers[j.assignedWorkerId].name:'nobody'}.`);
      queueSave(); renderAll();
    };
    renderJobScheduleBlocks(j, card.querySelector(`#sched-blocks-${j.id}`));
    const btnRow = document.createElement('div'); btnRow.style.cssText='display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;';
    if(j.status!=='done'){
      btnRow.appendChild(mkSmallBtn('Log completion', ()=> openAdminCompleteModal(j)));
      btnRow.appendChild(mkSmallBtn('Edit target qty', ()=> openEditJobModal(j), 'ghost'));
    }
    if(j.history && j.history.length>0){
      btnRow.appendChild(mkSmallBtn('Undo last entry', ()=>{
        if(undoLastEntry(j.id)){ toast('Last entry reversed — inventory rolled back.'); renderAll(); }
      }, 'ghost'));
    }
    btnRow.appendChild(mkSmallBtn('Delete job', ()=>{
      const msg = j.history && j.history.length>0
        ? `Delete ${j.id}? It has logged progress — deleting will reverse those inventory changes.`
        : `Delete ${j.id}? This can't be undone.`;
      if(confirm(msg)){ deleteJob(j.id); toast('Job deleted.'); renderAll(); }
    }, 'danger'));
    card.querySelector('.ticket-body').appendChild(btnRow);
    el.appendChild(card);
  });
  return el;
}

function openManualJobModal(prefillItemId, prefillQty){
  const eligible = Object.values(state.recipes);
  let recipeId = eligible.find(r=>prefillItemId && r.outputItemId===prefillItemId) ? eligible.find(r=>r.outputItemId===prefillItemId).id : (eligible[0]||{}).id;
  const body = document.createElement('div');
  body.innerHTML = `<h3>New Manual Job</h3>
    <div class="hint mb">Use this for stock replenishment — a job not tied to a specific order.</div>
    <div class="field"><label>Recipe</label><div id="f-recipe-wrap"></div></div>
    <div class="field"><label>Target quantity</label><input type="number" id="f-qty" value="${prefillQty||1}" min="1"></div>
    <div class="field"><label>Assign to</label><select id="f-worker"><option value="">— unassigned —</option>${Object.values(state.workers).map(w=>`<option value="${w.id}">${escapeHtml(w.name)}</option>`).join('')}</select></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save">Create Job</button></div>`;
  openModal(body);
  document.getElementById('f-recipe-wrap').appendChild(mkCascadeSelect(recipePool(eligible), recipeId, id=>recipeId=id));
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-save').onclick = ()=>{
    const qty = parseInt(document.getElementById('f-qty').value)||0;
    const workerId = document.getElementById('f-worker').value||null;
    if(qty<=0){ toast('Quantity must be positive.', true); return; }
    if(!recipeId){ toast('No recipe available — create one first.', true); return; }
    const job = createJob(recipeId, qty, null);
    job.assignedWorkerId = workerId;
    log(`Manual job created: ${state.recipes[recipeId].name} × ${qty}${workerId?' — assigned to '+state.workers[workerId].name:''}`);
    closeModal(); queueSave(); ui.tab='jobs'; renderAll();
  };
}

function openEditJobModal(job){
  const r = job.recipeSnapshot;
  const body = document.createElement('div');
  body.innerHTML = `<h3>Edit Job — ${escapeHtml(r.name)}</h3>
    <div class="hint mb">${job.id}${job.orderId?' · order '+job.orderId:' · manual'}. Already completed: ${job.completedQty}.</div>
    <div class="field"><label>Target quantity</label><input type="number" id="f-target" value="${job.targetQty}" min="${job.completedQty}"></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save">Save</button></div>`;
  openModal(body);
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-save').onclick = ()=>{
    const val = parseInt(document.getElementById('f-target').value)||0;
    if(val<job.completedQty){ toast(`Can't set target below the ${job.completedQty} already completed.`, true); return; }
    if(setJobTargetQty(job.id, val)){ toast('Job updated.'); closeModal(); renderAll(); }
  };
}

function openAdminCompleteModal(job){
  const r = job.recipeSnapshot;
  const out = state.items[r.outputItemId];
  const scheduledWorkerIds = new Set((job.scheduleBlocks||[]).map(b=>b.workerId));
  if(scheduledWorkerIds.size===0 && job.assignedWorkerId) scheduledWorkerIds.add(job.assignedWorkerId);
  const body = document.createElement('div');
  body.innerHTML = `<h3>Log Completion — ${escapeHtml(r.name)}</h3>
    <div class="hint mb">${job.id} · logging on behalf of a worker who can't do it themselves.</div>
    <div class="field"><label>Credit this to (check everyone who worked on it — co-workers all get credit)</label>
      <div style="max-height:120px;overflow-y:auto;border:1px solid var(--line);border-radius:6px;padding:6px 10px;">
        ${Object.values(state.workers).map(w=>`<label style="display:flex;align-items:center;gap:6px;font-size:13px;padding:3px 0;"><input type="checkbox" class="f-credit-cb" value="${w.id}" style="width:auto;" ${scheduledWorkerIds.has(w.id)?'checked':''}> ${escapeHtml(w.name)}</label>`).join('')}
      </div>
    </div>`;
  openModal(body);

  if(!r.isCutting){
    const cap = maxCompletable(job);
    const wrap = document.createElement('div');
    if(cap<=0){
      wrap.innerHTML = `<div class="hint" style="color:var(--red)">Stock insufficient — can't log any units right now.</div>`;
    } else {
      wrap.innerHTML = `<div class="field"><label>Quantity to log (up to ${cap})</label><input type="number" id="f-qty" value="${cap}" min="1" max="${cap}"></div>`;
    }
    body.appendChild(wrap);
    const actions = document.createElement('div'); actions.className='modal-actions';
    actions.innerHTML = `<button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save" ${cap<=0?'disabled':''}>Log Complete</button>`;
    body.appendChild(actions);
    document.getElementById('f-cancel').onclick = closeModal;
    if(cap>0) document.getElementById('f-save').onclick = ()=>{
      const q = Math.max(1, Math.min(cap, parseInt(document.getElementById('f-qty').value)||0));
      const wids = Array.from(document.querySelectorAll('.f-credit-cb:checked')).map(cb=>cb.value);
      if(completeJob(job.id, q, wids)){ toast(`+${q} ${out.name} — inventory synced.`); closeModal(); renderAll(); }
    };
  } else {
    const rawItem = state.items[r.inputs[0].itemId];
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="field"><label>Beams used (${rawItem.qty} ${escapeHtml(rawItem.name)} available)</label><input type="number" id="f-beams" min="0" max="${rawItem.qty}" value="1"></div>
      <label>Resulting pieces</label><div id="out-lines-wrap"></div>
      <button class="btn small" id="f-addline" type="button">+ Add resulting piece</button>
      <div class="field" style="margin-top:8px;"><label>Note (optional)</label><input type="text" id="f-note"></div>`;
    body.appendChild(wrap);
    const actions = document.createElement('div'); actions.className='modal-actions';
    actions.innerHTML = `<button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save">Submit Cut & Sync Inventory</button>`;
    body.appendChild(actions);

    const compOptions = Object.values(state.items).filter(i=>i.type==='component' || i.type==='raw');
    let outLines = [{itemId: compOptions[0]?compOptions[0].id:'', qty:0}];
    const outLinesWrap = document.getElementById('out-lines-wrap');
    function drawOutLines(){
      outLinesWrap.innerHTML='';
      outLines.forEach((ol,idx)=>{
        const row = document.createElement('div'); row.className='input-line';
        const cascadeWrap = document.createElement('div'); cascadeWrap.style.flex='2';
        cascadeWrap.appendChild(mkCascadeSelect(itemPool(compOptions), ol.itemId, id=> outLines[idx].itemId=id));
        const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.value=ol.qty; qtyInput.style.flex='1';
        qtyInput.onchange = e=> outLines[idx].qty = parseInt(e.target.value)||0;
        const rm = document.createElement('button'); rm.className='btn small danger'; rm.type='button'; rm.textContent='×';
        rm.onclick = ()=>{ outLines.splice(idx,1); drawOutLines(); };
        row.appendChild(cascadeWrap); row.appendChild(qtyInput); row.appendChild(rm);
        outLinesWrap.appendChild(row);
      });
    }
    drawOutLines();
    document.getElementById('f-addline').onclick = ()=>{ outLines.push({itemId: compOptions[0]?compOptions[0].id:'', qty:0}); drawOutLines(); };
    document.getElementById('f-cancel').onclick = closeModal;
    document.getElementById('f-save').onclick = ()=>{
      const beams = parseInt(document.getElementById('f-beams').value)||0;
      const note = document.getElementById('f-note').value.trim();
      if(beams<=0){ toast('Enter beams used.', true); return; }
      if(beams>rawItem.qty){ toast('Not enough beams in stock for that.', true); return; }
      const wids = Array.from(document.querySelectorAll('.f-credit-cb:checked')).map(cb=>cb.value);
      if(submitCuttingRun(job.id, beams, outLines, note, wids)){ toast('Cut logged — inventory synced.'); closeModal(); renderAll(); }
    };
  }
}

/* ---------- Requests Panel ---------- */
function renderRequestsPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Replenishment Requests</h2><p>Raised by workers on the floor when a job is blocked by insufficient stock.</p></div>`;
  el.appendChild(head);
  const reqs = Object.values(state.requests).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  if(reqs.length===0){ el.appendChild(emptyState('No open requests','Requests raised from the worker floor will appear here.')); return el; }
  reqs.forEach(rq=>{
    const it = state.items[rq.itemId];
    const w = rq.workerId?state.workers[rq.workerId]:null;
    const recipe = recipeForOutput(rq.itemId);
    const card = document.createElement('div'); card.className='card';
    card.innerHTML = `<div class="flex-between"><h3>${escapeHtml(it.name)} — short by ${rq.qty} ${it.unit}</h3><span class="tag ${rq.status==='open'?'cut':'product'}">${rq.status}</span></div>
      <div class="hint mb">Requested by ${w?escapeHtml(w.name):'unknown'} on ${new Date(rq.createdAt).toLocaleString()}${rq.note?' — "'+escapeHtml(rq.note)+'"':''}</div>`;
    if(rq.status==='open'){
      if(recipe){
        const btn = document.createElement('button'); btn.className='btn primary small'; btn.textContent='Create job to resolve';
        btn.onclick = ()=>{ rq.status='resolved'; openManualJobModal(rq.itemId, rq.qty); log(`Request resolved via new job — ${it.name}`); };
        card.appendChild(btn);
      } else {
        const btn = document.createElement('button'); btn.className='btn primary small'; btn.textContent='Receive stock';
        btn.onclick = ()=> openReceiveStockModal(rq);
        card.appendChild(btn);
      }
      card.appendChild(mkSmallBtn('Dismiss', ()=>{ rq.status='resolved'; log(`Request dismissed — ${it.name}`); queueSave(); renderAll(); }, 'ghost'));
    }
    el.appendChild(card);
  });
  return el;
}

function openReceiveStockModal(rq){
  const it = state.items[rq.itemId];
  const body = document.createElement('div');
  body.innerHTML = `<h3>Receive Stock — ${escapeHtml(it.name)}</h3>
    <div class="hint mb">${it.name} is a raw material with no recipe — this isn't something a job can produce, it's purchased. Log what came in.</div>
    <div class="field"><label>Quantity received</label><input type="number" id="f-qty" value="${rq.qty}" min="1"></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-save">Add to Stock</button></div>`;
  openModal(body);
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-save').onclick = ()=>{
    const qty = parseInt(document.getElementById('f-qty').value)||0;
    if(qty<=0) return;
    it.qty += qty;
    rq.status = 'resolved';
    log(`Received ${qty} ${it.unit} of ${it.name} — request resolved.`);
    closeModal(); queueSave(); toast(`+${qty} ${it.name} added to stock.`); renderAll();
  };
}

/* ---------- Workers Panel ---------- */
function renderAdminsPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Admins</h2><p>Each admin signs in to the Admin Console with their own name and password.</p></div>`;
  el.appendChild(head);
  const card = document.createElement('div'); card.className='card';
  const list = document.createElement('div');
  const admins = Object.values(state.admins);
  admins.forEach(a=>{
    const row = document.createElement('div'); row.className='flex-between'; row.style.padding='8px 0'; row.style.borderBottom='1px solid var(--bg-2)';
    row.innerHTML = `<div>${escapeHtml(a.name)} ${a.id===ui.adminId?'<span class="hint">(you)</span>':''}</div>`;
    const actions = document.createElement('div');
    actions.appendChild(mkSmallBtn('Reset Password', ()=>{
      const np = prompt(`New password for ${a.name} (min 4 characters):`);
      if(np===null) return;
      if(np.trim().length<4){ toast('Password too short.', true); return; }
      a.password = np.trim(); log(`Password reset for admin ${a.name}.`); queueSave(); toast('Password updated.');
    }));
    if(admins.length>1 && a.id!==ui.adminId){
      actions.appendChild(mkSmallBtn('Remove', ()=>{
        if(!confirm(`Remove admin ${a.name}? They won't be able to sign in anymore.`)) return;
        delete state.admins[a.id]; log(`Admin removed: ${a.name}`); queueSave(); renderAll();
      }, 'danger'));
    }
    row.appendChild(actions);
    list.appendChild(row);
  });
  card.appendChild(list);
  const addRow = document.createElement('div'); addRow.className='row'; addRow.style.marginTop='14px';
  addRow.innerHTML = `<input type="text" id="f-aname" placeholder="Admin name"><input type="password" id="f-apw" placeholder="Password (min 4 chars)">`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ Add';
  addBtn.onclick = ()=>{
    const name = document.getElementById('f-aname').value.trim();
    const pw = document.getElementById('f-apw').value;
    if(!name){ toast('Enter a name.', true); return; }
    if(pw.trim().length<4){ toast('Password too short — use at least 4 characters.', true); return; }
    const id = nid('adm'); state.admins[id]={id,name,password:pw.trim()};
    log(`Admin added: ${name}`); queueSave(); renderAll();
  };
  addRow.appendChild(addBtn);
  card.appendChild(addRow);
  el.appendChild(card);
  return el;
}

function collectHistoryEntries(fromDate, toDate){
  // fromDate/toDate are 'YYYY-MM-DD' strings (inclusive). Flattens every
  // job's history into a single list with enough context (item names,
  // worker names) to report on, filtered to the requested range.
  // workerIds is an array — co-workers on the same job both get full
  // credit. Falls back to the old singular `workerId` field for entries
  // logged before multi-worker credit existed.
  const entries = [];
  Object.values(state.jobs).forEach(job=>{
    const r = job.recipeSnapshot;
    (job.history||[]).forEach(h=>{
      const day = h.ts.slice(0,10);
      if(fromDate && day<fromDate) return;
      if(toDate && day>toDate) return;
      const workerIds = h.workerIds || (h.workerId?[h.workerId]:[]);
      if(h.type==='complete'){
        entries.push({ day, ts:h.ts, jobId:job.id, recipeName:r.name, itemId:h.outputItemId,
          itemName:state.items[h.outputItemId]?state.items[h.outputItemId].name:'?', qty:h.qty,
          type:'complete', workerIds });
      } else if(h.type==='cut'){
        entries.push({ day, ts:h.ts, jobId:job.id, recipeName:r.name, itemId:null, itemName:'Cutting run',
          qty:h.producedTarget||0, beamsUsed:h.beamsUsed||0, rawItemId:h.rawItemId,
          rawItemName: state.items[h.rawItemId]?state.items[h.rawItemId].name:'?', type:'cut', workerIds });
      }
    });
  });
  return entries.sort((a,b)=>b.ts.localeCompare(a.ts));
}

// Reusable horizontal bar chart. `data` is [{label, value}] — sort it
// before passing in, this just renders. Used across every Reports view so
// By Day / By Worker / By Item / By Material all look and behave the same.
function mkBarChart(data, opts={}){
  const wrap = document.createElement('div');
  const items = opts.maxBars ? data.slice(0, opts.maxBars) : data;
  if(items.length===0){ wrap.innerHTML = `<div class="hint" style="padding:6px 0;">No data in this range.</div>`; return wrap; }
  const max = Math.max(...items.map(d=>d.value), 1);
  items.forEach(d=>{
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:10px;padding:5px 0;';
    row.innerHTML = `
      <div style="width:${opts.labelWidth||130}px;flex-shrink:0;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(d.label)}">${escapeHtml(d.label)}</div>
      <div style="flex:1;background:var(--bg-2);border-radius:4px;overflow:hidden;height:16px;">
        <div style="width:${Math.round(d.value/max*100)}%;background:var(${opts.color||'--yellow'});height:100%;border-radius:4px;"></div>
      </div>
      <div style="width:48px;text-align:right;font-size:12px;font-weight:600;flex-shrink:0;">${d.value}${opts.unit?' '+opts.unit:''}</div>`;
    wrap.appendChild(row);
  });
  return wrap;
}

function collectScheduleEntries(fromDate, toDate){
  return Object.values(state.schedule).filter(t=>{
    if(fromDate && t.date<fromDate) return false;
    if(toDate && t.date>toDate) return false;
    return true;
  });
}
function taskMinutes(t){ return Math.max(0, timeToMinutes(t.endTime)-timeToMinutes(t.startTime)); }

function renderReportsPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Reports</h2><p>Completed work over any span you pick — click a number below to drill in, or use the tabs.</p></div>`;
  el.appendChild(head);

  // Date range controls
  const filterBar = document.createElement('div'); filterBar.className='row'; filterBar.style.cssText='align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap;';
  const mkPreset = (label, days)=>{
    const b = document.createElement('button'); b.className='btn small ghost'; b.textContent=label;
    b.onclick = ()=>{
      const to = new Date();
      const from = days===null ? null : new Date(Date.now()-(days-1)*24*60*60*1000);
      ui.reportsFrom = from ? from.toISOString().slice(0,10) : '';
      ui.reportsTo = to.toISOString().slice(0,10);
      renderAll();
    };
    return b;
  };
  filterBar.appendChild(mkPreset('Today', 1));
  filterBar.appendChild(mkPreset('This Week', 7));
  filterBar.appendChild(mkPreset('This Month', 30));
  filterBar.appendChild(mkPreset('All Time', null));
  const fromField = document.createElement('div'); fromField.innerHTML = `<label class="hint" style="display:block;margin-bottom:2px;">From</label>`;
  const fromInput = document.createElement('input'); fromInput.type='date'; fromInput.value=ui.reportsFrom;
  fromInput.onchange = e=>{ ui.reportsFrom = e.target.value; renderAll(); };
  fromField.appendChild(fromInput);
  const toField = document.createElement('div'); toField.innerHTML = `<label class="hint" style="display:block;margin-bottom:2px;">To</label>`;
  const toInput = document.createElement('input'); toInput.type='date'; toInput.value=ui.reportsTo;
  toInput.onchange = e=>{ ui.reportsTo = e.target.value; renderAll(); };
  toField.appendChild(toInput);
  filterBar.appendChild(fromField); filterBar.appendChild(toField);
  el.appendChild(filterBar);

  const entries = collectHistoryEntries(ui.reportsFrom, ui.reportsTo);
  const completions = entries.filter(e=>e.type==='complete');
  const cuts = entries.filter(e=>e.type==='cut');
  const totalUnits = completions.reduce((s,e)=>s+e.qty,0) + cuts.reduce((s,e)=>s+e.qty,0);
  const totalBeams = cuts.reduce((s,e)=>s+e.beamsUsed,0);

  if(entries.length===0){
    el.appendChild(emptyState('No completed work in this range','Try a wider date range, or check back once some jobs have progress logged.'));
    return el;
  }

  // Clickable stat cards — double as quick-nav into the relevant detail view
  const view = ui.reportsView || 'overview';
  const statRow = document.createElement('div'); statRow.className='row'; statRow.style.cssText='gap:12px;margin-bottom:16px;flex-wrap:wrap;';
  const mkStat = (label, value, viewKey)=>{
    const active = view===viewKey;
    const c = document.createElement('div'); c.className='card';
    c.style.cssText = `flex:1;min-width:150px;text-align:center;cursor:pointer;border-color:${active?'var(--yellow)':'var(--line)'};`;
    c.innerHTML = `<div style="font-size:26px;font-weight:700;${active?'color:var(--yellow);':''}">${value}</div><div class="hint" style="margin-top:2px;">${label}</div>`;
    c.onclick = ()=>{ ui.reportsView = viewKey; renderAll(); };
    return c;
  };
  statRow.appendChild(mkStat('Units Produced', totalUnits, 'overview'));
  statRow.appendChild(mkStat('Assembly Completions', completions.length, 'item'));
  statRow.appendChild(mkStat('Cutting Runs', cuts.length, 'material'));
  statRow.appendChild(mkStat('Beams Used', totalBeams, 'material'));
  el.appendChild(statRow);

  // Tabs — same views the stat cards jump to, for free browsing
  const viewTabs = [['overview','Overview'],['day','By Day'],['worker','By Worker'],['item','By Item'],['material','By Material'],['task','By Task']];
  const tabRow = document.createElement('div'); tabRow.style.cssText='display:flex;gap:6px;margin-bottom:16px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:12px;';
  viewTabs.forEach(([key,label])=>{
    const b = document.createElement('button'); b.className='btn small ' + (view===key?'primary':'ghost'); b.textContent=label;
    b.onclick = ()=>{ ui.reportsView=key; renderAll(); };
    tabRow.appendChild(b);
  });
  el.appendChild(tabRow);

  // Shared aggregations
  const byDay = {};
  entries.forEach(e=>{ byDay[e.day] = (byDay[e.day]||0) + e.qty; });
  const byWorker = {};
  entries.forEach(e=>{
    const keys = e.workerIds && e.workerIds.length>0 ? e.workerIds : ['__unassigned'];
    keys.forEach(key=>{
      if(!byWorker[key]) byWorker[key] = { units:0, completions:0, cuts:0, beams:0, jobs:new Set() };
      byWorker[key].units += e.qty;
      byWorker[key].jobs.add(e.jobId);
      if(e.type==='complete') byWorker[key].completions++;
      else { byWorker[key].cuts++; byWorker[key].beams += e.beamsUsed; }
    });
  });
  const byItem = {};
  completions.forEach(e=>{ byItem[e.itemName] = (byItem[e.itemName]||0) + e.qty; });
  const byMaterial = {};
  cuts.forEach(e=>{
    const key = e.rawItemName;
    if(!byMaterial[key]) byMaterial[key] = { beams:0, produced:0, runs:0 };
    byMaterial[key].beams += e.beamsUsed;
    byMaterial[key].produced += e.qty;
    byMaterial[key].runs += 1;
  });

  const workerName = wid => wid==='__unassigned' ? 'Unattributed' : (state.workers[wid]?state.workers[wid].name:'Removed worker');

  if(view==='overview'){
    const dayChartData = Object.keys(byDay).sort().map(d=>({label:new Date(d+'T00:00:00').toLocaleDateString(undefined,{month:'short',day:'numeric'}), value:byDay[d]}));
    const dayCard = document.createElement('div'); dayCard.className='card';
    dayCard.innerHTML = `<h3>Units Produced by Day</h3>`;
    dayCard.appendChild(mkBarChart(dayChartData, {color:'--yellow', maxBars:14}));
    el.appendChild(dayCard);

    const cols = document.createElement('div'); cols.style.cssText='display:flex;gap:16px;margin-top:16px;flex-wrap:wrap;';
    const topWorkers = document.createElement('div'); topWorkers.className='card'; topWorkers.style.flex='1'; topWorkers.style.minWidth='280px';
    topWorkers.innerHTML = `<h3>Top Workers</h3>`;
    topWorkers.appendChild(mkBarChart(Object.entries(byWorker).sort((a,b)=>b[1].units-a[1].units).map(([wid,d])=>({label:workerName(wid), value:d.units})), {color:'--blue', maxBars:5}));
    const seeAllW = document.createElement('button'); seeAllW.className='btn small ghost'; seeAllW.style.marginTop='8px'; seeAllW.textContent='See full breakdown →';
    seeAllW.onclick = ()=>{ ui.reportsView='worker'; renderAll(); };
    topWorkers.appendChild(seeAllW);
    cols.appendChild(topWorkers);

    const topItems = document.createElement('div'); topItems.className='card'; topItems.style.flex='1'; topItems.style.minWidth='280px';
    topItems.innerHTML = `<h3>Top Items</h3>`;
    topItems.appendChild(mkBarChart(Object.entries(byItem).sort((a,b)=>b[1]-a[1]).map(([name,qty])=>({label:name, value:qty})), {color:'--green', maxBars:5}));
    const seeAllI = document.createElement('button'); seeAllI.className='btn small ghost'; seeAllI.style.marginTop='8px'; seeAllI.textContent='See full breakdown →';
    seeAllI.onclick = ()=>{ ui.reportsView='item'; renderAll(); };
    topItems.appendChild(seeAllI);
    cols.appendChild(topItems);
    el.appendChild(cols);
  }

  else if(view==='day'){
    const dayCard = document.createElement('div'); dayCard.className='card';
    dayCard.innerHTML = `<h3>Units Produced by Day</h3>`;
    dayCard.appendChild(mkBarChart(Object.keys(byDay).sort().map(d=>({label:new Date(d+'T00:00:00').toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'}), value:byDay[d]})), {color:'--yellow', labelWidth:150}));
    el.appendChild(dayCard);
  }

  else if(view==='worker'){
    const chartCard = document.createElement('div'); chartCard.className='card';
    chartCard.innerHTML = `<h3>Units Produced by Worker</h3>`;
    chartCard.appendChild(mkBarChart(Object.entries(byWorker).sort((a,b)=>b[1].units-a[1].units).map(([wid,d])=>({label:workerName(wid), value:d.units})), {color:'--blue', labelWidth:150}));
    el.appendChild(chartCard);

    const tblCard = document.createElement('div'); tblCard.className='card'; tblCard.style.marginTop='16px';
    tblCard.innerHTML = `<h3>Detail</h3>`;
    const tbl = document.createElement('table');
    tbl.innerHTML = `<tr><th>Worker</th><th>Units Produced</th><th>Assembly</th><th>Cutting Runs</th><th>Beams Used</th><th>Jobs Touched</th></tr>` +
      Object.entries(byWorker).sort((a,b)=>b[1].units-a[1].units).map(([wid,d])=>
        `<tr><td>${escapeHtml(workerName(wid))}</td><td>${d.units}</td><td>${d.completions}</td><td>${d.cuts}</td><td>${d.beams}</td><td>${d.jobs.size}</td></tr>`
      ).join('');
    tblCard.appendChild(tbl);
    el.appendChild(tblCard);
  }

  else if(view==='item'){
    const chartCard = document.createElement('div'); chartCard.className='card';
    chartCard.innerHTML = `<h3>Assembly Completions by Item</h3><div class="hint mb">What got assembled, and how much of it.</div>`;
    chartCard.appendChild(mkBarChart(Object.entries(byItem).sort((a,b)=>b[1]-a[1]).map(([name,qty])=>({label:name, value:qty})), {color:'--green', labelWidth:170}));
    el.appendChild(chartCard);
  }

  else if(view==='material'){
    const chartCard = document.createElement('div'); chartCard.className='card';
    chartCard.innerHTML = `<h3>Beams Used by Material</h3><div class="hint mb">Which raw material got cut, and how much of it.</div>`;
    chartCard.appendChild(mkBarChart(Object.entries(byMaterial).sort((a,b)=>b[1].beams-a[1].beams).map(([name,d])=>({label:name, value:d.beams})), {color:'--yellow', labelWidth:150}));
    el.appendChild(chartCard);

    const tblCard = document.createElement('div'); tblCard.className='card'; tblCard.style.marginTop='16px';
    tblCard.innerHTML = `<h3>Detail</h3>`;
    const tbl = document.createElement('table');
    tbl.innerHTML = `<tr><th>Material</th><th>Beams Used</th><th>Cutting Runs</th><th>Pieces Produced</th></tr>` +
      Object.entries(byMaterial).sort((a,b)=>b[1].beams-a[1].beams).map(([name,d])=>
        `<tr><td>${escapeHtml(name)}</td><td>${d.beams}</td><td>${d.runs}</td><td>${d.produced}</td></tr>`
      ).join('');
    tblCard.appendChild(tbl);
    el.appendChild(tblCard);
  }

  else if(view==='task'){
    const schedEntries = collectScheduleEntries(ui.reportsFrom, ui.reportsTo);
    if(schedEntries.length===0){
      el.appendChild(emptyState('No scheduled tasks in this range', 'Add tasks from the Schedule tab to start seeing this breakdown.'));
    } else {
      // Output produced, by task title — grouped with unit since units can
      // differ per task (pieces, ladders, assemblies, ...).
      const outputByTitle = {};
      schedEntries.forEach(t=>{
        if(t.producedQty===null || t.producedQty===undefined || t.producedQty==='') return;
        const key = t.title + (t.producedUnit?' ('+t.producedUnit+')':'');
        outputByTitle[key] = (outputByTitle[key]||0) + Number(t.producedQty);
      });
      if(Object.keys(outputByTitle).length>0){
        const outputCard = document.createElement('div'); outputCard.className='card';
        outputCard.innerHTML = `<h3>Output by Task</h3><div class="hint mb">Actual quantities logged, by task title.</div>`;
        outputCard.appendChild(mkBarChart(
          Object.entries(outputByTitle).sort((a,b)=>b[1]-a[1]).map(([title,qty])=>({label:title, value:qty})),
          {color:'--yellow', labelWidth:170}
        ));
        el.appendChild(outputCard);
      } else {
        const warn = document.createElement('div'); warn.className='card';
        warn.innerHTML = `<h3>No output logged yet</h3><div class="hint">Tasks are scheduled in this range, but nobody's logged what they produced — that happens from the worker's own Today's Schedule view, or by editing a task here.</div>`;
        el.appendChild(warn);
      }

      // Time by task title, across all workers
      const byTitle = {};
      schedEntries.forEach(t=>{ byTitle[t.title] = (byTitle[t.title]||0) + taskMinutes(t); });
      const titleCard = document.createElement('div'); titleCard.className='card'; titleCard.style.marginTop='16px';
      titleCard.innerHTML = `<h3>Time by Task</h3><div class="hint mb">Total scheduled time across all workers, by task title.</div>`;
      titleCard.appendChild(mkBarChart(
        Object.entries(byTitle).sort((a,b)=>b[1]-a[1]).map(([title,mins])=>({label:title, value:Math.round(mins/60*10)/10})),
        {color:'--green', labelWidth:150, unit:'h'}
      ));
      el.appendChild(titleCard);

      // Per-worker totals + idle time (gaps between that day's scheduled tasks)
      const byWorker = {};
      Object.values(state.workers).forEach(w=>{ byWorker[w.id] = { name:w.name, byTitle:{}, outputByTitle:{}, totalMin:0, idleMin:0 }; });
      schedEntries.forEach(t=>{
        if(!byWorker[t.workerId]) return;
        byWorker[t.workerId].byTitle[t.title] = (byWorker[t.workerId].byTitle[t.title]||0) + taskMinutes(t);
        byWorker[t.workerId].totalMin += taskMinutes(t);
        if(t.producedQty!==null && t.producedQty!==undefined && t.producedQty!==''){
          const key = t.title + (t.producedUnit?' ('+t.producedUnit+')':'');
          byWorker[t.workerId].outputByTitle[key] = (byWorker[t.workerId].outputByTitle[key]||0) + Number(t.producedQty);
        }
      });
      const byWorkerDay = {};
      schedEntries.forEach(t=>{
        const key = t.workerId+'_'+t.date;
        (byWorkerDay[key] = byWorkerDay[key]||[]).push(t);
      });
      Object.entries(byWorkerDay).forEach(([key, tasks])=>{
        const wid = key.split('_')[0];
        if(!byWorker[wid]) return;
        const sorted = tasks.slice().sort((a,b)=>a.startTime.localeCompare(b.startTime));
        for(let i=1;i<sorted.length;i++){
          const gap = timeToMinutes(sorted[i].startTime) - timeToMinutes(sorted[i-1].endTime);
          if(gap>0) byWorker[wid].idleMin += gap;
        }
      });
      const activeWorkers = Object.values(byWorker).filter(d=>d.totalMin>0).sort((a,b)=>b.totalMin-a.totalMin);

      const chartCard = document.createElement('div'); chartCard.className='card'; chartCard.style.marginTop='16px';
      chartCard.innerHTML = `<h3>Scheduled Hours by Worker</h3>`;
      chartCard.appendChild(mkBarChart(activeWorkers.map(d=>({label:d.name, value:Math.round(d.totalMin/60*10)/10})), {color:'--blue', labelWidth:150, unit:'h'}));
      el.appendChild(chartCard);

      const tblCard = document.createElement('div'); tblCard.className='card'; tblCard.style.marginTop='16px';
      tblCard.innerHTML = `<h3>Detail by Worker</h3><div class="hint mb">"Idle" = gaps between scheduled tasks on days they had at least one — not full-day absence, since there's no fixed shift length.</div>`;
      const tbl = document.createElement('table');
      tbl.innerHTML = `<tr><th>Worker</th><th>Scheduled</th><th>Idle (gaps)</th><th>Time Breakdown</th><th>Output</th></tr>` +
        activeWorkers.map(d=>{
          const breakdown = Object.entries(d.byTitle).sort((a,b)=>b[1]-a[1]).map(([title,mins])=>`${escapeHtml(title)}: ${(mins/60).toFixed(1)}h`).join(', ');
          const output = Object.entries(d.outputByTitle).sort((a,b)=>b[1]-a[1]).map(([title,qty])=>`${escapeHtml(title)}: ${qty}`).join(', ') || '<span class="hint">none logged</span>';
          return `<tr><td>${escapeHtml(d.name)}</td><td>${(d.totalMin/60).toFixed(1)}h</td><td>${(d.idleMin/60).toFixed(1)}h</td><td class="hint">${breakdown}</td><td class="hint">${output}</td></tr>`;
        }).join('');
      tblCard.appendChild(tbl);
      el.appendChild(tblCard);
    }
  }

  return el;
}

function scheduleDayRange(tasksForDay){
  // Default 8:00–18:00, but widen automatically if any task falls outside
  // that window — keeps this simple with no separate "shift settings" to
  // configure, while still handling early/late outliers gracefully.
  let startMin = timeToMinutes('08:00'), endMin = timeToMinutes('18:00');
  tasksForDay.forEach(t=>{
    startMin = Math.min(startMin, timeToMinutes(t.startTime));
    endMin = Math.max(endMin, timeToMinutes(t.endTime));
  });
  return {startMin, endMin};
}

function openCategoriesModal(){
  const body = document.createElement('div');
  body.innerHTML = `<h3>Task Categories</h3><div class="hint mb">Color-codes task blocks on the Schedule grid. Add, rename, recolor, or remove as you like.</div>
    <div id="cat-list"></div>
    <div class="row" style="gap:8px;margin-top:10px;">
      <input type="text" id="cat-new-name" placeholder="New category name" style="flex:2;">
      <input type="color" id="cat-new-color" value="#F2B705" style="flex:0 0 50px;">
      <button class="btn small primary" id="cat-add">+ Add</button>
    </div>
    <div class="modal-actions"><button class="btn primary" id="cat-done">Done</button></div>`;
  openModal(body);
  function drawList(){
    const wrap = document.getElementById('cat-list');
    wrap.innerHTML='';
    Object.values(state.categories).forEach(c=>{
      const row = document.createElement('div'); row.style.cssText='display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:1px solid var(--bg-2);';
      const colorInput = document.createElement('input'); colorInput.type='color'; colorInput.value=c.color; colorInput.style.cssText='flex:0 0 40px;';
      colorInput.onchange = ()=>{ saveCategory({id:c.id, name:c.name, color:colorInput.value}); };
      const nameInput = document.createElement('input'); nameInput.type='text'; nameInput.value=c.name; nameInput.style.flex='1';
      nameInput.onchange = ()=>{ saveCategory({id:c.id, name:nameInput.value, color:c.color}); drawList(); };
      const delBtn = mkSmallBtn('Remove', ()=>{ deleteCategory(c.id); drawList(); renderAll(); }, 'danger');
      row.appendChild(colorInput); row.appendChild(nameInput); row.appendChild(delBtn);
      wrap.appendChild(row);
    });
  }
  drawList();
  document.getElementById('cat-add').onclick = ()=>{
    const name = document.getElementById('cat-new-name').value.trim();
    const color = document.getElementById('cat-new-color').value;
    if(!name){ toast('Enter a name.', true); return; }
    saveCategory({name, color});
    document.getElementById('cat-new-name').value='';
    drawList(); renderAll();
  };
  document.getElementById('cat-done').onclick = ()=>{ closeModal(); renderAll(); };
}

function openJobBlockModal(job, block){
  const r = job.recipeSnapshot;
  const w = state.workers[block.workerId];
  const body = document.createElement('div');
  body.innerHTML = `<h3>${escapeHtml(r.name)}</h3>
    <div class="hint mb">${job.id} · Progress: ${job.completedQty}/${job.targetQty} ${state.items[r.outputItemId]?escapeHtml(state.items[r.outputItemId].name):''}</div>
    <div class="field"><label>Worker</label><select id="f-blk-worker">${Object.values(state.workers).map(wk=>`<option value="${wk.id}" ${block.workerId===wk.id?'selected':''}>${escapeHtml(wk.name)}</option>`).join('')}</select></div>
    <div class="field"><label>Date</label><input type="date" id="f-blk-date" value="${block.date}"></div>
    <div class="row" style="gap:10px;">
      <div class="field" style="flex:1;"><label>Start time</label><input type="time" id="f-blk-start" value="${block.startTime}"></div>
      <div class="field" style="flex:1;"><label>End time</label><input type="time" id="f-blk-end" value="${block.endTime}"></div>
    </div>
    <div class="modal-actions">
      <button class="btn danger" id="f-blk-remove">Remove from Schedule</button>
      <button class="btn ghost" id="f-cancel">Cancel</button>
      <button class="btn primary" id="f-blk-save">Save</button>
    </div>
    ${job.status!=='done'?'<button class="btn primary" id="f-blk-complete" style="width:100%;margin-top:8px;">Log Completion</button>':''}`;
  openModal(body);
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-blk-remove').onclick = ()=>{
    if(confirm('Remove this from the schedule? The job itself stays — this only unschedules it.')){
      removeJobScheduleBlock(job.id, block.id); closeModal(); toast('Removed from schedule.'); renderAll();
    }
  };
  document.getElementById('f-blk-save').onclick = ()=>{
    const res = updateJobScheduleBlock(job.id, block.id, {
      workerId: document.getElementById('f-blk-worker').value,
      date: document.getElementById('f-blk-date').value,
      startTime: document.getElementById('f-blk-start').value,
      endTime: document.getElementById('f-blk-end').value,
    });
    if(!res.ok){ toast(res.error, true); return; }
    closeModal(); toast('Saved.'); renderAll();
  };
  const completeBtn = document.getElementById('f-blk-complete');
  if(completeBtn){ completeBtn.onclick = ()=>{ closeModal(); openAdminCompleteModal(job); }; }
}

function openTaskModal(prefill){
  const isNew = !prefill.id;
  const body = document.createElement('div');
  const recipeOptions = Object.values(state.recipes).map(r=>`<option value="${r.id}" ${prefill.recipeId===r.id?'selected':''}>${escapeHtml(r.name)}</option>`).join('');
  const workerChecks = Object.values(state.workers).map(w=>
    `<label style="display:flex;align-items:center;gap:6px;font-size:13px;padding:3px 0;">
      <input type="checkbox" class="f-worker-cb" value="${w.id}" ${prefill.workerId===w.id?'checked':''} style="width:auto;"> ${escapeHtml(w.name)}
    </label>`).join('');

  let outputMode = prefill.recipeId ? 'recipe' : (prefill.outputItemId ? 'existing' : 'none');
  let selectedExistingItemId = prefill.outputItemId || null;
  let newInputs = []; // ad-hoc BOM rows, only used if the admin defines them

  body.innerHTML = `<h3>${isNew?'New Task':'Edit Task'}</h3>
    <div class="field"><label>Worker(s)</label><div style="max-height:120px;overflow-y:auto;border:1px solid var(--line);border-radius:6px;padding:6px 10px;">${workerChecks}</div>
      ${isNew?'<div class="hint" style="margin-top:2px;">Check more than one to give the same task to several workers at once.</div>':''}</div>
    <div class="field"><label>Date</label><input type="date" id="f-date" value="${prefill.date||ui.scheduleDate}"></div>
    <div class="row" style="gap:10px;">
      <div class="field" style="flex:1;"><label>Start time</label><input type="time" id="f-start" value="${prefill.startTime||'09:00'}"></div>
      <div class="field" style="flex:1;"><label>End time</label><input type="time" id="f-end" value="${prefill.endTime||'09:15'}"></div>
    </div>
    <div class="field"><label>Link to a recipe (optional — auto-fills title, real production)</label><select id="f-recipe"><option value="">— none —</option>${recipeOptions}</select></div>
    <div class="field"><label>Title</label><input type="text" id="f-title" value="${escapeHtml(prefill.title||'')}" placeholder="e.g. Cut Rails, Cleaning, Packing"></div>
    <div class="field"><label>Plan detail (optional)</label><input type="text" id="f-detail" value="${escapeHtml(prefill.detail||'')}" placeholder="e.g. target 10 pieces"></div>
    <div class="field"><label>Category (color-codes this task)</label>
      <div class="row" style="gap:8px;align-items:center;">
        <select id="f-category" style="flex:1;">
          <option value="">— none —</option>
          ${Object.values(state.categories).map(c=>`<option value="${c.id}" ${prefill.categoryId===c.id?'selected':''}>${escapeHtml(c.name)}</option>`).join('')}
        </select>
        <span id="f-category-swatch" style="width:20px;height:20px;border-radius:5px;flex-shrink:0;background:${prefill.categoryId&&state.categories[prefill.categoryId]?state.categories[prefill.categoryId].color:'transparent'};border:1px solid var(--line);"></span>
      </div>
    </div>

    <div id="f-output-section" class="field" style="background:var(--bg-2);border-radius:8px;padding:10px;"></div>

    <div id="f-output-log-section" class="field" style="background:var(--bg-2);border-radius:8px;padding:10px;"></div>

    <div class="field"><label>Notes (optional)</label><textarea id="f-notes" rows="2">${escapeHtml(prefill.notes||'')}</textarea></div>
    <div class="modal-actions">
      ${!isNew?'<button class="btn danger" id="f-del">Delete</button>':'<span></span>'}
      <button class="btn ghost" id="f-cancel">Cancel</button>
      <button class="btn primary" id="f-save">Save</button>
    </div>`;
  openModal(body);

  function drawOutputLogSection(){
    const wrap = document.getElementById('f-output-log-section');
    if(isNew){
      wrap.innerHTML = `<div class="hint">Save this task first — you'll be able to log actual output once it's created (and once the work is actually done).</div>`;
      return;
    }
    const t = state.schedule[prefill.id];
    const hasOutput = t && t.producedQty!==null && t.producedQty!==undefined;
    if(hasOutput){
      wrap.innerHTML = `<label>Actual output</label>
        <div style="color:var(--green);">✓ Logged: ${t.producedQty} ${escapeHtml(t.producedUnit||'')}</div>
        <button type="button" class="btn small ghost" id="f-clear-output" style="margin-top:6px;">Clear (reverses inventory)</button>`;
      document.getElementById('f-clear-output').onclick = ()=>{
        const res = clearTaskOutput(prefill.id);
        if(!res.ok){ toast(res.error, true); return; }
        toast('Cleared.'); drawOutputLogSection();
      };
    } else {
      wrap.innerHTML = `<label>Actual output produced (optional — log once the work is done)</label>
        <div class="row" style="gap:10px;">
          <input type="number" id="f-log-qty" min="0" step="1" placeholder="Qty" style="flex:1;">
          <input type="text" id="f-log-unit" value="${escapeHtml(prefill.producedUnit||'')}" placeholder="Unit (e.g. assemblies, ladders, pieces)" style="flex:2;">
          <button type="button" class="btn small primary" id="f-log-btn">Log</button>
        </div>
        <div class="hint" style="margin-top:2px;">${t&&(t.recipeId||t.outputItemId)?'Linked to inventory — logging here moves real stock.':'Not linked to an item — this is descriptive only.'}</div>`;
      document.getElementById('f-log-btn').onclick = ()=>{
        const q = parseFloat(document.getElementById('f-log-qty').value);
        if(isNaN(q)){ toast('Enter a quantity.', true); return; }
        t.producedUnit = document.getElementById('f-log-unit').value.trim();
        const res = logTaskOutput(prefill.id, q);
        if(!res.ok){ toast(res.error, true); return; }
        toast('Logged.'); drawOutputLogSection(); renderAll();
      };
    }
  }

  function drawOutputSection(){
    const recipeSelected = !!document.getElementById('f-recipe').value;
    const wrap = document.getElementById('f-output-section');
    if(recipeSelected){
      wrap.innerHTML = `<div class="hint">Output is handled by the linked recipe — its inputs are deducted and its output item credited automatically when you log a quantity.</div>`;
      return;
    }
    wrap.innerHTML = `<label>Or, what does this produce? (optional — no recipe linked)</label>
      <select id="f-outmode">
        <option value="none" ${outputMode==='none'?'selected':''}>Nothing — just tracking time</option>
        <option value="existing" ${outputMode==='existing'?'selected':''}>Add to an existing item</option>
        <option value="new" ${outputMode==='new'?'selected':''}>Create a brand-new item</option>
      </select>
      <div id="f-outmode-detail" style="margin-top:8px;"></div>`;
    document.getElementById('f-outmode').onchange = (e)=>{ outputMode = e.target.value; drawOutputDetail(); };
    drawOutputDetail();
  }

  function drawOutputDetail(){
    const detailWrap = document.getElementById('f-outmode-detail');
    if(outputMode==='existing'){
      detailWrap.innerHTML = `<div id="f-existing-item-wrap"></div>`;
      const pool = itemPool(Object.values(state.items));
      document.getElementById('f-existing-item-wrap').appendChild(mkCascadeSelect(pool, selectedExistingItemId, id=> selectedExistingItemId=id));
      drawInputsBuilder(detailWrap);
    } else if(outputMode==='new'){
      detailWrap.innerHTML = `
        <div class="row" style="gap:10px;">
          <input type="text" id="f-newitem-name" placeholder="New item name" style="flex:2;">
          <select id="f-newitem-type" style="flex:1;">
            <option value="component">Component</option>
            <option value="raw">Raw material</option>
            <option value="product">Product</option>
          </select>
          <input type="text" id="f-newitem-unit" placeholder="Unit (pcs)" style="flex:1;">
        </div>
        <div id="f-newitem-inputs-anchor"></div>`;
      drawInputsBuilder(document.getElementById('f-newitem-inputs-anchor'));
    } else {
      detailWrap.innerHTML = '';
    }
  }

  function drawInputsBuilder(anchor){
    const box = document.createElement('div'); box.style.marginTop='10px';
    box.innerHTML = `<label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="f-define-inputs" style="width:auto;" ${newInputs.length>0?'checked':''}> Also define what this consumes (creates a reusable recipe)</label>
      <div id="f-inputs-lines" style="margin-top:6px;display:${newInputs.length>0?'block':'none'};"></div>
      <button type="button" class="btn small" id="f-inputs-add" style="margin-top:6px;display:${newInputs.length>0?'inline-block':'none'};">+ Add input</button>`;
    anchor.appendChild(box);
    const linesWrap = box.querySelector('#f-inputs-lines');
    const addBtn = box.querySelector('#f-inputs-add');
    function drawLines(){
      linesWrap.innerHTML='';
      newInputs.forEach((inp,idx)=>{
        const row = document.createElement('div'); row.className='input-line';
        const cascadeWrap = document.createElement('div'); cascadeWrap.style.flex='2';
        cascadeWrap.appendChild(mkCascadeSelect(itemPool(Object.values(state.items).filter(i=>i.type!=='product')), inp.itemId, id=> newInputs[idx].itemId=id));
        const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.step='1'; qtyInput.value=inp.qty; qtyInput.style.flex='1';
        qtyInput.onchange = e=> newInputs[idx].qty = parseFloat(e.target.value)||0;
        const rm = document.createElement('button'); rm.className='btn small danger'; rm.type='button'; rm.textContent='×';
        rm.onclick = ()=>{ newInputs.splice(idx,1); drawLines(); };
        row.appendChild(cascadeWrap); row.appendChild(qtyInput); row.appendChild(rm);
        linesWrap.appendChild(row);
      });
    }
    box.querySelector('#f-define-inputs').onchange = (e)=>{
      const on = e.target.checked;
      linesWrap.style.display = on?'block':'none';
      addBtn.style.display = on?'inline-block':'none';
      if(on && newInputs.length===0){ newInputs.push({itemId:null, qty:1}); drawLines(); }
    };
    addBtn.onclick = ()=>{ newInputs.push({itemId:null, qty:1}); drawLines(); };
    drawLines();
  }

  drawOutputSection();
  drawOutputLogSection();
  document.getElementById('f-recipe').onchange = (e)=>{
    if(e.target.value && state.recipes[e.target.value]){ document.getElementById('f-title').value = state.recipes[e.target.value].name; }
    drawOutputSection();
  };
  document.getElementById('f-category').onchange = (e)=>{
    const c = state.categories[e.target.value];
    document.getElementById('f-category-swatch').style.background = c ? c.color : 'transparent';
  };
  document.getElementById('f-cancel').onclick = closeModal;
  if(!isNew){
    document.getElementById('f-del').onclick = ()=>{
      if(confirm('Delete this task?')){ deleteTask(prefill.id); closeModal(); toast('Task deleted.'); renderAll(); }
    };
  }
  document.getElementById('f-save').onclick = ()=>{
    const workerIds = Array.from(document.querySelectorAll('.f-worker-cb:checked')).map(cb=>cb.value);
    let recipeId = document.getElementById('f-recipe').value || null;
    let outputItemId = null;

    if(!recipeId){
      if(outputMode==='existing'){
        outputItemId = selectedExistingItemId;
      } else if(outputMode==='new'){
        const name = document.getElementById('f-newitem-name').value.trim();
        if(!name){ toast('Enter a name for the new item.', true); return; }
        const type = document.getElementById('f-newitem-type').value;
        const unit = document.getElementById('f-newitem-unit').value.trim() || 'pcs';
        outputItemId = createItemQuick(name, type, unit);
      }
      // If inputs were defined for this output, turn them into a real
      // recipe (reusable in Orders/Jobs too) and link the task to it —
      // this keeps ONE deduction path instead of a second shadow system.
      if(outputItemId && newInputs.length>0 && newInputs.some(i=>i.itemId)){
        const cleanInputs = newInputs.filter(i=>i.itemId && i.qty>0);
        if(cleanInputs.length>0){
          const rid = nid('recipe');
          const title = document.getElementById('f-title').value.trim() || state.items[outputItemId].name;
          state.recipes[rid] = { id:rid, name:title, outputItemId, inputs:cleanInputs, isCutting:false };
          log(`Recipe created from task: ${title}`);
          recipeId = rid;
        }
      }
    }

    const taskBase = {
      id: prefill.id || null,
      date: document.getElementById('f-date').value,
      startTime: document.getElementById('f-start').value,
      endTime: document.getElementById('f-end').value,
      recipeId,
      outputItemId: recipeId ? null : outputItemId,
      title: document.getElementById('f-title').value.trim(),
      detail: document.getElementById('f-detail').value.trim(),
      notes: document.getElementById('f-notes').value.trim(),
      categoryId: document.getElementById('f-category').value || null,
    };
    const result = saveTaskForWorkers(taskBase, workerIds);
    if(!result.ok){ toast(result.error, true); return; }
    closeModal(); toast('Saved.'); renderAll();
  };
}

function collectDayEntries(date){
  const entries = [];
  Object.values(state.schedule).filter(t=>t.date===date).forEach(t=>{
    entries.push({ kind:'task', refId:t.id, workerId:t.workerId, date:t.date, startTime:t.startTime, endTime:t.endTime, raw:t });
  });
  Object.values(state.jobs).forEach(j=>{
    (j.scheduleBlocks||[]).filter(b=>b.date===date).forEach(b=>{
      entries.push({ kind:'job', refId:b.id, jobId:j.id, workerId:b.workerId, date:b.date, startTime:b.startTime, endTime:b.endTime, raw:{job:j, block:b} });
    });
  });
  return entries;
}
// Greedy interval-partitioning — each entry goes in the first lane whose
// last item ends before this one starts; entries that don't fit anywhere
// open a new lane. This is what makes overlapping items (e.g. a worker
// producing two different things "at once") stack instead of collide.
function assignLanes(entries){
  const sorted = entries.slice().sort((a,b)=> timeToMinutes(a.startTime)-timeToMinutes(b.startTime));
  const laneEnds = [];
  sorted.forEach(e=>{
    const s = timeToMinutes(e.startTime), en = timeToMinutes(e.endTime);
    let lane = laneEnds.findIndex(end=> s>=end);
    if(lane===-1){ lane = laneEnds.length; laneEnds.push(en); } else { laneEnds[lane]=en; }
    e._lane = lane;
  });
  return { entries:sorted, laneCount: Math.max(1, laneEnds.length) };
}

function renderSchedulePanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Schedule</h2><p>Drag to move, drag the edge to resize, or drag onto another worker's row to reassign. Yellow-toned blocks are freeform tasks; blue-outlined blocks are real jobs — schedule those from the Jobs tab's "+ Schedule" button.</p></div>`;
  el.appendChild(head);

  const dateRow = document.createElement('div'); dateRow.className='row'; dateRow.style.cssText='align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap;';
  const dateField = document.createElement('div');
  const dateLabel = document.createElement('label'); dateLabel.className='hint'; dateLabel.style.display='block'; dateLabel.textContent='Date';
  const dateInput = document.createElement('input'); dateInput.type='date'; dateInput.value = ui.scheduleDate;
  dateInput.onchange = e=>{ ui.scheduleDate = e.target.value; renderAll(); };
  dateField.appendChild(dateLabel); dateField.appendChild(dateInput);
  dateRow.appendChild(dateField);
  const addBtn = document.createElement('button'); addBtn.className='btn primary small'; addBtn.textContent='+ Add Task';
  addBtn.onclick = ()=> openTaskModal({ workerId: Object.values(state.workers)[0]?Object.values(state.workers)[0].id:null, date: ui.scheduleDate });
  dateRow.appendChild(addBtn);
  const catBtn = document.createElement('button'); catBtn.className='btn small ghost'; catBtn.textContent='🎨 Categories';
  catBtn.onclick = ()=> openCategoriesModal();
  dateRow.appendChild(catBtn);
  el.appendChild(dateRow);

  if(Object.keys(state.workers).length===0){
    el.appendChild(emptyState('No workers yet','Add workers from the Workers tab before scheduling tasks.'));
    return el;
  }

  // Legend
  const catList = Object.values(state.categories);
  const legend = document.createElement('div'); legend.style.cssText='display:flex;gap:14px;flex-wrap:wrap;margin-bottom:14px;';
  catList.forEach(c=>{
    const item = document.createElement('div'); item.style.cssText='display:flex;align-items:center;gap:5px;font-size:11px;color:var(--ink-dim);';
    item.innerHTML = `<span style="width:10px;height:10px;border-radius:3px;background:${c.color};display:inline-block;"></span>${escapeHtml(c.name)}`;
    legend.appendChild(item);
  });
  const jobLegend = document.createElement('div'); jobLegend.style.cssText='display:flex;align-items:center;gap:5px;font-size:11px;color:var(--ink-dim);';
  jobLegend.innerHTML = `<span style="width:10px;height:10px;border-radius:3px;background:var(--bg-2);box-shadow:inset 0 0 0 2px var(--blue);display:inline-block;"></span>Scheduled Job`;
  legend.appendChild(jobLegend);
  el.appendChild(legend);

  const dayEntries = collectDayEntries(ui.scheduleDate);

  // Compact output summary for this day — combines freeform-task output and
  // real job completions, since both count as "what happened today". Full
  // analysis (date ranges, by-item, by-material, etc.) lives in Reports.
  const taskOutputToday = dayEntries.filter(e=>e.kind==='task' && e.raw.producedQty!==null && e.raw.producedQty!==undefined && e.raw.producedQty!=='');
  const jobHistoryToday = [];
  Object.values(state.jobs).forEach(j=>{
    (j.history||[]).forEach(h=>{
      if(h.ts.slice(0,10)!==ui.scheduleDate) return;
      const qty = h.type==='complete' ? h.qty : (h.producedTarget||0);
      jobHistoryToday.push({ title:j.recipeSnapshot.name, qty });
    });
  });
  if(taskOutputToday.length>0 || jobHistoryToday.length>0){
    const totalsByTitle = {};
    taskOutputToday.forEach(e=>{
      const t = e.raw;
      const key = t.title + (t.producedUnit?' ('+t.producedUnit+')':'');
      totalsByTitle[key] = (totalsByTitle[key]||0) + Number(t.producedQty);
    });
    jobHistoryToday.forEach(h=>{ totalsByTitle[h.title] = (totalsByTitle[h.title]||0) + h.qty; });
    const summaryCard = document.createElement('div'); summaryCard.className='card'; summaryCard.style.marginBottom='14px';
    const top = Object.entries(totalsByTitle).sort((a,b)=>b[1]-a[1]).slice(0,5);
    summaryCard.innerHTML = `<div class="flex-between"><h3 style="margin:0;">Today's Output</h3>
        <button class="btn small ghost" id="sched-view-report">View full report →</button></div>
      <div class="hint" style="margin-top:6px;">${top.map(([title,qty])=>`${escapeHtml(title)}: <b style="color:var(--ink);">${qty}</b>`).join(' &nbsp;·&nbsp; ')}</div>`;
    el.appendChild(summaryCard);
    summaryCard.querySelector('#sched-view-report').onclick = ()=>{
      ui.tab='reports'; ui.reportsView='task'; ui.reportsFrom=ui.scheduleDate; ui.reportsTo=ui.scheduleDate; renderAll();
    };
  }

  const {startMin, endMin} = scheduleDayRange(dayEntries.map(e=>({startTime:e.startTime, endTime:e.endTime})));
  const totalMin = Math.max(1, endMin-startMin);
  const LANE_H = 44; // per-lane height — a row grows taller automatically when items overlap
  const MIN_BLOCK_PX = 64; // floor width so short tasks stay readable

  const gridCard = document.createElement('div'); gridCard.className='card'; gridCard.style.cssText='overflow-x:auto;';
  const gridInner = document.createElement('div'); gridInner.style.cssText='min-width:760px;position:relative;';

  const ruler = document.createElement('div'); ruler.style.cssText='display:flex;margin-left:130px;border-bottom:1px solid var(--line);padding-bottom:4px;margin-bottom:8px;position:relative;height:16px;';
  for(let m=Math.ceil(startMin/60)*60; m<=endMin; m+=60){
    const pct = (m-startMin)/totalMin*100;
    const tick = document.createElement('div'); tick.style.cssText = `position:absolute;left:${pct}%;font-size:10px;color:var(--ink-dim);transform:translateX(-50%);`;
    tick.textContent = minutesToLabel(m).replace(':00','').replace(' ','');
    ruler.appendChild(tick);
  }
  gridInner.appendChild(ruler);

  const rowMeta = []; // populated as rows are built — used for drag hit-testing which worker row a block was dropped on

  Object.values(state.workers).forEach(w=>{
    const myEntriesRaw = dayEntries.filter(e=>e.workerId===w.id);
    const {entries: myEntries, laneCount} = assignLanes(myEntriesRaw);
    const rowH = laneCount*LANE_H;

    const row = document.createElement('div'); row.style.cssText=`display:flex;align-items:stretch;margin-bottom:6px;height:${rowH}px;`;
    const label = document.createElement('div'); label.style.cssText=`width:130px;flex-shrink:0;font-size:12px;display:flex;align-items:center;font-weight:600;`;
    label.textContent = w.name;
    row.appendChild(label);
    const track = document.createElement('div'); track.style.cssText=`flex:1;position:relative;height:${rowH}px;background:var(--bg-2);border-radius:5px;cursor:pointer;`;
    track.dataset.workerId = w.id;
    track.onclick = (e)=>{ if(e.target===track) openTaskModal({ workerId:w.id, date:ui.scheduleDate }); };
    rowMeta.push({workerId:w.id, trackEl:track});

    myEntries.forEach(entry=>{
      const left = (timeToMinutes(entry.startTime)-startMin)/totalMin*100;
      const width = Math.max(1, (timeToMinutes(entry.endTime)-timeToMinutes(entry.startTime))/totalMin*100);
      const top = entry._lane*LANE_H+3, blockH = LANE_H-6;

      let bgColor, borderStyle='', titleText, subText='', hasOutput=false, popoverExtra='';
      if(entry.kind==='task'){
        const t = entry.raw;
        const cat = t.categoryId ? state.categories[t.categoryId] : null;
        bgColor = cat ? cat.color : 'var(--yellow)';
        hasOutput = t.producedQty!==null && t.producedQty!==undefined && t.producedQty!=='';
        titleText = t.title + (hasOutput?' ✓'+t.producedQty:'');
        popoverExtra = `${cat?` <span class="hint">— ${escapeHtml(cat.name)}</span>`:''}`;
      } else {
        const {job, block} = entry.raw;
        const r = job.recipeSnapshot;
        bgColor = 'var(--bg-3)'; borderStyle = 'box-shadow:inset 0 0 0 2px var(--blue);';
        titleText = `${r.name} (${job.completedQty}/${job.targetQty})`;
        popoverExtra = ` <span class="hint">— Job</span>`;
      }
      subText = `${minutesToLabel(timeToMinutes(entry.startTime))}–${minutesToLabel(timeToMinutes(entry.endTime))}`;

      const block = document.createElement('div');
      block.style.cssText = `position:absolute;left:${left}%;width:${width}%;min-width:${MIN_BLOCK_PX}px;top:${top}px;height:${blockH}px;background:${bgColor};${borderStyle}border-radius:4px;overflow:hidden;padding:3px 7px;cursor:grab;`;
      const textColor = entry.kind==='job' ? 'var(--ink)' : '#1a1a1a';
      block.innerHTML = `<div style="font-size:11px;font-weight:700;color:${textColor};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(titleText)}</div>
        <div style="font-size:9px;color:${textColor};opacity:0.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${subText}</div>`;

      const handle = document.createElement('div');
      handle.style.cssText = 'position:absolute;right:0;top:0;bottom:0;width:8px;cursor:ew-resize;';
      block.appendChild(handle);

      // --- hover popover ---
      let popover = null;
      block.addEventListener('mouseenter', ()=>{
        popover = document.createElement('div');
        popover.style.cssText = 'position:fixed;z-index:2000;background:var(--bg-3);border:1px solid var(--line);border-radius:8px;padding:10px 12px;font-size:12px;max-width:260px;box-shadow:0 8px 20px rgba(0,0,0,0.4);pointer-events:none;';
        const rect = block.getBoundingClientRect();
        popover.style.left = rect.left+'px';
        popover.style.top = (rect.bottom+6)+'px';
        let extraLines = '';
        if(entry.kind==='task'){
          const t = entry.raw;
          extraLines = `${t.detail?`<div style="margin-top:4px;">${escapeHtml(t.detail)}</div>`:''}
            ${hasOutput?`<div style="margin-top:4px;color:var(--green);">✓ Produced ${t.producedQty} ${escapeHtml(t.producedUnit||'')}</div>`:''}
            ${t.notes?`<div class="hint" style="margin-top:4px;">${escapeHtml(t.notes)}</div>`:''}`;
        } else {
          const {job} = entry.raw;
          extraLines = `<div style="margin-top:4px;">Progress: ${job.completedQty}/${job.targetQty}</div>`;
        }
        popover.innerHTML = `<div style="font-weight:700;margin-bottom:3px;">${escapeHtml(titleText)}${popoverExtra}</div>
          <div class="hint">${w.name} · ${subText}</div>${extraLines}`;
        document.body.appendChild(popover);
      });
      block.addEventListener('mouseleave', ()=>{ if(popover){ popover.remove(); popover=null; } });

      // --- drag to move (and reassign across rows) ---
      block.addEventListener('mousedown', (e)=>{
        if(e.target===handle || e.button!==0) return;
        e.preventDefault();
        const startX=e.clientX, startY=e.clientY;
        const trackRect = track.getBoundingClientRect();
        let moved=false, origRect=null;
        function onMove(ev){
          const dx=ev.clientX-startX, dy=ev.clientY-startY;
          if(!moved && (Math.abs(dx)>4||Math.abs(dy)>4)){
            moved=true;
            if(popover){ popover.remove(); popover=null; }
            origRect = block.getBoundingClientRect();
            block.style.position='fixed'; block.style.left=origRect.left+'px'; block.style.top=origRect.top+'px';
            block.style.width=origRect.width+'px'; block.style.height=origRect.height+'px';
            block.style.zIndex=1000; block.style.boxShadow='0 8px 20px rgba(0,0,0,0.45)'; block.style.cursor='grabbing';
          }
          if(moved){ block.style.left=(origRect.left+dx)+'px'; block.style.top=(origRect.top+dy)+'px'; }
        }
        function onUp(ev){
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          if(!moved) return;
          block.dataset.justDragged='1';
          let targetWorkerId = entry.workerId;
          for(const rm of rowMeta){
            const r = rm.trackEl.getBoundingClientRect();
            if(ev.clientY>=r.top && ev.clientY<=r.bottom){ targetWorkerId = rm.workerId; break; }
          }
          const durationMin = timeToMinutes(entry.endTime)-timeToMinutes(entry.startTime);
          const deltaMin = Math.round(((ev.clientX-startX)/trackRect.width*totalMin)/5)*5;
          let newStartMin = Math.max(0, timeToMinutes(entry.startTime)+deltaMin);
          const newEndMin = newStartMin+durationMin;
          if(entry.kind==='task'){
            const t = entry.raw;
            saveTask({ id:t.id, workerId:targetWorkerId, date:t.date, startTime:minutesToHHMM(newStartMin), endTime:minutesToHHMM(newEndMin),
              recipeId:t.recipeId, outputItemId:t.outputItemId, title:t.title, detail:t.detail, notes:t.notes, categoryId:t.categoryId, producedUnit:t.producedUnit });
          } else {
            const {job, block:blk} = entry.raw;
            updateJobScheduleBlock(job.id, blk.id, { workerId:targetWorkerId, startTime:minutesToHHMM(newStartMin), endTime:minutesToHHMM(newEndMin) });
          }
          renderAll();
        }
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });

      // --- drag edge to resize ---
      handle.addEventListener('mousedown', (e)=>{
        e.preventDefault(); e.stopPropagation();
        const startX=e.clientX;
        const trackRect = track.getBoundingClientRect();
        const origStartMin = timeToMinutes(entry.startTime), origEndMin = timeToMinutes(entry.endTime);
        let moved=false;
        function onMove(ev){
          const dx=ev.clientX-startX;
          if(Math.abs(dx)>3) moved=true;
          if(popover){ popover.remove(); popover=null; }
          const deltaMin = Math.round((dx/trackRect.width*totalMin)/5)*5;
          const newEndMin = Math.max(origStartMin+5, origEndMin+deltaMin);
          const widthPct = Math.max(1,(newEndMin-origStartMin)/totalMin*100);
          block.style.width = widthPct+'%';
        }
        function onUp(ev){
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          if(!moved) return;
          block.dataset.justDragged='1';
          const dx=ev.clientX-startX;
          const deltaMin = Math.round((dx/trackRect.width*totalMin)/5)*5;
          const newEndMin = Math.max(origStartMin+5, origEndMin+deltaMin);
          if(entry.kind==='task'){
            const t = entry.raw;
            saveTask({ id:t.id, workerId:t.workerId, date:t.date, startTime:t.startTime, endTime:minutesToHHMM(newEndMin),
              recipeId:t.recipeId, outputItemId:t.outputItemId, title:t.title, detail:t.detail, notes:t.notes, categoryId:t.categoryId, producedUnit:t.producedUnit });
          } else {
            const {job, block:blk} = entry.raw;
            updateJobScheduleBlock(job.id, blk.id, { endTime:minutesToHHMM(newEndMin) });
          }
          renderAll();
        }
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      });

      block.onclick = (e)=>{
        e.stopPropagation();
        if(popover){ popover.remove(); popover=null; }
        if(block.dataset.justDragged==='1'){ block.dataset.justDragged='0'; return; }
        if(entry.kind==='task'){ openTaskModal(entry.raw); }
        else { openJobBlockModal(entry.raw.job, entry.raw.block); }
      };
      track.appendChild(block);
    });
    row.appendChild(track);
    gridInner.appendChild(row);
  });
  gridCard.appendChild(gridInner);
  el.appendChild(gridCard);

  return el;
}

function renderWorkersPanel(){
  const el = document.createElement('div');
  const head = document.createElement('div'); head.className='panel-head';
  head.innerHTML = `<div><h2>Workers</h2><p>Each worker signs in on the Worker Floor with their name and PIN.</p></div>`;
  el.appendChild(head);
  const card = document.createElement('div'); card.className='card';
  const list = document.createElement('div');
  Object.values(state.workers).forEach(w=>{
    const row = document.createElement('div'); row.className='flex-between'; row.style.padding='8px 0'; row.style.borderBottom='1px solid var(--bg-2)';
    const openJobs = Object.values(state.jobs).filter(j=>j.assignedWorkerId===w.id && j.status==='open').length;
    row.innerHTML = `<div>${escapeHtml(w.name)} <span class="hint">PIN •••${(w.pin||'').slice(-1)||'?'} · ${openJobs} open job(s)</span></div>`;
    const actions = document.createElement('div');
    actions.appendChild(mkSmallBtn('Reset PIN', ()=>{
      const np = prompt(`New 4-digit PIN for ${w.name}:`, w.pin||'0000');
      if(np){ w.pin = np.trim(); log(`PIN reset for ${w.name}`); queueSave(); renderAll(); }
    }));
    actions.appendChild(mkSmallBtn('Remove', ()=>{ delete state.workers[w.id]; log(`Worker removed: ${w.name}`); queueSave(); renderAll(); }, 'danger'));
    row.appendChild(actions);
    list.appendChild(row);
  });
  card.appendChild(list);
  const addRow = document.createElement('div'); addRow.className='row'; addRow.style.marginTop='14px';
  addRow.innerHTML = `<input type="text" id="f-wname" placeholder="Worker name"><input type="text" id="f-wpin" placeholder="4-digit PIN" maxlength="6">`;
  const addBtn = document.createElement('button'); addBtn.className='btn primary'; addBtn.textContent='+ Add';
  addBtn.onclick = ()=>{
    const name = document.getElementById('f-wname').value.trim();
    const pin = document.getElementById('f-wpin').value.trim() || '0000';
    if(!name) return;
    const id = nid('w'); state.workers[id]={id,name,pin};
    log(`Worker added: ${name}`); queueSave(); renderAll();
  };
  addRow.appendChild(addBtn);
  card.appendChild(addRow);
  el.appendChild(card);
  return el;
}

/* ---------- Log Panel ---------- */
function renderLogPanel(){
  const el = document.createElement('div');
  el.innerHTML = `<div class="panel-head"><div><h2>Activity Log</h2><p>Every inventory-affecting action, for traceability.</p></div></div>`;
  const card = document.createElement('div'); card.className='card';
  const logEl = document.createElement('div'); logEl.className='txlog';
  logEl.innerHTML = state.txlog.map(t=>`<div><span class="t">${t.ts}</span>${escapeHtml(t.text)}</div>`).join('') || '<div class="hint">Nothing logged yet.</div>';
  card.appendChild(logEl);
  el.appendChild(card);

  const secCard = document.createElement('div'); secCard.className='card';
  secCard.innerHTML = `<h3>Security</h3><div class="hint mb">The Worker Floor and Admin Console are separate logins — a worker's name+PIN cannot open this console, and each admin now has their own named login. Manage other admins from the Admins tab.</div>`;
  const pwBtn = document.createElement('button'); pwBtn.className='btn small'; pwBtn.textContent='Change My Password';
  pwBtn.onclick = changeAdminPassword;
  secCard.appendChild(pwBtn);
  el.appendChild(secCard);

  const dangerCard = document.createElement('div'); dangerCard.className='card'; dangerCard.style.borderColor='#663029';
  dangerCard.innerHTML = `<h3 style="color:var(--red);">Danger Zone</h3>
    <div class="hint mb">Permanently deletes every item, recipe, order, job, request, and worker — for example, to clear demo/sample data before your first real Excel import. This cannot be undone.</div>`;
  const clearBtn = document.createElement('button'); clearBtn.className='btn danger'; clearBtn.textContent='Clear All Data';
  clearBtn.onclick = clearAllData;
  dangerCard.appendChild(clearBtn);
  el.appendChild(dangerCard);

  return el;
}

/* ============================= WORKER FLOOR ============================= */
function renderWorker(){
  const wrap = document.createElement('div'); wrap.className='main'; wrap.style.width='100%';

  if(!ui.workerLoggedIn){
    const box = document.createElement('div'); box.className='login-screen';
    box.innerHTML = `<h2 style="margin-bottom:14px;">Worker Sign In</h2>
      <div class="card">
        <div class="field"><label>Name</label><select id="li-worker">${Object.values(state.workers).map(w=>`<option value="${w.id}">${escapeHtml(w.name)}</option>`).join('')}</select></div>
        <div class="field"><label>PIN</label><input type="password" id="li-pin" maxlength="6" placeholder="••••"></div>
        ${ui.workerLoginError?`<div class="hint" style="color:var(--red);">${escapeHtml(ui.workerLoginError)}</div>`:''}
        <button class="btn primary" id="li-submit" style="width:100%;margin-top:8px;">Sign In</button>
      </div>`;
    wrap.appendChild(box);
    setTimeout(()=>{
      const submit = ()=>{
        const wid = document.getElementById('li-worker').value;
        const pin = document.getElementById('li-pin').value.trim();
        const w = state.workers[wid];
        if(w && w.pin===pin){ ui.workerId=wid; ui.workerLoggedIn=true; ui.workerLoginError=''; saveSession(); renderAll(); }
        else { ui.workerLoginError='Incorrect PIN.'; renderAll(); }
      };
      document.getElementById('li-submit').onclick = submit;
      document.getElementById('li-pin').addEventListener('keydown', e=>{ if(e.key==='Enter') submit(); });
    },0);
    return wrap;
  }

  const worker = state.workers[ui.workerId];
  const sessionBar = document.createElement('div'); sessionBar.className='session-bar';
  sessionBar.innerHTML = `<div><b>${escapeHtml(worker?worker.name:'')}</b> <span class="hint">signed in</span></div>`;
  const outBtn = document.createElement('button'); outBtn.className='btn small ghost'; outBtn.textContent='Sign Out';
  outBtn.onclick = ()=>{ ui.workerLoggedIn=false; ui.workerId=null; clearSession(); renderAll(); };
  sessionBar.appendChild(outBtn);
  wrap.appendChild(sessionBar);

  // Today's schedule — this worker's own agenda for the day (freeform tasks + real jobs they're scheduled on)
  const myTasksToday = Object.values(state.schedule)
    .filter(t=>t.workerId===ui.workerId && t.date===todayStr())
    .sort((a,b)=>a.startTime.localeCompare(b.startTime));
  const myJobBlocksToday = [];
  Object.values(state.jobs).forEach(j=>{
    (j.scheduleBlocks||[]).filter(b=>b.workerId===ui.workerId && b.date===todayStr()).forEach(b=>{
      myJobBlocksToday.push({job:j, block:b});
    });
  });
  myJobBlocksToday.sort((a,b)=>a.block.startTime.localeCompare(b.block.startTime));
  if(myJobBlocksToday.length>0){
    const jobSchedCard = document.createElement('div'); jobSchedCard.className='card'; jobSchedCard.style.marginBottom='14px';
    jobSchedCard.innerHTML = `<h3>Today's Scheduled Jobs</h3><div class="hint mb">Log progress on these from the job cards below.</div>`;
    myJobBlocksToday.forEach(({job,block})=>{
      const r = job.recipeSnapshot;
      const row = document.createElement('div'); row.style.cssText='padding:6px 0;border-bottom:1px solid var(--bg-2);display:flex;justify-content:space-between;';
      row.innerHTML = `<div><b>${escapeHtml(r.name)}</b> <span class="hint">${job.completedQty}/${job.targetQty}</span></div><span class="hint">${minutesToLabel(timeToMinutes(block.startTime))} – ${minutesToLabel(timeToMinutes(block.endTime))}</span>`;
      jobSchedCard.appendChild(row);
    });
    wrap.appendChild(jobSchedCard);
  }
  if(myTasksToday.length>0){
    const schedCard = document.createElement('div'); schedCard.className='card'; schedCard.style.marginBottom='14px';
    schedCard.innerHTML = `<h3>Today's Schedule</h3>`;
    myTasksToday.forEach(t=>{
      const hasOutput = t.producedQty!==null && t.producedQty!==undefined && t.producedQty!=='';
      const isLinked = !!(t.recipeId || t.outputItemId);
      const cat = t.categoryId ? state.categories[t.categoryId] : null;
      const row = document.createElement('div'); row.style.cssText='padding:8px 0;border-bottom:1px solid var(--bg-2);';
      row.innerHTML = `<div style="display:flex;justify-content:space-between;"><b>${cat?`<span style="display:inline-block;width:9px;height:9px;border-radius:3px;background:${cat.color};margin-right:6px;"></span>`:''}${escapeHtml(t.title)}</b><span class="hint">${minutesToLabel(timeToMinutes(t.startTime))} – ${minutesToLabel(timeToMinutes(t.endTime))}</span></div>
        ${t.detail?`<div class="hint" style="margin-top:2px;">${escapeHtml(t.detail)}</div>`:''}
        ${t.notes?`<div class="hint" style="margin-top:2px;">${escapeHtml(t.notes)}</div>`:''}`;
      const logRow = document.createElement('div'); logRow.style.cssText='display:flex;gap:6px;align-items:center;margin-top:6px;flex-wrap:wrap;';
      if(hasOutput){
        logRow.innerHTML = `<span style="color:var(--green);font-size:12px;">✓ Logged: ${t.producedQty} ${escapeHtml(t.producedUnit||'')}</span>`;
      } else {
        const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.placeholder='Qty produced'; qtyInput.style.cssText='width:110px;';
        const unitInput = document.createElement('input'); unitInput.type='text'; unitInput.value=t.producedUnit||''; unitInput.placeholder='Unit (e.g. pieces)'; unitInput.style.cssText='width:140px;';
        const logBtn = document.createElement('button'); logBtn.className='btn small primary'; logBtn.textContent='Log Output';
        logBtn.onclick = ()=>{
          const q = parseFloat(qtyInput.value);
          if(isNaN(q) || q<0){ toast('Enter a quantity.', true); return; }
          t.producedUnit = unitInput.value.trim();
          const res = logTaskOutput(t.id, q);
          if(!res.ok){ toast(res.error, true); return; }
          toast('Logged.'); renderAll();
        };
        logRow.appendChild(qtyInput); logRow.appendChild(unitInput); logRow.appendChild(logBtn);
        // Not pre-linked to any item by admin — let the worker attach a
        // brand-new item on the spot if this actually produced something.
        if(!isLinked){
          const newItemBtn = document.createElement('button'); newItemBtn.className='btn small ghost'; newItemBtn.textContent='+ This made a new item';
          newItemBtn.onclick = ()=>{
            const name = prompt('Name of the new item this produced:');
            if(!name || !name.trim()) return;
            const type = prompt('Type — type exactly: raw, component, or product', 'component');
            const validType = ['raw','component','product'].includes((type||'').trim()) ? type.trim() : 'component';
            const unit = prompt('Unit (e.g. pcs):', 'pcs') || 'pcs';
            t.outputItemId = createItemQuick(name.trim(), validType, unit.trim());
            queueSave();
            toast(`${name.trim()} added to Inventory — now enter the quantity and log it.`);
            renderAll();
          };
          logRow.appendChild(newItemBtn);
        }
      }
      row.appendChild(logRow);
      schedCard.appendChild(row);
    });
    wrap.appendChild(schedCard);
  }

  const myJobs = Object.values(state.jobs).filter(j=>
    j.status==='open' && (j.assignedWorkerId===ui.workerId || (j.scheduleBlocks||[]).some(b=>b.workerId===ui.workerId))
  ).sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
  const doneTotal = Object.values(state.jobs).filter(j=>j.assignedWorkerId===ui.workerId && j.status==='done').length;
  const summary = document.createElement('div'); summary.className='hint mb';
  summary.textContent = `${myJobs.length} open job(s) assigned · ${doneTotal} completed total`;
  wrap.appendChild(summary);

  if(myJobs.length===0){ wrap.appendChild(emptyState('All clear','No open jobs assigned to you right now.')); return wrap; }
  myJobs.forEach(j=> wrap.appendChild(renderWorkerJobCard(j)));
  return wrap;
}

function renderWorkerJobCard(j){
  const r = j.recipeSnapshot;
  const out = state.items[r.outputItemId];
  const cap = maxCompletable(j);
  const blocked = cap<=0;
  const card = document.createElement('div'); card.className = `ticket status-${blocked?'blocked':'open'}`;
  const body = document.createElement('div'); body.className='ticket-body';
  const progLabel = `${j.completedQty} / ${j.targetQty} ${escapeHtml(out?out.name:'')}`;
  const materialLine = r.isCutting ? `<div class="hint" style="margin-top:2px;">Material used so far: ${j.materialUsed||0} × ${escapeHtml(state.items[r.inputs[0].itemId]?state.items[r.inputs[0].itemId].name:'')}</div>` : '';

  body.innerHTML = `<div class="ticket-top">
      <div><h4>${escapeHtml(r.name)}</h4><div class="ticket-id">${j.id}</div></div>
      <span class="stamp ${blocked?'blocked':'open'}">${blocked?'BLOCKED':'OPEN'}</span>
    </div>
    <div class="progress-wrap"><div class="progress-bar"><div class="progress-fill" style="width:${Math.round(j.completedQty/j.targetQty*100)}%"></div></div>
      <div class="progress-label">${progLabel}</div>${materialLine}</div>`;

  if(!r.isCutting){
    const reqList = document.createElement('div'); reqList.className='req-list';
    r.inputs.forEach(inp=>{
      const it = state.items[inp.itemId]; const needed = inp.qty; const have = availableQty(inp.itemId, j.id); const short = have < needed;
      const line = document.createElement('div'); line.className='req-line';
      line.innerHTML = `<span>${escapeHtml(it.name)} <span class="hint">(${needed}/unit)</span></span><span class="${short?'short':'have'}">${have} available</span>`;
      reqList.appendChild(line);
    });
    body.appendChild(reqList);
    const controlRow = document.createElement('div'); controlRow.className='row'; controlRow.style.marginTop='8px';
    if(cap>0){
      const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='1'; qtyInput.max=String(cap); qtyInput.value=String(cap);
      const completeBtn = document.createElement('button'); completeBtn.className='btn primary'; completeBtn.textContent=`Mark Complete (up to ${cap})`;
      completeBtn.onclick = ()=>{
        const q = Math.max(1, Math.min(cap, parseInt(qtyInput.value)||0));
        if(completeJob(j.id, q, creditWorkersForJob(j))){ toast(`+${q} ${out.name} — inventory synced.`); renderAll(); }
      };
      controlRow.appendChild(qtyInput); controlRow.appendChild(completeBtn);
    } else {
      const note = document.createElement('div'); note.className='hint'; note.style.color='var(--red)'; note.textContent='Stock insufficient — cannot complete any units.';
      controlRow.appendChild(note);
      const reqBtn = document.createElement('button'); reqBtn.className='btn small'; reqBtn.textContent='Request more stock';
      reqBtn.onclick = ()=> openReplenishModal(j, r);
      controlRow.appendChild(reqBtn);
    }
    body.appendChild(controlRow);
  } else {
    const rawItem = state.items[r.inputs[0].itemId];
    const formWrap = document.createElement('div'); formWrap.style.marginTop='10px';
    const beamsField = document.createElement('div'); beamsField.className='field';
    beamsField.innerHTML = `<label>Beams used (${rawItem.qty} ${escapeHtml(rawItem.name)} available)</label>`;
    const beamsInput = document.createElement('input'); beamsInput.type='number'; beamsInput.min='0'; beamsInput.max=String(rawItem.qty); beamsInput.value='1';
    beamsField.appendChild(beamsInput);
    formWrap.appendChild(beamsField);

    const outLabel = document.createElement('label'); outLabel.textContent='Resulting pieces'; formWrap.appendChild(outLabel);
    const outLinesWrap = document.createElement('div'); formWrap.appendChild(outLinesWrap);
    const addLineBtn = document.createElement('button'); addLineBtn.className='btn small'; addLineBtn.type='button'; addLineBtn.textContent='+ Add resulting piece';
    formWrap.appendChild(addLineBtn);

    const noteField = document.createElement('div'); noteField.className='field'; noteField.style.marginTop='8px';
    noteField.innerHTML = `<label>Note (optional — scrap, waste, issues)</label>`;
    const noteInput = document.createElement('input'); noteInput.type='text'; noteField.appendChild(noteInput);
    formWrap.appendChild(noteField);

    const submitBtn = document.createElement('button'); submitBtn.className='btn primary'; submitBtn.style.marginTop='10px'; submitBtn.textContent='Submit Cut & Sync Inventory';
    formWrap.appendChild(submitBtn);
    body.appendChild(formWrap);

    const compOptions = Object.values(state.items).filter(i=>i.type==='component' || i.type==='raw');
    let outLines = [{itemId: compOptions[0]?compOptions[0].id:'', qty:0}];
    function drawOutLines(){
      outLinesWrap.innerHTML='';
      outLines.forEach((ol,idx)=>{
        const row = document.createElement('div'); row.className='input-line';
        const cascadeWrap = document.createElement('div'); cascadeWrap.style.flex='2';
        cascadeWrap.appendChild(mkCascadeSelect(itemPool(compOptions), ol.itemId, id=> outLines[idx].itemId=id));
        const qtyInput = document.createElement('input'); qtyInput.type='number'; qtyInput.min='0'; qtyInput.value=ol.qty; qtyInput.style.flex='1';
        qtyInput.onchange = e=> outLines[idx].qty = parseInt(e.target.value)||0;
        const rm = document.createElement('button'); rm.className='btn small danger'; rm.type='button'; rm.textContent='×';
        rm.onclick = ()=>{ outLines.splice(idx,1); drawOutLines(); };
        row.appendChild(cascadeWrap); row.appendChild(qtyInput); row.appendChild(rm);
        outLinesWrap.appendChild(row);
      });
    }
    drawOutLines();
    addLineBtn.onclick = ()=>{ outLines.push({itemId: compOptions[0]?compOptions[0].id:'', qty:0}); drawOutLines(); };
    submitBtn.onclick = ()=>{
      const beams = parseInt(beamsInput.value)||0;
      const note = noteInput.value.trim();
      if(beams<=0){ toast('Enter beams used.', true); return; }
      if(beams>rawItem.qty){ toast('Not enough beams in stock for that.', true); return; }
      if(submitCuttingRun(j.id, beams, outLines, note, creditWorkersForJob(j))){ toast('Cut logged — inventory synced.'); renderAll(); }
    };
  }

  if(j.history && j.history.length>0){
    const undoBtn = mkSmallBtn('Undo my last entry', ()=>{
      if(undoLastEntry(j.id)){ toast('Last entry reversed.'); renderAll(); }
    }, 'ghost');
    undoBtn.style.marginTop='8px';
    body.appendChild(undoBtn);
  }

  card.appendChild(body);
  return card;
}

function openReplenishModal(job, recipe){
  const shortages = recipe.inputs.filter(inp => availableQty(inp.itemId, job.id) < inp.qty);
  let itemId = shortages[0] ? shortages[0].itemId : null;
  const body = document.createElement('div');
  body.innerHTML = `<h3>Request More Stock</h3>
    ${shortages.length===0?'<div class="hint mb">Nothing is short on raw stock — this job may be waiting on material another open job has reserved. Check the Jobs tab.</div>':''}
    <div class="field"><label>Item short</label><div id="f-item-wrap"></div></div>
    <div class="field"><label>Quantity needed</label><input type="number" id="f-qty" value="10" min="1"></div>
    <div class="field"><label>Note (optional)</label><input type="text" id="f-note" placeholder="e.g. need for 3 more back-part assemblies"></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-send" ${shortages.length===0?'disabled':''}>Send to Manager</button></div>`;
  openModal(body);
  document.getElementById('f-item-wrap').appendChild(mkCascadeSelect(itemPool(shortages.map(s=>state.items[s.itemId])), itemId, id=>itemId=id));
  document.getElementById('f-cancel').onclick = closeModal;
  document.getElementById('f-send').onclick = ()=>{
    const qty = parseInt(document.getElementById('f-qty').value)||0;
    const note = document.getElementById('f-note').value.trim();
    if(qty<=0 || !itemId) return;
    const id = nid('req');
    state.requests[id] = {id, itemId, qty, note, jobId:job.id, workerId:ui.workerId, status:'open', createdAt:new Date().toISOString()};
    log(`Replenishment requested by ${state.workers[ui.workerId].name}: ${qty} × ${state.items[itemId].name}`);
    closeModal(); queueSave(); toast('Request sent to manager.'); renderAll();
  };
}

/* ---------- Excel Import ---------- */
/* Tidy format: one row per ingredient line. Rows sharing the same Output Family +
   Output Variant are grouped into a single recipe. Missing items (either output or
   input) are auto-created in Inventory using the family/variant given. */
function normalizeHeader(h){ return String(h||'').trim().toLowerCase(); }

function lookupItemByFamilyVariant(family, variant){
  return Object.values(state.items).find(i=> familyOf(i).toLowerCase()===String(family).toLowerCase() && variantOf(i).toLowerCase()===String(variant).toLowerCase());
}

/* "3-14" + suffix "-step" -> ["3-step",...,"14-step"]. "3-step,5-step" -> literal list. Anything else -> [as-is]. */
function expandVariantRange(raw, suffix){
  const s = String(raw).trim();
  if(s.includes(',')) return s.split(',').map(x=>x.trim()).filter(Boolean);
  const parts = s.split('-');
  if(parts.length===2 && /^\d+$/.test(parts[0].trim()) && /^\d+$/.test(parts[1].trim())){
    const a=parseInt(parts[0],10), b=parseInt(parts[1],10);
    const lo=Math.min(a,b), hi=Math.max(a,b);
    const out=[];
    for(let i=lo;i<=hi;i++) out.push(`${i}${suffix||''}`);
    return out;
  }
  return [s];
}

/* "=n+1m" -> {value:5,unit:'m'} for n=4. "=n" -> {value:n,unit:''}. Non-formula strings return isFormula:false. */
function evalVariantFormula(raw, n){
  if(typeof raw!=='string' || !raw.trim().startsWith('=')) return {isFormula:false};
  const expr = raw.trim().slice(1).trim();
  const m = expr.match(/^n\s*([+\-*])?\s*([\d.]+)?\s*([a-zA-Z%]*)$/i);
  if(!m || n==null) return {isFormula:true, value:null, unit:''};
  let val = n;
  if(m[1] && m[2]){
    const op=m[1], num=parseFloat(m[2]);
    if(op==='+') val=n+num; else if(op==='-') val=n-num; else if(op==='*') val=n*num;
  }
  return {isFormula:true, value:val, unit:m[3]||''};
}
function resolveVariantField(raw, n){
  const f = evalVariantFormula(raw, n);
  if(!f.isFormula) return raw;
  if(f.value==null) return raw;
  const num = Number.isInteger(f.value) ? f.value : Math.round(f.value*100)/100;
  return `${num}${f.unit}`;
}
function resolveQtyField(raw, n){
  const f = evalVariantFormula(raw, n);
  if(!f.isFormula) return parseFloat(raw)||0;
  return f.value!=null ? f.value : 0;
}

function parseImportRows(rows){
  const norm = rows.map(r=>{ const o={}; Object.keys(r).forEach(k=> o[normalizeHeader(k)] = String(r[k]!=null?r[k]:'').trim()); return o; })
    .filter(r=> Object.values(r).some(v=>v!==''));
  const errors = [];
  const groupsMap = {};
  norm.forEach((r,idx)=>{
    const category = r['category']||'';
    const outFam = r['output family']||r['outputfamily']||r['type']||'';
    const outVarRaw = r['output variant']||r['outputvariant']||r['variant']||r['variant range']||'';
    const suffix = r['variant suffix']||r['variantsuffix']||'';
    const inFam = r['input family']||r['inputfamily']||'';
    const inVarRaw = r['input variant']||r['inputvariant']||'';
    const qtyRaw = r['qty']||r['quantity']||'';
    const isCutting = /^(true|yes|1)$/i.test(r['cutting']||r['is cutting']||r['iscutting']||'');
    const outType = (r['output type']||r['outputtype']||'component').toLowerCase();
    const inType = (r['input type']||r['inputtype']||'component').toLowerCase();
    const recipeNameRaw = r['recipe name']||r['name']||'';
    if(!outFam || !outVarRaw){ errors.push(`Row ${idx+2}: missing Output Family/Type or Output Variant.`); return; }
    if(!isCutting && (!inFam || !inVarRaw || !qtyRaw)){ errors.push(`Row ${idx+2}: missing Input Family / Input Variant / Qty.`); return; }

    const variants = expandVariantRange(outVarRaw, suffix);
    variants.forEach(v=>{
      const n = extractNumber(v);
      const resolvedInVar = inVarRaw ? resolveVariantField(inVarRaw, n) : '';
      const resolvedQty = qtyRaw ? resolveQtyField(qtyRaw, n) : 0;
      const resolvedName = recipeNameRaw ? recipeNameRaw.replace(/\{n\}/g, n!=null?n:'').replace(/\{variant\}/g, v) : '';
      const key = outFam.toLowerCase()+'|'+v.toLowerCase();
      if(!groupsMap[key]) groupsMap[key] = {outputFamily:outFam, outputVariant:v, outputType:outType, category, isCutting:false, recipeName:'', inputs:[]};
      if(resolvedName) groupsMap[key].recipeName = resolvedName;
      if(isCutting) groupsMap[key].isCutting = true;
      if(inFam && resolvedInVar) groupsMap[key].inputs.push({family:inFam, variant:resolvedInVar, type:inType, qty: resolvedQty});
    });
  });
  return {groups: Object.values(groupsMap), errors};
}

function findOrCreateItem(family, variant, typeHint, category){
  let it = lookupItemByFamilyVariant(family, variant);
  if(it) return {item:it, created:false};
  const id = nid('item');
  const name = `${family} ${variant}`.trim();
  state.items[id] = {id, name, type: typeHint||'component', family, variant, category:category||'', unit:'pcs', qty:0};
  return {item: state.items[id], created:true};
}

/* ---------- Items (opening stock) sheet ---------- */
function parseItemsRows(rows){
  const norm = rows.map(r=>{ const o={}; Object.keys(r).forEach(k=> o[normalizeHeader(k)] = String(r[k]!=null?r[k]:'').trim()); return o; })
    .filter(r=> Object.values(r).some(v=>v!==''));
  const errors = [];
  const list = [];
  norm.forEach((r,idx)=>{
    const category = r['category']||'';
    const family = r['type']||r['family']||'';
    const variant = r['variant']||'';
    const itemType = (r['item type']||r['itemtype']||r['class']||'component').toLowerCase();
    const unit = r['unit']||'pcs';
    const qtyRaw = r['opening stock']||r['openingstock']||r['qty']||r['quantity']||'0';
    if(!family || !variant){ errors.push(`Row ${idx+2}: missing Type or Variant.`); return; }
    if(!['raw','component','product'].includes(itemType)){ errors.push(`Row ${idx+2}: Item Type must be raw / component / product.`); return; }
    list.push({category, family, variant, itemType, unit, qty: parseFloat(qtyRaw)||0});
  });
  return {list, errors};
}

function applyItemsImport(list){
  let created=0, updated=0;
  list.forEach(row=>{
    let it = lookupItemByFamilyVariant(row.family, row.variant);
    if(it){
      it.qty = row.qty;
      if(row.category) it.category = row.category;
      if(row.unit) it.unit = row.unit;
      it.type = row.itemType;
      updated++;
    } else {
      const id = nid('item');
      const name = `${row.family} ${row.variant}`.trim();
      state.items[id] = {id, name, type:row.itemType, family:row.family, variant:row.variant, category:row.category||'', unit:row.unit||'pcs', qty:row.qty};
      created++;
    }
  });
  return {created, updated};
}

function applyImportGroups(groups){
  let recipesCreated=0, recipesUpdated=0, itemsCreated=0, skipped=0;
  groups.forEach(g=>{
    const outRes = findOrCreateItem(g.outputFamily, g.outputVariant, g.outputType, g.category);
    if(outRes.created) itemsCreated++;
    let inputs;
    if(g.isCutting){
      const first = g.inputs[0];
      if(!first){ skipped++; return; }
      const rawRes = findOrCreateItem(first.family, first.variant, 'raw');
      if(rawRes.created) itemsCreated++;
      inputs = [{itemId: rawRes.item.id, qty:1}];
    } else {
      inputs = g.inputs.map(inp=>{
        const res = findOrCreateItem(inp.family, inp.variant, inp.type);
        if(res.created) itemsCreated++;
        return {itemId: res.item.id, qty: inp.qty};
      }).filter(x=>x.qty>0);
    }
    if(inputs.length===0){ skipped++; return; }
    const existing = recipeForOutput(outRes.item.id);
    const name = g.recipeName || `Assemble ${outRes.item.name}`;
    if(existing){ existing.inputs=inputs; existing.isCutting=!!g.isCutting; if(g.recipeName) existing.name=name; recipesUpdated++; }
    else { const id=nid('recipe'); state.recipes[id]={id,name,outputItemId:outRes.item.id,inputs,isCutting:!!g.isCutting}; recipesCreated++; }
  });
  return {recipesCreated, recipesUpdated, itemsCreated, skipped};
}

function downloadImportTemplate(){
  const itemsSample = [
    {'Category':'Ladder','Type':'Beam','Variant':'6m','Item Type':'raw','Unit':'pcs','Opening Stock':24},
    {'Category':'Ladder','Type':'Punched Rail','Variant':'4m','Item Type':'component','Unit':'pcs','Opening Stock':0},
    {'Category':'Ladder','Type':'Rung','Variant':'Standard','Item Type':'component','Unit':'pcs','Opening Stock':40},
    {'Category':'Ladder','Type':'DP Ladder','Variant':'3-step','Item Type':'product','Unit':'pcs','Opening Stock':0},
    {'Category':'Ladder','Type':'DP Ladder','Variant':'4-step','Item Type':'product','Unit':'pcs','Opening Stock':0},
  ];
  const recipeSample = [
    {'Category':'Ladder','Output Family':'DP Ladder','Output Variant':'3-14','Variant Suffix':'-step','Output Type':'component','Input Family':'Punched Rail','Input Variant':'=n+1m','Input Type':'component','Qty':2,'Cutting':'','Recipe Name':'Assemble Back Part {variant}'},
    {'Category':'Ladder','Output Family':'DP Ladder','Output Variant':'3-14','Variant Suffix':'-step','Output Type':'component','Input Family':'Rung','Input Variant':'Standard','Input Type':'component','Qty':'=n','Cutting':'','Recipe Name':'Assemble Back Part {variant}'},
  ];
  const wsItems = XLSX.utils.json_to_sheet(itemsSample);
  wsItems['!cols'] = [{wch:10},{wch:14},{wch:10},{wch:11},{wch:8},{wch:13}];
  const wsRecipes = XLSX.utils.json_to_sheet(recipeSample);
  wsRecipes['!cols'] = [{wch:10},{wch:14},{wch:14},{wch:12},{wch:12},{wch:14},{wch:13},{wch:12},{wch:8},{wch:8},{wch:26}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsItems, 'Items');
  XLSX.utils.book_append_sheet(wb, wsRecipes, 'Recipes');
  XLSX.writeFile(wb, 'catalog-import-template.xlsx');
}

function openImportExcelModal(){
  const body = document.createElement('div');
  body.style.maxWidth='640px';
  body.innerHTML = `<h3>Import Catalog from Excel</h3>
    <div class="hint mb">One workbook, two sheets — this is the fastest way to load your whole catalog in one go.</div>
    <div class="card" style="margin-bottom:10px;">
      <h3 style="font-size:12.5px;">Sheet 1 — "Items" (opening stock)</h3>
      <div class="hint">One row per item: Category, Type, Variant, Item Type (raw/component/product), Unit, Opening Stock. Re-uploading updates stock on items that already exist rather than duplicating them.</div>
    </div>
    <div class="card" style="margin-bottom:10px;">
      <h3 style="font-size:12.5px;">Sheet 2 — "Recipes"</h3>
      <div class="hint mb">One row per ingredient — not per variant. Give a variant <b>range</b> (e.g. "3-14") and a <b>formula</b> for quantity/length, and one row covers every variant of that Type at once.</div>
      <table>
        <tr><th>Column</th><th>Required</th><th>Notes</th></tr>
        <tr><td>Category</td><td>No</td><td>e.g. "Ladder" — for grouping only</td></tr>
        <tr><td>Output Family</td><td>Yes</td><td>the Type, e.g. "DP Ladder"</td></tr>
        <tr><td>Output Variant</td><td>Yes</td><td>single ("4-step"), a range ("3-14"), or a comma list</td></tr>
        <tr><td>Variant Suffix</td><td>No</td><td>appended to each number in a range, e.g. "-step"</td></tr>
        <tr><td>Input Family / Variant</td><td>Yes*</td><td>literal or formula ("=n+1m") using the row's variant number <code>n</code> (*not required if Cutting=TRUE)</td></tr>
        <tr><td>Qty</td><td>Yes*</td><td>literal (2) or formula ("=n", "=n-1")</td></tr>
        <tr><td>Cutting</td><td>No</td><td>TRUE = variable-yield cutting recipe</td></tr>
        <tr><td>Recipe Name</td><td>No</td><td>supports {n} / {variant}</td></tr>
      </table>
    </div>
    <button class="btn small" id="tmpl-dl" type="button">Download template .xlsx</button>
    <div class="field" style="margin-top:14px;"><label>Upload file (.xlsx, .xls, or .csv)</label><input type="file" id="f-file" accept=".xlsx,.xls,.csv"></div>
    <div class="hint">A .csv can only hold one sheet — use .xlsx to bring Items and Recipes in together.</div>
    <div id="f-preview"></div>
    <div class="modal-actions"><button class="btn ghost" id="f-cancel">Cancel</button><button class="btn primary" id="f-import" disabled>Import</button></div>`;
  openModal(body);
  const modalEl = document.querySelector('#modal-root .modal');
  if(modalEl) modalEl.style.maxWidth='720px';

  document.getElementById('tmpl-dl').onclick = downloadImportTemplate;
  document.getElementById('f-cancel').onclick = closeModal;
  let parsedItems = null, parsedGroups = null;

  function findSheet(wb, names){
    const match = wb.SheetNames.find(n=> names.includes(n.trim().toLowerCase()));
    return match ? wb.Sheets[match] : null;
  }

  document.getElementById('f-file').onchange = (e)=>{
    const file = e.target.files[0];
    if(!file) return;
    const reader = new FileReader();
    reader.onload = (ev)=>{
      try{
        const data = new Uint8Array(ev.target.result);
        const wb = XLSX.read(data, {type:'array'});
        const itemsSheet = findSheet(wb, ['items','inventory']);
        const recipesSheet = findSheet(wb, ['recipes']) || (!itemsSheet ? wb.Sheets[wb.SheetNames[0]] : null);

        let itemsResult = {list:[], errors:[]};
        if(itemsSheet) itemsResult = parseItemsRows(XLSX.utils.sheet_to_json(itemsSheet, {defval:''}));
        let recipesResult = {groups:[], errors:[]};
        if(recipesSheet) recipesResult = parseImportRows(XLSX.utils.sheet_to_json(recipesSheet, {defval:''}));

        parsedItems = itemsResult.list; parsedGroups = recipesResult.groups;
        const preview = document.getElementById('f-preview');
        let html = '';

        if(itemsSheet){
          const newCount = itemsResult.list.filter(r=>!lookupItemByFamilyVariant(r.family,r.variant)).length;
          html += `<div class="card" style="margin-top:12px;">
            <div class="hint mb">Items sheet: ${itemsResult.list.length} row${itemsResult.list.length===1?'':'s'} (${newCount} new, ${itemsResult.list.length-newCount} update existing stock).</div>
            <table><tr><th>Item</th><th>Class</th><th>Opening Stock</th></tr>` +
            itemsResult.list.slice(0,15).map(r=>`<tr><td>${escapeHtml(r.family)} ${escapeHtml(r.variant)}</td><td>${r.itemType}</td><td>${r.qty} ${escapeHtml(r.unit)}</td></tr>`).join('') +
            `</table>${itemsResult.list.length>15?`<div class="hint">+ ${itemsResult.list.length-15} more…</div>`:''}</div>`;
          if(itemsResult.errors.length>0){
            html += `<div class="card" style="border-color:#663029;margin-top:6px;"><div class="hint" style="color:var(--red);">${itemsResult.errors.length} item row(s) skipped:</div>` +
              itemsResult.errors.slice(0,8).map(e=>`<div class="hint">${escapeHtml(e)}</div>`).join('') + `</div>`;
          }
        }
        if(recipesSheet){
          const newOutputs = recipesResult.groups.filter(g=>!lookupItemByFamilyVariant(g.outputFamily,g.outputVariant)).length;
          html += `<div class="card" style="margin-top:10px;">
            <div class="hint mb">Recipes sheet: ${recipesResult.groups.length} recipe${recipesResult.groups.length===1?'':'s'} found (${newOutputs} new output item${newOutputs===1?'':'s'}).</div>
            <table><tr><th>Output</th><th>Cutting?</th><th>Inputs</th></tr>` +
            recipesResult.groups.slice(0,15).map(g=>{
              const inputsStr = g.isCutting ? (g.inputs[0]?`${g.inputs[0].family} ${g.inputs[0].variant} (manual yield)`:'—') : g.inputs.map(i=>`${i.qty}× ${i.family} ${i.variant}`).join(', ');
              return `<tr><td>${escapeHtml(g.outputFamily)} ${escapeHtml(g.outputVariant)}</td><td>${g.isCutting?'Yes':'No'}</td><td>${escapeHtml(inputsStr)}</td></tr>`;
            }).join('') + `</table>${recipesResult.groups.length>15?`<div class="hint">+ ${recipesResult.groups.length-15} more…</div>`:''}</div>`;
          if(recipesResult.errors.length>0){
            html += `<div class="card" style="border-color:#663029;margin-top:6px;"><div class="hint" style="color:var(--red);">${recipesResult.errors.length} recipe row(s) skipped:</div>` +
              recipesResult.errors.slice(0,8).map(e=>`<div class="hint">${escapeHtml(e)}</div>`).join('') + `</div>`;
          }
        }
        if(!itemsSheet && !recipesSheet){ html = `<div class="hint" style="color:var(--red);">No "Items" or "Recipes" sheet found in that workbook.</div>`; }
        preview.innerHTML = html;
        document.getElementById('f-import').disabled = (parsedItems.length===0 && parsedGroups.length===0);
      }catch(err){
        document.getElementById('f-preview').innerHTML = `<div class="hint" style="color:var(--red);">Could not read that file — check it's a valid .xlsx/.xls/.csv export.</div>`;
        toast('Import failed to parse.', true);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  document.getElementById('f-import').onclick = ()=>{
    let msg = [];
    if(parsedItems && parsedItems.length>0){
      const r = applyItemsImport(parsedItems);
      msg.push(`${r.created} item(s) created, ${r.updated} stock update(s)`);
    }
    if(parsedGroups && parsedGroups.length>0){
      const r = applyImportGroups(parsedGroups);
      msg.push(`${r.recipesCreated} recipe(s) created, ${r.recipesUpdated} updated, ${r.itemsCreated} new item(s) from recipes`);
    }
    log(`Excel import: ${msg.join('; ')}.`);
    closeModal(); queueSave(); ui.tab='inventory'; renderAll();
    toast(`Imported — ${msg.join('; ')}.`);
  };
}
function openModal(bodyEl){
  const root = document.getElementById('modal-root'); root.innerHTML='';
  const bg = document.createElement('div'); bg.className='modal-bg';
  const modal = document.createElement('div'); modal.className='modal';
  modal.appendChild(bodyEl); bg.appendChild(modal);
  bg.onclick = (e)=>{ if(e.target===bg) closeModal(); };
  root.appendChild(bg);
}
function closeModal(){ document.getElementById('modal-root').innerHTML=''; }

/* ============================= INIT ============================= */
loadState();
