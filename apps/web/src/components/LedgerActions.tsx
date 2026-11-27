import { useEffect, useState, type ReactNode } from "react";
import { COST_CATEGORY_LABEL, fmtDate, naira, type Actual, type CostCategory, type Expense, type InventoryItem, type StockMovement } from "@wyre/api";
import { useApi } from "../lib/useApi";
import { useAuth } from "../lib/auth";
import { useSafe } from "../lib/toast";
import { VoidControl } from "./VoidControl";
import { Badge, Note, ReviewBadge } from "./ui";

/**
 * Correcting the money after the fact (Akanimo, 2026-11-26). An actual is never edited on its own: it is what a
 * checked record posted, so every control here acts on that record — edit the expense, keep the stock off the
 * budget, or remove the record — and the actual follows.
 */

/** Small modal shell shared by the dialogs below. */
function Dialog({ title, sub, onClose, children, foot }: { title: string; sub?: string; onClose: () => void; children: ReactNode; foot: ReactNode }) {
  useEffect(() => { document.body.classList.add("modal-open"); return () => { document.body.classList.remove("modal-open"); }; }, []);
  return (
    <div className="modal modal--confirm" role="dialog" aria-modal="true" aria-label={title}
      onMouseDown={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Escape") onClose(); }}>
      <div className="modal__panel modal__panel--sm">
        <header className="modal__head"><div style={{ minWidth: 0 }}><div className="modal__title">{title}</div>{sub && <div className="sm muted ellipsis">{sub}</div>}</div></header>
        <div className="modal__scroll stack" style={{ gap: 10 }}>{children}</div>
        <footer className="modal__foot">{foot}</footer>
      </div>
    </div>
  );
}

const EditIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>;

export function canEditExpense(api: ReturnType<typeof useApi>, userId: string, e: Expense) {
  if (e.voidedAt || !api.can(userId, "expense.create", e.projectId)) return false;
  return e.createdBy === userId || e.submittedBy === userId || api.can(userId, "cost.check", e.projectId) || api.can(userId, "record.void", e.projectId);
}

/** Edit an expense. Whatever its state, the corrected version goes back to Finance for a check. */
export function ExpenseEdit({ e }: { e: Expense }) {
  const api = useApi(); const { user } = useAuth(); const safe = useSafe();
  const [open, setOpen] = useState(false);
  if (!canEditExpense(api, user.id, e)) return null;
  return <>
    <button type="button" className="edit-ic" title="Edit this expense" aria-label="Edit this expense" onClick={(ev) => { ev.stopPropagation(); setOpen(true); }}><EditIcon /></button>
    {open && <ExpenseDialog e={e} onClose={() => setOpen(false)} save={(input) => safe(() => api.editExpense(user.id, e.id, input), "Saved — back to Finance for a check")} />}
  </>;
}

function ExpenseDialog({ e, onClose, save }: { e: Expense; onClose: () => void; save: (input: Parameters<ReturnType<typeof useApi>["editExpense"]>[2]) => boolean }) {
  const api = useApi();
  const lines = api.costItems.filter((c) => c.projectId === e.projectId && c.reviewStatus === "checked" && !c.voidedAt);
  const [amt, setAmt] = useState(String(e.amount)); const [date, setDate] = useState(e.date); const [ci, setCi] = useState(e.costItemId ?? "");
  const [cat, setCat] = useState<CostCategory>(e.category); const [payee, setPayee] = useState(e.payee ?? ""); const [desc, setDesc] = useState(e.description);
  const submit = () => { if (save({ amount: Number(amt), date, costItemId: ci || "", category: ci ? undefined : cat, payee, description: desc })) onClose(); };
  return <Dialog title="Edit expense" sub={`${e.description} · ${naira(e.amount)}`} onClose={onClose}
    foot={<><button className="ns-btn ns-btn--ghost ns-btn--sm" onClick={onClose}>Cancel</button>
      <button className="ns-btn ns-btn--primary ns-btn--sm right" disabled={!(Number(amt) > 0) || !desc.trim()} onClick={submit}>Save → Finance check</button></>}>
    {e.reviewStatus === "checked" && <Note tone="warn">This expense is checked. Saving takes it out of the actuals until Finance checks it again.</Note>}
    <label className="ns-field"><span className="ns-field__label">Amount ₦</span><input className="ns-input" type="number" min={1} step="0.01" value={amt} autoFocus onChange={(ev) => setAmt(ev.target.value)} /></label>
    <label className="ns-field"><span className="ns-field__label">Date</span><input className="ns-input" type="date" value={date} max={new Date().toISOString().slice(0, 10)} onChange={(ev) => setDate(ev.target.value)} /></label>
    <label className="ns-field"><span className="ns-field__label">Budget line</span><select className="ns-input" value={ci} onChange={(ev) => setCi(ev.target.value)}>
      <option value="">— by category —</option>{lines.map((c) => <option key={c.id} value={c.id}>{c.label} · {COST_CATEGORY_LABEL[c.category]}</option>)}</select></label>
    {!ci && <label className="ns-field"><span className="ns-field__label">Category</span><select className="ns-input" value={cat} onChange={(ev) => setCat(ev.target.value as CostCategory)}>
      {(Object.keys(COST_CATEGORY_LABEL) as CostCategory[]).map((c) => <option key={c} value={c}>{COST_CATEGORY_LABEL[c]}</option>)}</select></label>}
    <label className="ns-field"><span className="ns-field__label">Paid to <span className="muted">· optional</span></span><input className="ns-input" value={payee} onChange={(ev) => setPayee(ev.target.value)} /></label>
    <label className="ns-field"><span className="ns-field__label">What for</span><input className="ns-input" value={desc} onChange={(ev) => setDesc(ev.target.value)} /></label>
  </Dialog>;
}

const canBudget = (api: ReturnType<typeof useApi>, userId: string, projectId?: string) => api.can(userId, "cost.check", projectId) || api.can(userId, "record.void", projectId);

/** Keep stock that went to a project off its budget: it stays installed, the actual goes. */
export function OffBudgetControl({ m }: { m: StockMovement }) {
  const api = useApi(); const { user } = useAuth(); const safe = useSafe();
  const [open, setOpen] = useState(false); const [why, setWhy] = useState("");
  if (m.voidedAt || m.offBudget || !m.projectId || !canBudget(api, user.id, m.projectId)) return null;
  const what = `${api.itemName(m.itemId)} × ${m.qty} · ${naira(m.totalCost)}`;
  return <>
    <button type="button" className="ns-btn ns-btn--ghost ns-btn--xs" title="The stock stays installed on the project; its cost stops counting against the budget" onClick={(ev) => { ev.stopPropagation(); setOpen(true); }}>Off budget</button>
    {open && <Dialog title="Keep this off the budget?" sub={what} onClose={() => setOpen(false)}
      foot={<><button className="ns-btn ns-btn--ghost ns-btn--sm" onClick={() => setOpen(false)}>Cancel</button>
        <button className="ns-btn ns-btn--primary ns-btn--sm right" disabled={!why.trim()} onClick={() => { if (safe(() => api.setOffBudget(user.id, m.id, true, why), "Kept off the budget — the stock still counts as installed")) setOpen(false); }}>Keep off the budget</button></>}>
      <div className="sm">The {m.movementType === "return" ? "items stay returned" : "stock stays on the project and counts as installed"}. Only its {m.movementType === "return" ? "credit" : "cost"} stops counting against this project's budget. You can put it back later.</div>
      <label className="ns-field"><span className="ns-field__label">Why is it not a cost to this project? <span className="muted">· required</span></span>
        <textarea className="ns-input" rows={3} autoFocus value={why} onChange={(ev) => setWhy(ev.target.value)} placeholder="e.g. client supplied the panels · paid for under another contract · past usage recorded from the store sheet" /></label>
    </Dialog>}
  </>;
}

/** Edit / off-budget / remove for one row of the Actuals ledger, by the record that posted it. */
export function ActualActions({ a, projectId }: { a: Actual; projectId: string }) {
  const api = useApi();
  const ref = a.sourceRef;
  if (ref.model === "Expense") { const e = api.expenses.find((x) => x.id === ref.id); return e ? <span className="row" style={{ gap: 2 }}><ExpenseEdit e={e} /><VoidControl kind="expense" id={e.id} projectId={projectId} size="xs" what={`expense ${e.description} · ${naira(e.amount)}`} /></span> : null; }
  if (ref.model === "StockMovement") {
    const m = api.movements.find((x) => x.id === ref.id); if (!m) return null;
    const from = m.sourceRef?.model === "GoodsReceipt" ? "goods_receipt" : m.sourceRef?.model === "SiteVisit" ? "site_visit" : null;
    return <span className="row" style={{ gap: 2 }}><OffBudgetControl m={m} />
      {from ? <VoidControl kind={from} id={m.sourceRef!.id} projectId={projectId} size="xs" what={m.sourceRef!.label} />
        : <VoidControl kind="stock_movement" id={m.id} projectId={projectId} size="xs" what={`${ref.label} — the stock goes back to the warehouse`} />}</span>;
  }
  if (ref.model === "GoodsReceipt") return <VoidControl kind="goods_receipt" id={ref.id} projectId={projectId} size="xs" what={ref.label} />;
  if (ref.model === "SiteVisit") return <VoidControl kind="site_visit" id={ref.id} projectId={projectId} size="xs" what={ref.label} />;
  if (ref.model === "Issue") return <VoidControl kind="issue" id={ref.id} projectId={projectId} size="xs" what={ref.label} />;
  return null;
}

/** Stock on this project that is not counted in its budget, with the way back. */
export function OffBudgetList({ projectId }: { projectId: string }) {
  const api = useApi(); const { user } = useAuth(); const safe = useSafe();
  const rows = api.listMovements({ projectId }).filter((m) => m.offBudget && !m.voidedAt && m.reviewStatus !== "rejected");
  if (!rows.length) return null;
  const can = canBudget(api, user.id, projectId);
  const total = rows.reduce((s, m) => s + (m.movementType === "return" ? -m.totalCost : m.totalCost), 0);
  return <div className="card__foot" style={{ display: "block" }}>
    <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}><span className="ns-overline">Kept off the budget</span><span className="sm muted">{rows.length} stock movement{rows.length === 1 ? "" : "s"} · {naira(total, true)} at stock cost · not in the totals above</span></div>
    <div className="table--wrap"><table className="table ledger"><tbody>{rows.map((m) => <tr key={m.id}>
      <td className="sm">{fmtDate(m.checkedAt ?? m.createdAt)}</td>
      <td>{m.movementType === "return" ? "Returned" : "Issued"} · {api.itemName(m.itemId)} × {m.qty}<div className="sm muted">{m.offBudgetNote}</div></td>
      <td className="num ns-mono muted">{naira(m.totalCost)}</td>
      <td>{m.reviewStatus === "pending" ? <ReviewBadge status="pending" /> : can && <button className="ns-btn ns-btn--ghost ns-btn--xs" onClick={() => safe(() => api.setOffBudget(user.id, m.id, false), "Counted in the budget again")}>Count in budget</button>}</td>
    </tr>)}</tbody></table></div>
  </div>;
}

