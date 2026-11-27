"""Spec §4.13 maker-checker — review queue, pending counts and the check() transition with per-module side effects."""
from __future__ import annotations

from typing import Optional

from django.db import transaction
from django.utils import timezone

from .. import rbac
from ..constants import COST_CATEGORY_LABEL, DOC_TYPE_LABEL, HSE_TYPE_LABEL, MOVEMENT_LABEL, VISIT_TYPE_LABEL
from ..errors import ApiError
from ..models import (Expense, ClientInvoice, VatPayment, Actual, Attachment, CommissioningRecord, CostItem, Document, GoodsReceipt, HseIncident, Issue, SiteVisit, StockMovement, User, WarrantyClaim)
from ..rbac import CHECK_PERM
from . import base as b

MODELS = {"document": Document, "attachment": Attachment, "goods_receipt": GoodsReceipt, "stock_movement": StockMovement, "cost_item": CostItem,
          "site_visit": SiteVisit, "issue": Issue, "commissioning": CommissioningRecord, "hse": HseIncident, "warranty": WarrantyClaim, "client_invoice": ClientInvoice, "vat_payment": VatPayment,
          "expense": Expense}
MODEL_NAME = {"document": "Document", "attachment": "Attachment", "goods_receipt": "GoodsReceipt", "stock_movement": "StockMovement", "cost_item": "CostItem",
              "site_visit": "SiteVisit", "issue": "Issue", "commissioning": "CommissioningRecord", "hse": "HseIncident", "warranty": "WarrantyClaim", "client_invoice": "ClientInvoice", "vat_payment": "VatPayment",
              "expense": "Expense"}


def pending_items() -> list[dict]:
    """Every item awaiting a check, with no per-user filtering — used by the alert engine, which needs to
    decide who to tell rather than what one person can see."""
    return _collect(None)


def review_queue(user: User) -> list[dict]:
    """What this user may check: pending, not their own, and within their permissions."""
    return _collect(user)


