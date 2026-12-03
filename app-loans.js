/* WalletWeb — préstamos en el Inicio, abonos desde Ingresos (con soporte) y filtros compactos de Movimientos. */
'use strict';

/* ---------- Préstamos: utilidades ---------- */
const LOAN_RANK = { overdue: 0, partial: 1, active: 2, draft: 3, paid: 4, forgiven: 5, cancelled: 6 };
function activeGivenLoans() {
  const t = today();
  return S.loans.filter(l => l.direction === 'given' && !l.statusOverride).map(l => ({ l, s: C.loanSummary(l, t) })).filter(x => x.s.balance > 0);
}
// Préstamos con saldo de una persona, del más antiguo al más nuevo (en ese orden se descuentan los abonos a la deuda total)
function openLoansOf(pid, dir) {
  const t = today();
  return C.loansOldestFirst(S.loans.filter(l => l.personId === pid && l.direction === (dir || 'given') && !l.statusOverride && !l.deletedAt))
    .map(l => ({ l, s: C.loanSummary(l, t) })).filter(x => x.s.balance > 0);
}
function loanOfPerson(pid) { return openLoansOf(pid, 'given')[0] || null; }
// Préstamos agrupados por persona: lo que debe en total, lo pagado, la próxima cuota y el peor estado
function loanPeople(dir) {
  const t = today(), by = {};
  for (const l of S.loans) {
    if (l.direction !== dir || l.deletedAt) continue;
    (by[l.personId] = by[l.personId] || []).push({ l, s: C.loanSummary(l, t) });
  }
  return Object.entries(by).map(([pid, items]) => {
    items = C.loansOldestFirst(items.map(x => x.l)).map(l => items.find(x => x.l === l));
    const open = items.filter(x => !x.l.statusOverride && x.s.balance > 0);
    const next = open.filter(x => x.s.next).map(x => x.s.next).sort((a, b) => a.due.localeCompare(b.due))[0] || null;
    const worst = list => list.map(x => x.s.status).sort((a, b) => LOAN_RANK[a] - LOAN_RANK[b])[0];
    return { pid, dir, items, open, balance: C.sum(open.map(x => x.s.balance)), total: C.sum(open.map(x => x.s.total)), paid: C.sum(open.map(x => x.s.paid)),
      daysLate: Math.max(0, ...open.map(x => x.s.daysLate)), next, status: open.length ? worst(open) : items.some(x => x.s.status === 'paid') ? 'paid' : worst(items),
      suggest: Math.min(C.sum(open.map(x => Math.min(x.s.next?.amount || x.s.balance, x.s.balance))), C.sum(open.map(x => x.s.balance))) };
  }).sort((a, b) => LOAN_RANK[a.status] - LOAN_RANK[b.status] || b.balance - a.balance);
}
function loanPersonOf(pid, dir) { return loanPeople(dir).find(x => x.pid === pid) || null; }
function loanName(l) { return 'Préstamo del ' + fdShort(l.startDate) + (l.note ? ' · ' + l.note : ''); }
function loanCount(n) { return n + (n === 1 ? ' préstamo' : ' préstamos'); }

/* Un abono va a un préstamo (loanId) o a toda la deuda de la persona (sin loanId): en ese caso se descuenta del préstamo
   más antiguo y lo que sobra pasa al siguiente. Siempre es un solo movimiento por el valor completo (con su soporte);
   si tocó varios préstamos, guarda el reparto en loanParts y cada préstamo anota su parte en payments. */