/**
 * Edit an inventory item (Akanimo, 2026-11-27: "is there any way to alter On Hand, Unit Cost and Value?").
 * On hand and unit price come first: each change is a stock movement checked like any other, and the value is simply
 * the two multiplied. Name, unit and reorder figures are descriptions and save at once.
 */
export function ItemDialog({ it, onClose }: { it: InventoryItem; onClose: () => void }) {
  const api = useApi(); const { user } = useAuth(); const safe = useSafe();
  const loc = api.mainLocationId() ?? "";
  const wac = api.wacOf(it.id); const onHand = api.balanceOf(it.id, loc).qtyOnHand;
  const pending = api.movements.filter((m) => m.itemId === it.id && (m.movementType === "adjustment" || m.movementType === "revaluation") && m.reviewStatus === "pending" && !m.voidedAt);
  const mine = new Set(api.reviewQueue(user.id).map((i) => i.id));
  const canWrite = api.can(user.id, "inventory.write"); const canPrice = canWrite || api.can(user.id, "cost.check");
  const [qty, setQty] = useState(String(onHand)); const [price, setPrice] = useState(String(wac)); const [src, setSrc] = useState("");
  const [name, setName] = useState(it.name); const [unit, setUnit] = useState(it.unit); const [rl, setRl] = useState(String(it.reorderLevel)); const [rq, setRq] = useState(String(it.reorderQty));
  const [hiding, setHiding] = useState(false);
  const qtyChanged = canWrite && !it.isSerialised && qty !== "" && Number(qty) !== onHand && !pending.some((m) => m.movementType === "adjustment");
  const priceChanged = canPrice && price !== "" && Number(price) !== wac && !pending.some((m) => m.movementType === "revaluation");
  const saveStock = () => {
    const ok = safe(() => {
      if (qtyChanged) api.adjustStock(user.id, it.id, { qty: Number(qty), reason: src });
      if (priceChanged) api.revalueItem(user.id, it.id, { unitCost: Number(price), reason: src });
    }, "Sent for a check — the figures change once it is checked");
    if (ok) setSrc("");
  };
  const detailsChanged = name.trim() !== it.name || (unit.trim() || "pcs") !== it.unit || Number(rl) !== it.reorderLevel || Number(rq) !== it.reorderQty;
  const pendingLabel = (m: StockMovement) => m.movementType === "revaluation" ? `Price ${m.sourceRef?.label ?? naira(m.unitCost)}` : (m.sourceRef?.label ?? `${m.locationToId ? "+" : "−"}${m.qty}`);
  if (hiding) return <HideDialog it={it} onClose={() => setHiding(false)} onDone={onClose} />;
  return <Dialog title={it.name} sub={`${api.locationName(loc)} · ${onHand} ${it.unit} on hand · ${naira(wac)} each · ${naira(onHand * wac)}`} onClose={onClose}
    foot={<>{canWrite && (it.isActive === false
      ? <button className="ns-btn ns-btn--secondary ns-btn--sm" onClick={() => { if (safe(() => api.updateItem(user.id, it.id, { isActive: true }), `${it.name} is back in the lists`)) onClose(); }}>Bring back</button>
      : <button className="ns-btn ns-btn--sm remove-btn" onClick={() => setHiding(true)}><HideIcon /> Hide item</button>)}
      <button className="ns-btn ns-btn--ghost ns-btn--sm right" onClick={onClose}>Close</button></>}>
    {(canWrite || canPrice) && <div className="stack" style={{ gap: 8 }}>
      <div className="ns-overline">On hand and unit price</div>
      <div className="row" style={{ gap: 8, alignItems: "flex-end" }}>
        <label className="ns-field grow"><span className="ns-field__label">On hand ({it.unit})</span>
          <input className="ns-input" type="number" min={0} step="any" value={qty} disabled={!canWrite || it.isSerialised} title={it.isSerialised ? "Serial-tracked: take units in or write them off one by one" : undefined} onChange={(e) => setQty(e.target.value)} /></label>
        <label className="ns-field grow"><span className="ns-field__label">Unit price ₦</span>
          <input className="ns-input" type="number" min={0} step="0.01" value={price} disabled={!canPrice} onChange={(e) => setPrice(e.target.value)} /></label>
        <div className="ns-field grow"><span className="ns-field__label">Value</span><div className="ns-mono" style={{ padding: "8px 0" }}>{naira((Number(qty) || 0) * (Number(price) || 0))}</div></div>
      </div>
      <label className="ns-field"><span className="ns-field__label">Where do the figures come from? {qtyChanged ? <span className="muted">· required</span> : <span className="muted">· optional for a price</span>}</span>
        <input className="ns-input" value={src} onChange={(e) => setSrc(e.target.value)} placeholder="Store count by Mr. Bidemi, 27 Nov · supplier invoice" /></label>
      <div className="row" style={{ gap: 8 }}><button className="ns-btn ns-btn--primary ns-btn--sm" disabled={!(qtyChanged || priceChanged) || (qtyChanged && !src.trim())} onClick={saveStock}>Save → check</button>
        <span className="sm muted">Checked like any stock movement. Stock already issued keeps its cost.</span></div>
      {pending.map((m) => <div key={m.id} className="row sm" style={{ gap: 8 }}><Badge variant="warning">waiting for a check</Badge><span>{pendingLabel(m)}</span>
        {mine.has(m.id) && <button className="ns-btn ns-btn--primary ns-btn--xs" onClick={() => safe(() => api.check("stock_movement", m.id, user.id, "checked"), "Checked — figures updated")}>✓ Check</button>}</div>)}
    </div>}
    {canWrite && <div className="stack" style={{ gap: 8, borderTop: "1px solid var(--ns-color-border)", paddingTop: 10 }}>
      <div className="ns-overline">Details</div>
      <label className="ns-field"><span className="ns-field__label">Name</span><input className="ns-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="row" style={{ gap: 8 }}>
        <label className="ns-field grow"><span className="ns-field__label">Unit</span><input className="ns-input" value={unit} onChange={(e) => setUnit(e.target.value)} /></label>
        <label className="ns-field grow"><span className="ns-field__label">Reorder at</span><input className="ns-input" type="number" min={0} value={rl} onChange={(e) => setRl(e.target.value)} /></label>
        <label className="ns-field grow"><span className="ns-field__label">Reorder qty</span><input className="ns-input" type="number" min={0} value={rq} onChange={(e) => setRq(e.target.value)} /></label>
      </div>
      <div><button className="ns-btn ns-btn--secondary ns-btn--sm" disabled={!detailsChanged || !name.trim()} onClick={() => safe(() => api.updateItem(user.id, it.id, { name, unit, reorderLevel: Number(rl), reorderQty: Number(rq) }), "Item saved")}>Save details</button></div>
    </div>}
  </Dialog>;
}

