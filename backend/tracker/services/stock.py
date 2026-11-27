"""Phase 2/3 — stock ledger with weighted-average cost, no negative stock, serialised assets, locations, transfers, counts (spec §4.15)."""
from __future__ import annotations

import re
import calendar
from datetime import date
from decimal import Decimal
from typing import Optional

from django.db import transaction

from .. import rbac
from ..errors import ApiError
from ..constants import ASSET_TYPES, TOOL_CATEGORIES
from ..models import Actual, Approval, Asset, InventoryItem, StockCount, StockLocation, StockMovement, StockRequest, User, Vendor
from . import base as b


def add_months(d: date, months: int) -> date:
    m = d.month - 1 + months; y = d.year + m // 12; m = m % 12 + 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def balances() -> list[dict]:
    """Replay every checked movement in order: item-level WAC, per-location quantities."""
    wac: dict[str, dict] = {}; loc: dict[tuple, Decimal] = {}; last: dict[str, str] = {}
    for m in StockMovement.objects.filter(review_status="checked", voided_at__isnull=True).order_by("created_at", "id"):
        w = wac.setdefault(m.item_id, {"qty": Decimal("0"), "wac": Decimal("0")})
        q = b.dec(m.qty); uc = b.dec(m.unit_cost)

        def add(l: Optional[str], n: Decimal):
            if not l:
                return
            loc[(m.item_id, l)] = loc.get((m.item_id, l), Decimal("0")) + n

        t = m.movement_type
        if t in ("receipt", "return"):
            nq = w["qty"] + q
            w["wac"] = (w["qty"] * w["wac"] + q * uc) / nq if nq > 0 else uc
            w["qty"] = nq; add(m.location_to_id, q)
        elif t in ("issue", "write_off"):
            w["qty"] -= q; add(m.location_from_id, -q)
        elif t == "adjustment":
            if m.location_to_id:
                w["qty"] += q; add(m.location_to_id, q)
            else:
                w["qty"] -= q; add(m.location_from_id, -q)
        elif t == "transfer":
            add(m.location_from_id, -q); add(m.location_to_id, q)
        elif t == "revaluation":
            w["wac"] = uc
        last[m.item_id] = b.iso(m.created_at)
    items = {i.id: i for i in InventoryItem.objects.all()}
    out = []
    for (item_id, location_id), qty in loc.items():
        w = wac[item_id]; it = items.get(item_id)
        out.append({"itemId": item_id, "locationId": location_id, "qtyOnHand": float(qty), "wacUnitCost": float(b.round2(w["wac"])), "value": float(b.round2(qty * w["wac"])),
                    "lastMovementAt": last.get(item_id), "belowReorder": qty <= b.dec(it.reorder_level if it else 0)})
    seen = {o["itemId"] for o in out}
    wh = b.default_warehouse().id
    for it in items.values():
        if it.id not in seen:
            out.append({"itemId": it.id, "locationId": wh, "qtyOnHand": 0.0, "wacUnitCost": 0.0, "value": 0.0, "lastMovementAt": None, "belowReorder": Decimal("0") <= b.dec(it.reorder_level)})
    return out


def balance_of(item_id: str, location_id: Optional[str] = None) -> dict:
    location_id = location_id or b.default_warehouse().id
    for bal in balances():
        if bal["itemId"] == item_id and bal["locationId"] == location_id:
            return bal
    return {"itemId": item_id, "locationId": location_id, "qtyOnHand": 0.0, "wacUnitCost": 0.0, "value": 0.0, "lastMovementAt": None, "belowReorder": True}


def wac_of(item_id: str) -> Decimal:
    for bal in balances():
        if bal["itemId"] == item_id:
            return b.dec(bal["wacUnitCost"])
    return Decimal("0")


def stock_value() -> dict:
    bs = balances(); by: dict[str, float] = {}
    cats = {i.id: i.category for i in InventoryItem.objects.all()}
    for bal in bs:
        by[cats.get(bal["itemId"], "other")] = by.get(cats.get(bal["itemId"], "other"), 0.0) + bal["value"]
    return {"total": float(b.round2(sum(x["value"] for x in bs))), "byCategory": by}


def available(item_id: str, location_id: Optional[str] = None) -> Decimal:
    """available = checked on-hand minus quantities reserved by pending issues / write-offs / transfers."""
    location_id = location_id or b.default_warehouse().id
    pend = sum((b.dec(m.qty) for m in StockMovement.objects.filter(item_id=item_id, review_status="pending", voided_at__isnull=True, movement_type__in=["issue", "write_off", "transfer", "adjustment"], location_from_id=location_id)), Decimal("0"))
    return b.dec(balance_of(item_id, location_id)["qtyOnHand"]) - pend


def in_stock_serials(item_id: str, location_id: Optional[str] = None) -> list[str]:
    location_id = location_id or b.default_warehouse().id
    reserved = set()
    for m in StockMovement.objects.filter(review_status="pending", voided_at__isnull=True, item_id=item_id):
        reserved.update(m.serials or [])
    return [a.serial for a in Asset.objects.filter(inventory_item_id=item_id, status="in_stock", location_id=location_id) if a.serial not in reserved]


def validate_serials(it: InventoryItem, qty: Decimal, serials, location_id: str) -> Optional[list[str]]:
    if not it.is_serialised:
        return None
    ser = [s.strip() for s in (serials or []) if s and s.strip()]
    n = int(qty)
    if len(ser) != n:
        raise ApiError(f"{it.name} is serialised — {n} serial{'s' if n > 1 else ''} required (got {len(ser)})", "invalid")
    ok = set(in_stock_serials(it.id, location_id))
    for s in ser:
        if s not in ok:
            raise ApiError(f"Serial {s} is not in stock at {b.location_name(location_id)} (or already reserved)", "invalid")
    return ser


def _pending_movement(actor: User, at, input: Optional[dict] = None, **fields) -> StockMovement:
    m = StockMovement(**b.maybe_id(input, StockMovement, "mv"), created_by=actor, created_at=at, **fields)
    b.new_review(m, actor, at)
    m.save()
    return m