function loanPayPlan(pid, dir, loanId, amount) {
  if (loanId) {
    const l = loanById(loanId); if (!l) return { error: 'No encontramos ese préstamo.' };
    const a = C.allocatePayment(l, amount); if (a.error) return a;
    return { parts: [{ loan: l, amount, interest: a.interest, capital: a.capital, balanceAfter: C.loanSummary(l, today()).balance - amount }] };
  }
  const open = openLoansOf(pid, dir).map(x => x.l);
  if (!open.length) return { error: 'Esta persona no tiene deudas pendientes.' };
  const r = C.distributePayment(open, amount); if (r.error) return r;
  return { parts: r.parts.map(p => Object.assign(p, { loan: loanById(p.loanId) })), whole: open.length > 1 };
}
function applyLoanPlan(tx, plan) {
  const ps = plan.parts, first = ps[0].loan;
  Object.assign(tx, { loanId: first.id, personId: first.personId, interest: C.sum(ps.map(p => p.interest)), capital: C.sum(ps.map(p => p.capital)),
    loanParts: ps.length > 1 ? ps.map(p => ({ loanId: p.loan.id, amount: p.amount, interest: p.interest, capital: p.capital })) : null });
  for (const p of ps) { p.loan.payments = p.loan.payments || []; p.loan.payments.push({ id: uid(), date: tx.date, amount: p.amount, interest: p.interest, capital: p.capital, accountId: tx.accountId, txId: tx.id, note: tx.note }); }
}
// Quita un abono (y su parte en cada préstamo): para "Deshacer" justo después de guardarlo
function undoLoanTx(txId) {
  S.transactions = S.transactions.filter(x => x.id !== txId);
  for (const l of S.loans) if ((l.payments || []).some(p => p.txId === txId)) l.payments = l.payments.filter(p => p.txId !== txId);
}
// Después de repartir de nuevo los abonos: el interés y el capital del movimiento son la suma de sus partes
function syncLoanTx(t) {
  if (!t) return;
  const ps = S.loans.flatMap(l => (l.payments || []).filter(p => p.txId === t.id).map(p => ({ loanId: l.id, amount: p.amount, interest: p.interest || 0, capital: p.capital || 0 })));
  if (!ps.length) return;
  t.interest = C.sum(ps.map(p => p.interest)); t.capital = C.sum(ps.map(p => p.capital));
  if (t.loanParts || ps.length > 1) { t.loanParts = ps.length > 1 ? ps : null; t.loanId = ps[0].loanId; }
}
function loanPlanText(plan) {
  if (plan.error) return `<span class="neg">${esc(plan.error)}</span>`;
  const ps = plan.parts, hasInt = ps.some(p => p.loan.interestMode !== 'none');
  if (ps.length === 1) { const p = ps[0];
    return `${plan.whole ? `Se descuenta del más antiguo: <b>${esc(loanName(p.loan))}</b>.<br>` : ''}${hasInt ? `<b>${esc(C.formatMoney(p.interest))}</b> a interés y ` : ''}<b>${esc(C.formatMoney(p.capital))}</b> a capital. Saldo después: <b>${esc(C.formatMoney(Math.max(0, p.balanceAfter)))}</b>${p.balanceAfter <= 0 ? ' · ¡Queda pagado!' : ''}`; }
  const after = C.sum(openLoansOf(ps[0].loan.personId, ps[0].loan.direction).map(x => x.s.balance)) - C.sum(ps.map(p => p.amount));
  return `Se reparte del préstamo más antiguo al más nuevo:<span class="loan-split">${ps.map(p => `<span><span>${esc(loanName(p.loan))}</span><b>${esc(C.formatMoney(p.amount))}</b><i>${p.balanceAfter <= 0 ? 'queda pagado' : 'queda ' + esc(C.formatMoney(p.balanceAfter))}</i></span>`).join('')}</span>${hasInt ? `Interés <b>${esc(C.formatMoney(C.sum(ps.map(p => p.interest))))}</b> · ` : ''}Deuda después: <b>${esc(C.formatMoney(Math.max(0, after)))}</b>${after <= 0 ? ' · ¡Queda a paz y salvo!' : ''}`;
}

