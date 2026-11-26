"""Domain models — spec §2 (RBAC), §4 (data model incl. 4.13 maker-checker, 4.15 inventory).
Shapes mirror packages/api/src/types.ts so the web app's snapshot is a straight rename (snake → camel).
String primary keys keep ids stable across mock and backend (e.g. the default warehouse is `loc_wh`)."""
from __future__ import annotations

import secrets

from django.contrib.auth.models import AbstractUser
from decimal import Decimal
from django.db import models

from .storage import attachment_path, document_path


def _nid(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(4)}"


# one named function per prefix so Django migrations can serialize the default
def id_act():
    return _nid("act")

def id_ap():
    return _nid("ap")

def id_as():
    return _nid("as")

def id_att():
    return _nid("att")

def id_ci():
    return _nid("ci")

def id_co():
    return _nid("co")

def id_com():
    return _nid("com")

def id_doc():
    return _nid("doc")

def id_ev():
    return _nid("ev")


def id_ext():
    return _nid("ext")

def id_grn():
    return _nid("grn")

def id_hse():
    return _nid("hse")

def id_iss():
    return _nid("iss")

def id_it():
    return _nid("it")

def id_loc():
    return _nid("loc")

def id_m():
    return _nid("m")

def id_mv():
    return _nid("mv")

def id_p():
    return _nid("p")
def id_inv():
    return _nid("inv")
def id_vatp():
    return _nid("vatp")

def id_pi():
    return _nid("pi")

def id_po():
    return _nid("po")

def id_qb():
    return _nid("qb")

def id_sc():
    return _nid("sc")


def id_sr():
    return _nid("sr")


def id_exp():
    return _nid("exp")


def id_nar():
    return _nid("nar")


def id_ntf():
    return _nid("ntf")

def id_u():
    return _nid("u")

def id_v():
    return _nid("v")

def id_vis():
    return _nid("vis")

def id_war():
    return _nid("war")


class Role(models.Model):
    code = models.CharField(primary_key=True, max_length=24)
    name = models.CharField(max_length=60)
    is_global = models.BooleanField(default=False, help_text="Applies to every project without a membership")

    def __str__(self):
        return self.name


class RolePermission(models.Model):
    """§2.2 matrix row — editable by Admin only."""
    role = models.ForeignKey(Role, on_delete=models.CASCADE, related_name="permissions")
    permission = models.CharField(max_length=40)

    class Meta:
        unique_together = [("role", "permission")]


class User(AbstractUser):
    id = models.CharField(primary_key=True, max_length=40, default=id_u)
    name = models.CharField(max_length=120)
    roles = models.ManyToManyField(Role, blank=True, related_name="users")

    def role_codes(self) -> list[str]:
        cached = getattr(self, "_role_codes", None)
        if cached is None:
            cached = list(self.roles.values_list("code", flat=True))
            self._role_codes = cached
        return cached

    @property
    def initials(self) -> str:
        parts = [p for p in (self.name or self.username).split(" ") if p]
        return "".join(p[0] for p in parts)[:2].upper()

    def __str__(self):
        return self.name or self.username


class Threshold(models.Model):
    """§11 defaults; versioned by effective_from (latest wins)."""
    key = models.CharField(primary_key=True, max_length=60)
    label = models.CharField(max_length=120)
    value = models.CharField(max_length=60)
    unit = models.CharField(max_length=20, blank=True)
    effective_from = models.DateField()
    updated_by = models.ForeignKey(User, null=True, on_delete=models.SET_NULL, related_name="+")


class Audit(models.Model):
    """§4 actor capture — set server-side, never from the client."""
    created_at = models.DateTimeField()
    created_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    updated_at = models.DateTimeField()
    updated_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")

    class Meta:
        abstract = True


class Voidable(models.Model):
    """§4.14 void — wrong data that was entered (and maybe checked) stops counting everywhere but stays on the
    record, struck through, with who voided it and why. Never deleted: chronology and gates keep their history."""
    voided_at = models.DateTimeField(null=True, blank=True)
    voided_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    void_reason = models.CharField(max_length=300, blank=True, null=True)

    class Meta:
        abstract = True