@transaction.atomic
def issue_stock(actor: User, input: dict) -> StockMovement:
    project_id = input.get("projectId")
    if not rbac.can(actor, "inventory.write") and not rbac.can(actor, "inventory.request", project_id):
        raise ApiError("Only a Store Keeper (or a PM / Field Tech on the project) can issue stock", "forbidden")
    b.project(project_id)
    loc = b.location(input.get("locationId")); it = b.item(input.get("itemId")); qty = b.dec(input.get("qty"))
    if not qty > 0:
        raise ApiError("Quantity must be positive", "invalid")
    avail = available(it.id, loc.id)
    if qty > avail:
        raise ApiError(f"Only {avail.normalize():f} {it.unit} of {it.name} available at {loc.name} — no negative stock", "invalid")
    serials = validate_serials(it, qty, input.get("serials"), loc.id)
    off = bool(input.get("offBudget")); note = _off_budget_note(input.get("offBudgetNote")) if off else None
    wac = wac_of(it.id); at = b.now()
    m = _pending_movement(actor, at, input, item=it, movement_type="issue", qty=qty, location_from=loc, unit_cost=wac, total_cost=b.round2(qty * wac), project_id=project_id,
                          source_ref={"model": "PickList", "id": f"pl_{at.strftime('%Y%m%d%H%M%S%f')}", "label": b.clean(input.get("label")) or "Pick list"}, serials=serials,
                          off_budget=off, off_budget_note=note)
    b.log(project_id, actor, "stock_movement", f"Issue requested — {it.name} × {qty.normalize():f} @ {b.fmt(wac)}{' · not charged to the project' if off else ''} (pending check)", None, {"model": "StockMovement", "id": m.id})
    return m


def _off_budget_note(note) -> str:
    v = b.clean(note)
    if not v:
        raise ApiError("Say why this stock is not a cost to the project", "invalid")
    return v[:300]


@transaction.atomic
def return_stock(actor: User, input: dict) -> StockMovement:
    project_id = input.get("projectId")
    if not rbac.can(actor, "inventory.write") and not rbac.can(actor, "inventory.request", project_id):
        raise ApiError("Not allowed", "forbidden")
    b.project(project_id)
    it = b.item(input.get("itemId")); qty = b.dec(input.get("qty"))
    if not qty > 0:
        raise ApiError("Quantity must be positive", "invalid")
    serials = None
    if it.is_serialised:
        serials = [s.strip() for s in (input.get("serials") or []) if s and s.strip()]
        if len(serials) != int(qty):
            raise ApiError(f"{int(qty)} serials required", "invalid")
        for s in serials:
            if not Asset.objects.filter(serial=s, project_id=project_id, status="installed").exists():
                raise ApiError(f"Serial {s} is not installed on this project", "invalid")
    off = bool(input.get("offBudget")); note = _off_budget_note(input.get("offBudgetNote")) if off else None
    wac = wac_of(it.id); at = b.now(); wh = b.default_warehouse()
    m = _pending_movement(actor, at, input, item=it, movement_type="return", qty=qty, location_to=wh, unit_cost=wac, total_cost=b.round2(qty * wac), project_id=project_id,
                          source_ref={"model": "Return", "id": f"rt_{at.strftime('%Y%m%d%H%M%S%f')}", "label": b.clean(input.get("reason")) or "Unused parts returned"}, serials=serials,
                          off_budget=off, off_budget_note=note)
    b.log(project_id, actor, "stock_movement", f"Return requested — {it.name} × {qty.normalize():f}{' · not credited to the project' if off else ''} (pending check)", None, {"model": "StockMovement", "id": m.id})
    return m


@transaction.atomic
def set_off_budget(actor: User, movement_id: Optional[str], off, note: Optional[str] = None) -> StockMovement:
    """Whether a project's stock counts against its budget (Akanimo, 2026-11-26: 60 panels put ₦9M on Asokoro's ₦9.8M
    budget; they are on the roof, but the cost is not the project's). Off: the actual goes, the stock stays installed.
    Back on: the actual returns at the movement's own cost. Mirrors MockApi.setOffBudget."""
    m = b.get_or_404(StockMovement, movement_id, "Stock movement")
    if not rbac.can(actor, "cost.check", m.project_id) and not rbac.can(actor, "record.void", m.project_id):
        raise ApiError("Only Finance, a Tech Lead or a Director can change what counts against a budget", "forbidden")
    if m.movement_type not in ("issue", "return") or not m.project_id:
        raise ApiError("Only stock issued to or returned from a project touches its budget", "invalid")
    if m.voided_at:
        raise ApiError("That movement was removed", "conflict")
    off = bool(off)
    if bool(m.off_budget) == off:
        raise ApiError("It is already kept off the budget" if off else "It already counts in the budget", "conflict")
    why = b.clean(note)
    if off and not why:
        raise ApiError("Say why this stock is not a cost to the project", "invalid")
    at = b.now(); label = f"{m.item.name} × {b.dec(m.qty).normalize():f}"
    m.off_budget = off; m.off_budget_note = why[:300] if off else None
    m.save(update_fields=["off_budget", "off_budget_note"])
    if m.review_status == "checked":
        Actual.objects.filter(source_ref__model="StockMovement", source_ref__id=m.id).delete()
        if not off:
            post_movement_actual(m, actor, m.checked_at or at)
    b.log(m.project_id, actor, "stock_movement", f"{'Kept off the budget' if off else 'Counted in the budget again'} — {label} · {b.fmt(m.total_cost)}",
          why if off else None, {"model": "StockMovement", "id": m.id})
    return m