/* ---------- Formulario de ingreso: abono de quien te debe ---------- */
function curLoanPid() { return D?.loanPid || loanById(D?.loanId)?.personId || ''; }
function loanSuggest(pid, loanId) {
  if (loanId) { const s = C.loanSummary(loanById(loanId), today()); return Math.min(s.next?.amount || s.balance, s.balance); }
  return loanPersonOf(pid, 'given')?.suggest || 0;
}
// Elegir a quién (y a qué) se abona. El valor sugerido cambia solo si no lo has escrito tú.
function setLoanTarget(pid, loanId) {
  const prevP = curLoanPid(), open = openLoansOf(pid, 'given');
  if (!open.length) return;
  if (loanId === undefined) loanId = open.length === 1 ? open[0].l.id : '';
  const cur = C.evalAmount(D.amountText), sug = loanSuggest(pid, loanId);
  D.loanMode = true; D.loanPid = pid; D.loanId = loanId; D.categoryId = ''; D.subcategoryId = ''; D.loanOptOut = '';
  D.merchant = personName(pid);
  D.people = D.people.filter(p => p !== prevP || p === pid); if (!D.people.includes(pid)) D.people = D.people.concat(pid);
  if (!cur || cur === D._loanSug) { D.amountText = String(sug); D._loanSug = sug; }
}
// En un ingreso, marcar a una persona que te debe lo convierte en abono a su deuda. No se adivina nada más.
function syncLoanFromPeople() {
  if (!D || D.type !== 'income' || D.id) return;
  const pid = curLoanPid();
  if (D.loanMode && pid && D.people.includes(pid)) return;
  const hit = D.people.filter(p => p !== D.loanOptOut).find(p => openLoansOf(p, 'given').length);
  if (hit) setLoanTarget(hit);
  else if (D.loanMode && pid && !D.people.includes(pid)) { D.loanMode = false; D.loanId = ''; D.loanPid = ''; }
}
function loanPreviewText() {
  const pid = curLoanPid(); if (!pid) return '';
  const v = C.evalAmount(D.amountText);
  if (!v) return `Escribe el valor que te devolvió. Sugerido: <b>${esc(C.formatMoney(loanSuggest(pid, D.loanId)))}</b>.`;
  return loanPlanText(loanPayPlan(pid, 'given', D.loanId, v));
}
// Bloque del formulario de ingreso: botón "Pago de préstamo" y, al elegirlo, quién te devuelve y a qué lo abona
function loanIncomeButton() {
  if (!D || D.type !== 'income' || D.id || !activeGivenLoans().length) return '';
  return `<button type="button" class="cat-btn" style="--cc:${CAT_FAMILIES.amber.base}" data-act="dloan" aria-pressed="${!!D.loanMode}"><span class="e" aria-hidden="true">${ic('hand')}</span>Pago de préstamo</button>`;
}
function loanIncomeBlock() {
  if (!D || D.type !== 'income' || D.id || !D.loanMode) return '';
  const people = loanPeople('given').filter(p => p.open.length), pid = curLoanPid(), sel = people.find(p => p.pid === pid);
  const av = id => `<span class="loan-av" style="--cc:${CAT_FAMILIES.amber.base}">${esc(personName(id).charAt(0).toUpperCase())}</span>`;
  return `<div class="loan-pick">
    <div class="lbl small loan-q">¿Quién te está devolviendo?</div>
    <div class="loan-opts">${people.map(p => `<button type="button" class="loan-opt" data-act="dloanPerson" data-v="${p.pid}" aria-pressed="${pid === p.pid}">${av(p.pid)}
      <span class="grow"><span class="t">${esc(personName(p.pid))}</span><span class="s">Te debe ${esc(C.formatMoney(p.balance))}${p.open.length > 1 ? ' · ' + loanCount(p.open.length) : ''}${p.next ? ' · cuota ' + esc(fdShort(p.next.due)) : ''}${p.daysLate ? ' · ' + p.daysLate + ' días de atraso' : ''}</span></span>
      ${ic('check', 'sm')}</button>`).join('')}</div>
    ${sel && sel.open.length > 1 ? `<div class="lbl small loan-q">¿A qué lo abonas?</div>
    <div class="loan-opts">
      <button type="button" class="loan-opt" data-act="dloanPick" data-v="" aria-pressed="${!D.loanId}"><span class="loan-av all" style="--cc:${CAT_FAMILIES.amber.base}">${ic('coin', 'sm')}</span><span class="grow"><span class="t">A toda la deuda · ${esc(C.formatMoney(sel.balance))}</span><span class="s">Se descuenta primero del préstamo más antiguo</span></span>${ic('check', 'sm')}</button>
      ${sel.open.map(({ l, s }) => `<button type="button" class="loan-opt" data-act="dloanPick" data-v="${l.id}" aria-pressed="${D.loanId === l.id}"><span class="loan-av" style="--cc:${CAT_FAMILIES.amber.base}">${ic('hand', 'sm')}</span><span class="grow"><span class="t">${esc(loanName(l))}</span><span class="s">Saldo ${esc(C.formatMoney(s.balance))} de ${esc(C.formatMoney(s.total))}${s.next ? ' · cuota ' + esc(C.formatMoney(s.next.amount)) + ' · ' + esc(fdShort(s.next.due)) : ''}</span></span>${ic('check', 'sm')}</button>`).join('')}
    </div>` : ''}
    ${sel ? `<div class="loan-who">${ic('hand', 'sm')}<span class="grow">${D.loanId && sel.open.length > 1 ? `Se abona al ${esc(loanName(loanById(D.loanId)).replace(/^Préstamo/, 'préstamo'))}` : `Se descuenta de lo que te debe <b>${esc(personName(pid))}</b>`}</span><button type="button" class="link-btn" data-act="dloanOff" style="min-height:0;padding:2px 0;font-size:13px">No es un abono</button></div><p class="loan-prev" id="loanPrev">${loanPreviewText()}</p>` : ''}
    <p class="hint">Se guarda como abono: la devolución del capital no cuenta como ingreso; solo el interés. Puedes adjuntar el soporte abajo.</p></div>`;
}
const _lnUpdateTxLive = updateTxLive;
updateTxLive = function () {
  _lnUpdateTxLive.apply(this, arguments);
  const pv = document.getElementById('loanPrev'); if (pv) pv.innerHTML = loanPreviewText();
};