class Reviewable(models.Model):
    """§4.13 maker-checker. Nothing is effective until a *different* user with the module's check permission verifies it."""
    REVIEW = [("pending", "Pending"), ("checked", "Checked"), ("rejected", "Rejected")]
    review_status = models.CharField(max_length=10, choices=REVIEW, default="pending")
    submitted_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    submitted_at = models.DateTimeField()
    checked_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    checked_at = models.DateTimeField(null=True, blank=True)
    check_comment = models.TextField(blank=True, null=True)
    review_version = models.PositiveIntegerField(default=1)

    class Meta:
        abstract = True


# ------------------------------------------------------------------ projects, people, chronology, evidence
class Project(Audit):
    id = models.CharField(primary_key=True, max_length=40, default=id_p)
    code = models.CharField(max_length=20, unique=True)
    name = models.CharField(max_length=200)
    client_name = models.CharField(max_length=120)
    branch_name = models.CharField(max_length=120)
    location = models.CharField(max_length=160)
    project_type = models.CharField(max_length=20)
    system_capacity_kwp = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    stage = models.PositiveSmallIntegerField(default=0)
    rag = models.CharField(max_length=6, default="green")
    rag_reason = models.CharField(max_length=300, blank=True, null=True)
    pm = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    lead_engineer = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    # Who may record commissioning here. A techlead delegates it per site — usually to the tech who did
    # the install and holds the meter. It grants commissioning.create on THIS project only; checking is
    # unaffected, so the reading is still signed off by someone else.
    commissioning_assignee = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    # The contract is written NET of VAT. `contract_value` is the GROSS (net + VAT) and is derived in save(),
    # kept as a column so old readers keep working — but nothing should ever write it directly.
    contract_value_net = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    vat_rate = models.DecimalField(max_digits=5, decimal_places=2, default=Decimal("7.50"))
    # standard: we collect and remit · withheld_by_client: the client remits to FIRS on our behalf · exempt: zero-rated
    vat_treatment = models.CharField(max_length=20, default="standard")
    contract_value = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    # draft: the project is open but the final contract is not in hand — figures are provisional · received: signed contract received
    contract_status = models.CharField(max_length=10, default="draft")
    contract_received_on = models.DateField(null=True, blank=True)
    contract_received_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    contract_document = models.ForeignKey("Document", null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    approved_budget = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    committed = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    actual = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    stage_planned = models.JSONField(default=dict, blank=True)
    stage_actual = models.JSONField(default=dict, blank=True)
    defects_liability_end = models.DateField(null=True, blank=True)
    retention_percent = models.DecimalField(max_digits=5, decimal_places=2, default=5)
    wyre_investor_project_id = models.IntegerField(null=True, blank=True, help_text="Link to investors_project in the Wyre backend (optional)")

    @property
    def vat_amount(self) -> Decimal:
        if self.vat_treatment == "exempt" or not self.vat_rate or self.vat_rate <= 0:
            return Decimal("0.00")
        return (Decimal(self.contract_value_net) * Decimal(self.vat_rate) / 100).quantize(Decimal("0.01"))

    def save(self, *args, **kwargs):
        self.contract_value = (Decimal(self.contract_value_net) + self.vat_amount).quantize(Decimal("0.01"))
        super().save(*args, **kwargs)

    def __str__(self):
        return f"{self.code} {self.name}"


class ProjectMembership(models.Model):
    id = models.CharField(primary_key=True, max_length=40, default=id_m)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="memberships")
    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name="memberships")
    role = models.CharField(max_length=24)
    granted_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    granted_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)


class Extraction(models.Model):
    """What a model read from a file, and what it proposes. Never a record in its own right — accepting
    one calls the same service a human typing the form would call (§4.13 still applies)."""
    STATUS = [("queued", "Queued"), ("running", "Running"), ("done", "Done"), ("failed", "Failed"),
              ("accepted", "Accepted"), ("rejected", "Rejected")]

    id = models.CharField(primary_key=True, max_length=40, default=id_ext)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.CASCADE, related_name="extractions")
    source_kind = models.CharField(max_length=12)          # "document" | "attachment"
    source_id = models.CharField(max_length=40)
    target = models.CharField(max_length=24, default="document_meta")
    status = models.CharField(max_length=10, choices=STATUS, default="queued", db_index=True)
    transcript = models.TextField(blank=True)              # what the model saw, for a checker to compare against
    fields = models.JSONField(null=True, blank=True)       # the proposal
    model_name = models.CharField(max_length=60, blank=True)
    input_tokens = models.PositiveIntegerField(default=0)
    output_tokens = models.PositiveIntegerField(default=0)
    cost_usd = models.DecimalField(max_digits=10, decimal_places=6, default=0)
    error = models.TextField(blank=True)
    requested_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    requested_at = models.DateTimeField()
    finished_at = models.DateTimeField(null=True, blank=True)
    decided_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    decided_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [models.Index(fields=["status", "requested_at"])]


