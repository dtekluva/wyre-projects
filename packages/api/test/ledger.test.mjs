// Akanimo, 2026-11-26: correct the Actuals ledger (edit / remove / keep stock off a budget) and put prices on stock
// that came in without one. Mirrors backend tracker.tests.test_rules.LedgerCorrectionTest.
import { MockApi, ApiError, installedOn } from "../dist/api.mjs";
let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.log("FAIL:", m); } else console.log("ok  :", m); };
const throws = (fn, code, m) => { try { fn(); ok(false, `${m} (no throw)`); } catch (e) { ok(e instanceof ApiError && e.code === code, `${m} → ${e.code ?? e.message}`); } };

const api = new MockApi();
const users = api.getUsers();
const sk = users.find((u) => u.roles.includes("store_keeper")).id;
const fin = users.find((u) => u.roles.includes("finance")).id;
const tl = users.find((u) => u.roles.includes("techlead")).id;
const aud = users.find((u) => u.roles.length === 1 && u.roles[0] === "auditor").id;
const techs = users.filter((u) => u.roles.length === 1 && u.roles[0] === "tech").map((u) => u.id);
const P = "p1";
const item = api.items.find((i) => !i.isSerialised && api.available(i.id) >= 6 && api.wacOf(i.id) > 0 && !["tool", "ppe"].includes(i.category));
ok(!!item, `a non-serialised item with stock (${item?.name})`);
const wac = api.wacOf(item.id);
const actualFor = (m) => api.actuals.find((a) => a.sourceRef.model === "StockMovement" && a.sourceRef.id === m.id);
const net = () => installedOn(api, P).lines.find((l) => l.itemId === item.id)?.net ?? 0;

// ---- keep stock off the budget at issue time ----
throws(() => api.issueStock(sk, { itemId: item.id, qty: 2, projectId: P, offBudget: true }), "invalid", "off the budget needs a reason");
const base = api.money(P).actual; const net0 = net();
const free = api.issueStock(sk, { itemId: item.id, qty: 2, projectId: P, offBudget: true, offBudgetNote: "Past usage from the store sheet" });
ok(free.offBudget && free.offBudgetNote === "Past usage from the store sheet", "the issue carries the flag and the reason");
ok(api.reviewQueue(tl).some((i) => i.id === free.id && i.subtitle.includes("not charged to the project")), "the checker sees it is not charged");
api.check("stock_movement", free.id, tl, "checked");
ok(!actualFor(free) && api.money(P).actual === base, "checked: no actual, the budget does not move");
ok(net() === net0 + 2, "but the stock counts as installed");

// ---- an ordinary issue, then taken off the budget and put back ----
const paid = api.issueStock(sk, { itemId: item.id, qty: 3, projectId: P, label: "Strings 1-3" });
api.check("stock_movement", paid.id, tl, "checked");
ok(actualFor(paid)?.amount === Math.round(3 * wac * 100) / 100 && api.money(P).actual === base + paid.totalCost, "an ordinary issue posts its cost");
throws(() => api.setOffBudget(techs[0], paid.id, true, "x"), "forbidden", "a field tech cannot change the budget");
throws(() => api.setOffBudget(fin, paid.id, true, " "), "invalid", "a reason is required");
throws(() => api.setOffBudget(fin, paid.id, false), "conflict", "already counted");
api.setOffBudget(fin, paid.id, true, "Client supplied the panels");
ok(!actualFor(paid) && api.money(P).actual === base, "off the budget: the actual goes");
ok(net() === net0 + 5, "installed count unchanged");
ok(api.listEvents(P).some((e) => e.summary.startsWith("Kept off the budget") && e.detail === "Client supplied the panels"), "timeline says so, with the reason");
api.setOffBudget(tl, paid.id, false);
ok(actualFor(paid)?.amount === paid.totalCost && api.money(P).actual === base + paid.totalCost, "back on: the actual returns at the movement's own cost");
ok(!paid.offBudget && !paid.offBudgetNote, "flag cleared");

// ---- a return of stock that never cost the project credits nothing ----
const back = api.returnStock(sk, { itemId: item.id, qty: 1, projectId: P, reason: "Spare", offBudget: true, offBudgetNote: "Was issued off the budget" });
api.check("stock_movement", back.id, tl, "checked");
ok(!actualFor(back) && api.money(P).actual === base + paid.totalCost, "an off-budget return posts no credit");
const wo = api.movements.find((m) => m.movementType === "receipt" && m.reviewStatus === "checked");
throws(() => api.setOffBudget(fin, wo.id, true, "x"), "invalid", "a receipt has no project budget to leave");