/* ---------- Ficha de una persona: todo lo que te debe (o le debes) y cada préstamo ---------- */
function loanPerson(pid, dir) {
  const p = loanPersonOf(pid, dir || 'given'); if (!p) return;
  if (p.items.length === 1) return loanDetail(p.items[0].l.id);
  const given = p.dir === 'given', pays = loanPayments().filter(t => t.personId === pid && t.type === (given ? 'repay_in' : 'repay_out'));
  const lent = C.sum(p.open.map(x => x.l.principal)), interest = C.sum(p.open.map(x => x.s.interest));
  const rows = [...p.open, ...p.items.filter(x => !p.open.includes(x))];
  const body = `
    <div class="card"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><div><div class="muted small">${given ? 'Te debe en total' : 'Le debes en total'}</div><div style="font-size:30px;font-weight:750">${money(p.balance)}</div></div><span class="pill ${LOAN_PILL[p.status]}">${LOAN_LABEL[p.status]}</span></div>
      <div style="margin:12px 0">${progress(p.total ? p.paid / p.total * 100 : 0, p.status === 'overdue' ? 'over' : '')}</div>
      <dl class="kv"><dt>Préstamos con saldo</dt><dd>${p.open.length} de ${p.items.length}</dd><dt>Prestado</dt><dd>${money(lent)}</dd>${interest ? `<dt>Interés</dt><dd>${money(interest)}</dd>` : ''}<dt>Pagado</dt><dd>${money(p.paid)}</dd>
      ${p.next ? `<dt>Próxima cuota</dt><dd>${esc(fdFull(p.next.due))}</dd>` : ''}${p.daysLate ? `<dt>Días de atraso</dt><dd class="neg">${p.daysLate}</dd>` : ''}</dl></div>
    ${sectionH('Préstamos')}<div class="list">${rows.map(({ l, s }) => `<button class="row-item" data-act="loanOpen" data-id="${l.id}" style="flex-wrap:wrap">
      <span class="ico">${ic('hand')}</span><span class="grow"><span class="t">${esc(l.note || 'Préstamo')}</span><span class="s">${esc(fdShort(l.startDate))} · ${esc(C.formatMoney(l.principal))}${s.next && s.balance && !l.statusOverride ? ' · cuota ' + esc(fdShort(s.next.due)) : ''}</span></span>
      <span class="r">${money(s.balance)}<br><span class="pill ${LOAN_PILL[s.status]}">${LOAN_LABEL[s.status]}</span></span>
      <span style="flex-basis:100%;padding-left:52px">${progress(s.total ? s.paid / s.total * 100 : 0, s.status === 'overdue' ? 'over' : '')}</span></button>`).join('')}</div>
    ${sectionH('Abonos')}${pays.length ? `<div class="list">${pays.slice(0, 8).map(loanPayRow).join('')}</div>` : '<div class="card"><p class="muted small" style="margin:0">Sin abonos todavía.</p></div>'}
    <p class="hint">"Abonar a la deuda" descuenta primero del préstamo más antiguo. Para abonar a uno en particular, ábrelo y usa su botón.</p>`;
  const footer = p.balance > 0 ? (given ? `<button class="btn primary" data-act="loanPayIncome" data-pid="${pid}">${ic('plus', 'sm')} Abonar a la deuda</button>` : `<button class="btn primary" data-act="paymentForm" data-pid="${pid}">${ic('plus', 'sm')} Abonar a la deuda</button>`) : '';
  const sh = sheets.find(x => x.id === 'loanP');
  if (sh) { sh.setBody(body); sh.setTitle((given ? 'Te debe ' : 'Le debes a ') + personName(pid)); }
  else openSheet({ id: 'loanP', title: (given ? 'Te debe ' : 'Le debes a ') + personName(pid), body, footer });
}
// Fila de una persona en el Inicio y en Préstamos
function loanPersonRow(p) {
  const given = p.dir === 'given';
  return `<button class="lh-loan" data-act="loanPerson" data-id="${p.pid}" data-v="${p.dir}">
    <span class="loan-av" style="--cc:${given ? CAT_FAMILIES.amber.base : CAT_FAMILIES.indigo.base}">${esc(personName(p.pid).charAt(0).toUpperCase())}</span>
    <span class="grow"><span class="lh-t"><span>${given ? 'Te debe' : 'Le debes a'} <b>${esc(personName(p.pid))}</b></span><span class="amt">${p.open.length ? esc(C.formatMoney(p.balance)) : `<span class="pill ${LOAN_PILL[p.status]}">${LOAN_LABEL[p.status]}</span>`}</span></span>
      ${p.open.length ? `<span class="lh-bar"><i style="--w:${Math.max(p.paid ? 2 : 0, p.total ? p.paid / p.total * 100 : 0).toFixed(1)}%"></i></span>` : ''}
      <span class="lh-s">${p.open.length ? `${esc(C.formatMoney(p.paid))} pagado de ${esc(C.formatMoney(p.total))}${p.open.length > 1 ? ' · ' + loanCount(p.open.length) : ''}${p.next ? ' · próxima ' + esc(fdShort(p.next.due)) : ''}${p.daysLate ? ` · <span class="neg">${p.daysLate} días de atraso</span>` : ''}` : loanCount(p.items.length)}</span></span></button>`;
}