def _collect(user: Optional[User]) -> list[dict]:
    from . import money as money_svc
    from .billing import VAT_PAYMENT_METHODS as billing_methods
    items: list[dict] = []
    escalation = int(b.threshold_num("check.escalation_days", 3)); now = timezone.now()

    def push(kind, it, project_id, title, subtitle, amount=None):
        if it.review_status != "pending" or getattr(it, "voided_at", None):
            return
        own = user is not None and it.submitted_by_id == user.id and not rbac.may_self_review(user)
        if user is not None and (own or not rbac.can(user, CHECK_PERM[kind], project_id)):
            return
        age = (now - it.submitted_at).days
        items.append({"kind": kind, "id": it.id, "projectId": project_id, "title": title, "subtitle": subtitle, "amount": None if amount is None else float(amount),
                      "submittedBy": it.submitted_by_id, "submittedAt": b.iso(it.submitted_at), "ageDays": age, "overdue": age > escalation, "item": it})

    for d in Document.objects.filter(review_status="pending"):
        push("document", d, d.project_id, d.title, DOC_TYPE_LABEL.get(d.doc_type, d.doc_type))
    for a in Attachment.objects.filter(review_status="pending"):
        push("attachment", a, a.project_id, a.caption or a.file_name, f"{a.linked_to['model']}: {a.linked_to.get('label', '')}" if a.linked_to else "Photo" if a.kind == "image" else "Video" if a.kind == "video" else "File")
    for g in GoodsReceipt.objects.filter(review_status="pending").select_related("po__vendor"):
        push("goods_receipt", g, g.project_id, f"{g.grn_number} · {g.po.vendor.name}", f"{len(g.lines)} line{'s' if len(g.lines) > 1 else ''} against {g.po.po_number}", money_svc.grn_value(g))
    # "receipt" belongs here now. Receipts used to come only from a goods receipt against an approved
    # PO, which arrives already checked — so a PENDING receipt could not exist and the queue never
    # looked for one. receive_stock (taking stock in without a PO) creates exactly that, and without
    # this line those movements are invisible to every checker, not just to the person who made them.
    for m in StockMovement.objects.filter(review_status="pending", movement_type__in=["receipt", "issue", "return", "transfer", "revaluation", "adjustment"]).select_related("item"):
        if (m.source_ref or {}).get("model") == "SiteVisit":
            continue
        sub = " · ".join(x for x in [(m.source_ref or {}).get("label", ""), "not charged to the project" if m.off_budget else ""] if x)
        push("stock_movement", m, m.project_id, movement_title(m, " · "), sub, m.total_cost)
    for c in CostItem.objects.filter(review_status="pending"):
        push("cost_item", c, c.project_id, c.label, f"Budget line · {COST_CATEGORY_LABEL[c.category]}", c.planned_amount)
    for e in Expense.objects.filter(review_status="pending"):
        n = len(e.attachment_ids or [])
        push("expense", e, e.project_id, f"Expense · {e.description}", f"{COST_CATEGORY_LABEL[e.category]} · {e.spent_on}{' · ' + e.payee if e.payee else ''} · {n} receipt{'' if n == 1 else 's'}", e.amount)
    for v in SiteVisit.objects.filter(review_status="pending"):
        techs = ", ".join(b.user_name(t) for t in v.technician_ids)
        push("site_visit", v, v.project_id, f"{VISIT_TYPE_LABEL[v.visit_type]} visit · {b.iso(v.started_at)[:10]}",
             f"{techs} · {len(v.parts)} part line{'' if len(v.parts) == 1 else 's'} · {len(v.attachment_ids)} photo{'' if len(v.attachment_ids) == 1 else 's'}", v.cost_total)
    for i in Issue.objects.filter(review_status="pending"):
        push("issue", i, i.project_id, f"{'Resolution' if i.status == 'resolved' else 'Issue report'} · {i.title}", f"{i.severity} · {i.category}{' · after photo attached' if i.status == 'resolved' else ''}", i.cost_to_resolve or None)
    for c in CommissioningRecord.objects.filter(review_status="pending"):
        push("commissioning", c, c.project_id, f"Commissioning record · {c.result}", f"{sum(1 for x in c.items if x.get('pass'))}/{len(c.items)} checklist pass · meter integrity {'pass' if all(c.meter.values()) else 'FAIL'}")
    for h in HseIncident.objects.filter(review_status="pending"):
        push("hse", h, h.project_id, f"HSE · {HSE_TYPE_LABEL[h.type]}", f"{h.severity} · {h.description[:70]}")
    for w in WarrantyClaim.objects.filter(review_status="pending").select_related("asset"):
        push("warranty", w, w.project_id, f"Warranty claim · {w.asset.serial}", f"{w.status} · {b.vendor_name(w.vendor_id)}", w.cost_recovered or None)
    for inv in ClientInvoice.objects.filter(review_status="pending").select_related("project"):
        push("client_invoice", inv, inv.project_id, f"Invoice {inv.invoice_number} · {inv.project.client_name}", f"{inv.description} · net {b.fmt(inv.net_amount)} + VAT {b.fmt(inv.vat_amount)}", inv.gross_amount)
    for v in VatPayment.objects.filter(review_status="pending"):
        push("vat_payment", v, v.project_id, f"VAT payment · {b.fmt(v.amount)}", f"{billing_methods.get(v.method, v.method)} · {v.paid_on}{' · ' + v.note if v.note else ''}", v.amount)
    return sorted(items, key=lambda x: x["submittedAt"])


def movement_title(m: StockMovement, sep: str) -> str:
    if m.movement_type == "revaluation":
        return f"{MOVEMENT_LABEL['revaluation']}{sep}{m.item.name} → {b.fmt(m.unit_cost)}"
    if m.movement_type == "adjustment":
        return f"{MOVEMENT_LABEL['adjustment']}{sep}{m.item.name} {'+' if m.location_to_id else '−'}{b.dec(m.qty).normalize():f}"
    return f"{MOVEMENT_LABEL[m.movement_type]}{sep}{m.item.name} × {b.dec(m.qty).normalize():f}"


def pending_checks(project_id: str) -> int:
    n = 0
    for kind, model in MODELS.items():
        qs = model.objects.filter(project_id=project_id, review_status="pending")
        if hasattr(model, "voided_at"):
            qs = qs.filter(voided_at__isnull=True)
        if kind == "stock_movement":
            qs = qs.exclude(movement_type="write_off")
        n += qs.count()
    return n