// ---- unit price: a checked price update sets the WAC ----
const onHand = api.balances().filter((b) => b.itemId === item.id).reduce((s, b) => s + b.qtyOnHand, 0);
throws(() => api.revalueItem(aud, item.id, { unitCost: 1 }), "forbidden", "an auditor cannot set prices");
throws(() => api.revalueItem(sk, item.id, { unitCost: -5 }), "invalid", "no negative price");
throws(() => api.revalueItem(sk, item.id, { unitCost: api.wacOf(item.id) }), "invalid", "same price refused");
const pu = api.revalueItem(sk, item.id, { unitCost: 150000, reason: "Supplier invoice INV-88" });
ok(pu.movementType === "revaluation" && pu.qty === onHand && pu.unitCost === 150000, "a price update is a pending ledger row");
ok(api.wacOf(item.id) === wac, "nothing changes until it is checked");
throws(() => api.revalueItem(sk, item.id, { unitCost: 160000 }), "conflict", "one pending price update per item");
ok(api.reviewQueue(fin).some((i) => i.id === pu.id && i.title.startsWith("Price update") && i.title.includes("150,000")), "the queue names the new price");
api.check("stock_movement", pu.id, fin, "checked");
ok(api.wacOf(item.id) === 150000, "checked: the item is now ₦150,000");
ok(api.balances().filter((b) => b.itemId === item.id).reduce((s, b) => s + b.qtyOnHand, 0) === onHand, "quantities do not move");
ok(actualFor(paid).amount === paid.totalCost, "stock already issued keeps the cost it went out at");
const later = api.issueStock(sk, { itemId: item.id, qty: 1, projectId: P });
ok(later.unitCost === 150000, "the next issue goes out at the new price");
api.voidRecord(users.find((u) => u.roles.includes("director")).id, "stock_movement", pu.id, "Wrong invoice");
ok(api.wacOf(item.id) === wac, "removing the price update puts the old price back");

// ---- edit an expense ----
const receipt = () => api.addAttachment(techs[0], P, { fileName: "r.jpg", blob: new Blob(["x"], { type: "image/jpeg" }) }).id;
const e = api.logExpense(techs[0], P, { amount: 9000000, description: "Solar panels", category: "equipment", attachmentIds: [receipt()] });
api.check("expense", e.id, fin, "checked");
const m0 = api.money(P).actual;
throws(() => api.editExpense(aud, e.id, { amount: 1 }), "forbidden", "an auditor cannot edit");
if (techs[1]) throws(() => api.editExpense(techs[1], e.id, { amount: 1 }), "forbidden", "another field tech cannot edit someone else's expense");
throws(() => api.editExpense(techs[0], e.id, { amount: 9000000, description: "Solar panels" }), "invalid", "nothing changed");
throws(() => api.editExpense(techs[0], e.id, { amount: 0 }), "invalid", "amount must stay positive");
const v0 = e.reviewVersion;
api.editExpense(fin, e.id, { amount: 90000, description: "Panel clamps" });
ok(e.amount === 90000 && e.description === "Panel clamps" && e.reviewStatus === "pending" && e.reviewVersion === v0 + 1, "edited, back to pending");
ok(!api.actuals.some((a) => a.sourceRef.id === e.id) && api.money(P).actual === m0 - 9000000, "its actual is off until it is checked again");
ok(api.listEvents(P).some((ev) => ev.summary.includes("amount ₦9,000,000 → ₦90,000") && ev.summary.endsWith("back to Finance check")), "timeline says what changed");
api.check("expense", e.id, fin, "checked");
ok(api.actuals.find((a) => a.sourceRef.id === e.id)?.amount === 90000, "checked again at the new amount");
const line = api.costItems.find((c) => c.projectId === P && c.reviewStatus === "checked" && !c.voidedAt);
api.editExpense(techs[0], e.id, { costItemId: line.id });
ok(e.costItemId === line.id && e.category === line.category, "moved onto a budget line");
api.editExpense(techs[0], e.id, { costItemId: "", category: "logistics" });
ok(!e.costItemId && e.category === "logistics", "and back to a category");