@transaction.atomic
def revalue_item(actor: User, item_id: Optional[str], input: dict) -> StockMovement:
    """Change an item's unit price. A ledger row like any other — nothing moves, it is checked, and only then does the
    weighted-average cost become the new price. Stock already issued keeps the cost it went out at. Mirrors MockApi.revalueItem."""
    if not rbac.can(actor, "inventory.write") and not rbac.can(actor, "cost.check"):
        raise ApiError("Only the Store Keeper or Finance can change a unit price", "forbidden")
    it = b.item(item_id)
    if input.get("unitCost") in (None, ""):
        raise ApiError("Enter the new price", "invalid")
    price = b.dec(input.get("unitCost"), Decimal("-1"))
    if price < 0:
        raise ApiError("The price must be zero or more", "invalid")
    old = wac_of(it.id)
    if b.round2(price) == b.round2(old):
        raise ApiError(f"{it.name} is already {b.fmt(old)} per {it.unit}", "invalid")
    if StockMovement.objects.filter(item=it, movement_type="revaluation", review_status="pending", voided_at__isnull=True).exists():
        raise ApiError(f"A price update for {it.name} is already waiting for a check", "conflict")
    on_hand = sum((b.dec(x["qtyOnHand"]) for x in balances() if x["itemId"] == it.id), Decimal("0"))
    at = b.now(); why = b.clean(input.get("reason")) or None
    m = _pending_movement(actor, at, input, item=it, movement_type="revaluation", qty=on_hand, unit_cost=b.round2(price), total_cost=b.round2(on_hand * (price - old)),
                          source_ref={"model": "PriceUpdate", "id": f"pu_{at.strftime('%Y%m%d%H%M%S%f')}", "label": f"{b.fmt(old)} → {b.fmt(price)} per {it.unit}"}, reason=why)
    b.log(None, actor, "stock_movement", f"Price update requested — {it.name}: {b.fmt(old)} → {b.fmt(price)} per {it.unit} (pending check)", why, {"model": "StockMovement", "id": m.id})
    return m


def _q(v) -> str:
    return f"{b.dec(v).normalize():f}"


def _push_adjustment(actor: User, it: InventoryItem, loc: StockLocation, diff: Decimal, label: str, why: str, input: Optional[dict] = None) -> StockMovement:
    wac = wac_of(it.id); at = b.now(); q = abs(diff)
    where = {"location_to": loc} if diff > 0 else {"location_from": loc}
    m = _pending_movement(actor, at, input, item=it, movement_type="adjustment", qty=q, unit_cost=wac, total_cost=b.round2(q * wac),
                          source_ref={"model": "Correction", "id": f"cr_{at.strftime('%Y%m%d%H%M%S%f')}", "label": f"On hand {label}"}, reason=why, **where)
    b.log(None, actor, "stock_movement", f"On hand correction requested — {it.name}: {label} at {loc.name} (pending check)", why, {"model": "StockMovement", "id": m.id})
    return m


@transaction.atomic
def adjust_stock(actor: User, item_id: Optional[str], input: dict) -> StockMovement:
    """Set what is on the shelf (Akanimo, 2026-11-27). The quantity at the location becomes `qty` through an adjustment
    for the difference, checked like any other movement. Mirrors MockApi.adjustStock."""
    b.require(actor, "inventory.write")
    it = b.item(item_id); loc = b.location(input.get("locationId"))
    if it.is_serialised:
        raise ApiError(f"{it.name} is tracked by serial number — take units in or write them off one by one", "invalid")
    if input.get("qty") in (None, ""):
        raise ApiError("On hand must be zero or more", "invalid")
    target = b.dec(input.get("qty"))
    if target < 0:
        raise ApiError("On hand must be zero or more", "invalid")
    why = b.clean(input.get("reason"))
    if not why:
        raise ApiError("Say where the figure comes from — a count, the store sheet", "invalid")
    if StockMovement.objects.filter(item=it, movement_type="adjustment", review_status="pending", voided_at__isnull=True).exists():
        raise ApiError(f"A correction for {it.name} is already waiting for a check", "conflict")
    now = b.dec(balance_of(it.id, loc.id)["qtyOnHand"]); diff = b.round2(target - now)
    if diff == 0:
        raise ApiError(f"{it.name} already shows {_q(now)} {it.unit}", "invalid")
    return _push_adjustment(actor, it, loc, diff, f"{_q(now)} → {_q(b.round2(target))} {it.unit}", why[:300], input)


@transaction.atomic
def retire_item(actor: User, item_id: Optional[str], input: Optional[dict] = None) -> InventoryItem:
    """Take an item off the stock lists (Akanimo, 2026-11-27: only inverters, batteries, controllers, CTs and meters are
    counted). Stock still showing is written to zero by checked adjustments; the item hides at once, its history stays,
    and it can be brought back. Mirrors MockApi.retireItem."""
    b.require(actor, "inventory.write")
    it = b.item(item_id); input = input or {}
    if not it.is_active:
        raise ApiError(f"{it.name} is already hidden", "conflict")
    if StockMovement.objects.filter(item=it, review_status="pending", voided_at__isnull=True).exists():
        raise ApiError(f"{it.name} has stock movements waiting for a check — check or remove those first", "conflict")
    held = [x for x in balances() if x["itemId"] == it.id and b.dec(x["qtyOnHand"]) != 0]
    why = b.clean(input.get("reason"))
    if held and it.is_serialised:
        raise ApiError(f"{it.name} is tracked by serial number — write the units off first", "invalid")
    if held and not why:
        raise ApiError(f"{it.name} still shows stock — say why it can be written to zero", "invalid")
    for x in held:
        qty = b.dec(x["qtyOnHand"])
        _push_adjustment(actor, it, StockLocation.objects.get(pk=x["locationId"]), b.round2(-qty), f"{_q(qty)} → 0 {it.unit} (item hidden)", why[:300])
    it.is_active = False; it.save(update_fields=["is_active"])
    b.log(None, actor, "stock_movement", f"Item hidden — {it.name}{' · stock written to zero, pending check' if held else ''}", why or None, None)
    return it


def post_movement_effects(m: StockMovement, actor: User) -> None:
    """On check of an issue / return / transfer: assets move, project actual posts (issue = cost, return = credit)."""
    at = b.now(); it = m.item
    if m.movement_type == "receipt":
        # Direct receipt (no PO). The PO path builds its own assets in post_goods_receipt and arrives
        # already checked, so it never reaches here — this branch is only the without-a-PO route.
        for s_ in (m.serials or []):
            Asset.objects.get_or_create(
                serial=s_,
                defaults=dict(inventory_item=it, asset_type=it.category if it.category in ASSET_TYPES else "other",
                              make=it.make or "", model=it.model or it.name, unit_cost=m.unit_cost,
                              status="in_stock", location=m.location_to, created_at=at, created_by=m.created_by,
                              updated_at=at, updated_by=actor))
        return
    if m.movement_type == "issue":
        p = m.project
        for s in (m.serials or []):
            a = Asset.objects.filter(serial=s).first()
            if not a:
                continue
            a.status = "installed"; a.project_id = m.project_id; a.install_date = at; a.location = None; b.stamp(a, actor, at)
            if it.warranty_months:
                a.warranty_start = at.date(); a.warranty_end = add_months(at.date(), it.warranty_months)
            a.save()
        post_movement_actual(m, actor, at)
    if m.movement_type == "transfer":
        for s in (m.serials or []):
            a = Asset.objects.filter(serial=s, status="in_stock").first()
            if a:
                a.location_id = m.location_to_id; b.stamp(a, actor, at); a.save()
    if m.movement_type == "return":
        for s in (m.serials or []):
            a = Asset.objects.filter(serial=s).first()
            if a:
                a.status = "in_stock"; a.project = None; a.location_id = m.location_to_id; b.stamp(a, actor, at); a.save()
        post_movement_actual(m, actor, at)


