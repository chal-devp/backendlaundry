const API = '/api/v1';
const state = { token: sessionStorage.getItem('lg_admin_token') || '', refresh: sessionStorage.getItem('lg_admin_refresh') || '', page: 'overview', cache: {} };
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = n => `${Number(n || 0).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})} ETB`;
const date = v => v ? new Date(v).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '—';
const label = s => String(s || '').replaceAll('_',' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
function tone(s){ if(['ACTIVE','PAID','DELIVERED','CONFIRMED','RESOLVED'].includes(s)) return 'good'; if(['PENDING','PENDING_APPROVAL','REQUIRES_ACTION','PROCESSING','ASSIGNED'].includes(s)||String(s).includes('WASHING')) return 'warn'; if(['SUSPENDED','CANCELLED','REJECTED','FAILED'].includes(s)) return 'bad'; return 'neutral'; }
const pill = s => `<span class="status-pill ${tone(s)}">${esc(label(s))}</span>`;
function toast(msg, bad=false){ const t=$('#toast'); t.textContent=msg; t.className='toast'+(bad?' error-toast':''); clearTimeout(toast.t); toast.t=setTimeout(()=>t.classList.add('hidden'),3600); }

async function api(path, opts={}, retry=true){
  const res = await fetch(API+path, {...opts, headers:{'Content-Type':'application/json',...(state.token?{Authorization:`Bearer ${state.token}`}:{}) ,...(opts.headers||{})}});
  if(res.status===401 && retry && state.refresh){
    const rr = await fetch(API+'/auth/refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({refreshToken:state.refresh})});
    if(rr.ok){const b=await rr.json(); saveTokens(b); return api(path,opts,false);}
    logout(); throw new Error('Session expired. Please sign in again.');
  }
  const data = res.status===204 ? {} : await res.json().catch(()=>({}));
  if(!res.ok) throw new Error(data.error?.message || `Request failed (${res.status})`);
  return data;
}
function saveTokens(b){ state.token=b.accessToken; state.refresh=b.refreshToken; sessionStorage.setItem('lg_admin_token',state.token); sessionStorage.setItem('lg_admin_refresh',state.refresh); }
async function logout(){ try{ await api('/auth/logout',{method:'POST',body:JSON.stringify({refreshToken:state.refresh})},false); }catch{} sessionStorage.clear(); state.token=state.refresh=''; $('#appView').classList.add('hidden'); $('#loginView').classList.remove('hidden'); }

$('#loginForm').addEventListener('submit', async e=>{ e.preventDefault(); $('#loginError').textContent=''; try{
  const b=await api('/auth/login',{method:'POST',body:JSON.stringify({identifier:$('#loginEmail').value,password:$('#loginPassword').value})},false);
  if(b.user.role!=='ADMIN') throw new Error('This account is not an administrator. Use the Android app for other roles.');
  saveTokens(b); enterApp();
}catch(err){ $('#loginError').textContent=err.message; }});
$('#logoutBtn').addEventListener('click',logout);
$('#refreshBtn').addEventListener('click',()=>renderPage());
$('#menuBtn').addEventListener('click',()=>$('#sidebar').classList.toggle('open'));
$('#drawerBackdrop').addEventListener('click',closeDrawer);
function closeDrawer(){ $('#drawer').classList.add('hidden'); $('#drawerBackdrop').classList.add('hidden'); }
function openDrawer(html){ $('#drawerContent').innerHTML=html; $('#drawer').classList.remove('hidden'); $('#drawerBackdrop').classList.remove('hidden'); }

function enterApp(){ $('#loginView').classList.add('hidden'); $('#appView').classList.remove('hidden'); $('#adminIdentity').innerHTML='<strong>Administrator</strong><br>Full platform access'; renderPage(); refreshApprovalsBadge(); }
async function refreshApprovalsBadge(){ try{const r=await api('/admin/approvals?status=PENDING'); $('#approvalsBadge').textContent=r.total||'';}catch{} }
$('#nav').addEventListener('click',e=>{ const b=e.target.closest('button'); if(!b)return; state.page=b.dataset.page; document.querySelectorAll('#nav button').forEach(x=>x.classList.toggle('active',x===b)); $('#sidebar').classList.remove('open'); renderPage(); });

async function renderPage(){
  const titles={overview:'Overview',orders:'Order operations',laundries:'Partner laundries',approvals:'Operator approvals',users:'User directory',payments:'Payments & settlements',reports:'Revenue reporting',support:'Customer support'};
  $('#pageTitle').textContent=titles[state.page]||'Overview'; const c=$('#content'); c.innerHTML='<div class="panel">Loading live platform data…</div>';
  try{
    if(state.page==='overview') await overview(c);
    if(state.page==='orders') await orders(c);
    if(state.page==='laundries') await laundries(c);
    if(state.page==='approvals') await approvals(c);
    if(state.page==='users') await users(c);
    if(state.page==='payments') await payments(c);
    if(state.page==='reports') await reports(c);
    if(state.page==='support') await support(c);
  }catch(e){ $('#connectionPill').className='status-pill bad'; $('#connectionPill').textContent='Error'; c.innerHTML=`<div class="panel"><h3>Could not load data</h3><p>${esc(e.message)}</p><button class="btn primary" onclick="renderPage()">Retry</button></div>`; }
}

async function overview(c){
  const d=await api('/admin/overview'); $('#connectionPill').className='status-pill good'; $('#connectionPill').textContent='Live API';
  state.cache.recent=d.recentOrders;
  const open=d.totalOrders-(d.ordersByStatus.DELIVERED||0)-(d.ordersByStatus.CANCELLED||0)-(d.ordersByStatus.REJECTED||0);
  const statuses=['PENDING','CONFIRMED','PICKUP_ASSIGNED','WASHING','READY_FOR_DELIVERY','OUT_FOR_DELIVERY','DELIVERED'];
  c.innerHTML=`<div class="kpi-grid">
    <div class="kpi"><span>Gross verified revenue</span><strong>${money(d.revenue)}</strong><small>${d.paidPayments} settled payments</small></div>
    <div class="kpi"><span>Active order pipeline</span><strong>${open}</strong><small>${d.totalOrders} lifetime orders</small></div>
    <div class="kpi"><span>Active accounts</span><strong>${d.activeUsers}</strong><small>${d.usersByRole.CUSTOMER||0} customers · ${d.usersByRole.DELIVERY_AGENT||0} riders</small></div>
    <div class="kpi"><span>Partner laundries</span><strong>${(d.businessesByStatus.ACTIVE||0)}</strong><small>${d.businessesByStatus.PENDING||0} awaiting approval</small></div></div>
    <div class="split"><div class="panel"><div class="panel-head"><h3>Recent order stream</h3><button class="btn subtle sm" data-go="orders">Open board</button></div>${orderTable(d.recentOrders,false)}</div>
    <div class="panel"><div class="panel-head"><h3>Status distribution</h3><span class="muted small">All orders</span></div><div class="flow-bars">${statuses.map((s,i)=>`<div class="flow-row"><span>${label(s)}</span><div class="bar-track"><div class="bar-fill ${i%2?'mint':''}" style="width:${Math.min(100,(d.ordersByStatus[s]||0)/Math.max(1,d.totalOrders)*100)}%"></div></div><strong>${d.ordersByStatus[s]||0}</strong></div>`).join('')}</div></div></div>`;
  c.querySelector('[data-go]')?.addEventListener('click',()=>{ document.querySelector('[data-page="orders"]').click(); });
  bindOrderRows(d.recentOrders);
}

function orderTable(items,adminActions=true){
  if(!items.length) return '<div class="empty">No orders match this filter.</div>';
  return `<div class="table-wrap"><table><thead><tr><th>Order</th><th>Customer</th><th>Laundry</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>${items.map(o=>`<tr><td><strong>${esc(o.orderNumber)}</strong><small class="muted">${date(o.createdAt)}</small></td><td>${esc(o.customer?.name||'Customer')}</td><td>${esc(o.business?.name)}</td><td><strong>${money(o.total)}</strong></td><td>${pill(o.status)}</td><td><div class="row-actions"><button class="btn subtle sm" data-order="${o.id}">Inspect</button>${adminActions&&o.status==='PENDING'?`<button class="btn primary sm" data-confirm="${o.id}">Confirm</button>`:''}</div></td></tr>`).join('')}</tbody></table></div>`;
}
function bindOrderRows(items){ document.querySelectorAll('[data-order]').forEach(b=>b.addEventListener('click',()=>orderDetail(items.find(x=>x.id===b.dataset.order)||state.cache.orders?.find(x=>x.id===b.dataset.order)))); document.querySelectorAll('[data-confirm]').forEach(b=>b.addEventListener('click',async()=>{try{await api(`/admin/orders/${b.dataset.confirm}/status`,{method:'POST',body:JSON.stringify({status:'CONFIRMED'})});toast('Order confirmed');renderPage();}catch(e){toast(e.message,true);}})); }

async function orderDetail(o){ if(!o)return; state.cache.selected=o;
  const flowHistory=(o.statusHistory||[]).map(h=>`<div><strong>${label(h.toStatus)}</strong><br><span class="muted">${date(h.createdAt)} ${h.note?'· '+esc(h.note):''}</span></div>`).join('');
  openDrawer(`<div class="drawer-head"><div><p class="eyebrow">ORDER DETAIL</p><h2>${esc(o.orderNumber)}</h2>${pill(o.status)}</div><button class="btn ghost sm" id="closeDrawer">Close</button></div>
    <div class="detail-grid"><div class="detail-box"><small>Laundry</small>${esc(o.business?.name)}</div><div class="detail-box"><small>Estimated total</small><strong>${money(o.total)}</strong></div><div class="detail-box"><small>Pickup window</small>${date(o.pickupAt)}</div><div class="detail-box"><small>Payment method</small>${label(o.paymentMethod)}</div></div>
    <h3>Garments & services</h3><div class="detail-box">${(o.items||[]).map(i=>`<div style="margin-bottom:7px">${esc(i.serviceName)} · ${esc(i.clothingCategory)} · ${i.unit==='PER_KG'?i.weightKg+' kg':i.quantity+' item(s)'} — <b>${money(i.lineTotal)}</b></div>`).join('')}</div>
    <h3 style="margin-top:20px">Advance / intervene</h3><div class="field"><label class="field">Status action<select id="drawerStatus">${['CONFIRMED','RECEIVED_AT_LAUNDRY','WASHING','DRYING','IRONING','READY_FOR_DELIVERY','CANCELLED'].map(s=>`<option value="${s}">${label(s)}</option>`).join('')}</select></label></div><div class="row-actions" style="margin-top:10px"><button class="btn primary" id="applyStatus">Apply status</button><button class="btn danger" id="cancelOrder">Cancel order</button></div>
    <h3 style="margin-top:22px">Status history</h3><div class="timeline">${flowHistory}</div>`);
  $('#closeDrawer').onclick=closeDrawer;
  $('#applyStatus').onclick=async()=>{try{await api(`/admin/orders/${o.id}/status`,{method:'POST',body:JSON.stringify({status:$('#drawerStatus').value})});toast('Order status updated');closeDrawer();renderPage();}catch(e){toast(e.message,true);}};
  $('#cancelOrder').onclick=async()=>{try{await api(`/admin/orders/${o.id}/status`,{method:'POST',body:JSON.stringify({status:'CANCELLED',note:'Cancelled from admin console'})});toast('Order cancelled');closeDrawer();renderPage();}catch(e){toast(e.message,true);}};
}

async function orders(c){
  c.innerHTML=`<div class="panel"><div class="filters"><input id="orderSearch" placeholder="Search order number or laundry…"><select id="orderStatus"><option value="ALL">All statuses</option>${['PENDING','CONFIRMED','PICKUP_ASSIGNED','PICKED_UP','RECEIVED_AT_LAUNDRY','WASHING','DRYING','IRONING','READY_FOR_DELIVERY','OUT_FOR_DELIVERY','DELIVERED','CANCELLED'].map(s=>`<option>${s}</option>`).join('')}</select><button class="btn primary" id="orderFilter">Apply</button></div><div id="orderResults">Loading…</div></div>`;
  const load=async()=>{ const r=await api(`/admin/orders?limit=100&status=${$('#orderStatus').value}&q=${encodeURIComponent($('#orderSearch').value)}`); state.cache.orders=r.items; $('#orderResults').innerHTML=orderTable(r.items,true); bindOrderRows(r.items); $('#navOrdersBadge').textContent=r.total; };
  $('#orderFilter').onclick=()=>load().catch(e=>toast(e.message,true)); await load();
}

async function laundries(c){
  const r=await api('/admin/businesses'); state.cache.businesses=r.items;
  c.innerHTML=`<div class="panel"><div class="panel-head"><h3>Partner onboarding & compliance</h3><span class="muted small">${r.total} registered laundries</span></div><div class="table-wrap"><table><thead><tr><th>Laundry</th><th>Owner</th><th>Rating</th><th>Orders</th><th>Status</th><th>Moderation</th></tr></thead><tbody>${r.items.map(b=>`<tr><td><strong>${esc(b.name)}</strong><small class="muted">${esc(b.city)} · ${esc(b.addressLine)}</small></td><td>${esc(b.owner.name)}<br><small class="muted">${esc(b.owner.phone)}</small></td><td>${b.ratingAverage.toFixed(1)} ★ (${b.ratingCount})</td><td>${b._count.orders}</td><td>${pill(b.status)}</td><td><div class="row-actions">${b.status!=='ACTIVE'?`<button class="btn primary sm" data-shop="${b.id}" data-status="ACTIVE">Approve</button>`:''}${b.status!=='SUSPENDED'?`<button class="btn danger sm" data-shop="${b.id}" data-status="SUSPENDED">Suspend</button>`:''}</div></td></tr>`).join('')}</tbody></table></div></div>`;
  c.querySelectorAll('[data-shop]').forEach(btn=>btn.onclick=async()=>{try{const shop=state.cache.businesses.find(x=>x.id===btn.dataset.shop); if(btn.dataset.status==='ACTIVE' && shop && shop.owner.approvalStatus!=='APPROVED'){ await api(`/admin/approvals/${shop.owner.id}`,{method:'POST',body:JSON.stringify({decision:'APPROVED'})}); } else { await api(`/admin/businesses/${btn.dataset.shop}`,{method:'PATCH',body:JSON.stringify({status:btn.dataset.status})}); }toast(`Laundry ${btn.dataset.status.toLowerCase()}`);refreshApprovalsBadge();renderPage();}catch(e){toast(e.message,true);}});
}


async function approvals(c){
  const current = $('#approvalStatusFilter')?.value || 'PENDING';
  c.innerHTML=`<div class="panel"><div class="filters"><select id="approvalStatusFilter"><option value="PENDING">Pending review</option><option value="APPROVED">Approved operators</option><option value="REJECTED">Rejected applications</option><option value="ALL">All operator roles</option></select><button class="btn subtle" id="approvalFilterBtn">Filter</button></div><div id="approvalResults"></div></div>`;
  $('#approvalStatusFilter').value=current;
  const load=async()=>{
    const status=$('#approvalStatusFilter').value;
    const r=await api(`/admin/approvals?status=${status}`);
    $('#approvalsBadge').textContent=status==='PENDING'?(r.total||''):$('#approvalsBadge').textContent;
    const items=r.items;
    $('#approvalResults').innerHTML=items.length?`<div class="table-wrap"><table><thead><tr><th>Applicant</th><th>Role</th><th>Business / note</th><th>Latest audit</th><th>Status</th><th>Decision</th></tr></thead><tbody>${items.map(u=>`<tr><td><strong>${esc(u.name)}</strong><small class="muted">${esc(u.email)} · ${esc(u.phone)}</small></td><td>${label(u.role)}</td><td>${u.ownedBusinesses.length?esc(u.ownedBusinesses.map(b=>b.name+' ('+label(b.status)+')').join(', ')):'—'}${u.approvalNote?`<small class="muted">${esc(u.approvalNote)}</small>`:''}</td><td><small class="muted">${u.history[0]?esc(label(u.history[0].action))+' → '+esc(label(u.history[0].toStatus||''))+' · '+date(u.history[0].createdAt):'—'}</small></td><td>${pill(u.approvalStatus)}</td><td><div class="row-actions">${u.approvalStatus!=='APPROVED'?`<button class="btn primary sm" data-approve="${u.id}">Approve</button>`:''}${u.approvalStatus!=='REJECTED'?`<button class="btn danger sm" data-reject="${u.id}">Reject</button>`:''}</div></td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">No applications in this status.</div>';
    const decide=async(id,decision)=>{let reason='';if(decision==='REJECTED'){reason=prompt('Reason for rejection (shared with applicant):')||'';if(reason.trim().length<2)return;}else{reason=prompt('Optional approval note:')||'Approved after administrator review';}try{await api(`/admin/approvals/${id}`,{method:'POST',body:JSON.stringify({decision,reason})});toast('Applicant '+decision.toLowerCase());await load();refreshApprovalsBadge();}catch(e){toast(e.message,true);}};
    $('#approvalResults').querySelectorAll('[data-approve]').forEach(b=>b.onclick=()=>decide(b.dataset.approve,'APPROVED'));
    $('#approvalResults').querySelectorAll('[data-reject]').forEach(b=>b.onclick=()=>decide(b.dataset.reject,'REJECTED'));
  };
  $('#approvalFilterBtn').onclick=()=>load().catch(e=>toast(e.message,true));
  await load();
}

async function users(c){
  c.innerHTML=`<div class="panel"><div class="filters"><input id="userSearch" placeholder="Name, email, or phone"><select id="userRole"><option value="ALL">All roles</option><option>CUSTOMER</option><option>DELIVERY_AGENT</option><option>BUSINESS_OWNER</option><option>STAFF</option><option>ADMIN</option></select><button class="btn primary" id="userFilter">Search</button></div><div id="userResults"></div></div>`;
  const load=async()=>{const r=await api(`/admin/users?limit=100&role=${$('#userRole').value}&q=${encodeURIComponent($('#userSearch').value)}`);$('#userResults').innerHTML=`<div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Phone verified</th><th>Status</th><th>Access</th></tr></thead><tbody>${r.items.map(u=>`<tr><td><strong>${esc(u.name)}</strong><small class="muted">${esc(u.email)} · ${esc(u.phone)}</small></td><td><select data-role="${u.id}">${['CUSTOMER','DELIVERY_AGENT','BUSINESS_OWNER','STAFF','ADMIN'].map(role=>`<option ${role===u.role?'selected':''}>${role}</option>`).join('')}</select></td><td>${u.phoneVerifiedAt?'Yes':'No'}</td><td>${pill(u.isActive?'ACTIVE':'SUSPENDED')}</td><td><button class="btn ${u.isActive?'danger':'primary'} sm" data-user="${u.id}" data-active="${u.isActive?'false':'true'}">${u.isActive?'Disable':'Enable'}</button></td></tr>`).join('')}</tbody></table></div>`;
    $('#userResults').querySelectorAll('[data-user]').forEach(b=>b.onclick=async()=>{try{await api(`/admin/users/${b.dataset.user}`,{method:'PATCH',body:JSON.stringify({isActive:b.dataset.active==='true'})});toast('Account access updated');load();}catch(e){toast(e.message,true);}});
    $('#userResults').querySelectorAll('[data-role]').forEach(s=>s.onchange=async()=>{try{await api(`/admin/users/${s.dataset.role}`,{method:'PATCH',body:JSON.stringify({role:s.value})});toast('Role updated');}catch(e){toast(e.message,true);load();}});
  };
  $('#userFilter').onclick=()=>load().catch(e=>toast(e.message,true)); await load();
}

async function payments(c){
  const r=await api('/admin/payments');
  c.innerHTML=`<div class="panel"><div class="panel-head"><h3>Payment ledger</h3><span class="muted small">Online PAID states require verified callbacks</span></div><div class="table-wrap"><table><thead><tr><th>Reference</th><th>Order</th><th>Customer</th><th>Method</th><th>Amount</th><th>Status</th><th></th></tr></thead><tbody>${r.items.map(p=>`<tr><td><strong>${esc(p.id.slice(0,10))}</strong><small class="muted">${date(p.createdAt)}</small></td><td>${esc(p.order.orderNumber)}</td><td>${esc(p.customer.name)}</td><td>${label(p.method)}</td><td><strong>${money(p.amount)}</strong></td><td>${pill(p.status)}</td><td>${p.status==='PAID'?`<button class="btn danger sm" data-refund="${p.id}">Refund</button>`:''}</td></tr>`).join('')}</tbody></table></div></div>`;
  c.querySelectorAll('[data-refund]').forEach(b=>b.onclick=async()=>{const reason=prompt('Reason for refund (cash refunds must be handed back offline):');if(!reason)return;try{await api(`/admin/payments/${b.dataset.refund}/refund`,{method:'POST',body:JSON.stringify({reason})});toast('Refund processed');renderPage();}catch(e){toast(e.message,true);}});
}

async function reports(c){
  const r=await api('/admin/reports/revenue?days=30'); const max=Math.max(1,...r.daily.map(d=>d.revenue));
  c.innerHTML=`<div class="kpi-grid"><div class="kpi"><span>30-day verified revenue</span><strong>${money(r.totalRevenue)}</strong><small>Settled provider callbacks and COD</small></div><div class="kpi"><span>Completed orders</span><strong>${r.completedOrders}</strong><small>In selected 30-day window</small></div></div>
  <div class="panel"><div class="panel-head"><h3>Daily settled revenue</h3><span class="muted small">ETB</span></div>${r.daily.length?`<div class="daily-chart">${r.daily.map(d=>`<div class="day-col" title="${d.date}: ${money(d.revenue)}"><div class="day-bar" style="height:${Math.max(3,d.revenue/max*170)}px"></div><small>${d.date.slice(5)}</small></div>`).join('')}</div>`:'<div class="empty">No settled payments in this period yet.</div>'}</div>
  <div class="panel"><h3>Top laundries by settled revenue</h3>${r.topBusinesses.length?`<div class="table-wrap"><table><thead><tr><th>Laundry</th><th>Revenue</th></tr></thead><tbody>${r.topBusinesses.map(b=>`<tr><td>${esc(b.name)}</td><td><strong>${money(b.revenue)}</strong></td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">Revenue appears after verified settlement.</div>'}</div>`;
}

async function support(c){
  const r=await api('/admin/support');
  c.innerHTML=`<div class="panel"><div class="panel-head"><h3>Support tickets</h3><span class="muted small">${r.total} total</span></div>${r.items.length?`<div class="table-wrap"><table><thead><tr><th>Ticket</th><th>Customer</th><th>Message</th><th>Status</th></tr></thead><tbody>${r.items.map(t=>`<tr><td><strong>${esc(t.subject)}</strong><small class="muted">${date(t.createdAt)}</small></td><td>${esc(t.user.name)}<br><small class="muted">${esc(t.user.phone)}</small></td><td style="max-width:380px">${esc(t.message)}</td><td><select data-ticket="${t.id}">${['OPEN','IN_PROGRESS','RESOLVED'].map(s=>`<option ${s===t.status?'selected':''}>${s}</option>`).join('')}</select></td></tr>`).join('')}</tbody></table></div>`:'<div class="empty">No support tickets have been submitted.</div>'}</div>`;
  c.querySelectorAll('[data-ticket]').forEach(s=>s.onchange=async()=>{try{await api(`/admin/support/${s.dataset.ticket}`,{method:'PATCH',body:JSON.stringify({status:s.value})});toast('Ticket updated');}catch(e){toast(e.message,true);}});
}

if(state.token){ enterApp(); }