/* ---------- Inicio: préstamos e historial de pagos ---------- */
function homeLoansSection() {
  if (!S.loans.length) return lendExpenses().length ? sectionH('Préstamos') + lendExpensesCard() : '';
  const t = today(), all = S.loans.map(l => ({ l, s: C.loanSummary(l, t) }));
  const owed = C.sum(all.filter(x => x.l.direction === 'given' && !x.l.statusOverride).map(x => x.s.balance));
  const owe = C.sum(all.filter(x => x.l.direction === 'received' && !x.l.statusOverride).map(x => x.s.balance));
  const people = [...loanPeople('given'), ...loanPeople('received')].filter(p => p.open.length).sort((a, b) => (a.next?.due || '9').localeCompare(b.next?.due || '9'));
  const pays = loanPayments().slice(0, 4);
  return `${sectionH('Préstamos', 'loansHistory', 'Historial')}
    <div class="card loans-home">
      <div class="grid2"><div><div class="muted tiny">Te deben</div><div class="lh-v">${money(owed)}</div></div><div><div class="muted tiny">Debes</div><div class="lh-v">${money(owe)}</div></div></div>
      ${people.slice(0, 3).map(loanPersonRow).join('')}
      ${pays.length ? `<div class="lh-sub">Últimos pagos</div>${pays.map(loanPayRow).join('')}` : ''}
      ${lendExpenses().length ? `<button class="lh-fix" data-act="go" data-v="prestamos">${ic('alert', 'sm')}<span>${lendExpenses().length} gasto(s) en la categoría Préstamo sin registrar como préstamo</span>${ic('right', 'sm')}</button>` : ''}
      <div class="btn-row" style="margin-top:10px">${activeGivenLoans().length ? `<button class="btn" data-act="loanPayIncome">${ic('plus', 'sm')} Registrar pago</button>` : ''}<button class="btn" data-act="go" data-v="prestamos">Ver préstamos</button></div>
    </div>`;
}
function loanPayments() {
  return S.transactions.filter(t => !t.deletedAt && (t.type === 'repay_in' || t.type === 'repay_out')).sort((a, b) => (b.date + (b.createdAt || '')).localeCompare(a.date + (a.createdAt || '')));
}
function loanPayRow(t) {
  const inn = t.type === 'repay_in', n = t.loanParts?.length || 0;
  return `<button class="row-item lh-pay" data-act="txDetail" data-id="${t.id}"><span class="ico" style="--cc:${inn ? CAT_FAMILIES.green.base : CAT_FAMILIES.red.base}">${ic(inn ? 'down' : 'up', 'sm')}</span>
    <span class="grow"><span class="t">${inn ? esc(personName(t.personId)) + ' te pagó' : 'Pagaste a ' + esc(personName(t.personId))}</span><span class="s">${esc(fdShort(t.date))}${n > 1 ? ' · repartido en ' + n + ' préstamos' : ''} · capital ${esc(C.formatMoney(t.capital ?? t.amount))}${t.interest ? ' · interés ' + esc(C.formatMoney(t.interest)) : ''}</span></span>
    ${t.receipt ? `<span class="lh-clip" title="Con soporte">${ic('clip', 'sm')}</span>` : ''}<span class="r ${inn ? 'pos' : ''}">${money(t.amount)}</span></button>`;
}
function loansHistory(pid) {
  const pays = loanPayments().filter(t => !pid || t.personId === pid);
  const people = [...new Set(loanPayments().map(t => t.personId))];
  const totIn = C.sum(pays.filter(t => t.type === 'repay_in').map(t => t.amount)), totOut = C.sum(pays.filter(t => t.type === 'repay_out').map(t => t.amount));
  const body = `${people.length > 1 ? `<div class="chips" style="margin-bottom:10px"><button class="chip" data-act="loansHistory" data-v="" aria-pressed="${!pid}">Todos</button>${people.map(p => `<button class="chip" data-act="loansHistory" data-v="${p}" aria-pressed="${pid === p}">${esc(personName(p))}</button>`).join('')}</div>` : ''}
    <div class="grid2" style="margin-bottom:12px"><div class="stat"><div class="k">Te han pagado</div><div class="v pos">${money(totIn)}</div></div><div class="stat"><div class="k">Has pagado</div><div class="v">${money(totOut)}</div></div></div>
    ${pays.length ? `<div class="list">${pays.map(loanPayRow).join('')}</div><p class="hint">Toca un pago para ver su detalle y el soporte adjunto.</p>` : `<div class="card">${emptyState('hand', 'Sin pagos todavía', 'Cuando registres abonos aparecerán aquí con su soporte.')}</div>`}`;
  const s = sheets.find(x => x.id === 'lhist');
  if (s) s.setBody(body); else openSheet({ id: 'lhist', title: 'Historial de pagos de préstamos', body });
}