def post_movement_actual(m: StockMovement, actor: User, date) -> None:
    """The project actual for a checked issue (a cost) or return (a credit) — unless it is kept off the budget."""
    if not m.project_id or m.off_budget or m.movement_type not in ("issue", "return"):
        return
    it = m.item; qty = f"{b.dec(m.qty).normalize():f}"
    if m.movement_type == "issue":
        p = m.project
        Actual.objects.create(project_id=m.project_id, category="om" if p and p.stage >= 7 else "equipment", source="issue",
                              source_ref={"model": "StockMovement", "id": m.id, "label": f"{it.name} × {qty}"},
                              amount=m.total_cost, date=date, attachment_ids=m.attachment_ids or [], created_by=actor)
    else:
        Actual.objects.create(project_id=m.project_id, category="equipment", source="return",
                              source_ref={"model": "StockMovement", "id": m.id, "label": f"{it.name} × {qty} returned"},
                              amount=-b.dec(m.total_cost), date=date, attachment_ids=[], created_by=actor)


@transaction.atomic
def write_off(actor: User, input: dict) -> StockMovement:
    b.require(actor, "inventory.write")
    it = b.item(input.get("itemId")); qty = b.dec(input.get("qty"))
    if not qty > 0:
        raise ApiError("Quantity must be positive", "invalid")
    reason = b.clean(input.get("reason"))
    if not reason:
        raise ApiError("A reason is required", "invalid")
    attachment_ids = list(input.get("attachmentIds") or [])
    if not attachment_ids:
        raise ApiError("A photo of the damaged / lost goods is required", "invalid")
    wh = b.default_warehouse(); avail = available(it.id, wh.id)
    if qty > avail:
        raise ApiError(f"Only {avail.normalize():f} available", "invalid")
    serials = validate_serials(it, qty, input.get("serials"), wh.id)
    wac = wac_of(it.id); amount = b.round2(qty * wac); at = b.now()
    required = ["finance", "director"] if amount >= b.threshold_num("writeoff.director_threshold", 500_000) else ["finance"]
    project_id = input.get("projectId") or None
    ap = Approval.objects.create(project_id=project_id, kind="write_off", title=f"Write-off · {qty.normalize():f} × {it.name} ({b.fmt(amount)})",
                                 description=f"{reason} {'Above director threshold → Finance + Director.' if len(required) > 1 else 'Below ₦500k → Finance only.'}",
                                 requested_by=actor, requested_at=at, required_roles=required, decisions=[], status="pending", amount=amount)
    m = _pending_movement(actor, at, input, item=it, movement_type="write_off", qty=qty, location_from=wh, unit_cost=wac, total_cost=amount, project_id=project_id, reason=reason,
                          serials=serials, attachment_ids=attachment_ids, approval=ap)
    b.log(project_id, actor, "stock_movement", f"Write-off requested — {it.name} × {qty.normalize():f}, {b.fmt(amount)} (awaiting {' + '.join(required)})", reason, {"model": "StockMovement", "id": m.id})
    return m


def list_locations():
    return StockLocation.objects.filter(is_active=True).order_by("id")


@transaction.atomic
def add_location(actor: User, input: dict) -> StockLocation:
    b.require(actor, "inventory.write")
    name = b.clean(input.get("name"))
    if not name:
        raise ApiError("Name is required", "invalid")
    if input.get("type") not in ("warehouse", "vehicle", "site", "quarantine", "person"):
        raise ApiError("Unknown location type", "invalid")
    cust = b.get_user(input["custodianId"]) if input.get("custodianId") else None
    return StockLocation.objects.create(**b.maybe_id(input, StockLocation, "loc"), name=name, type=input["type"], custodian=cust, is_active=True)


@transaction.atomic
def transfer_stock(actor: User, input: dict) -> StockMovement:
    b.require(actor, "inventory.write")
    return move_stock(actor, input)


def move_stock(actor: User, input: dict) -> StockMovement:
    """A transfer without the permission gate — the tools flow guards itself with tools.assign."""
    it = b.item(input.get("itemId")); qty = b.dec(input.get("qty"))
    if not qty > 0:
        raise ApiError("Quantity must be positive", "invalid")
    if input.get("fromId") == input.get("toId"):
        raise ApiError("Choose two different locations", "invalid")
    src = b.get_or_404(StockLocation, input.get("fromId"), "Location"); dst = b.get_or_404(StockLocation, input.get("toId"), "Location")
    avail = available(it.id, src.id)
    if qty > avail:
        raise ApiError(f"Only {avail.normalize():f} available at {src.name}", "invalid")
    serials = validate_serials(it, qty, input.get("serials"), src.id)
    wac = wac_of(it.id); at = b.now()
    return _pending_movement(actor, at, input, item=it, movement_type="transfer", qty=qty, location_from=src, location_to=dst, unit_cost=wac, total_cost=b.round2(qty * wac), serials=serials,
                             source_ref={"model": "Transfer", "id": f"tr_{at.strftime('%Y%m%d%H%M%S%f')}", "label": b.clean(input.get("label")) or f"{src.name} → {dst.name}"})


@transaction.atomic
def start_count(actor: User, location_id: str, input: Optional[dict] = None) -> StockCount:
    b.require(actor, "stockcount.create")
    loc = b.get_or_404(StockLocation, location_id, "Location")
    if StockCount.objects.filter(location=loc, status__in=["open", "submitted"]).exists():
        raise ApiError("A count is already open for this location", "conflict")
    at = b.now(); bal = {x["itemId"]: x["qtyOnHand"] for x in balances() if x["locationId"] == loc.id}
    lines = [{"itemId": i.id, "expectedQty": bal.get(i.id, 0.0), "countedQty": None, "variance": 0} for i in InventoryItem.objects.filter(is_active=True).order_by("id")]
    return StockCount.objects.create(**b.maybe_id(input, StockCount, "sc"), location=loc, count_date=at.date(), counted_by=actor, status="open", lines=lines, variance_value=0,
                                     created_at=at, created_by=actor, updated_at=at, updated_by=actor)