export const HideIcon = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M17.9 17.9A10 10 0 0 1 12 20c-7 0-10-8-10-8a18 18 0 0 1 5.1-5.9M9.9 4.2A9 9 0 0 1 12 4c7 0 10 8 10 8a18 18 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2M2 2l20 20" /></svg>;

/** Hide an item from the stock lists. Stock still showing is written to zero (checked); its history stays; it can be brought back. */
export function HideDialog({ it, onClose, onDone }: { it: InventoryItem; onClose: () => void; onDone?: () => void }) {
  const api = useApi(); const { user } = useAuth(); const safe = useSafe();
  const held = api.balances().filter((b) => b.itemId === it.id).reduce((s, b) => s + b.qtyOnHand, 0);
  const value = api.balances().filter((b) => b.itemId === it.id).reduce((s, b) => s + b.value, 0);
  const [why, setWhy] = useState("");
  const done = () => { onClose(); onDone?.(); };
  return <Dialog title={`Hide ${it.name}?`} sub={held ? `${held} ${it.unit} still on hand · ${naira(value)}` : "nothing on hand"} onClose={onClose}
    foot={<><button className="ns-btn ns-btn--ghost ns-btn--sm" onClick={onClose}>Cancel</button>
      <button className="ns-btn ns-btn--danger ns-btn--sm right" disabled={held !== 0 && !why.trim()} onClick={() => { if (safe(() => api.retireItem(user.id, it.id, { reason: why }), held ? `${it.name} hidden — the write-down waits for a check` : `${it.name} hidden`)) done(); }}>
        <HideIcon /> {held ? "Write to zero and hide" : "Hide"}</button></>}>
    <div className="sm">It leaves the stock lists, pickers and new counts. Nothing is deleted: its history stays, and "Show hidden" on Inventory brings it back.</div>
    {held !== 0 && <>
      <Note tone="warn">{held} {it.unit} still show as on hand. Hiding it writes that down to zero — a correction that is checked like any stock movement.</Note>
      <label className="ns-field"><span className="ns-field__label">Why can it go to zero? <span className="muted">· required</span></span>
        <textarea className="ns-input" rows={2} autoFocus value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Not part of the store count · duplicate of another item · consumed long ago" /></label>
    </>}
  </Dialog>;
}