/* ---------- Movimientos: filtros compactos ---------- */
const MOV_PERIODS = [['month', 'Mes'], ['week', 'Semana'], ['year', 'Año'], ['custom', 'Fechas'], ['all', 'Todo']];
function movActiveFilters() {
  const out = [];
  if (ui.movPeriod !== 'month') out.push(['movPeriod', ui.movPeriod === 'custom' ? [ui.movFrom ? fdShort(ui.movFrom) : 'inicio', ui.movTo ? fdShort(ui.movTo) : 'hoy'].join(' – ') : MOV_PERIODS.find(p => p[0] === ui.movPeriod)[1], 'cal']);
  if (ui.movAccount) out.push(['movAccount', accById(ui.movAccount)?.name || 'Cuenta', 'card']);
  if (ui.movCategory) out.push(['movCategory', ui.movCategory.startsWith('sub:') ? (S.categories.flatMap(c => c.subs).find(s => s.id === ui.movCategory.slice(4))?.name || 'Subcategoría') : (catById(ui.movCategory)?.name || 'Categoría'), 'tag']);
  if (ui.movPerson) out.push(['movPerson', personName(ui.movPerson), 'user']);
  return out;
}
function movFilterBody() {
  return `<div class="field"><span class="lbl">Periodo</span>${seg('Periodo', MOV_PERIODS, ui.movPeriod, 'movPeriodSet')}</div>
    ${ui.movPeriod === 'custom' ? `<div class="grid2"><div class="field"><label for="mfF">Desde</label><input id="mfF" type="date" class="input" data-bind="ui.movFrom" value="${esc(ui.movFrom || '')}"></div><div class="field"><label for="mfT">Hasta</label><input id="mfT" type="date" class="input" data-bind="ui.movTo" value="${esc(ui.movTo || '')}"></div></div>` : ''}
    <div class="field"><label for="mfC">Categoría</label><select id="mfC" class="input" data-bind="ui.movCategory">${optionList(S.categories.filter(c => !c.archived).flatMap(c => [[c.id, c.name], ...c.subs.map(s => ['sub:' + s.id, '  › ' + s.name])]), ui.movCategory, 'Todas')}</select></div>
    <div class="grid2"><div class="field"><label for="mfA">Cuenta</label><select id="mfA" class="input" data-bind="ui.movAccount">${optionList(S.accounts.map(a => [a.id, a.name]), ui.movAccount, 'Todas')}</select></div>
      <div class="field"><label for="mfP">Persona</label><select id="mfP" class="input" data-bind="ui.movPerson">${optionList(S.people.filter(p => !p.archived).map(p => [p.id, p.name]), ui.movPerson, 'Todas')}</select></div></div>
    <p class="hint" id="mfCount"></p>`;
}
function movFilterCount() { const el = document.getElementById('mfCount'); if (el) { const n = S.transactions.filter(movFilterFn()).length; el.textContent = `${n} movimiento${n === 1 ? '' : 's'} con estos filtros.`; } }
document.addEventListener('change', e => {
  if (!e.target.closest?.('.sheet') || !sheets.find(x => x.id === 'movf')) return;
  if (e.target.dataset.bind === 'ui.movPeriod') sheets.find(x => x.id === 'movf').setBody(movFilterBody());
  setTimeout(movFilterCount, 0);
});