@transaction.atomic
def enter_count(actor: User, count_id: str, lines: list[dict]) -> StockCount:
    b.require(actor, "stockcount.create")
    sc = b.get_or_404(StockCount, count_id, "Count")
    if sc.status != "open":
        raise ApiError("Count is not open", "conflict")
    rows = {r["itemId"]: r for r in sc.lines}
    for l in lines:
        row = rows.get(l.get("itemId"))
        if not row:
            continue
        cq = l.get("countedQty")
        row["countedQty"] = None if cq is None else float(b.dec(cq))
        row["variance"] = 0 if cq is None else float(b.dec(cq) - b.dec(row["expectedQty"]))
        if l.get("note") is not None:
            row["note"] = l["note"]
        if l.get("attachmentId"):
            row["attachmentId"] = l["attachmentId"]
    sc.lines = list(rows.values()); b.stamp(sc, actor); sc.save()
    return sc


@transaction.atomic
def submit_count(actor: User, count_id: str) -> Approval:
    """Submit for Finance approval. Lines outside tolerance (or any variance on serialised items) need a note."""
    b.require(actor, "stockcount.create")
    sc = b.get_or_404(StockCount, count_id, "Count")
    if sc.status != "open":
        raise ApiError("Count is not open", "conflict")
    missing = [l for l in sc.lines if l.get("countedQty") is None]
    if missing:
        raise ApiError(f"{len(missing)} line{'s' if len(missing) > 1 else ''} not counted yet", "invalid")
    tol = b.threshold_num("stockcount.tolerance_pct", 2) / 100; value = Decimal("0")
    for l in sc.lines:
        var = b.dec(l.get("variance"))
        if not var:
            continue
        it = b.item(l["itemId"]); value += abs(var) * wac_of(it.id)
        over = True if it.is_serialised else abs(var) > max(Decimal("1"), b.dec(l["expectedQty"]) * tol)
        if over and not b.clean(l.get("note")):
            raise ApiError(f"{it.name}: variance {'+' if var > 0 else ''}{var.normalize():f} is outside tolerance — a note is required", "invalid")
    sc.variance_value = b.round2(value); at = b.now()
    n = len([l for l in sc.lines if b.dec(l.get("variance"))])
    ap = Approval.objects.create(kind="stock_count", title=f"Stock count {sc.count_date.isoformat()} · {sc.location.name}",
                                 description=f"{n} variance line{'' if n == 1 else 's'}, {b.fmt(sc.variance_value)} absolute value at WAC. Approval posts adjustments to the ledger.",
                                 requested_by=actor, requested_at=at, required_roles=["finance"], decisions=[], status="pending", amount=sc.variance_value)
    sc.approval = ap; sc.status = "submitted"; b.stamp(sc, actor, at); sc.save()
    return ap


# ---- reference data: the item catalogue and the vendor list ------------------------------------------
# Without these a fresh database cannot raise a single PO, so nothing can be received and nothing can
# enter the stock ledger. They were only ever created by seed_demo.

def add_vendor(actor: User, input: dict) -> Vendor:
    b.require(actor, "catalogue.manage")
    name = b.clean(input.get("name"))
    if not name:
        raise ApiError("Vendor name is required", "invalid")
    if Vendor.objects.filter(name__iexact=name).exists():
        raise ApiError(f"{name} is already on the vendor list", "conflict")
    return Vendor.objects.create(**b.maybe_id(input, Vendor, "v"), name=name,
                                 category=b.clean(input.get("category")) or None)


def add_item(actor: User, input: dict) -> InventoryItem:
    b.require(actor, "catalogue.manage")
    sku = b.clean(input.get("sku")).upper()
    name = b.clean(input.get("name"))
    category = b.clean(input.get("category"))
    if not sku:
        raise ApiError("SKU is required", "invalid")
    if not name:
        raise ApiError("Item name is required", "invalid")
    if category not in ASSET_TYPES:
        raise ApiError(f"Category must be one of: {', '.join(ASSET_TYPES)}", "invalid")
    if InventoryItem.objects.filter(sku__iexact=sku).exists():
        raise ApiError(f"SKU {sku} is already in use", "conflict")
    reorder_level = b.dec(input.get("reorderLevel"))
    reorder_qty = b.dec(input.get("reorderQty"))
    if reorder_level < 0 or reorder_qty < 0:
        raise ApiError("Reorder figures cannot be negative", "invalid")
    vendor = None
    if input.get("defaultVendorId"):
        vendor = b.get_or_404(Vendor, input["defaultVendorId"], "Vendor")
    months = input.get("warrantyMonths")
    return InventoryItem.objects.create(
        **b.maybe_id(input, InventoryItem, "it"), sku=sku, name=name, category=category,
        unit=b.clean(input.get("unit")) or "pcs", is_serialised=bool(input.get("isSerialised")),
        reorder_level=reorder_level, reorder_qty=reorder_qty, default_vendor=vendor, is_active=True,
        make=b.clean(input.get("make")) or None, model=b.clean(input.get("model")) or None,
        warranty_months=int(months) if months else None)


# Names people actually write, mapped to the categories the asset register understands, in the order they are
# tried: tools and PPE first so "cable tester" is a tool and "clamp meter" is not a meter. Every word is matched
# at a word start (" cable" finds "cables"; " vest" does not find "investment"). Anything else lands in "other" —
# a wrong guess costs nothing because the Kind picker shows it and the person corrects it on the line.
# Mirrors packages/api/src/categories.ts HINTS.
_CATEGORY_HINTS = [
    ("drill", "tool"), ("crimp", "tool"), ("multimeter", "tool"), ("clamp meter", "tool"), ("ladder", "tool"), ("spanner", "tool"), ("wrench", "tool"),
    ("screwdriver", "tool"), ("tool", "tool"), ("torque", "tool"), ("hammer", "tool"), ("plier", "tool"), ("hacksaw", "tool"), ("grinder", "tool"), ("tester", "tool"),
    ("helmet", "ppe"), ("hard hat", "ppe"), ("glove", "ppe"), ("boot", "ppe"), ("harness", "ppe"), ("goggle", "ppe"), ("vest", "ppe"), ("ppe", "ppe"), ("face shield", "ppe"),
    ("inverter", "inverter"), ("battery", "battery"), ("batteries", "battery"), ("panel", "panel"), ("module", "panel"), ("meter", "meter"),
    ("cable", "cable"), ("wire", "cable"), ("wiring", "cable"), ("ats", "ats"), ("changeover", "ats"), ("ct", "ct"),
    ("rail", "mounting"), ("mount", "mounting"), ("bracket", "mounting"),
]