@transaction.atomic
def check(actor: User, kind: str, id: str, decision: str, comment: Optional[str] = None) -> None:
    from . import field as field_svc, money as money_svc, stock as stock_svc
    model = MODELS.get(kind)
    if model is None:
        raise ApiError("Unknown review kind", "invalid")
    item = b.get_or_404(model, id, "Item")
    project_id = getattr(item, "project_id", None)
    if item.review_status != "pending":
        raise ApiError("Already reviewed", "conflict")
    if item.submitted_by_id == actor.id and not rbac.may_self_review(actor):
        raise ApiError("You cannot check your own submission (segregation of duties)", "forbidden")
    b.require(actor, CHECK_PERM[kind], project_id)
    if decision not in ("checked", "rejected"):
        raise ApiError("Decision must be checked or rejected", "invalid")
    note = b.clean(comment) or None
    if decision == "rejected" and not note:
        raise ApiError("A comment is required to reject", "invalid")
    at = b.now(); ok = decision == "checked"
    item.review_status = decision; item.checked_by = actor; item.checked_at = at; item.check_comment = note
    label = ""
    if kind == "document":
        item.status = "approved" if ok else "submitted"; b.stamp(item, actor, at); label = item.title
    elif kind == "attachment":
        label = item.caption or item.file_name
    elif kind == "cost_item":
        b.stamp(item, actor, at); label = f"budget line {item.label}"
    elif kind == "goods_receipt":
        label = item.grn_number
        item.save()
        if ok:
            money_svc.post_goods_receipt(item, actor)
    elif kind == "stock_movement":
        label = movement_title(item, " ")
        item.save()
        if ok:
            stock_svc.post_movement_effects(item, actor)
    elif kind == "site_visit":
        b.stamp(item, actor, at); label = f"{VISIT_TYPE_LABEL[item.visit_type]} visit {b.iso(item.started_at)[:10]}"
        for part in item.parts:
            m = StockMovement.objects.filter(pk=part.get("movementId"), review_status="pending").first()
            if not m:
                continue
            m.review_status = decision; m.checked_by = actor; m.checked_at = at; m.save()
            if ok:
                stock_svc.post_movement_effects(m, actor)
        if ok and b.dec(item.cost_travel) + b.dec(item.cost_labour) > 0:
            Actual.objects.create(project_id=item.project_id, category="om", source="visit", source_ref={"model": "SiteVisit", "id": item.id, "label": f"{VISIT_TYPE_LABEL[item.visit_type]} visit — travel + labour"},
                                  amount=b.dec(item.cost_travel) + b.dec(item.cost_labour), date=at, attachment_ids=item.attachment_ids, created_by=actor)
    elif kind == "issue":
        b.stamp(item, actor, at); label = item.title
        if item.status == "resolved":
            if ok:
                item.status = "closed"
                if b.dec(item.cost_to_resolve) > 0:
                    Actual.objects.create(project_id=item.project_id, category="om", source="issue", source_ref={"model": "Issue", "id": item.id, "label": f"Issue resolved — {item.title}"},
                                          amount=item.cost_to_resolve, date=at, attachment_ids=item.after_attachment_ids, created_by=actor)
            else:
                item.status = "in_progress"; item.resolved_at = None; item.resolved_by = None
        elif not ok:
            item.status = "wont_fix"
    elif kind == "expense":
        b.stamp(item, actor, at); label = f"expense {b.fmt(item.amount)} · {item.description}"
        if ok:
            Actual.objects.create(project_id=item.project_id, cost_item_id=item.cost_item_id, category=item.category, source="expense",
                                  source_ref={"model": "Expense", "id": item.id, "label": item.description + (f" — {item.payee}" if item.payee else "")},
                                  amount=item.amount, date=b.to_dt(item.spent_on.isoformat(), "date"), attachment_ids=item.attachment_ids or [], created_by=actor)
    elif kind == "commissioning":
        b.stamp(item, actor, at); label = f"commissioning record ({item.result})"
        item.save()
        if ok and item.result != "fail":
            field_svc.emit_commissioning_evidence(item, actor)
    elif kind == "vat_payment":
        b.stamp(item, actor, at); label = f"VAT payment {b.fmt(item.amount)}"
    elif kind == "client_invoice":
        b.stamp(item, actor, at); label = f"invoice {item.invoice_number} · {b.fmt(item.gross_amount)} gross"
    elif kind == "hse":
        b.stamp(item, actor, at); label = f"HSE {HSE_TYPE_LABEL[item.type]}"
    elif kind == "warranty":
        b.stamp(item, actor, at); label = f"warranty claim {item.asset.serial}"
        if ok and b.dec(item.cost_recovered) > 0 and item.status in ("accepted", "refunded", "replaced") and not Actual.objects.filter(source_ref__id=item.id).exists():
            Actual.objects.create(project_id=item.project_id, category="om", source="warranty", source_ref={"model": "WarrantyClaim", "id": item.id, "label": f"Warranty recovery — {b.vendor_name(item.vendor_id)}"},
                                  amount=-b.dec(item.cost_recovered), date=at, attachment_ids=[], created_by=actor)
    item.save()
    b.log(project_id, actor, "check_passed" if ok else "check_rejected", f"{'Checked' if ok else 'Rejected'}: {label}", note, {"model": MODEL_NAME[kind], "id": id})