Object.assign(ACT, {
  dloan: () => {
    D.loanMode = !D.loanMode;
    if (D.loanMode) { D.categoryId = ''; D.subcategoryId = ''; const ps = loanPeople('given').filter(p => p.open.length); if (ps.length === 1) setLoanTarget(ps[0].pid); }
    else { D.loanId = ''; D.loanPid = ''; }
    rerenderTx();
  },
  dloanPerson: el => { if (!D) return; setLoanTarget(el.dataset.v); rerenderTx(); },
  // Un préstamo en particular (data-v = id) o toda la deuda de la persona elegida (data-v vacío)
  dloanPick: (el, ev, silent) => {
    if (!D) return;
    const l = loanById(el.dataset.v);
    if (l) setLoanTarget(l.personId, l.id); else if (curLoanPid()) setLoanTarget(curLoanPid(), ''); else return;
    if (silent !== true) rerenderTx();
  },
  dloanOff: () => { D.loanOptOut = curLoanPid(); D.loanMode = false; D.loanId = ''; D.loanPid = ''; rerenderTx(); toast('Se guardará como ingreso normal'); },
  ptoggle: el => { const v = el.dataset.v, i = D.people.indexOf(v);
    if (isLendDraft()) { D.people = i >= 0 ? [] : [v]; rerenderTx(); return; }
    if (D.type === 'income' && D.loanMode && i < 0 && openLoansOf(v, 'given').length) { setLoanTarget(v); rerenderTx(); return; }
    if (i >= 0) D.people.splice(i, 1); else D.people.push(v); if (D.loanOptOut === v && i >= 0) D.loanOptOut = ''; syncLoanFromPeople(); rerenderTx(); },
  pgroup: el => { const ids = S.people.filter(p => !p.archived && p.group === el.dataset.v).map(p => p.id); const all = ids.every(id => D.people.includes(id)); D.people = all ? D.people.filter(id => !ids.includes(id)) : [...new Set([...D.people, ...ids])]; syncLoanFromPeople(); rerenderTx(); },
  loansHistory: el => loansHistory(el.dataset.v || ''),
  // Registrar un abono recibido con el formulario de ingreso (para adjuntar el soporte): a un préstamo (data-id) o a toda la deuda (data-pid)
  loanPayIncome: el => {
    const id = el?.dataset?.id || '', pid = el?.dataset?.pid || loanById(id)?.personId || '';
    closeAllSheets(); openTxForm({ type: 'income', loanMode: true, loanId: '', loanPid: '' });
    const ps = loanPeople('given').filter(p => p.open.length), who = pid || (ps.length === 1 ? ps[0].pid : '');
    if (who && openLoansOf(who, 'given').length) setLoanTarget(who, id || (openLoansOf(who, 'given').length === 1 ? undefined : ''));
    rerenderTx();
  },
  loanPerson: el => { closeAllSheets(); loanPerson(el.dataset.id, el.dataset.v || 'given'); },
  loanOpen: el => loanDetail(el.dataset.id),
  loanView: el => { S.settings.loanView = el.dataset.v === 'loan' ? 'loan' : 'person'; save(); render(); },
  movFilters: () => { openSheet({ id: 'movf', title: 'Filtrar movimientos', body: movFilterBody(), footer: `<button class="btn" data-act="movClearAll">Limpiar</button><button class="btn primary" data-act="closeSheet">Ver resultados</button>` }); movFilterCount(); },
  movPeriodSet: el => { ui.movPeriod = el.dataset.v; ui.movLimit = 60; if (el.dataset.v === 'custom' && !ui.movFrom) { ui.movFrom = C.addDays(today(), -30); ui.movTo = today(); } render(); const s = sheets.find(x => x.id === 'movf'); if (s) { s.setBody(movFilterBody()); movFilterCount(); } },
  movClear: el => { const k = el.dataset.k; ui[k] = k === 'movPeriod' ? 'month' : ''; ui.movLimit = 60; render(); },
  movClearAll: () => { Object.assign(ui, { movPeriod: 'month', movAccount: '', movCategory: '', movPerson: '', movFrom: '', movTo: '', movLimit: 60 }); render(); const s = sheets.find(x => x.id === 'movf'); if (s) { s.setBody(movFilterBody()); movFilterCount(); } }
});