def guess_category(name: str) -> str:
    low = f" {normalise(name)} "
    return next((c for word, c in _CATEGORY_HINTS if f" {word}" in low), "other")


def normalise(name: str) -> str:
    """'Deye Inverter  20KVA' and 'deye inverter 20kva' are the same thing."""
    return " ".join((name or "").split()).lower()


def find_or_create_item(name: str, unit: str = "", serialised: bool = False, category: Optional[str] = None) -> InventoryItem:
    """Stock is of *something*, but nobody should have to register that something first.

    The first time a name arrives it becomes an item; every later delivery of the same name adds to it.
    SKU and category are derived rather than asked for — they exist because the ledger and the asset
    register need them, not because anybody wants to type them. A category given explicitly (the Kind
    picker on the line) wins over the guess, and re-labels an existing pile when it differs.
    """
    clean = " ".join((name or "").split())
    if not clean:
        raise ApiError("Every line needs a name", "invalid")
    key = normalise(clean)
    for it in InventoryItem.objects.all():
        if normalise(it.name) == key:
            changed = []
            if serialised and not it.is_serialised:
                # a later delivery arrived with serials — start tracking them from now on
                it.is_serialised = True; changed.append("is_serialised")
            if unit and it.unit != unit:
                it.unit = unit; changed.append("unit")
            if category and it.category != category:
                it.category = category; changed.append("category")
            if not it.is_active:
                # stock arrived under a retired name — it is stocked again
                it.is_active = True; changed.append("is_active")
            if changed:
                it.save(update_fields=changed)
            return it

    base = re.sub(r"[^a-z0-9]+", "-", key).strip("-")[:28].upper() or "ITEM"
    sku, n = base, 1
    while InventoryItem.objects.filter(sku=sku).exists():
        n += 1
        sku = f"{base[:24]}-{n}"
    return InventoryItem.objects.create(sku=sku, name=clean, category=category or guess_category(clean), unit=unit or "pcs",
                                        is_serialised=serialised, is_active=True)


def update_item(actor: User, item_id: str, input: dict) -> InventoryItem:
    """Fix what an item IS after the fact: its kind (a drill that landed as "other" becomes a tool and moves into
    Tools & PPE), its name, unit, or reorder figures. Item description, not a ledger quantity, so anyone who can
    take stock in can do it and nothing goes for review.
    """
    b.require(actor, "inventory.write")
    it = b.item(item_id)
    changed: list[str] = []
    if input.get("isActive") is not None and bool(input.get("isActive")) != bool(it.is_active):
        # Retire a duplicate or an item no longer stocked — only at zero, so nothing in the ledger is hidden by it.
        if not input.get("isActive"):
            held = sum((b.dec(x["qtyOnHand"]) for x in balances() if x["itemId"] == it.id), Decimal("0"))
            if held != 0:
                raise ApiError(f"{it.name} still has {held.normalize():f} {it.unit} in stock — retire it once it is at zero", "conflict")
            if StockMovement.objects.filter(item=it, review_status="pending", voided_at__isnull=True).exists():
                raise ApiError(f"{it.name} has stock movements waiting for a check", "conflict")
        it.is_active = bool(input.get("isActive")); changed.append("is_active")
    if input.get("category") is not None:
        category = b.clean(input.get("category"))
        if category not in ASSET_TYPES:
            raise ApiError(f"Kind must be one of: {', '.join(ASSET_TYPES)}", "invalid")
        if category != it.category:
            it.category = category; changed.append("category")
    if input.get("name") is not None:
        name = " ".join(b.clean(input.get("name")).split())
        if not name:
            raise ApiError("Item name is required", "invalid")
        if any(normalise(o.name) == normalise(name) for o in InventoryItem.objects.exclude(pk=it.pk)):
            raise ApiError(f"There is already an item called {name}", "conflict")
        if name != it.name:
            it.name = name; changed.append("name")
    if input.get("unit") is not None:
        unit = b.clean(input.get("unit")) or "pcs"
        if unit != it.unit:
            it.unit = unit; changed.append("unit")
    for key, field in (("reorderLevel", "reorder_level"), ("reorderQty", "reorder_qty")):
        if input.get(key) is not None:
            v = b.dec(input.get(key))
            if v < 0:
                raise ApiError("Reorder figures cannot be negative", "invalid")
            if v != getattr(it, field):
                setattr(it, field, v); changed.append(field)
    if changed:
        it.save(update_fields=changed)
    return it