class ChronologyEvent(models.Model):
    """§4.2 append-only — never updated or deleted; corrections are new events."""
    id = models.CharField(primary_key=True, max_length=40, default=id_ev)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="events")
    occurred_at = models.DateTimeField(db_index=True)
    actor = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    event_type = models.CharField(max_length=30)
    summary = models.CharField(max_length=400)
    detail = models.TextField(blank=True, null=True)
    ref = models.JSONField(null=True, blank=True)
    before = models.JSONField(null=True, blank=True)
    after = models.JSONField(null=True, blank=True)


class Document(Audit, Reviewable, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_doc)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="documents")
    doc_type = models.CharField(max_length=30)
    title = models.CharField(max_length=200)
    status = models.CharField(max_length=10, default="submitted")
    issued_at = models.DateTimeField(null=True, blank=True)
    expires_at = models.DateField(null=True, blank=True)
    issuer = models.CharField(max_length=120, blank=True, null=True)
    version = models.PositiveIntegerField(default=1)
    file_name = models.CharField(max_length=200)
    size_bytes = models.BigIntegerField(default=0)
    sha256 = models.CharField(max_length=64, blank=True)
    file = models.FileField(upload_to=document_path, null=True, blank=True)


class Attachment(Reviewable, Voidable):
    """§4.11 single generic media model. originals never overwritten; sha256 stored."""
    id = models.CharField(primary_key=True, max_length=40, default=id_att)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.PROTECT, related_name="attachments")
    file_name = models.CharField(max_length=200)
    mime = models.CharField(max_length=80, default="image/jpeg")
    size_bytes = models.BigIntegerField(default=0)
    kind = models.CharField(max_length=10, default="image")
    captured_at = models.DateTimeField(null=True, blank=True)
    gps = models.JSONField(null=True, blank=True)
    sha256 = models.CharField(max_length=64)
    uploaded_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    uploaded_at = models.DateTimeField()
    linked_to = models.JSONField(null=True, blank=True)
    caption = models.CharField(max_length=300, blank=True, null=True)
    file = models.FileField(upload_to=attachment_path, null=True, blank=True)


class ClientInvoice(Audit, Reviewable, Voidable):
    """What we billed the client, what came in against it, and where its VAT stands.

    VAT status: outstanding → collected (client paid it to us; we still owe FIRS) → remitted (we paid FIRS),
    or outstanding → withheld_by_client (an oil & gas client or MDA remits on our behalf; their credit note is
    the evidence). Settling needs the paper that proves it."""
    id = models.CharField(primary_key=True, max_length=40, default=id_inv)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="client_invoices")
    invoice_number = models.CharField(max_length=40)
    issued_at = models.DateField()
    description = models.CharField(max_length=300, blank=True)
    net_amount = models.DecimalField(max_digits=18, decimal_places=2)
    vat_amount = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    gross_amount = models.DecimalField(max_digits=18, decimal_places=2)
    receipts = models.JSONField(default=list, blank=True)
    vat_status = models.CharField(max_length=20, default="outstanding")
    vat_settled_at = models.DateField(null=True, blank=True)
    vat_settled_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    vat_note = models.CharField(max_length=300, blank=True, null=True)
    vat_evidence_ids = models.JSONField(default=list, blank=True)
    attachment_ids = models.JSONField(default=list, blank=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=["project", "invoice_number"], name="uniq_invoice_number_per_project")]


class VatPayment(Audit, Reviewable, Voidable):
    """VAT paid on a project — a partial or the lot — with its receipts. Counts once Finance or a Director checks it.
    This is the only route by which VAT is settled; invoices record what was billed and received, nothing more."""
    id = models.CharField(primary_key=True, max_length=40, default=id_vatp)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="vat_payments")
    amount = models.DecimalField(max_digits=18, decimal_places=2)
    paid_on = models.DateField()
    method = models.CharField(max_length=20, default="remitted")   # remitted | withheld_by_client
    note = models.CharField(max_length=300, blank=True, null=True)
    attachment_ids = models.JSONField(default=list, blank=True)