/* ---------- Gastos que en realidad eran préstamos ---------- */
function lendExpenses() {
  return S.transactions.filter(t => !t.deletedAt && t.type === 'expense' && !t.loanId && catById(t.categoryId)?.defaultNature === 'loan').sort((a, b) => b.date.localeCompare(a.date));
}
function lendExpensesCard() {
  const list = lendExpenses(); if (!list.length) return '';
  return `<div class="card lend-fix"><div class="lend-fix-h">${ic('alert', 'sm')}<b>${list.length} gasto${list.length > 1 ? 's' : ''} en la categoría Préstamo</b></div>
    <p class="muted small" style="margin:4px 0 8px">Se guardaron como gasto y no aparecen en tus préstamos. Conviértelos para llevar el control de quién te debe.</p>
    ${list.slice(0, 6).map(t => `<div class="lend-fix-row"><span class="grow"><span class="t">${esc(t.people?.length ? personName(t.people[0]) : (t.merchant || subName(t) || 'Sin persona'))}</span><span class="s">${esc(fdShort(t.date))} · ${esc(C.formatMoney(t.amount))}</span></span><button class="btn sm primary" data-act="lendConvert" data-id="${t.id}">Convertir</button></div>`).join('')}</div>`;
}
Object.assign(ACT, {
  lendConvert: el => {
    const t = txById(el.dataset.id); if (!t) return;
    closeAllSheets(); loanForm('given');
    Object.assign(LF, { personId: t.people?.[0] || '', principalText: String(t.amount), accountId: t.accountId || LF.accountId, date: t.date, firstDue: C.addMonthsISO(t.date, 1), note: t.note || t.merchant || '', fromTxId: t.id });
    const s = sheets.find(x => x.id === 'loan'); if (s) { s.setTitle('Convertir en préstamo'); s.setBody(loanBody()); }
  }
});