@transaction.atomic
def receive_stock(actor: User, input: dict) -> list[StockMovement]:
    """Take stock in without a purchase order — an opening balance, a donation, a transfer from another
    company, or goods that arrived against paperwork raised outside the system.

    Stock that appears from nowhere is exactly the movement worth controlling, so this is deliberately
    stricter than the PO path rather than looser: evidence is required, a reason is required, and every
    line lands as PENDING for somebody else to check. The PO route can auto-check because an approval
    already happened upstream; here nothing has been approved by anyone.
    """
    b.require(actor, "inventory.write")
    loc = b.location(input.get("locationId"))
    reason = b.clean(input.get("reason"))
    if not reason:
        raise ApiError("Say where this stock came from — a delivery note number, or 'opening balance'", "invalid")
    attachment_ids = [a for a in (input.get("attachmentIds") or []) if a]
    if not attachment_ids:
        raise ApiError("Attach the delivery note or count sheet — stock cannot appear without paperwork", "invalid")

    raw = [l for l in (input.get("lines") or []) if l and (l.get("itemId") or l.get("name"))]
    if not raw:
        raise ApiError("Add at least one line", "invalid")

    at = b.now()
    out: list[StockMovement] = []
    seen_serials: set[str] = set()
    for line in raw:
        serials_in = [x.strip() for x in (line.get("serials") or []) if x and x.strip()]
        category = b.clean(line.get("category")) or None
        if category and category not in ASSET_TYPES:
            raise ApiError(f"{b.clean(line.get('name')) or 'Line'}: kind must be one of: {', '.join(ASSET_TYPES)}", "invalid")
        it = (b.item(line["itemId"]) if line.get("itemId")
              else find_or_create_item(line.get("name"), b.clean(line.get("unit")), bool(serials_in), category))
        if category and it.category != category:
            # the Kind picker showed what the pile is and the person changed it — that is a deliberate re-label
            it.category = category; it.save(update_fields=["category"])
        qty = b.dec(line.get("qty"))
        if not qty > 0:
            raise ApiError(f"{it.name}: quantity must be positive", "invalid")
        unit_cost = b.dec(line.get("unitCost"))
        if unit_cost < 0:
            raise ApiError(f"{it.name}: unit cost cannot be negative", "invalid")

        serials = serials_in
        if it.is_serialised:
            # Incoming serials are NEW, so validate_serials() is the wrong check — that one asserts they
            # are already in stock. What matters here is one per unit, and never a duplicate.
            if len(serials) != int(qty):
                raise ApiError(f"{it.name} is serialised — {int(qty)} serial number{'s' if qty != 1 else ''} required (got {len(serials)})", "invalid")
            if len(set(serials)) != len(serials):
                raise ApiError(f"{it.name}: the same serial appears twice", "invalid")
            clash = seen_serials.intersection(serials)
            if clash:
                raise ApiError(f"Serial {sorted(clash)[0]} appears on more than one line", "invalid")
            seen_serials.update(serials)
            existing = Asset.objects.filter(serial__in=serials).values_list("serial", flat=True).first()
            if existing:
                raise ApiError(f"Serial {existing} is already in the asset register", "conflict")
        elif serials:
            raise ApiError(f"{it.name} is not serialised — remove the serial numbers", "invalid")

        m = _pending_movement(actor, at, None, item=it, movement_type="receipt", qty=qty, location_to=loc,
                              unit_cost=unit_cost, total_cost=b.round2(qty * unit_cost), serials=serials or None,
                              attachment_ids=attachment_ids,
                              source_ref={"model": "DirectReceipt", "label": reason})
        out.append(m)
    return out


# ------------------------------------------------------------------ stock requests
REQUEST_STATUS_LABEL = {"requested": "Waiting for the store", "fulfilled": "Handed over", "declined": "Declined", "cancelled": "Withdrawn"}


def _request(request_id: Optional[str]) -> StockRequest:
    return b.get_or_404(StockRequest, request_id, "Request")


def request_label(r: StockRequest) -> str:
    return ", ".join(f"{b.item_name(l['itemId'])} × {b.dec(l['qty']).normalize():f}" for l in r.lines)


@transaction.atomic
def request_stock(actor: User, project_id: Optional[str], input: dict) -> StockRequest:
    """Ask the store for stock on a project. No serials, no WAC, nothing reserved — it is a request, and the store
    keeper decides what actually leaves the shelf. Anyone who may request stock on the project (PM, tech) can raise one."""
    b.require(actor, "inventory.request", project_id)
    p = b.project(project_id)
    if p.stage >= 8:
        raise ApiError("This project is closed", "invalid")
    merged: dict[str, Decimal] = {}
    for l in (input.get("lines") or []):
        if not l or not l.get("itemId"):
            continue
        it = b.item(l["itemId"]); q = b.dec(l.get("qty"))
        if not q > 0:
            raise ApiError(f"{it.name}: quantity must be positive", "invalid")
        merged[it.id] = merged.get(it.id, Decimal(0)) + q
    if not merged:
        raise ApiError("Ask for at least one item", "invalid")
    at = b.now()
    needed = b.to_date(input.get("neededBy"), "needed-by date") if input.get("neededBy") else None
    r = StockRequest.objects.create(**b.maybe_id(input, StockRequest, "sr"), project=p, lines=[{"itemId": k, "qty": float(v)} for k, v in merged.items()],
                                    note=b.clean(input.get("note")) or None, needed_by=needed, status="requested",
                                    requested_by=actor, requested_at=at, movement_ids=[])
    b.log(project_id, actor, "stock_request", f"Stock requested — {request_label(r)}", r.note, {"model": "StockRequest", "id": r.id})
    return r


@transaction.atomic
def fulfil_request(actor: User, request_id: Optional[str], input: dict) -> StockRequest:
    """The store keeper hands the goods over. This IS the check (§4.13): the requester asked, a different person with
    inventory.write supplied, so each supplied line lands as a CHECKED issue — stock drops, serialised units install,
    the cost posts to the project — with no third signature. Short supply is allowed; nothing at all means decline."""
    b.require(actor, "inventory.write")
    r = _request(request_id)
    if r.status != "requested":
        raise ApiError(f"Already {REQUEST_STATUS_LABEL[r.status].lower()}", "conflict")
    if r.requested_by_id == actor.id:
        raise ApiError("You cannot fulfil your own request (segregation of duties)", "forbidden")
    loc = b.location(input.get("locationId"))
    supplied = [l for l in (input.get("lines") or []) if l and b.dec(l.get("qty")) > 0]
    if not supplied:
        raise ApiError("Nothing supplied — decline the request instead", "invalid")
    at = b.now(); made: list[StockMovement] = []; lines = [dict(l) for l in r.lines]
    note = b.clean(input.get("note")) or None
    for s in supplied:
        line = next((l for l in lines if l["itemId"] == s.get("itemId")), None)
        if line is None:
            raise ApiError(f"{b.item_name(s.get('itemId'))} was not requested", "invalid")
        qty = b.dec(s.get("qty")); asked = b.dec(line["qty"])
        if qty > asked:
            raise ApiError(f"{b.item_name(line['itemId'])}: {qty.normalize():f} supplied but only {asked.normalize():f} requested", "invalid")
        it = b.item(line["itemId"])
        avail = available(it.id, loc.id)
        if qty > avail:
            raise ApiError(f"Only {avail.normalize():f} {it.unit} of {it.name} available at {loc.name} — no negative stock", "invalid")
        serials = validate_serials(it, qty, s.get("serials"), loc.id)
        wac = wac_of(it.id)
        m = StockMovement(created_by=actor, created_at=at, item=it, movement_type="issue", qty=qty, location_from=loc, unit_cost=wac,
                          total_cost=b.round2(qty * wac), project_id=r.project_id,
                          source_ref={"model": "StockRequest", "id": r.id, "label": f"Request by {b.user_name(r.requested_by_id)}" + (f" — {r.note}" if r.note else "")},
                          serials=serials, review_status="checked", submitted_by=r.requested_by, submitted_at=at, checked_by=actor, checked_at=at,
                          check_comment=note, review_version=1)
        m.save(); made.append(m)
        line["suppliedQty"] = float(qty); line["serials"] = serials
    for l in lines:
        l.setdefault("suppliedQty", 0)
    for m in made:
        post_movement_effects(m, actor)
    r.lines = lines; r.status = "fulfilled"; r.fulfilled_by = actor; r.fulfilled_at = at; r.fulfil_note = note; r.movement_ids = [m.id for m in made]
    r.save()
    short = [l for l in lines if b.dec(l.get("suppliedQty")) < b.dec(l["qty"])]
    detail = note
    if short:
        detail = "Short: " + ", ".join(f"{b.item_name(l['itemId'])} {b.dec(l.get('suppliedQty')).normalize():f}/{b.dec(l['qty']).normalize():f}" for l in short) + (f" · {note}" if note else "")
    b.log(r.project_id, actor, "stock_request", "Stock handed over — " + ", ".join(f"{m.item.name} × {b.dec(m.qty).normalize():f}" for m in made), detail,
          {"model": "StockRequest", "id": r.id})
    return r