class Approval(models.Model):
    """§4.12 — gates, POs, change orders, retention, write-offs, stock counts. Every required role must approve once; any rejection rejects."""
    id = models.CharField(primary_key=True, max_length=40, default=id_ap)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.PROTECT, related_name="approvals")
    kind = models.CharField(max_length=20)
    title = models.CharField(max_length=300)
    description = models.TextField(blank=True)
    requested_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    requested_at = models.DateTimeField()
    required_roles = models.JSONField(default=list)
    decisions = models.JSONField(default=list)
    status = models.CharField(max_length=10, default="pending")
    amount = models.DecimalField(max_digits=18, decimal_places=2, null=True, blank=True)
    target_stage = models.PositiveSmallIntegerField(null=True, blank=True)


# ------------------------------------------------------------------ Phase 2: money, assets, stock
class Vendor(models.Model):
    id = models.CharField(primary_key=True, max_length=40, default=id_v)
    name = models.CharField(max_length=160)
    category = models.CharField(max_length=80, blank=True, null=True)


class InventoryItem(models.Model):
    id = models.CharField(primary_key=True, max_length=40, default=id_it)
    sku = models.CharField(max_length=40)
    name = models.CharField(max_length=160)
    category = models.CharField(max_length=20)
    unit = models.CharField(max_length=10, default="pcs")
    is_serialised = models.BooleanField(default=False)
    reorder_level = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    reorder_qty = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    default_vendor = models.ForeignKey(Vendor, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    is_active = models.BooleanField(default=True)
    make = models.CharField(max_length=80, blank=True, null=True)
    model = models.CharField(max_length=120, blank=True, null=True)
    warranty_months = models.PositiveIntegerField(null=True, blank=True)


class StockLocation(models.Model):
    id = models.CharField(primary_key=True, max_length=40, default=id_loc)
    name = models.CharField(max_length=120)
    type = models.CharField(max_length=12)
    custodian = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    is_active = models.BooleanField(default=True)


class CostItem(Audit, Reviewable, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_ci)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="cost_items")
    category = models.CharField(max_length=20)
    label = models.CharField(max_length=200)
    planned_amount = models.DecimalField(max_digits=18, decimal_places=2)