// ---- retire a duplicate item ----
throws(() => api.updateItem(sk, item.id, { isActive: false }), "conflict", "cannot retire an item with stock");
const empty = api.items.find((i) => api.balances().filter((b) => b.itemId === i.id).every((b) => b.qtyOnHand === 0) && !api.movements.some((m) => m.itemId === i.id && m.reviewStatus === "pending"))
  ?? api.addItem(sk, { sku: "DUP-1", name: "HV 16kw batteries", category: "battery" });
api.updateItem(sk, empty.id, { isActive: false });
ok(empty.isActive === false, "an empty item retires");
const van = api.addLocation(sk, { name: "Test van", type: "vehicle" });
const sc = api.startCount(sk, van.id);
ok(!sc.lines.some((l) => l.itemId === empty.id), "a retired item is left out of new counts");
api.updateItem(sk, empty.id, { isActive: true });
ok(empty.isActive === true, "and can be brought back");

// ---- set on hand directly, and hide what is not stocked (Akanimo, 2026-11-27) ----
const loc = api.mainLocationId();
const ah = api.addItem(sk, { sku: "BAT-16", name: "Deye battery 16 kWh (test)", category: "battery" });
throws(() => api.adjustStock(techs[0], ah.id, { qty: 86, reason: "count" }), "forbidden", "a field tech cannot set on hand");
throws(() => api.adjustStock(sk, ah.id, { qty: 86, reason: " " }), "invalid", "a source is required");
throws(() => api.adjustStock(sk, ah.id, { qty: -1, reason: "count" }), "invalid", "no negative on hand");
throws(() => api.adjustStock(sk, ah.id, { qty: 0, reason: "count" }), "invalid", "no change refused");
const up = api.adjustStock(sk, ah.id, { qty: 86, reason: "Store count by Mr. Bidemi" });
ok(up.movementType === "adjustment" && up.qty === 86 && up.locationToId === loc && up.reviewStatus === "pending", "a pending +86 adjustment");
ok(api.balanceOf(ah.id, loc).qtyOnHand === 0, "nothing moves until it is checked");
throws(() => api.adjustStock(sk, ah.id, { qty: 80, reason: "recount" }), "conflict", "one pending correction per item");
ok(api.reviewQueue(fin).some((i) => i.id === up.id && i.title === "Adjustment · Deye battery 16 kWh (test) +86"), "it is in the review queue");
api.check("stock_movement", up.id, fin, "checked");
ok(api.balanceOf(ah.id, loc).qtyOnHand === 86, "checked: 86 on hand");
const pr = api.revalueItem(sk, ah.id, { unitCost: 2500000 }); api.check("stock_movement", pr.id, fin, "checked");
ok(api.balanceOf(ah.id, loc).value === 86 * 2500000, "with a price, the value follows");
const down = api.adjustStock(sk, ah.id, { qty: 80, reason: "recount" });
ok(down.locationFromId === loc && down.qty === 6 && api.available(ah.id) === 80, "a write-down reserves the stock at once");
api.check("stock_movement", down.id, fin, "checked");
ok(api.balanceOf(ah.id, loc).qtyOnHand === 80, "checked: 80");
throws(() => api.retireItem(techs[0], ah.id, { reason: "x" }), "forbidden", "a field tech cannot hide items");
throws(() => api.retireItem(sk, ah.id), "invalid", "hiding an item with stock needs a reason");
api.retireItem(sk, ah.id, { reason: "Not part of the store count" });
const wd = api.movements.find((m) => m.itemId === ah.id && m.movementType === "adjustment" && m.reviewStatus === "pending");
ok(ah.isActive === false && wd && wd.qty === 80 && wd.locationFromId === loc, "hidden at once, a write-down to zero waits for a check");
throws(() => api.retireItem(sk, ah.id, { reason: "x" }), "conflict", "already hidden");
api.check("stock_movement", wd.id, fin, "checked");
ok(api.balances().filter((b) => b.itemId === ah.id).every((b) => b.qtyOnHand === 0), "checked: nothing on hand");
api.updateItem(sk, ah.id, { isActive: true }); ok(ah.isActive === true, "brought back");
const z = api.addItem(sk, { sku: "Z-1", name: "Never stocked (test)", category: "other" });
api.retireItem(sk, z.id); ok(z.isActive === false && !api.movements.some((m) => m.itemId === z.id), "an empty item hides without a write-down");

if (fails) { console.log(`\n${fails} failing`); process.exit(1); }
console.log("\nledger: all passed");