@transaction.atomic
def decline_request(actor: User, request_id: Optional[str], reason: Optional[str]) -> StockRequest:
    b.require(actor, "inventory.write")
    r = _request(request_id)
    if r.status != "requested":
        raise ApiError(f"Already {REQUEST_STATUS_LABEL[r.status].lower()}", "conflict")
    why = b.clean(reason)
    if not why:
        raise ApiError("Say why the request is declined", "invalid")
    r.status = "declined"; r.decline_reason = why; r.resolved_by = actor; r.resolved_at = b.now(); r.save()
    b.log(r.project_id, actor, "stock_request", f"Stock request declined — {request_label(r)}", why, {"model": "StockRequest", "id": r.id})
    return r


@transaction.atomic
def cancel_request(actor: User, request_id: Optional[str]) -> StockRequest:
    """The requester changes their mind, or the store tidies up."""
    r = _request(request_id)
    if r.status != "requested":
        raise ApiError(f"Already {REQUEST_STATUS_LABEL[r.status].lower()}", "conflict")
    if r.requested_by_id != actor.id and not rbac.can(actor, "inventory.write"):
        raise ApiError("Only the requester or the store can withdraw a request", "forbidden")
    r.status = "cancelled"; r.resolved_by = actor; r.resolved_at = b.now(); r.save()
    b.log(r.project_id, actor, "stock_request", f"Stock request withdrawn — {request_label(r)}", None, {"model": "StockRequest", "id": r.id})
    return r


# ------------------------------------------------------------------ installed on a project
# Panels first, then the rest of a solar system in build order. Mirrors report.ts INSTALLED_ORDER.
INSTALLED_ORDER = ["panel", "inverter", "battery", "meter", "ct", "ats", "cable", "mounting", "consumable", "other"]
_WATTS = re.compile(r"(\d{2,4})\s*W(?:p|att|atts)?\b", re.I)


def watts_of(name: str) -> Optional[int]:
    """Panel wattage from its name — "Jinko solar panels, 650 W", "Tiger Neo 615W", "580Wp". Mirrors report.ts wattsOf."""
    m = _WATTS.search(name or "")
    return int(m.group(1)) if m else None


def installed_on(project_id: Optional[str]) -> dict:
    """What has gone into a project: stock issued to it and checked, less checked returns, per item — the tracker's record
    of "installed" (Akanimo, 2026-11-04). Unchecked issues are counted apart; tools and PPE are left out.
    Mirrors packages/api/src/report.ts installedOn."""
    p = b.project(project_id)
    rows: dict[str, dict] = {}
    for m in (StockMovement.objects.filter(project_id=p.id, voided_at__isnull=True, movement_type__in=("issue", "return"))
              .select_related("item").order_by("created_at")):
        it = m.item
        if it.category in TOOL_CATEGORIES:
            continue
        r = rows.setdefault(it.id, {"itemId": it.id, "name": it.name, "category": it.category, "unit": it.unit, "issued": Decimal(0),
                                    "returned": Decimal(0), "pending": Decimal(0), "watts": watts_of(it.name) if it.category == "panel" else None})
        q = b.dec(m.qty)
        if m.review_status == "checked":
            r["issued" if m.movement_type == "issue" else "returned"] += q
        elif m.review_status == "pending" and m.movement_type == "issue":
            r["pending"] += q
    items = []
    for r in rows.values():
        r["net"] = r["issued"] - r["returned"]
        items.append(r)
    items.sort(key=lambda r: (INSTALLED_ORDER.index(r["category"]) if r["category"] in INSTALLED_ORDER else len(INSTALLED_ORDER), -r["net"]))
    kwp = sum((r["net"] * r["watts"] for r in items if r["watts"]), Decimal(0)) / 1000
    cap = b.dec(p.system_capacity_kwp) if p.system_capacity_kwp else None
    return {"items": items, "panelsKwp": kwp, "capacityKwp": cap}


def installed_sentence(inst: dict) -> str:
    """'13 pcs Jinko solar panels, 650 W; 2 pcs Deye inverters — panels 8.45 kWp of 40 kWp (21%)'"""
    q = lambda d: f"{b.dec(d).normalize():f}"
    parts = [f"{q(r['net'])} {r['unit']} {r['name']}" for r in inst["items"] if r["net"] > 0]
    if not parts:
        return ""
    kwp = inst["panelsKwp"]
    tail = ""
    if kwp:
        tail = f" — panels {q(round(kwp, 2))} kWp"
        if inst["capacityKwp"]:
            tail += f" of {q(inst['capacityKwp'])} kWp ({int(round(kwp / inst['capacityKwp'] * 100))}%)"
    return "; ".join(parts) + tail