class PurchaseOrder(Audit, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_po)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="purchase_orders")
    po_number = models.CharField(max_length=30)
    vendor = models.ForeignKey(Vendor, on_delete=models.PROTECT, related_name="+")
    status = models.CharField(max_length=20, default="pending_approval")
    raised_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    raised_at = models.DateTimeField()
    total = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    notes = models.TextField(blank=True, null=True)
    approval = models.ForeignKey(Approval, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")


class PurchaseItem(models.Model):
    id = models.CharField(primary_key=True, max_length=40, default=id_pi)
    po = models.ForeignKey(PurchaseOrder, on_delete=models.CASCADE, related_name="items")
    position = models.PositiveSmallIntegerField(default=0)
    cost_item = models.ForeignKey(CostItem, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    inventory_item = models.ForeignKey(InventoryItem, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    description = models.CharField(max_length=200)
    qty = models.DecimalField(max_digits=12, decimal_places=2)
    unit_cost = models.DecimalField(max_digits=18, decimal_places=2)
    line_total = models.DecimalField(max_digits=18, decimal_places=2)
    qty_received = models.DecimalField(max_digits=12, decimal_places=2, default=0)

    class Meta:
        ordering = ["position", "id"]


class GoodsReceipt(Audit, Reviewable, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_grn)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="goods_receipts")
    po = models.ForeignKey(PurchaseOrder, on_delete=models.PROTECT, related_name="goods_receipts")
    grn_number = models.CharField(max_length=30)
    received_at = models.DateTimeField()
    received_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    lines = models.JSONField(default=list)
    attachment_ids = models.JSONField(default=list)
    location = models.ForeignKey(StockLocation, on_delete=models.PROTECT, related_name="+")
    notes = models.TextField(blank=True, null=True)


class Asset(Audit):
    """§4.5 serial-level register."""
    id = models.CharField(primary_key=True, max_length=40, default=id_as)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.SET_NULL, related_name="assets")
    inventory_item = models.ForeignKey(InventoryItem, on_delete=models.PROTECT, related_name="assets")
    asset_type = models.CharField(max_length=12)
    make = models.CharField(max_length=80, blank=True)
    model = models.CharField(max_length=120, blank=True)
    serial = models.CharField(max_length=80, unique=True)
    unit_cost = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    vendor = models.ForeignKey(Vendor, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    purchase_item = models.ForeignKey(PurchaseItem, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    grn = models.ForeignKey(GoodsReceipt, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    install_date = models.DateTimeField(null=True, blank=True)
    location_on_site = models.CharField(max_length=120, blank=True, null=True)
    warranty_start = models.DateField(null=True, blank=True)
    warranty_end = models.DateField(null=True, blank=True)
    status = models.CharField(max_length=16, default="in_stock")
    location = models.ForeignKey(StockLocation, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")


class StockMovement(Reviewable, Voidable):
    """§4.15 append-only ledger row; qty is a magnitude, sign comes from movement_type."""
    id = models.CharField(primary_key=True, max_length=40, default=id_mv)
    item = models.ForeignKey(InventoryItem, on_delete=models.PROTECT, related_name="movements")
    movement_type = models.CharField(max_length=12)
    qty = models.DecimalField(max_digits=12, decimal_places=2)
    location_from = models.ForeignKey(StockLocation, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    location_to = models.ForeignKey(StockLocation, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    unit_cost = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    total_cost = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.PROTECT, related_name="movements")
    source_ref = models.JSONField(null=True, blank=True)
    reason = models.TextField(blank=True, null=True)
    serials = models.JSONField(null=True, blank=True)
    attachment_ids = models.JSONField(null=True, blank=True)
    created_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    created_at = models.DateTimeField(db_index=True)
    approval = models.ForeignKey(Approval, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    # Issue / return only: still installed, but the cost is not the project's — no actual posts (0017).
    off_budget = models.BooleanField(default=False)
    off_budget_note = models.TextField(blank=True, null=True)


class Actual(models.Model):
    """§4.10 unified actuals ledger — only produced by checked / approved events."""
    id = models.CharField(primary_key=True, max_length=40, default=id_act)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="actuals")
    cost_item = models.ForeignKey(CostItem, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    category = models.CharField(max_length=20)
    source = models.CharField(max_length=20)
    source_ref = models.JSONField(default=dict)
    amount = models.DecimalField(max_digits=18, decimal_places=2)
    date = models.DateTimeField()
    vendor = models.ForeignKey(Vendor, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    attachment_ids = models.JSONField(default=list)
    qb_bill_id = models.CharField(max_length=40, null=True, blank=True)
    created_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")


class ChangeOrder(Audit):
    id = models.CharField(primary_key=True, max_length=40, default=id_co)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="change_orders")
    co_number = models.CharField(max_length=20)
    title = models.CharField(max_length=200)
    reason = models.TextField()
    scope_delta = models.TextField(blank=True)
    cost_delta = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    time_delta_days = models.IntegerField(default=0)
    status = models.CharField(max_length=20, default="pending_approval")
    approval = models.ForeignKey(Approval, on_delete=models.PROTECT, related_name="+")


class Retention(models.Model):
    project = models.OneToOneField(Project, primary_key=True, on_delete=models.CASCADE, related_name="retention")
    percent = models.DecimalField(max_digits=5, decimal_places=2)
    amount_held = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    release_conditions = models.CharField(max_length=300, blank=True)
    released_at = models.DateTimeField(null=True, blank=True)
    released_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    approval = models.ForeignKey(Approval, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")


class QbBill(models.Model):
    """Synced from QuickBooks (via the Wyre backend export) — exempt from maker-checker (§4.13)."""
    id = models.CharField(primary_key=True, max_length=40, default=id_qb)
    doc_number = models.CharField(max_length=60)
    vendor_name = models.CharField(max_length=160)
    txn_date = models.DateField()
    due_date = models.DateField(null=True, blank=True)
    total_amount = models.DecimalField(max_digits=18, decimal_places=2)
    balance = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    currency = models.CharField(max_length=5, default="NGN")
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.SET_NULL, related_name="qb_bills")
    matched_po = models.ForeignKey(PurchaseOrder, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    match_status = models.CharField(max_length=10, default="unmatched")
    synced_at = models.DateTimeField()


# ------------------------------------------------------------------ Phase 3: field & quality
class SiteVisit(Audit, Reviewable, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_vis)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="visits")
    station_id = models.CharField(max_length=40, null=True, blank=True)
    visit_type = models.CharField(max_length=16)
    started_at = models.DateTimeField()
    ended_at = models.DateTimeField()
    technician_ids = models.JSONField(default=list)
    duration_hrs = models.DecimalField(max_digits=6, decimal_places=2, default=0)
    findings = models.TextField()
    actions_taken = models.TextField(blank=True)
    cost_travel = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    cost_labour = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    cost_parts = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    cost_total = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    parts = models.JSONField(default=list)
    location = models.ForeignKey(StockLocation, on_delete=models.PROTECT, related_name="+")
    attachment_ids = models.JSONField(default=list)
    issue_ids = models.JSONField(default=list)
    client_signoff = models.JSONField(null=True, blank=True)
    gps = models.JSONField(null=True, blank=True)
    offline_captured_at = models.DateTimeField(null=True, blank=True)


class Issue(Audit, Reviewable, Voidable):
    id = models.CharField(primary_key=True, max_length=40, default=id_iss)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="issues")
    station_id = models.CharField(max_length=40, null=True, blank=True)
    asset = models.ForeignKey(Asset, null=True, blank=True, on_delete=models.SET_NULL, related_name="issues")
    category = models.CharField(max_length=16)
    severity = models.CharField(max_length=10)
    title = models.CharField(max_length=200)
    description = models.TextField(blank=True)
    raised_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    raised_at = models.DateTimeField()
    source = models.CharField(max_length=20, default="manual")
    status = models.CharField(max_length=16, default="open")
    assignee = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    root_cause = models.TextField(blank=True, null=True)
    resolution = models.TextField(blank=True, null=True)
    resolved_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    resolved_at = models.DateTimeField(null=True, blank=True)
    cost_to_resolve = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    linked_visit = models.ForeignKey(SiteVisit, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    warranty_claim_id = models.CharField(max_length=40, null=True, blank=True)
    before_attachment_ids = models.JSONField(default=list)
    after_attachment_ids = models.JSONField(default=list)
    # anything added while the issue is open — progress photos, a supplier quote, a test sheet — with captions
    attachment_ids = models.JSONField(default=list)
    is_snag = models.BooleanField(default=False)
    sla_due_at = models.DateTimeField()


class CommissioningRecord(Audit, Reviewable):
    id = models.CharField(primary_key=True, max_length=40, default=id_com)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="commissionings")
    station_id = models.CharField(max_length=40, null=True, blank=True)
    date = models.DateField()
    engineer = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    result = models.CharField(max_length=12)
    notes = models.TextField(blank=True)
    items = models.JSONField(default=list)
    meter = models.JSONField(default=dict)
    client_witness = models.JSONField(null=True, blank=True)
    attachment_ids = models.JSONField(default=list)


class HseIncident(Audit, Reviewable):
    id = models.CharField(primary_key=True, max_length=40, default=id_hse)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="hse_incidents")
    visit = models.ForeignKey(SiteVisit, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    type = models.CharField(max_length=16)
    severity = models.CharField(max_length=10)
    description = models.TextField()
    actions = models.TextField(blank=True)
    occurred_at = models.DateTimeField()
    reported_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    attachment_ids = models.JSONField(default=list)


class WarrantyClaim(Audit, Reviewable):
    id = models.CharField(primary_key=True, max_length=40, default=id_war)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="warranty_claims")
    asset = models.ForeignKey(Asset, on_delete=models.PROTECT, related_name="warranty_claims")
    issue = models.ForeignKey(Issue, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    vendor = models.ForeignKey(Vendor, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    claimed_at = models.DateTimeField()
    status = models.CharField(max_length=10, default="raised")
    outcome = models.TextField(blank=True, null=True)
    cost_recovered = models.DecimalField(max_digits=18, decimal_places=2, default=0)
    notes = models.TextField(blank=True)


class Notification(models.Model):
    """§8 in-app alert. The engine is idempotent: `dedupe_key` is unique per recipient, so re-running it
    refreshes an existing alert rather than stacking duplicates, and clears ones whose condition has passed."""
    SEVERITY = [("critical", "Critical"), ("warning", "Warning"), ("info", "Info")]

    id = models.CharField(primary_key=True, max_length=40, default=id_ntf)
    recipient = models.ForeignKey(User, on_delete=models.CASCADE, related_name="notifications")
    kind = models.CharField(max_length=32)
    severity = models.CharField(max_length=10, choices=SEVERITY, default="info")
    title = models.CharField(max_length=200)
    body = models.CharField(max_length=400, blank=True)
    link = models.CharField(max_length=200, blank=True)
    project = models.ForeignKey(Project, null=True, blank=True, on_delete=models.CASCADE, related_name="notifications")
    ref = models.JSONField(null=True, blank=True)
    dedupe_key = models.CharField(max_length=160)
    created_at = models.DateTimeField()
    updated_at = models.DateTimeField()
    read_at = models.DateTimeField(null=True, blank=True)
    emailed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        unique_together = [("recipient", "dedupe_key")]
        indexes = [models.Index(fields=["recipient", "read_at"])]
        ordering = ["-created_at"]


class StockCount(Audit):
    id = models.CharField(primary_key=True, max_length=40, default=id_sc)
    location = models.ForeignKey(StockLocation, on_delete=models.PROTECT, related_name="+")
    count_date = models.DateField()
    counted_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    status = models.CharField(max_length=10, default="open")
    lines = models.JSONField(default=list)
    approval = models.ForeignKey(Approval, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    notes = models.TextField(blank=True, null=True)
    variance_value = models.DecimalField(max_digits=18, decimal_places=2, default=0)


class StockRequest(models.Model):
    """The operations team asking the store for stock on a project. Not a ledger row: nothing moves and nothing is
    reserved until the store keeper fulfils it — and that fulfilment IS the check (§4.13), because the requester and
    the person handing the goods over are already two different people. Each supplied line lands as a CHECKED issue."""
    STATUS = [("requested", "Waiting for the store"), ("fulfilled", "Handed over"), ("declined", "Declined"), ("cancelled", "Withdrawn")]
    id = models.CharField(primary_key=True, max_length=40, default=id_sr)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="stock_requests")
    lines = models.JSONField(default=list)          # [{itemId, qty, suppliedQty?, serials?}]
    note = models.TextField(blank=True, null=True)
    needed_by = models.DateField(null=True, blank=True)
    status = models.CharField(max_length=10, choices=STATUS, default="requested")
    requested_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    requested_at = models.DateTimeField(db_index=True)
    fulfilled_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    fulfilled_at = models.DateTimeField(null=True, blank=True)
    fulfil_note = models.TextField(blank=True, null=True)
    movement_ids = models.JSONField(default=list)
    decline_reason = models.TextField(blank=True, null=True)
    resolved_by = models.ForeignKey(User, null=True, blank=True, on_delete=models.PROTECT, related_name="+")
    resolved_at = models.DateTimeField(null=True, blank=True)


class Expense(Audit, Reviewable, Voidable):
    """Money spent and receipted outside a purchase order — fuel, transport, a small purchase. Logged against a budget
    line (or a category when no line fits), checked by Finance (cost.check), and only then an Actual. The receipt is
    required: an expense without one cannot be checked, so it cannot be entered."""
    id = models.CharField(primary_key=True, max_length=40, default=id_exp)
    project = models.ForeignKey(Project, on_delete=models.PROTECT, related_name="expenses")
    cost_item = models.ForeignKey(CostItem, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    category = models.CharField(max_length=20)
    amount = models.DecimalField(max_digits=18, decimal_places=2)
    spent_on = models.DateField()
    payee = models.CharField(max_length=120, blank=True, null=True)
    description = models.CharField(max_length=200)
    attachment_ids = models.JSONField(default=list)


class ProjectNarrative(models.Model):
    """The short Claude-written paragraph at the top of a project's period summary. Cached per project and window
    ("7d", "30d", "week", or "custom:<from>:<to>"): at most one is written every 48 h however often the report is
    opened (user's rule, 2026-10-26). Written from the chronology with money amounts removed."""
    STATUS = [("queued", "Queued"), ("running", "Running"), ("done", "Done"), ("failed", "Failed")]
    id = models.CharField(primary_key=True, max_length=40, default=id_nar)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="narratives")
    window_key = models.CharField(max_length=40)
    period_from = models.DateField()
    period_to = models.DateField()
    status = models.CharField(max_length=10, choices=STATUS, default="queued")
    text = models.TextField(blank=True, default="")
    error = models.CharField(max_length=300, blank=True, default="")
    model_name = models.CharField(max_length=60, blank=True, default="")
    cost_usd = models.DecimalField(max_digits=10, decimal_places=6, default=0)
    requested_by = models.ForeignKey(User, on_delete=models.PROTECT, related_name="+")
    requested_at = models.DateTimeField(db_index=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [models.Index(fields=["project", "window_key", "requested_at"])]
