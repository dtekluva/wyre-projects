"""Port of packages/api/test/flow.test.mjs — the governance rules, exercised against the real database."""
from __future__ import annotations

from decimal import Decimal

from django.core.management import call_command
from django.test import TestCase
from django.utils import timezone
from rest_framework.test import APIClient

from tracker.errors import ApiError
from tracker.models import Actual, Approval, Asset, Attachment, ChronologyEvent, CostItem, Document, Issue, Project, PurchaseOrder, Role, StockCount, StockLocation, StockMovement, User
from tracker import rbac, serializers
from tracker.services import alerts, approvals, billing, documents, field, gates, money, projects, recon, review, stock, tools, voiding
from tracker.services.base import dec


class RulesTest(TestCase):
    @classmethod
    def setUpTestData(cls):
        call_command("seed_demo", verbosity=0)
        cls.u = {u.id: u for u in User.objects.all()}

    def err(self, code, fn, *a, **k):
        with self.assertRaises(ApiError) as cm:
            fn(*a, **k)
        self.assertEqual(cm.exception.code, code, cm.exception.message)
        return cm.exception

    # ---------------------------------------------------------------- PO → GRN → stock (WAC) → issue
    def test_po_grn_wac_issue_flow(self):
        u = self.u; m0 = money.money("p1")
        self.assertEqual(stock.balance_of("it_mccb")["qtyOnHand"], 0)
        po = money.create_po(u["u_pm1"], "p1", {"vendorId": "v_dixsen", "items": [{"inventoryItemId": "it_mccb", "description": "Schneider NSX 250A MCCB", "qty": 2, "unitCost": 180000}]})
        self.assertEqual(po.status, "pending_approval"); self.assertEqual(dec(po.total), 360000)
        ap = po.approval
        self.assertEqual(ap.required_roles, ["finance"])
        self.err("forbidden", approvals.decide, u["u_pm1"], ap.id, "approved")
        self.err("forbidden", approvals.decide, u["u_ft1"], ap.id, "approved")
        approvals.decide(u["u_fin"], ap.id, "approved")
        po.refresh_from_db(); self.assertEqual(po.status, "approved")
        self.assertEqual(money.money("p1")["committed"], m0["committed"] + 360000)
        pi = po.items.first()
        self.err("invalid", money.receive_goods, u["u_sk"], po.id, {"attachmentIds": [], "lines": [{"purchaseItemId": pi.id, "qty": 2}]})
        self.err("invalid", money.receive_goods, u["u_sk"], po.id, {"attachmentIds": ["x"], "lines": [{"purchaseItemId": pi.id, "qty": 3}]})
        grn = money.receive_goods(u["u_sk"], po.id, {"attachmentIds": ["att-x"], "lines": [{"purchaseItemId": pi.id, "qty": 2}]})
        self.assertEqual(grn.review_status, "pending"); self.assertEqual(stock.balance_of("it_mccb")["qtyOnHand"], 0)
        self.err("forbidden", review.check, u["u_sk"], "goods_receipt", grn.id, "checked")
        self.err("forbidden", review.check, u["u_ft1"], "goods_receipt", grn.id, "checked")
        review.check(u["u_pm1"], "goods_receipt", grn.id, "checked")
        bal = stock.balance_of("it_mccb"); self.assertEqual(bal["qtyOnHand"], 2); self.assertEqual(bal["wacUnitCost"], 180000)
        po.refresh_from_db(); self.assertEqual(po.status, "delivered")
        self.assertEqual(money.money("p1")["actual"], m0["actual"], "stock receipt does NOT post an actual")
        po2 = money.create_po(u["u_pm1"], "p1", {"vendorId": "v_dixsen", "items": [{"inventoryItemId": "it_mccb", "description": "MCCB", "qty": 2, "unitCost": 200000}]})
        approvals.decide(u["u_fin"], po2.approval_id, "approved")
        grn2 = money.receive_goods(u["u_sk"], po2.id, {"attachmentIds": ["att-y"], "lines": [{"purchaseItemId": po2.items.first().id, "qty": 2}]})
        review.check(u["u_pm1"], "goods_receipt", grn2.id, "checked")
        bal = stock.balance_of("it_mccb"); self.assertEqual(bal["qtyOnHand"], 4); self.assertEqual(bal["wacUnitCost"], 190000, "WAC = (2×180k + 2×200k)/4")
        # issue at WAC → actual on check; no negative stock
        self.err("invalid", stock.issue_stock, u["u_sk"], {"itemId": "it_mccb", "qty": 5, "projectId": "p1"})
        iss = stock.issue_stock(u["u_sk"], {"itemId": "it_mccb", "qty": 3, "projectId": "p1"})
        self.assertEqual(dec(iss.unit_cost), 190000); self.assertEqual(stock.available("it_mccb"), 1)
        self.err("forbidden", review.check, u["u_sk"], "stock_movement", iss.id, "checked")
        a0 = money.money("p1")["actual"]
        review.check(u["u_pm1"], "stock_movement", iss.id, "checked")
        self.assertEqual(money.money("p1")["actual"], a0 + 570000)
        self.assertEqual(stock.balance_of("it_mccb")["qtyOnHand"], 1)

    def test_serialised_issue_and_director_threshold(self):
        u = self.u
        self.err("invalid", stock.issue_stock, u["u_sk"], {"itemId": "it_panel", "qty": 2, "projectId": "p2", "serials": ["JKM26-0001"]})  # 0001 already installed on p1
        free = stock.in_stock_serials("it_panel")
        self.assertTrue(len(free) >= 2)
        mv = stock.issue_stock(u["u_sk"], {"itemId": "it_panel", "qty": 2, "projectId": "p2", "serials": free[:2]})
        self.assertEqual(mv.serials, free[:2])
        self.assertNotIn(free[0], stock.in_stock_serials("it_panel"), "reserved serial is no longer offered")
        review.check(u["u_pm1"], "stock_movement", mv.id, "checked")
        a = Asset.objects.get(serial=free[0]); self.assertEqual(a.status, "installed"); self.assertEqual(a.project_id, "p2"); self.assertIsNotNone(a.warranty_end)
        big = money.create_po(u["u_pm1"], "p2", {"vendorId": "v_fouani", "items": [{"inventoryItemId": "it_inv80", "description": "Deye SUN-80K", "qty": 1, "unitCost": 12_200_000}]})
        self.assertEqual(big.approval.required_roles, ["finance", "director"])
        approvals.decide(u["u_fin"], big.approval_id, "approved")
        big.refresh_from_db(); self.assertEqual(big.status, "pending_approval", "still waiting for Director")
        self.err("forbidden", approvals.decide, u["u_fin"], big.approval_id, "approved")
        approvals.decide(u["u_dir"], big.approval_id, "approved")
        big.refresh_from_db(); self.assertEqual(big.status, "approved")

    def test_change_order_retention_writeoff(self):
        u = self.u
        p = Project.objects.get(pk="p1"); b0 = dec(p.approved_budget)
        co = money.raise_change_order(u["u_pm1"], "p1", {"title": "Extra CT", "reason": "Client asked", "scopeDelta": "+1 CT", "costDelta": 250000, "timeDeltaDays": 1})
        self.assertEqual(co.approval.required_roles, ["finance"])
        approvals.decide(u["u_fin"], co.approval_id, "approved")
        p.refresh_from_db(); self.assertEqual(dec(p.approved_budget), b0 + 250000)
        big = money.raise_change_order(u["u_pm1"], "p1", {"title": "Big", "reason": "Scope", "scopeDelta": "", "costDelta": 6_000_000, "timeDeltaDays": 5})
        self.assertEqual(big.approval.required_roles, ["finance", "director"])
        self.err("invalid", approvals.decide, u["u_fin"], big.approval_id, "rejected")  # comment required
        approvals.decide(u["u_fin"], big.approval_id, "rejected", "Not in budget")
        big.refresh_from_db(); self.assertEqual(big.status, "rejected")
        # retention
        self.err("conflict", money.request_retention_release, u["u_fin"], "p1")  # stage 4: nothing held
        ap = money.request_retention_release(u["u_fin"], "p4")
        self.assertEqual(ap.required_roles, ["director"], "Finance requester → Director only")
        approvals.decide(u["u_dir"], ap.id, "approved")
        self.assertIsNotNone(money.retention(Project.objects.get(pk="p4"))["releasedAt"])
        # write-off
        self.err("invalid", stock.write_off, u["u_sk"], {"itemId": "it_mc4", "qty": 5, "reason": "", "attachmentIds": ["a"]})
        self.err("invalid", stock.write_off, u["u_sk"], {"itemId": "it_mc4", "qty": 5, "reason": "Lost", "attachmentIds": []})
        wo = stock.write_off(u["u_sk"], {"itemId": "it_mc4", "qty": 5, "reason": "Lost in transit", "attachmentIds": ["att3"]})
        self.assertEqual(wo.approval.required_roles, ["finance"])
        q0 = stock.balance_of("it_mc4")["qtyOnHand"]
        self.err("forbidden", approvals.decide, u["u_sk"], wo.approval_id, "approved")
        approvals.decide(u["u_fin"], wo.approval_id, "approved")
        self.assertEqual(stock.balance_of("it_mc4")["qtyOnHand"], q0 - 5)
        self.err("forbidden", stock.write_off, u["u_pm1"], {"itemId": "it_mc4", "qty": 1, "reason": "x", "attachmentIds": ["a"]})

    # ---------------------------------------------------------------- maker-checker, gates, approvals
    def test_maker_checker_and_gates(self):
        u = self.u
        doc = documents.add_document(u["u_pm1"], "p7", {"docType": "roi_model", "title": "Edic ROI"})
        self.assertEqual(doc.review_status, "pending")
        self.err("forbidden", review.check, u["u_pm1"], "document", doc.id, "checked")
        self.err("forbidden", review.check, u["u_ft1"], "document", doc.id, "checked")
        self.err("invalid", review.check, u["u_le2"], "document", doc.id, "rejected")
        g = gates.gate_status("p7"); self.assertFalse(g["ready"])
        # Incomplete evidence no longer blocks the request (2026-09-20) — the checklist still reports
        # what is outstanding, and the approver decides. Coverage for that lives in
        # test_accounts.GateWithoutCompleteEvidenceTest; here we finish the evidence and carry on.
        review.check(u["u_le2"], "document", doc.id, "checked")
        sizing = Document.objects.get(project_id="p7", doc_type="sizing")
        review.check(u["u_dir"], "document", sizing.id, "checked")  # Director checks globally; u_le1 is not on p7
        g = gates.gate_status("p7"); self.assertTrue(g["ready"])
        # techlead holds gate.request (it absorbed pm), so u_le2 may request here; a tech still may not
        self.err("forbidden", gates.request_gate, u["u_ft1"], "p7")
        ap = gates.request_gate(u["u_pm1"], "p7")
        # a gate now lists the three roles trusted to move a project on, and any ONE of them is enough
        self.assertEqual(sorted(ap.required_roles), ["director", "finance", "techlead"])
        self.err("conflict", gates.request_gate, u["u_pm1"], "p7")
        # Finance may now sign a gate off — it used to be refused — and one signature is the whole
        # requirement, so the project moves on without waiting for the other two.
        self.err("forbidden", approvals.decide, u["u_ft1"], ap.id, "approved")   # a tech still cannot
        approvals.decide(u["u_fin"], ap.id, "approved")
        p = Project.objects.get(pk="p7"); self.assertEqual(p.stage, 1); self.assertIn("1", p.stage_actual)
        self.assertTrue(any(i["kind"] == "document" for i in review.review_queue(u["u_le1"])))
        self.assertEqual(review.review_queue(u["u_ft1"]), [], "field tech has no check permissions")

    def test_create_project(self):
        u = self.u
        base = {"name": "Test Client HQ — 50 kWp Solar", "clientName": "Test Client", "branchName": "HQ", "location": "Yaba, Lagos", "projectType": "solar_battery", "systemCapacityKwp": 50,
                "contractValue": 48_000_000, "approvedBudget": 41_000_000, "pmId": "u_pm2", "leadEngineerId": "u_le1", "proposalDueDate": "2026-10-01"}
        self.err("forbidden", projects.create_project, u["u_ft1"], base)
        self.err("forbidden", projects.create_project, u["u_fin"], base)
        self.err("invalid", projects.create_project, u["u_pm1"], {**base, "name": " "})
        # pm + lead_engineer merged into techlead, so u_le1 is a valid owner. A tech is not.
        self.err("invalid", projects.create_project, u["u_pm1"], {**base, "pmId": "u_ft1"})
        self.err("invalid", projects.create_project, u["u_pm1"], {**base, "leadEngineerId": "u_sk"})
        self.err("invalid", projects.create_project, u["u_pm1"], {**base, "approvedBudget": 60_000_000})
        n = Project.objects.count()
        p = projects.create_project(u["u_pm1"], base)
        self.assertEqual(Project.objects.count(), n + 1); self.assertEqual(p.stage, 0); self.assertEqual(p.code, "WYR-2026-006")
        self.assertEqual(dec(p.retention_percent), 5); self.assertEqual(p.stage_planned, {"0": "2026-10-01"})
        roles = sorted(f"{m.user_id}:{m.role}" for m in p.memberships.all()); self.assertEqual(roles, ["u_le1:techlead", "u_pm2:techlead"])
        self.assertIn(p.id, projects.visible_project_ids(u["u_ft1"]), "portfolio is company-wide — everyone sees it")
        self.assertIn(p.id, projects.my_project_ids(u["u_pm2"])); self.assertNotIn(p.id, projects.my_project_ids(u["u_ft1"]), "assignment is recorded even though it no longer gates access")
        i = field.raise_issue(u["u_ft1"], p.id, {"category": "other", "severity": "low", "title": "Company-wide roles", "description": "", "beforeAttachmentIds": ["att1"]})
        self.assertEqual(i.project_id, p.id, "roles apply company-wide, so an unassigned tech can still work on it")
        self.err("forbidden", review.check, u["u_ft1"], "issue", i.id, "checked")  # but never their own submission
        self.err("forbidden", money.create_po, u["u_ft1"], p.id, {"vendorId": "v_dixsen", "items": [{"description": "x", "qty": 1, "unitCost": 1}]})
        self.assertTrue(p.events.filter(event_type="project_created", actor=u["u_pm1"]).exists())
        self.err("conflict", projects.create_project, u["u_admin"], base)

    # ---------------------------------------------------------------- field
    def test_visits_issues_commissioning(self):
        u = self.u
        self.err("invalid", field.log_visit, u["u_ft1"], "p4", {"visitType": "routine", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T11:00:00Z", "findings": "ok", "actionsTaken": "", "costTravel": 0, "costLabour": 0, "attachmentIds": []})
        avail = stock.available("it_mc4", "loc_van1")
        self.err("invalid", field.log_visit, u["u_ft1"], "p4", {"visitType": "routine", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T11:00:00Z", "findings": "ok", "actionsTaken": "", "costTravel": 0, "costLabour": 0,
                                                            "attachmentIds": ["a"], "locationId": "loc_van1", "parts": [{"itemId": "it_mc4", "qty": float(avail) + 1}]})
        v = field.log_visit(u["u_ft1"], "p4", {"visitType": "routine", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T11:30:00Z", "findings": "Panels cleaned", "actionsTaken": "Cleaned", "costTravel": 10000, "costLabour": 15000,
                                              "attachmentIds": ["a"], "locationId": "loc_van1", "parts": [{"itemId": "it_mc4", "qty": 2}]})
        self.assertEqual(dec(v.duration_hrs), Decimal("2.5")); self.assertEqual(len(v.parts), 1); self.assertEqual(dec(v.cost_total), 25000 + 2 * 1500)
        a0 = money.money("p4")["actual"]
        self.err("forbidden", review.check, u["u_ft1"], "site_visit", v.id, "checked")
        review.check(u["u_pm2"], "site_visit", v.id, "checked")
        self.assertEqual(money.money("p4")["actual"], a0 + 25000 + 3000, "travel+labour and parts post on check")
        self.assertEqual(StockMovement.objects.get(pk=v.parts[0]["movementId"]).review_status, "checked")
        # issues with SLA
        self.err("invalid", field.raise_issue, u["u_ft1"], "p4", {"category": "electrical", "severity": "high", "title": "x", "description": "", "beforeAttachmentIds": []})
        i = field.raise_issue(u["u_ft1"], "p4", {"category": "electrical", "severity": "critical", "title": "Inverter down", "description": "F12", "beforeAttachmentIds": ["b"]})
        self.assertEqual((i.sla_due_at - i.raised_at).total_seconds(), 24 * 3600)
        field.set_issue_status(u["u_ft1"], i.id, "in_progress", "u_ft1")
        self.err("invalid", field.resolve_issue, u["u_ft1"], i.id, {"rootCause": "x", "resolution": "fixed", "afterAttachmentIds": []})
        field.resolve_issue(u["u_ft1"], i.id, {"rootCause": "Loose lug", "resolution": "Re-terminated", "afterAttachmentIds": ["c"], "costToResolve": 5000})
        i.refresh_from_db(); self.assertEqual(i.status, "resolved"); self.assertEqual(i.review_version, 2)
        self.err("conflict", field.set_issue_status, u["u_ft1"], i.id, "in_progress")
        review.check(u["u_pm2"], "issue", i.id, "checked")
        i.refresh_from_db(); self.assertEqual(i.status, "closed")
        # commissioning → gate-5 evidence
        items = [{"key": t["key"], "pass": True} for t in __import__("tracker.constants", fromlist=["COMMISSIONING_TEMPLATE"]).COMMISSIONING_TEMPLATE]
        self.err("invalid", field.create_commissioning, u["u_le1"], "p1", {"date": "2026-09-10", "result": "pass", "notes": "", "items": items[:-1], "meter": {}, "attachmentIds": ["a"]})
        c = field.create_commissioning(u["u_le1"], "p1", {"date": "2026-09-10", "result": "pass", "notes": "ok", "items": items, "meter": {"serialAscii": True, "ctRatioVerified": True, "firstLiveReading": True, "historicalOk": True},
                                                          "clientWitness": {"name": "Client", "signatureAttachmentId": "sig"}, "attachmentIds": ["a"]})
        # delegation: a techlead may hand commissioning to anyone for THIS site, including a tech
        self.err("forbidden", projects.assign_commissioning, u["u_ft1"], "p1", "u_ft1")
        self.assertFalse(rbac.can(u["u_ft1"], "commissioning.create", "p1"))
        projects.assign_commissioning(u["u_pm1"], "p1", "u_ft1")
        self.assertTrue(rbac.can(u["u_ft1"], "commissioning.create", "p1"), "assigned tech may record here")
        self.assertFalse(rbac.can(u["u_ft1"], "commissioning.create", "p2"), "but only on that project")
        self.assertFalse(rbac.can(u["u_ft1"], "commissioning.check", "p1"), "and still cannot check one")
        projects.assign_commissioning(u["u_pm1"], "p1", None)
        self.assertFalse(rbac.can(u["u_ft1"], "commissioning.create", "p1"), "clearing takes it away")
        self.err("forbidden", review.check, u["u_le1"], "commissioning", c.id, "checked")  # cannot check own
        self.err("forbidden", review.check, u["u_ft1"], "commissioning", c.id, "checked")  # tech has no check perm
        review.check(u["u_dir"], "commissioning", c.id, "checked")
        for t in ("commissioning_record", "meter_integrity", "client_witness", "commissioning_photos"):
            self.assertTrue(Document.objects.filter(project_id="p1", doc_type=t, review_status="checked").exists(), t)
        # warranty
        self.err("invalid", field.raise_warranty_claim, u["u_le2"], "p4", {"assetId": "nope", "notes": ""})
        w = field.raise_warranty_claim(u["u_le2"], "p4", {"assetId": Asset.objects.get(serial="DBAT-0032").id, "notes": "Cell imbalance"})
        field.update_warranty_claim(u["u_le2"], w.id, {"status": "refunded", "outcome": "Refund", "costRecovered": 120000})
        p4a = money.money("p4")["actual"]
        review.check(u["u_pm2"], "warranty", w.id, "checked")
        self.assertEqual(money.money("p4")["actual"], p4a - 120000, "checked refund credits the project")

    def test_stock_count_and_transfer(self):
        u = self.u
        self.err("invalid", stock.submit_count, u["u_sk"], "sc1")
        sc = StockCount.objects.get(pk="sc1")
        stock.enter_count(u["u_sk"], "sc1", [{"itemId": l["itemId"], "countedQty": l["expectedQty"]} for l in sc.lines if l["countedQty"] is None])
        self.err("invalid", stock.submit_count, u["u_sk"], "sc1")  # +2 fuses without a note
        stock.enter_count(u["u_sk"], "sc1", [{"itemId": "it_fuse", "countedQty": 52, "note": "found 2 in returns bin"}])
        ap = stock.submit_count(u["u_sk"], "sc1"); self.assertEqual(ap.required_roles, ["finance"])
        mc4 = stock.balance_of("it_mc4", "loc_wh")["qtyOnHand"]; fuse = stock.balance_of("it_fuse", "loc_wh")["qtyOnHand"]
        self.err("forbidden", approvals.decide, u["u_sk"], ap.id, "approved")
        approvals.decide(u["u_fin"], ap.id, "approved")
        self.assertEqual(StockCount.objects.get(pk="sc1").status, "approved")
        self.assertEqual(stock.balance_of("it_mc4", "loc_wh")["qtyOnHand"], mc4 - 8); self.assertEqual(stock.balance_of("it_fuse", "loc_wh")["qtyOnHand"], fuse + 2)
        self.err("forbidden", stock.transfer_stock, u["u_pm1"], {"itemId": "it_mc4", "qty": 1, "fromId": "loc_wh", "toId": "loc_van1"})
        t = stock.transfer_stock(u["u_sk"], {"itemId": "it_mc4", "qty": 10, "fromId": "loc_wh", "toId": "loc_van1"})
        van = stock.balance_of("it_mc4", "loc_van1")["qtyOnHand"]
        review.check(u["u_fin"], "stock_movement", t.id, "checked")
        self.assertEqual(stock.balance_of("it_mc4", "loc_van1")["qtyOnHand"], van + 10)

    def test_reconciliation(self):
        u = self.u
        bills = {b["id"]: b for b in recon.list_qb_bills()}
        self.assertEqual(bills["qb3"]["confidence"], "matched"); self.assertEqual(bills["qb5"]["confidence"], "unmatched")
        self.err("forbidden", recon.match_bill, u["u_pm1"], "qb1", "po5")
        recon.match_bill(u["u_fin"], "qb1", "po5")
        self.assertEqual({b["id"]: b for b in recon.list_qb_bills()}["qb1"]["confidence"], "matched")

    # ---------------------------------------------------------------- HTTP surface
    def test_http_snapshot_and_commands(self):
        c = APIClient()
        r = c.post("/api/v1/auth/token/", {"username": "kunle.adebayo", "password": "wyre-demo-2026"}, format="json")
        self.assertEqual(r.status_code, 200, r.content); tok = r.json()["access"]; self.assertEqual(r.json()["user"]["roles"], ["techlead"])
        self.assertEqual(c.get("/api/v1/snapshot/").status_code, 401)
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {tok}")
        snap = c.get("/api/v1/snapshot/").json()
        self.assertEqual(len(snap["projects"]), Project.objects.count(), "portfolio is company-wide")
        self.assertEqual(snap["qbBills"], [], "no recon.read → no bills")
        self.assertTrue(snap["purchaseOrders"], "a PM holds money.read, so budgets come through")
        r = c.post("/api/v1/commands/addDocument/", {"projectId": "p1", "input": {"docType": "progress_photos", "title": "Week 4 photos"}}, format="json")
        self.assertEqual(r.status_code, 200, r.content); body = r.json()
        self.assertEqual(body["result"]["reviewStatus"], "pending"); self.assertEqual(body["result"]["createdBy"], "u_pm1")
        self.assertTrue(any(d["id"] == body["result"]["id"] for d in body["snapshot"]["documents"]))
        r = c.post("/api/v1/commands/check/", {"kind": "document", "id": body["result"]["id"], "decision": "checked"}, format="json")
        self.assertEqual(r.status_code, 403); self.assertEqual(r.json()["code"], "forbidden")
        r = c.post("/api/v1/commands/createPO/", {"projectId": "p3", "input": {"vendorId": "v_dixsen", "items": []}}, format="json")
        self.assertEqual(r.status_code, 400, "a PM may raise a PO on any project; this one fails only on empty lines")
        r = c.post("/api/v1/commands/decide/", {"approvalId": "ap1", "decision": "approved"}, format="json")
        self.assertEqual(r.status_code, 403, "but a PM still cannot approve a gate — the matrix decides that")
        r = c.post("/api/v1/commands/nope/", {}, format="json"); self.assertEqual(r.status_code, 404)
        # multipart upload creates a real attachment with sha256
        from django.core.files.uploadedfile import SimpleUploadedFile
        f = SimpleUploadedFile("site.jpg", b"\xff\xd8\xff\xe0 fake jpeg bytes", content_type="image/jpeg")
        r = c.post("/api/v1/commands/addAttachment/?snapshot=0", {"payload": '{"projectId": "p1", "input": {"caption": "String 4"}}', "file": f}, format="multipart")
        self.assertEqual(r.status_code, 200, r.content); att = r.json()["result"]
        self.assertEqual(att["sizeBytes"], 20); self.assertEqual(len(att["sha256"]), 64); # storage-agnostic: local FileSystemStorage gives /media/attachments/…, Spaces gives a pre-signed
        # https URL with a query string. Both are content-addressed under attachments/.
        self.assertIn("attachments/", att["url"]); self.assertTrue(att["url"].split("?")[0].endswith(".jpg")); self.assertEqual(att["reviewStatus"], "pending")
        # store keeper (global) sees everything
        r = c.post("/api/v1/auth/token/", {"username": "musa.ibrahim", "password": "wyre-demo-2026"}, format="json")
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {r.json()['access']}")
        self.assertEqual(len(c.get("/api/v1/snapshot/").json()["projects"]), Project.objects.count())

    def test_tech_sees_every_project_but_no_money(self):
        """Widening visibility must not widen what the API hands out: the snapshot is gated by permission."""
        c = APIClient()
        r = c.post("/api/v1/auth/token/", {"username": "segun.alabi", "password": "wyre-demo-2026"}, format="json")
        c.credentials(HTTP_AUTHORIZATION=f"Bearer {r.json()['access']}")
        snap = c.get("/api/v1/snapshot/").json()
        self.assertEqual(len(snap["projects"]), Project.objects.count(), "sees the whole portfolio")
        for empty in ("costItems", "purchaseOrders", "actuals", "changeOrders", "retentions", "qbBills", "approvals"):
            self.assertEqual(snap[empty], [], f"field tech holds no permission for {empty}")
        self.assertTrue(snap["movements"], "but does hold inventory.read")
        self.assertTrue(snap["issues"], "and sees field records")


class ClientIdTest(TestCase):
    @classmethod
    def setUpTestData(cls):
        call_command("seed_demo", verbosity=0)

    def test_client_supplied_ids(self):
        pm = User.objects.get(pk="u_pm1")
        att = documents.add_attachment(pm, "p1", {"id": "att_0a1b2c3d", "fileName": "x.jpg"})
        self.assertEqual(att.id, "att_0a1b2c3d")
        with self.assertRaises(ApiError) as cm:
            documents.add_attachment(pm, "p1", {"id": "att_0a1b2c3d", "fileName": "y.jpg"})
        self.assertEqual(cm.exception.code, "conflict")
        with self.assertRaises(ApiError) as cm:
            documents.add_attachment(pm, "p1", {"id": "doc_0a1b2c3d", "fileName": "y.jpg"})
        self.assertEqual(cm.exception.code, "invalid", "prefix must match the model")
        with self.assertRaises(ApiError):
            documents.add_attachment(pm, "p1", {"id": "att1", "fileName": "y.jpg"})
        i = field.raise_issue(User.objects.get(pk="u_ft1"), "p1", {"id": "iss_deadbeef", "category": "other", "severity": "low", "title": "T", "description": "", "beforeAttachmentIds": [att.id]})
        self.assertEqual(i.id, "iss_deadbeef")


class VisitPhotoTest(TestCase):
    """Photos can be added to a visit after the fact; doing so to a checked record re-opens the review (§4.13)."""

    @classmethod
    def setUpTestData(cls):
        call_command("seed_demo", verbosity=0)
        cls.u = {u.id: u for u in User.objects.all()}

    def err(self, code, fn, *a, **k):
        with self.assertRaises(ApiError) as cm:
            fn(*a, **k)
        self.assertEqual(cm.exception.code, code, cm.exception.message)

    def photo(self, actor, project="p1", caption="extra"):
        return documents.add_attachment(actor, project, {"caption": caption, "fileName": "extra.jpg"}).id

    def test_add_photos_to_a_pending_visit(self):
        u = self.u
        v = field.log_visit(u["u_ft1"], "p1", {"visitType": "routine", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T11:00:00Z",
                                               "findings": "ok", "actionsTaken": "", "costTravel": 0, "costLabour": 0, "attachmentIds": [self.photo(u["u_ft1"])]})
        self.assertEqual(len(v.attachment_ids), 1)
        p2 = self.photo(u["u_ft1"], caption="second angle")
        v = field.add_visit_photos(u["u_ft1"], v.id, {"attachmentIds": [p2]})
        self.assertEqual(len(v.attachment_ids), 2)
        self.assertEqual(v.review_status, "pending")
        self.assertEqual(v.review_version, 1, "still the first submission")
        self.err("conflict", field.add_visit_photos, u["u_ft1"], v.id, {"attachmentIds": [p2]})
        self.err("invalid", field.add_visit_photos, u["u_ft1"], v.id, {"attachmentIds": []})
        self.err("invalid", field.add_visit_photos, u["u_ft1"], v.id, {"attachmentIds": [self.photo(u["u_pm2"], "p4")]})
        self.err("forbidden", field.add_visit_photos, u["u_fin"], v.id, {"attachmentIds": [self.photo(u["u_ft1"])]})

    def test_add_files_to_an_issue_at_any_stage(self):
        u = self.u
        i = field.raise_issue(u["u_ft1"], "p1", {"category": "electrical", "severity": "high", "title": "Breaker trips", "description": "d",
                                                  "beforeAttachmentIds": [self.photo(u["u_ft1"], caption="before")]})
        self.assertEqual(i.attachment_ids, [])
        quote = self.photo(u["u_ft1"], caption="supplier quote")
        i = field.add_issue_photos(u["u_ft1"], i.id, {"attachmentIds": [quote]})
        self.assertEqual(i.attachment_ids, [quote])
        self.assertEqual(i.review_status, "pending"); self.assertEqual(i.review_version, 1, "still the first submission")
        field.set_issue_status(u["u_ft1"], i.id, "awaiting_parts", None)
        i = field.add_issue_photos(u["u_ft1"], i.id, {"attachmentIds": [self.photo(u["u_ft1"], caption="parts arrived")]})
        self.assertEqual(len(i.attachment_ids), 2, "files can be added in any status")
        self.err("conflict", field.add_issue_photos, u["u_ft1"], i.id, {"attachmentIds": [quote]})
        self.err("conflict", field.add_issue_photos, u["u_ft1"], i.id, {"attachmentIds": i.before_attachment_ids}, )
        self.err("invalid", field.add_issue_photos, u["u_ft1"], i.id, {"attachmentIds": []})
        self.err("invalid", field.add_issue_photos, u["u_ft1"], i.id, {"attachmentIds": [self.photo(u["u_pm2"], "p4")]})
        self.err("forbidden", field.add_issue_photos, u["u_fin"], i.id, {"attachmentIds": [self.photo(u["u_ft1"])]})

    def test_adding_to_a_checked_issue_reopens_the_review(self):
        u = self.u
        i = field.raise_issue(u["u_ft1"], "p1", {"category": "mechanical", "severity": "low", "title": "Loose rail", "description": "d",
                                                  "beforeAttachmentIds": [self.photo(u["u_ft1"])]})
        review.check(u["u_pm1"], "issue", i.id, "checked")
        i.refresh_from_db(); self.assertEqual(i.review_status, "checked")
        i = field.add_issue_photos(u["u_ft1"], i.id, {"attachmentIds": [self.photo(u["u_ft1"], caption="late evidence")]})
        self.assertEqual(i.review_status, "pending", "a checked record that is edited goes back for review")
        self.assertEqual(i.review_version, 2); self.assertIsNone(i.checked_by)
        self.assertTrue(any("re-entered review" in e.summary for e in i.project.events.all()))

    # ---------------------------------------------------------------- VAT & client billing
    def test_contract_is_net_and_vat_is_derived(self):
        u = self.u
        p = Project.objects.get(pk="p1")
        self.assertEqual(dec(p.contract_value), dec(p.contract_value_net) + p.vat_amount, "gross = net + VAT")
        self.assertEqual(p.vat_amount, (dec(p.contract_value_net) * Decimal("7.5") / 100).quantize(Decimal("0.01")))
        np_ = projects.create_project(u["u_pm1"], {"name": "VAT job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                  "contractValueNet": 1_000_000, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        self.assertEqual(dec(np_.contract_value_net), 1_000_000); self.assertEqual(np_.vat_amount, Decimal("75000.00")); self.assertEqual(dec(np_.contract_value), Decimal("1075000.00"))
        ex = projects.create_project(u["u_pm1"], {"name": "Exempt job", "clientName": "NGO", "branchName": "S", "location": "Abuja", "projectType": "solar_battery",
                                                 "contractValueNet": 500_000, "vatTreatment": "exempt", "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        self.assertEqual(ex.vat_amount, 0); self.assertEqual(dec(ex.contract_value), 500_000)
        self.err("invalid", projects.create_project, u["u_pm1"], {"name": "Bad", "clientName": "x", "branchName": "x", "location": "x", "projectType": "solar_battery",
                                                                    "contractValueNet": 100, "approvedBudget": 200, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        m = money.money(np_.id)
        self.assertEqual(m["contractNet"], 1_000_000); self.assertEqual(m["vatDue"], 75_000); self.assertEqual(m["vatOutstanding"], 75_000)
        self.assertEqual(np_.contract_status, "draft")
        self.err("forbidden", billing.update_commercials, u["u_ft1"], np_.id, {"contractValueNet": 2_000_000})
        self.err("invalid", billing.update_commercials, u["u_fin"], np_.id, {"approvedBudget": 5_000_000})
        self.err("invalid", billing.update_commercials, u["u_fin"], np_.id, {"retentionPercent": 25})
        np_ = billing.update_commercials(u["u_fin"], np_.id, {"contractValueNet": 2_000_000, "vatTreatment": "withheld_by_client", "approvedBudget": 1_500_000, "retentionPercent": 10})
        self.assertEqual(np_.vat_amount, Decimal("150000.00")); self.assertEqual(dec(np_.contract_value), Decimal("2150000.00"))
        self.assertEqual(dec(np_.approved_budget), 1_500_000); self.assertEqual(dec(np_.retention_percent), 10)
        self.assertTrue(np_.events.filter(event_type="contract_updated").exists())
        serializers.project(np_)
        self.err("forbidden", billing.set_contract_status, u["u_ft1"], np_.id, {"status": "received"})
        doc = documents.add_document(u["u_fin"], np_.id, {"docType": "contract", "title": "Signed contract", "fileName": "contract.pdf", "sizeBytes": 1})
        np_ = billing.set_contract_status(u["u_fin"], np_.id, {"status": "received", "receivedOn": "2026-09-22", "documentId": doc.id})
        self.assertEqual(np_.contract_status, "received"); self.assertEqual(np_.contract_received_on.isoformat(), "2026-09-22"); self.assertEqual(np_.contract_received_by_id, "u_fin"); self.assertEqual(np_.contract_document_id, doc.id)
        self.assertEqual(serializers.project(np_)["contractReceivedOn"], "2026-09-22")
        self.err("conflict", billing.set_contract_status, u["u_fin"], np_.id, {"status": "received"})
        self.assertTrue(np_.events.filter(event_type="contract_received").exists())
        np_ = billing.set_contract_status(u["u_fin"], np_.id, {"status": "draft"})
        self.assertEqual(np_.contract_status, "draft"); self.assertIsNone(np_.contract_received_by_id)
        signed = projects.create_project(u["u_pm1"], {"name": "Signed job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                     "contractValueNet": 100, "contractReceived": True, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        self.assertEqual(signed.contract_status, "received"); self.assertEqual(signed.contract_received_by_id, "u_pm1")
        # retention on net
        p4 = Project.objects.get(pk="p4")
        self.assertEqual(money.retention(p4)["amountHeld"], float((dec(p4.contract_value_net) * dec(p4.retention_percent) / 100).to_integral_value()))

    def test_invoice_receipt_and_vat_settlement(self):
        u = self.u
        np_ = projects.create_project(u["u_pm1"], {"name": "Billing job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                  "contractValueNet": 2_000_000, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        self.err("forbidden", billing.raise_invoice, u["u_ft1"], np_.id, {"invoiceNumber": "INV-1", "netAmount": 100})
        self.err("invalid", billing.raise_invoice, u["u_fin"], np_.id, {"invoiceNumber": "", "netAmount": 100})
        inv = billing.raise_invoice(u["u_fin"], np_.id, {"invoiceNumber": "INV-1", "description": "Mobilisation", "netAmount": 800_000})
        serializers.client_invoice(inv)  # the HTTP path serialises what the service returns — a str date here was a 500 in production
        self.assertEqual(dec(inv.vat_amount), Decimal("60000.00")); self.assertEqual(dec(inv.gross_amount), Decimal("860000.00"))
        self.assertEqual(inv.review_status, "pending"); self.assertEqual(inv.vat_status, "outstanding")
        self.err("conflict", billing.raise_invoice, u["u_fin"], np_.id, {"invoiceNumber": "inv-1", "netAmount": 1})
        self.assertEqual(money.money(np_.id)["invoicedNet"], 0, "pending invoices do not count")
        self.err("conflict", billing.record_receipt, u["u_fin"], inv.id, {"amount": 100})
        self.assertTrue(any(q["kind"] == "client_invoice" and q["id"] == inv.id for q in review.review_queue(u["u_dir"])))
        review.check(u["u_dir"], "client_invoice", inv.id, "checked")
        self.assertEqual(money.money(np_.id)["invoicedNet"], 800_000)
        self.err("invalid", billing.record_receipt, u["u_fin"], inv.id, {"amount": 900_000})
        inv = billing.record_receipt(u["u_fin"], inv.id, {"amount": 800_000, "note": "net paid, VAT withheld"})
        self.assertEqual(money.money(np_.id)["received"], 800_000)
        # VAT is paid per project, in as many payments as it takes, each checked by Finance or a Director
        self.err("forbidden", billing.record_vat_payment, u["u_ft1"], np_.id, {"amount": 1000})
        self.err("invalid", billing.record_vat_payment, u["u_fin"], np_.id, {"amount": 0})
        cn = self.photo(u["u_fin"], np_.id, caption="VAT credit note")
        vp1 = billing.record_vat_payment(u["u_fin"], np_.id, {"amount": 60_000, "method": "withheld_by_client", "note": "INV-1 VAT", "attachmentIds": [cn]})
        self.assertEqual(serializers.vat_payment(vp1)["paidOn"], vp1.paid_on.isoformat())
        self.assertEqual(vp1.review_status, "pending"); self.assertEqual(money.money(np_.id)["vatSettled"], 0); self.assertEqual(money.money(np_.id)["vatOutstanding"], 150_000)
        self.assertTrue(any(q["kind"] == "vat_payment" and q["id"] == vp1.id for q in review.review_queue(u["u_dir"])))
        review.check(u["u_dir"], "vat_payment", vp1.id, "checked")
        m = money.money(np_.id); self.assertEqual(m["vatSettled"], 60_000); self.assertEqual(m["vatOutstanding"], 90_000)
        vp2 = billing.record_vat_payment(u["u_fin"], np_.id, {"amount": 90_000, "method": "remitted", "note": "balance"})
        review.check(u["u_dir"], "vat_payment", vp2.id, "checked")
        self.assertEqual(money.money(np_.id)["vatOutstanding"], 0)
        firs = self.photo(u["u_fin"], np_.id, caption="FIRS receipt")
        vp2 = billing.add_vat_payment_receipts(u["u_fin"], vp2.id, {"attachmentIds": [firs]})
        self.assertIn(firs, vp2.attachment_ids); self.assertEqual(vp2.review_status, "pending"); self.assertEqual(vp2.review_version, 2)
        self.assertEqual(money.money(np_.id)["vatOutstanding"], 90_000, "re-entered review: stops counting until re-checked")
        self.err("conflict", billing.add_vat_payment_receipts, u["u_fin"], vp2.id, {"attachmentIds": [firs]})
        review.check(u["u_dir"], "vat_payment", vp2.id, "checked")
        self.assertEqual(money.money(np_.id)["vatOutstanding"], 0)

    def test_schedule_is_editable_after_creation(self):
        u = self.u
        sp = projects.create_project(u["u_pm1"], {"name": "Schedule job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                 "contractValueNet": 100, "pmId": "u_pm1", "leadEngineerId": "u_pm2", "proposalDueDate": "2026-10-01", "targetHandoverDate": "2027-01-15"})
        self.assertEqual(sp.stage_planned, {"0": "2026-10-01", "6": "2027-01-15"})
        self.err("invalid", projects.create_project, u["u_pm1"], {"name": "Backwards", "clientName": "x", "branchName": "x", "location": "x", "projectType": "solar_battery",
                                                                    "contractValueNet": 1, "pmId": "u_pm1", "leadEngineerId": "u_pm2", "proposalDueDate": "2026-10-01", "targetHandoverDate": "2026-09-01"})
        self.err("forbidden", projects.set_stage_plan, u["u_ft1"], sp.id, {"planned": {"1": "2026-10-20"}})
        self.err("invalid", projects.set_stage_plan, u["u_pm1"], sp.id, {"planned": {"1": "2026-09-01"}})
        self.err("invalid", projects.set_stage_plan, u["u_pm1"], sp.id, {"planned": {"0": "2026-10-01"}})
        sp = projects.set_stage_plan(u["u_pm1"], sp.id, {"planned": {"1": "2026-10-20", "2": "2026-11-10", "4": "2026-12-20"}})
        self.assertEqual(sp.stage_planned, {"0": "2026-10-01", "1": "2026-10-20", "2": "2026-11-10", "4": "2026-12-20", "6": "2027-01-15"})
        self.assertEqual(sp.events.filter(event_type="plan_updated").count(), 3)
        self.err("invalid", projects.set_stage_plan, u["u_pm1"], sp.id, {"planned": {"5": "2027-02-01"}})
        sp = projects.set_stage_plan(u["u_pm1"], sp.id, {"planned": {"4": None}})
        self.assertNotIn("4", sp.stage_planned)
        serializers.project(sp)

    def test_void_stops_counting_but_keeps_the_record(self):
        u = self.u
        vj = projects.create_project(u["u_pm1"], {"name": "Void job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                 "contractValueNet": 10_000_000, "contractReceived": True, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        d = documents.add_document(u["u_pm1"], vj.id, {"docType": "proposal", "title": "Wrong proposal", "fileName": "p.pdf", "sizeBytes": 1})
        review.check(u["u_dir"], "document", d.id, "checked")
        self.assertEqual(next(i for i in gates.gate_status(vj.id)["items"] if i["docType"] == "proposal")["state"], "ok")
        self.err("forbidden", voiding.void_record, u["u_ft1"], "document", d.id, "typo")
        self.err("forbidden", voiding.void_record, u["u_fin"], "document", d.id, "typo")
        self.err("invalid", voiding.void_record, u["u_pm1"], "document", d.id, "  ")
        voiding.void_record(u["u_pm1"], "document", d.id, "uploaded to the wrong project")
        d.refresh_from_db(); self.assertIsNotNone(d.voided_at); self.assertEqual(d.voided_by_id, "u_pm1"); self.assertEqual(d.void_reason, "uploaded to the wrong project")
        self.assertEqual(serializers.document(d)["voidReason"], "uploaded to the wrong project")
        self.assertEqual(next(i for i in gates.gate_status(vj.id)["items"] if i["docType"] == "proposal")["state"], "missing")
        self.err("conflict", voiding.void_record, u["u_pm1"], "document", d.id, "again")
        self.assertTrue(vj.events.filter(event_type="void").exists())
        # a pending photo leaves the queue
        a = self.photo(u["u_ft1"], vj.id, caption="Blurry")
        self.assertTrue(any(q["id"] == a for q in review.review_queue(u["u_pm1"])))
        voiding.void_record(u["u_dir"], "attachment", a, "blurry")
        self.assertFalse(any(q["id"] == a for q in review.review_queue(u["u_pm1"]))); self.assertEqual(review.pending_checks(vj.id), 0)
        # stock: wrong receipt then wrong issue
        it = stock.find_or_create_item("Void test cable", "m")
        before = stock.balance_of(it.id)["qtyOnHand"]
        rc = stock.receive_stock(u["u_sk"], {"reason": "opening balance", "lines": [{"itemId": it.id, "qty": 5, "unitCost": 1000}], "attachmentIds": [self.photo(u["u_sk"], "p1", caption="note")]})[0]
        review.check(u["u_fin"], "stock_movement", rc.id, "checked")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], before + 5)
        iss = stock.issue_stock(u["u_sk"], {"itemId": it.id, "projectId": vj.id, "qty": 3})
        review.check(u["u_pm1"], "stock_movement", iss.id, "checked")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], before + 2); self.assertGreater(money.money(vj.id)["actual"], 0)
        voiding.void_record(u["u_pm1"], "stock_movement", iss.id, "wrong project")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], before + 5); self.assertEqual(money.money(vj.id)["actual"], 0)
        voiding.void_record(u["u_dir"], "stock_movement", rc.id, "duplicate")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], before)
        # money records
        ci = money.add_cost_item(u["u_fin"], vj.id, {"category": "equipment", "label": "Wrong line", "plannedAmount": 9_000_000})
        review.check(u["u_fin"], "cost_item", ci.id, "checked")
        self.assertEqual(money.money(vj.id)["planned"], 9_000_000)
        voiding.void_record(u["u_dir"], "cost_item", ci.id, "kobo")
        self.assertEqual(money.money(vj.id)["planned"], float(vj.approved_budget))
        inv = billing.raise_invoice(u["u_fin"], vj.id, {"invoiceNumber": "V-1", "netAmount": 1_000_000}); review.check(u["u_dir"], "client_invoice", inv.id, "checked")
        vp = billing.record_vat_payment(u["u_fin"], vj.id, {"amount": 75_000}); review.check(u["u_dir"], "vat_payment", vp.id, "checked")
        self.assertEqual(money.money(vj.id)["invoicedNet"], 1_000_000); self.assertEqual(money.money(vj.id)["vatSettled"], 75_000)
        voiding.void_record(u["u_dir"], "client_invoice", inv.id, "wrong client"); voiding.void_record(u["u_dir"], "vat_payment", vp.id, "other project")
        self.assertEqual(money.money(vj.id)["invoicedNet"], 0); self.assertEqual(money.money(vj.id)["vatSettled"], 0)

    def test_void_second_pass_and_stage_rollback(self):
        u = self.u
        p2 = projects.create_project(u["u_pm1"], {"name": "Void pass two", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                 "contractValueNet": 50_000_000, "contractReceived": True, "pmId": "u_pm1", "leadEngineerId": "u_pm2"})
        po = money.create_po(u["u_pm1"], p2.id, {"vendorId": "v_dixsen", "items": [{"inventoryItemId": "it_mccb", "description": "MCCB", "qty": 4, "unitCost": 100_000}]})
        approvals.decide(u["u_fin"], po.approval_id, "approved")
        before = stock.balance_of("it_mccb")["qtyOnHand"]
        grn = money.receive_goods(u["u_sk"], po.id, {"attachmentIds": [self.photo(u["u_sk"], p2.id, caption="Delivery note")], "lines": [{"purchaseItemId": po.items.first().id, "qty": 4}]})
        review.check(u["u_pm1"], "goods_receipt", grn.id, "checked")
        po.refresh_from_db(); self.assertEqual(po.status, "delivered"); self.assertEqual(stock.balance_of("it_mccb")["qtyOnHand"], before + 4)
        self.err("conflict", voiding.void_record, u["u_dir"], "purchase_order", po.id, "dup")
        voiding.void_record(u["u_dir"], "goods_receipt", grn.id, "wrong quantities")
        po.refresh_from_db(); grn.refresh_from_db()
        self.assertIsNotNone(grn.voided_at); self.assertEqual(stock.balance_of("it_mccb")["qtyOnHand"], before)
        self.assertEqual(po.status, "approved"); self.assertEqual(dec(po.items.first().qty_received), 0)
        self.assertTrue(all(m.voided_at for m in StockMovement.objects.filter(source_ref__id=grn.id)))
        voiding.void_record(u["u_dir"], "purchase_order", po.id, "raised in error")
        self.assertEqual(money.money(p2.id)["committed"], 0)
        v = field.log_visit(u["u_ft1"], p2.id, {"visitType": "routine", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T11:00:00Z", "findings": "ok", "actionsTaken": "",
                                                "costTravel": 5000, "costLabour": 10000, "attachmentIds": [self.photo(u["u_ft1"], p2.id, caption="Site")]})
        review.check(u["u_pm1"], "site_visit", v.id, "checked")
        self.assertEqual(money.money(p2.id)["actual"], 15_000)
        voiding.void_record(u["u_pm1"], "site_visit", v.id, "wrong project")
        self.assertEqual(money.money(p2.id)["actual"], 0)
        i = field.raise_issue(u["u_ft1"], p2.id, {"category": "electrical", "severity": "low", "title": "Loose lug", "description": "d", "beforeAttachmentIds": [self.photo(u["u_ft1"], p2.id, caption="Before")]})
        review.check(u["u_pm1"], "issue", i.id, "checked")
        field.resolve_issue(u["u_ft1"], i.id, {"rootCause": "r", "resolution": "torqued", "afterAttachmentIds": [self.photo(u["u_ft1"], p2.id, caption="After")], "costToResolve": 2500})
        review.check(u["u_pm1"], "issue", i.id, "checked")
        i.refresh_from_db(); self.assertEqual(i.status, "closed"); self.assertEqual(money.money(p2.id)["actual"], 2_500)
        voiding.void_record(u["u_dir"], "issue", i.id, "duplicate")
        self.assertEqual(money.money(p2.id)["actual"], 0)
        self.assertTrue(all(a.voided_at for a in Attachment.objects.filter(pk__in=i.before_attachment_ids + i.after_attachment_ids)))
        # rollback
        p1 = Project.objects.get(pk="p1"); frm = p1.stage; self.assertGreaterEqual(frm, 2)
        self.err("forbidden", projects.rollback_stage, u["u_fin"], "p1", {"toStage": 2, "reason": "x"})
        self.err("invalid", projects.rollback_stage, u["u_pm1"], "p1", {"toStage": frm, "reason": "x"})
        self.err("invalid", projects.rollback_stage, u["u_pm1"], "p1", {"toStage": 2, "reason": " "})
        p1 = projects.rollback_stage(u["u_pm1"], "p1", {"toStage": 2, "reason": "DISCO letter never arrived"})
        self.assertEqual(p1.stage, 2); self.assertNotIn("2", p1.stage_actual); self.assertNotIn("3", p1.stage_actual); self.assertIn("1", p1.stage_actual)
        self.assertTrue(p1.events.filter(event_type="stage_rollback").exists())
        serializers.project(p1)

    def test_project_details_editable_after_creation(self):
        u = self.u
        dp = projects.create_project(u["u_pm1"], {"name": "Details job", "clientName": "Acme", "branchName": "HQ", "location": "Lagos", "projectType": "solar_battery",
                                                 "contractValueNet": 100, "pmId": "u_pm1", "leadEngineerId": "u_pm1"})
        self.err("forbidden", projects.update_project_details, u["u_ft1"], dp.id, {"name": "x"})
        self.err("invalid", projects.update_project_details, u["u_pm1"], dp.id, {"name": "  "})
        self.err("invalid", projects.update_project_details, u["u_pm1"], dp.id, {"name": "Details job"})
        self.err("conflict", projects.update_project_details, u["u_pm1"], dp.id, {"name": Project.objects.get(pk="p1").name})
        self.err("invalid", projects.update_project_details, u["u_pm1"], dp.id, {"pmId": "u_ft1"})
        self.err("invalid", projects.update_project_details, u["u_pm1"], dp.id, {"systemCapacityKwp": -2})
        before = dp.events.filter(event_type="project_updated").count()
        dp = projects.update_project_details(u["u_fin"], dp.id, {"name": "Details job (renamed)", "clientName": "Acme Ltd", "systemCapacityKwp": 40.6, "leadEngineerId": "u_pm2"})
        self.assertEqual(dp.name, "Details job (renamed)"); self.assertEqual(dp.client_name, "Acme Ltd"); self.assertEqual(dec(dp.system_capacity_kwp), dec("40.6")); self.assertEqual(dp.lead_engineer_id, "u_pm2"); self.assertEqual(dp.branch_name, "HQ")
        self.assertEqual(dp.events.filter(event_type="project_updated").count(), before + 4)
        self.assertTrue(dp.memberships.filter(user_id="u_pm2").exists()); self.assertTrue(dp.memberships.filter(user_id="u_pm1").exists())
        dp = projects.update_project_details(u["u_dir"], dp.id, {"systemCapacityKwp": None})
        self.assertIsNone(dp.system_capacity_kwp)
        serializers.project(dp)

    def test_tools_held_by_people_and_spend(self):
        u = self.u
        drill = stock.add_item(u["u_sk"], {"sku": "DRL-18V", "name": "18 V cordless drill", "category": "tool", "unit": "pcs"})
        gloves = stock.add_item(u["u_sk"], {"sku": "GLV-01", "name": "Work gloves", "category": "ppe", "unit": "pairs"})
        rc = stock.receive_stock(u["u_sk"], {"reason": "tools receipt", "attachmentIds": [self.photo(u["u_sk"], "p1", caption="receipt")],
                                              "lines": [{"itemId": drill.id, "qty": 3, "unitCost": 85_000}, {"itemId": gloves.id, "qty": 10, "unitCost": 2_500}]})
        for m in rc:
            review.check(u["u_fin"], "stock_movement", m.id, "checked")
        ts = tools.tools_spend(12)
        self.assertEqual(ts["total"], 280_000); self.assertEqual(ts["thisMonth"], 280_000)
        self.assertEqual(next(c for c in ts["byCategory"] if c["category"] == "tool")["amount"], 255_000)
        self.assertEqual(len(ts["byMonth"]), 12)
        self.err("forbidden", tools.assign_tool, u["u_ft1"], {"itemId": drill.id, "qty": 1, "userId": "u_ft1"})
        self.err("invalid", tools.assign_tool, u["u_sk"], {"itemId": "it_mccb", "qty": 1, "userId": "u_ft1"})
        self.err("invalid", tools.assign_tool, u["u_sk"], {"itemId": drill.id, "qty": 5, "userId": "u_ft1"})
        hand = tools.assign_tool(u["u_sk"], {"itemId": drill.id, "qty": 2, "userId": "u_ft1", "note": "Ikeja install"})
        self.assertEqual(hand.movement_type, "transfer"); self.assertEqual(hand.location_to_id, "loc_person_u_ft1"); self.assertEqual(hand.review_status, "pending")
        loc = StockLocation.objects.get(pk="loc_person_u_ft1"); self.assertEqual(loc.type, "person"); self.assertEqual(loc.custodian_id, "u_ft1")
        review.check(u["u_fin"], "stock_movement", hand.id, "checked")
        self.assertEqual(stock.balance_of(drill.id, "loc_person_u_ft1")["qtyOnHand"], 2); self.assertEqual(stock.available(drill.id), 1)
        over = tools.hand_over_tool(u["u_pm1"], {"itemId": drill.id, "qty": 1, "fromUserId": "u_ft1", "toUserId": "u_pm2"}); review.check(u["u_fin"], "stock_movement", over.id, "checked")
        self.assertEqual(stock.balance_of(drill.id, "loc_person_u_pm2")["qtyOnHand"], 1); self.assertEqual(stock.balance_of(drill.id, "loc_person_u_ft1")["qtyOnHand"], 1)
        back = tools.return_tool(u["u_dir"], {"itemId": drill.id, "qty": 1, "userId": "u_pm2"}); review.check(u["u_fin"], "stock_movement", back.id, "checked")
        self.assertEqual(stock.available(drill.id), 2); self.assertEqual(tools.tools_spend(12)["total"], 280_000)
        serializers.movement(hand); serializers.location(loc)

    def test_kind_on_receipt_lines_and_relabelling(self):
        """'There is no way to label PPE': the Kind chosen on an Add stock line wins over the name guess, a later
        delivery can re-label an existing pile, and update_item fixes a wrong kind without a form."""
        u = self.u
        att = [self.photo(u["u_sk"], "p1", caption="receipt")]
        rc = stock.receive_stock(u["u_sk"], {"reason": "tools receipt", "attachmentIds": att, "lines": [
            {"name": "Face shield", "qty": 4, "unitCost": 3_000, "category": "ppe"},
            {"name": "Cable tester", "qty": 1, "unitCost": 40_000},
            {"name": "Clamp meter", "qty": 1, "unitCost": 25_000},
            {"name": "Safety vest", "qty": 6, "unitCost": 4_000},
            {"name": "Deye inverter 8kVA", "qty": 1, "unitCost": 900_000}]})
        by = {m.item.name: m.item for m in rc}
        self.assertEqual(by["Face shield"].category, "ppe", "the kind chosen on the line wins")
        self.assertEqual(by["Cable tester"].category, "tool", "a tester is a tool even though it mentions cable")
        self.assertEqual(by["Clamp meter"].category, "tool", "a clamp meter is a tool, not a meter")
        self.assertEqual(by["Safety vest"].category, "ppe")
        self.assertEqual(by["Deye inverter 8kVA"].category, "inverter")
        self.assertEqual(stock.guess_category("Investment panel"), "panel", "'vest' inside 'investment' is not a vest")
        self.err("invalid", stock.receive_stock, u["u_sk"], {"reason": "x", "attachmentIds": att,
                                                            "lines": [{"name": "Thing", "qty": 1, "unitCost": 1, "category": "gadget"}]})
        self.assertTrue(tools.is_tool(by["Face shield"]))
        self.assertFalse(tools.is_tool(by["Deye inverter 8kVA"]))
        # a later delivery of the same name, with a different kind picked, re-labels the existing pile
        rc2 = stock.receive_stock(u["u_sk"], {"reason": "y", "attachmentIds": att,
                                               "lines": [{"name": "deye  inverter 8KVA", "qty": 1, "unitCost": 900_000, "category": "other"}]})
        self.assertEqual(rc2[0].item_id, by["Deye inverter 8kVA"].id, "same pile")
        by["Deye inverter 8kVA"].refresh_from_db(); self.assertEqual(by["Deye inverter 8kVA"].category, "other")
        # relabel directly: inventory.write, no review
        self.err("forbidden", stock.update_item, u["u_ft1"], by["Face shield"].id, {"category": "tool"})
        self.err("invalid", stock.update_item, u["u_sk"], by["Face shield"].id, {"category": "gadget"})
        self.err("not_found", stock.update_item, u["u_sk"], "it_nope", {"category": "tool"})
        it = stock.update_item(u["u_sk"], by["Face shield"].id, {"category": "tool", "reorderLevel": 2, "reorderQty": 4})
        self.assertEqual((it.category, it.reorder_level, it.reorder_qty), ("tool", 2, 4))
        self.err("conflict", stock.update_item, u["u_sk"], it.id, {"name": "cable  TESTER"})
        self.err("invalid", stock.update_item, u["u_sk"], it.id, {"reorderLevel": -1})
        self.err("invalid", stock.update_item, u["u_sk"], it.id, {"name": "  "})
        it = stock.update_item(u["u_sk"], it.id, {"name": "Face shield (clear)", "unit": "pcs"})
        self.assertEqual(it.name, "Face shield (clear)")
        serializers.item(it)

    def test_stock_requests_fulfilled_by_the_store_is_the_check(self):
        """Mr. Idris, demo 2026-10-16: the ops team asks for stock and the project updates itself. The requester and
        the store keeper are two different people, so the hand-over IS the check — no third signature."""
        u = self.u
        att = [self.photo(u["u_sk"], "p1", caption="count sheet")]
        rc = stock.receive_stock(u["u_sk"], {"reason": "opening", "attachmentIds": att, "lines": [
            {"name": "Request test cable", "qty": 100, "unitCost": 1_500, "unit": "m"},
            {"name": "Request test inverter", "qty": 2, "unitCost": 900_000, "serials": ["RQ-INV-1", "RQ-INV-2"]}]})
        for m in rc:
            review.check(u["u_fin"], "stock_movement", m.id, "checked")
        cable = rc[0].item; inv = rc[1].item
        self.err("forbidden", stock.request_stock, u["u_sk"], "p1", {"lines": [{"itemId": cable.id, "qty": 1}]})
        self.err("invalid", stock.request_stock, u["u_ft1"], "p1", {"lines": []})
        self.err("invalid", stock.request_stock, u["u_ft1"], "p1", {"lines": [{"itemId": cable.id, "qty": 0}]})
        r = stock.request_stock(u["u_ft1"], "p1", {"lines": [{"itemId": cable.id, "qty": 40}, {"itemId": cable.id, "qty": 20}, {"itemId": inv.id, "qty": 1}], "note": "String 3"})
        self.assertEqual(r.status, "requested")
        self.assertEqual([(l["itemId"], l["qty"]) for l in r.lines], [(cable.id, 60.0), (inv.id, 1.0)], "duplicate lines merge")
        self.assertEqual(stock.available(cable.id), 100, "a request reserves nothing")
        m0 = money.money("p1")["actual"]
        self.err("forbidden", stock.fulfil_request, u["u_ft1"], r.id, {"lines": [{"itemId": cable.id, "qty": 60}]})
        self.err("forbidden", stock.fulfil_request, u["u_pm1"], r.id, {"lines": [{"itemId": cable.id, "qty": 60}]})
        self.err("invalid", stock.fulfil_request, u["u_sk"], r.id, {"lines": []})
        self.err("invalid", stock.fulfil_request, u["u_sk"], r.id, {"lines": [{"itemId": cable.id, "qty": 61}]})
        self.err("invalid", stock.fulfil_request, u["u_sk"], r.id, {"lines": [{"itemId": inv.id, "qty": 1}]})
        self.err("invalid", stock.fulfil_request, u["u_sk"], r.id, {"lines": [{"itemId": "it_mccb", "qty": 1}]})
        r = stock.fulfil_request(u["u_sk"], r.id, {"lines": [{"itemId": cable.id, "qty": 50}, {"itemId": inv.id, "qty": 1, "serials": ["RQ-INV-2"]}], "note": "10 m short — rest Friday"})
        self.assertEqual(r.status, "fulfilled"); self.assertEqual(len(r.movement_ids), 2)
        ms = list(StockMovement.objects.filter(pk__in=r.movement_ids))
        self.assertTrue(all(m.review_status == "checked" and m.checked_by_id == "u_sk" and m.submitted_by_id == "u_ft1" for m in ms), "fulfilment is the check")
        self.assertEqual(stock.balance_of(cable.id)["qtyOnHand"], 50); self.assertEqual(stock.available(inv.id), 1)
        self.assertEqual(Asset.objects.get(serial="RQ-INV-2").status, "installed")
        self.assertEqual(money.money("p1")["actual"], m0 + 50 * 1_500 + 900_000, "the cost lands on the project at once")
        self.assertEqual(next(l for l in r.lines if l["itemId"] == cable.id)["suppliedQty"], 50)
        self.err("conflict", stock.fulfil_request, u["u_sk"], r.id, {"lines": [{"itemId": cable.id, "qty": 1}]})
        # nobody fulfils their own request, whatever roles they stack
        u["u_pm1"].roles.add(Role.objects.get(code="store_keeper"))
        own = stock.request_stock(u["u_pm1"], "p1", {"lines": [{"itemId": cable.id, "qty": 5}]})
        self.err("forbidden", stock.fulfil_request, u["u_pm1"], own.id, {"lines": [{"itemId": cable.id, "qty": 5}]})
        stock.fulfil_request(u["u_sk"], own.id, {"lines": [{"itemId": cable.id, "qty": 5}]})
        # decline needs a reason; the requester (or the store) can withdraw
        r2 = stock.request_stock(u["u_ft1"], "p1", {"lines": [{"itemId": cable.id, "qty": 10}]})
        self.err("invalid", stock.decline_request, u["u_sk"], r2.id, "")
        self.err("forbidden", stock.decline_request, u["u_ft1"], r2.id, "nope")
        r2 = stock.decline_request(u["u_sk"], r2.id, "Out of stock until Friday"); self.assertEqual(r2.status, "declined")
        r3 = stock.request_stock(u["u_ft1"], "p1", {"lines": [{"itemId": cable.id, "qty": 10}]})
        self.err("forbidden", stock.cancel_request, u["u_le1"], r3.id)
        r3 = stock.cancel_request(u["u_ft1"], r3.id); self.assertEqual(r3.status, "cancelled")
        self.err("conflict", stock.decline_request, u["u_sk"], r3.id, "x")
        evs = [e.summary for e in ChronologyEvent.objects.filter(project_id="p1", event_type="stock_request")]
        self.assertTrue(any(s.startswith("Stock requested") for s in evs) and any(s.startswith("Stock handed over") for s in evs))
        self.assertTrue(any("Short: Request test cable 50/60" in (e.detail or "") for e in ChronologyEvent.objects.filter(project_id="p1", event_type="stock_request")))
        serializers.stock_request(r); self.assertTrue(any(x["id"] == r.id for x in serializers.snapshot(u["u_ft1"])["stockRequests"]))
        # the store is told while a request waits, and only then
        r4 = stock.request_stock(u["u_ft1"], "p1", {"lines": [{"itemId": cable.id, "qty": 5}]})
        waiting = [a for a in alerts.build() if a.kind == "stock_request_waiting"]
        self.assertEqual([a.ref["id"] for a in waiting], [r4.id]); self.assertIn("u_sk", waiting[0].recipients)
        stock.decline_request(u["u_sk"], r4.id, "later")
        self.assertEqual([a for a in alerts.build() if a.kind == "stock_request_waiting"], [])

    def test_expenses_and_video_evidence(self):
        """Akanimo, 2026-10-16: a Logistics receipt had nowhere to go but through a PO, and a clip could not be
        uploaded. An expense is logged with its receipt against a budget line, Finance checks it, then it is an actual."""
        from django.core.files.uploadedfile import SimpleUploadedFile
        u = self.u
        clip = documents.add_attachment(u["u_ft1"], "p1", {"caption": "Inverter buzzing under load", "fileName": "noise.mp4"},
                                        upload=SimpleUploadedFile("noise.mp4", b"\x00\x00\x00\x18ftypmp42", content_type="video/mp4"))
        self.assertEqual((clip.kind, clip.mime), ("video", "video/mp4"), "the bytes decide: a clip is a video")
        self.assertEqual(documents.add_attachment(u["u_ft1"], "p1", {"fileName": "walk.mov", "kind": "video"}).kind, "video")
        self.assertTrue(any(i["id"] == clip.id and i["subtitle"] == "Video" for i in review.review_queue(u["u_pm1"])))
        ci = money.add_cost_item(u["u_fin"], "p1", {"category": "logistics", "label": "Site transport", "plannedAmount": 400_000})
        review.check(u["u_fin"], "cost_item", ci.id, "checked")
        other = money.add_cost_item(u["u_fin"], "p2", {"category": "logistics", "label": "Other project", "plannedAmount": 1}); review.check(u["u_fin"], "cost_item", other.id, "checked")
        rc = lambda: self.photo(u["u_ft1"], "p1", caption="Fuel receipt")
        self.err("forbidden", money.log_expense, u["u_aud"], "p1", {"amount": 1, "description": "x", "attachmentIds": [rc()], "category": "logistics"})
        self.err("invalid", money.log_expense, u["u_ft1"], "p1", {"amount": 0, "description": "x", "attachmentIds": [rc()], "category": "logistics"})
        self.err("invalid", money.log_expense, u["u_ft1"], "p1", {"amount": 5000, "description": " ", "attachmentIds": [rc()], "category": "logistics"})
        self.err("invalid", money.log_expense, u["u_ft1"], "p1", {"amount": 5000, "description": "Diesel", "attachmentIds": [], "category": "logistics"})
        self.err("invalid", money.log_expense, u["u_ft1"], "p1", {"amount": 5000, "description": "Diesel", "attachmentIds": [rc()], "costItemId": other.id})
        self.err("invalid", money.log_expense, u["u_ft1"], "p1", {"amount": 5000, "description": "Diesel", "attachmentIds": [rc()], "category": "snacks"})
        before = money.money("p1")["actual"]; rid = rc()
        e = money.log_expense(u["u_ft1"], "p1", {"amount": 18_500, "description": "Diesel for the Sango run", "payee": "Total, Ota", "date": "2026-10-15", "attachmentIds": [rid], "costItemId": ci.id})
        self.assertEqual((e.review_status, e.category, e.cost_item_id, str(e.spent_on)), ("pending", "logistics", ci.id, "2026-10-15"))
        self.assertEqual(money.money("p1")["actual"], before, "nothing posts until Finance checks")
        self.assertTrue(any(i["kind"] == "expense" and i["id"] == e.id and i["amount"] == 18_500 for i in review.review_queue(u["u_fin"])))
        self.assertFalse(any(i["id"] == e.id for i in review.review_queue(u["u_ft1"])))
        self.err("forbidden", review.check, u["u_ft1"], "expense", e.id, "checked")
        review.check(u["u_fin"], "expense", e.id, "checked")
        act = Actual.objects.get(source_ref__model="Expense", source_ref__id=e.id)
        self.assertEqual((dec(act.amount), act.category, act.cost_item_id, act.source, act.date.date().isoformat()), (18_500, "logistics", ci.id, "expense", "2026-10-15"))
        self.assertEqual(money.money("p1")["actual"], before + 18_500)
        self.assertGreater(money.money("p1")["byCategory"]["logistics"]["actual"], 0)
        e2 = money.log_expense(u["u_ft1"], "p1", {"amount": 2_000, "description": "Okada to site", "attachmentIds": [rc()], "category": "logistics"})
        review.check(u["u_fin"], "expense", e2.id, "rejected", "No receipt visible")
        e2.refresh_from_db(); self.assertEqual(e2.review_status, "rejected"); self.assertFalse(Actual.objects.filter(source_ref__id=e2.id).exists())
        self.err("forbidden", voiding.void_record, u["u_ft1"], "expense", e.id, "wrong")
        voiding.void_record(u["u_dir"], "expense", e.id, "Duplicate of the PO receipt")
        self.assertFalse(Actual.objects.filter(source_ref__id=e.id).exists()); self.assertEqual(money.money("p1")["actual"], before)
        self.assertIsNotNone(Attachment.objects.get(pk=rid).voided_at, "the receipt goes with it")
        serializers.expense(e); self.assertTrue(any(x["id"] == e.id for x in serializers.snapshot(u["u_ft1"])["expenses"]))
        self.assertTrue(any(ev.event_type == "expense" for ev in ChronologyEvent.objects.filter(project_id="p1")))

    def test_period_summary_paragraph_is_cached_48h_and_never_sees_money(self):
        """Mr. Idris, 2026-10-26: a weekly / monthly summary per project with a written paragraph. The user's rule: Claude
        writes it at most once every two days per project and window, however often the report is opened."""
        from datetime import date, timedelta as td
        from unittest import mock
        from tracker.models import ProjectNarrative
        from tracker.services import narratives
        u = self.u
        today = date.today(); frm = (today - td(days=6)).isoformat(); to = today.isoformat()
        ask = lambda who, key="7d", items=None: narratives.request_narratives(u[who], {"from": frm, "to": to, "windowKey": key, "items": items or [{"projectId": "p1"}, {"projectId": "p2"}]})
        with mock.patch.object(narratives.ai, "configured", return_value=False):
            self.err("conflict", ask, "u_dir")
        seen = []
        def fake(facts):
            seen.append(facts); return {"text": "The team finished string 3 and closed two issues.", "usage": {"model": "claude-test", "cost_usd": 0.0012}}
        with mock.patch.object(narratives.ai, "configured", return_value=True), mock.patch.object(narratives.ai, "write_narrative", side_effect=fake):
            self.err("invalid", narratives.request_narratives, u["u_dir"], {"from": to, "to": frm, "windowKey": "7d", "items": [{"projectId": "p1"}]})
            self.err("invalid", narratives.request_narratives, u["u_dir"], {"from": frm, "to": to, "windowKey": "", "items": [{"projectId": "p1"}]})
            self.err("not_found", ask, "u_dir", "7d", [{"projectId": "nope"}])
            first = ask("u_dir")
            self.assertEqual([n.status for n in first], ["queued", "queued"])
            again = ask("u_fin")
            self.assertEqual([n.id for n in again], [n.id for n in first], "within 48 h the same paragraph is reused, whoever asks")
            self.assertEqual(ProjectNarrative.objects.count(), 2)
            self.assertEqual(narratives.run_queued(limit=10), {"done": 2, "failed": 0})
            self.assertEqual(narratives.run_queued(limit=10), {"done": 0, "failed": 0}, "nothing is written twice")
            n1 = ProjectNarrative.objects.get(pk=first[0].id)
            self.assertEqual((n1.status, n1.model_name), ("done", "claude-test")); self.assertIn("string 3", n1.text)
            self.assertEqual(ask("u_dir")[0].id, n1.id, "a finished paragraph is reused too")
            self.assertEqual(len(seen), 2)
            self.assertTrue(all("₦" not in f for f in seen), "the model never sees money amounts")
            self.assertEqual(narratives.strip_money("Expense logged — Diesel · ₦18,500 (pending)"), "Expense logged — Diesel · (amount) (pending)")
            self.assertEqual(narratives.strip_money("PO raised ₦1.2M and N450,000"), "PO raised (amount) and (amount)")
            month = ask("u_dir", "30d", [{"projectId": "p1"}])
            self.assertNotEqual(month[0].id, n1.id, "a different window is a different paragraph")
            ProjectNarrative.objects.filter(pk=n1.pk).update(requested_at=timezone.now() - td(hours=49))
            later = ask("u_dir", "7d", [{"projectId": "p1"}])
            self.assertNotEqual(later[0].id, n1.id, "after 48 h a fresh one is written")
        with mock.patch.object(narratives.ai, "configured", return_value=True), mock.patch.object(narratives.ai, "write_narrative", side_effect=RuntimeError("overloaded")):
            narratives.run_queued(limit=10)
            failed = ProjectNarrative.objects.get(pk=later[0].id); self.assertEqual(failed.status, "failed"); self.assertIn("overloaded", failed.error)
            retry = ask("u_dir", "7d", [{"projectId": "p1"}])
            self.assertNotEqual(retry[0].id, failed.id, "a failed one does not block a retry")
        serializers.narrative(n1)
        self.assertTrue(any(x["id"] == n1.id for x in serializers.snapshot(u["u_ft1"])["narratives"]))

    def test_installed_on_counts_checked_issues_less_returns(self):
        """Akanimo, 2026-11-04: show how many panels and other equipment have gone into a project. Mirrors report.ts installedOn."""
        u = self.u
        self.assertEqual(stock.watts_of("Jinko solar panels, 650 W"), 650); self.assertEqual(stock.watts_of("Tiger Neo 615W panel"), 615)
        self.assertEqual(stock.watts_of("JA 580Wp"), 580); self.assertIsNone(stock.watts_of("Deye inverter 10 kW"))
        att = [self.photo(u["u_sk"], "p2", caption="delivery")]
        rc = stock.receive_stock(u["u_sk"], {"reason": "x", "attachmentIds": att, "lines": [
            {"name": "Installed test panel 620W", "qty": 20, "unitCost": 100_000, "category": "panel"},
            {"name": "Installed test cable", "qty": 100, "unitCost": 1_000, "unit": "m", "category": "cable"},
            {"name": "Installed test helmet", "qty": 4, "unitCost": 5_000, "category": "ppe"}]})
        for m in rc:
            review.check(u["u_fin"], "stock_movement", m.id, "checked")
        panel, cable, helmet = (m.item for m in rc)
        Project.objects.filter(pk="p2").update(system_capacity_kwp=Decimal("12.4"))
        a = stock.issue_stock(u["u_sk"], {"itemId": panel.id, "qty": 12, "projectId": "p2"}); review.check(u["u_fin"], "stock_movement", a.id, "checked")
        stock.issue_stock(u["u_sk"], {"itemId": panel.id, "qty": 3, "projectId": "p2"})                     # waiting for its check
        c = stock.issue_stock(u["u_sk"], {"itemId": cable.id, "qty": 40, "projectId": "p2"}); review.check(u["u_fin"], "stock_movement", c.id, "checked")
        h = stock.issue_stock(u["u_sk"], {"itemId": helmet.id, "qty": 1, "projectId": "p2"}); review.check(u["u_fin"], "stock_movement", h.id, "checked")
        r = stock.return_stock(u["u_sk"], {"itemId": panel.id, "qty": 2, "projectId": "p2", "reason": "spare"}); review.check(u["u_fin"], "stock_movement", r.id, "checked")
        rj = stock.issue_stock(u["u_sk"], {"itemId": cable.id, "qty": 7, "projectId": "p2"}); review.check(u["u_fin"], "stock_movement", rj.id, "rejected", "wrong project")
        inst = stock.installed_on("p2")
        row = next(x for x in inst["items"] if x["itemId"] == panel.id)
        self.assertEqual((row["issued"], row["returned"], row["net"], row["pending"], row["watts"]), (12, 2, 10, 3, 620))
        self.assertEqual(next(x for x in inst["items"] if x["itemId"] == cable.id)["net"], 40, "a rejected issue never counts")
        self.assertFalse(any(x["itemId"] == helmet.id for x in inst["items"]), "PPE is the team's kit, not the project's")
        mine = sum((x["net"] * x["watts"] for x in inst["items"] if x["watts"]), Decimal(0)) / 1000
        self.assertEqual(inst["panelsKwp"], mine); self.assertEqual(inst["capacityKwp"], Decimal("12.4"))
        self.assertIn("10 pcs Installed test panel 620W", stock.installed_sentence(inst))
        self.assertIn("kWp of 12.4 kWp", stock.installed_sentence(inst))
        from datetime import date, timedelta as td
        from tracker.services import narratives
        self.assertIn("Equipment issued to site to date", narratives.facts(Project.objects.get(pk="p2"), date.today() - td(days=6), date.today()))

    def test_ledger_corrections_off_budget_price_update_and_expense_edit(self):
        """Akanimo, 2026-11-26: 60 panels put ₦9M on Asokoro's budget; stock came in with no prices; an expense needed
        correcting. Off the budget keeps the stock installed but drops the actual; a checked price update sets the WAC;
        an edited expense goes back to Finance. Mirrors packages/api/test/ledger.test.mjs."""
        u = self.u
        att = [self.photo(u["u_sk"], "p2", caption="delivery")]
        rc = stock.receive_stock(u["u_sk"], {"reason": "x", "attachmentIds": att, "lines": [{"name": "Ledger test panel 620W", "qty": 60, "unitCost": 150_000, "category": "panel"}]})
        review.check(u["u_fin"], "stock_movement", rc[0].id, "checked")
        panel = rc[0].item
        act = lambda m: Actual.objects.filter(source_ref__model="StockMovement", source_ref__id=m.id).first()
        net = lambda: next((x["net"] for x in stock.installed_on("p2")["items"] if x["itemId"] == panel.id), 0)
        base = money.money("p2")["actual"]

        # off the budget at issue time
        self.err("invalid", stock.issue_stock, u["u_sk"], {"itemId": panel.id, "qty": 2, "projectId": "p2", "offBudget": True})
        free = stock.issue_stock(u["u_sk"], {"itemId": panel.id, "qty": 2, "projectId": "p2", "offBudget": True, "offBudgetNote": "Past usage from the store sheet"})
        self.assertTrue(any(i["id"] == free.id and "not charged to the project" in i["subtitle"] for i in review.review_queue(u["u_pm1"])))
        review.check(u["u_pm1"], "stock_movement", free.id, "checked")
        self.assertIsNone(act(free)); self.assertEqual(money.money("p2")["actual"], base)
        self.assertEqual(net(), 2, "still installed")
        self.assertEqual(serializers.movement(StockMovement.objects.get(pk=free.id))["offBudgetNote"], "Past usage from the store sheet")

        # an ordinary issue, taken off and put back
        paid = stock.issue_stock(u["u_sk"], {"itemId": panel.id, "qty": 10, "projectId": "p2"})
        review.check(u["u_pm1"], "stock_movement", paid.id, "checked")
        self.assertEqual(dec(act(paid).amount), 1_500_000)
        self.err("forbidden", stock.set_off_budget, u["u_ft1"], paid.id, True, "x")
        self.err("invalid", stock.set_off_budget, u["u_fin"], paid.id, True, " ")
        self.err("conflict", stock.set_off_budget, u["u_fin"], paid.id, False)
        stock.set_off_budget(u["u_fin"], paid.id, True, "Client supplied the panels")
        self.assertIsNone(act(paid)); self.assertEqual(money.money("p2")["actual"], base); self.assertEqual(net(), 12)
        self.assertTrue(ChronologyEvent.objects.filter(project_id="p2", summary__startswith="Kept off the budget", detail="Client supplied the panels").exists())
        stock.set_off_budget(u["u_pm1"], paid.id, False)
        self.assertEqual(dec(act(paid).amount), 1_500_000); self.assertEqual(money.money("p2")["actual"], base + 1_500_000)
        paid.refresh_from_db(); self.assertFalse(paid.off_budget); self.assertIsNone(paid.off_budget_note)
        back = stock.return_stock(u["u_sk"], {"itemId": panel.id, "qty": 1, "projectId": "p2", "reason": "spare", "offBudget": True, "offBudgetNote": "Issued off the budget"})
        review.check(u["u_pm1"], "stock_movement", back.id, "checked")
        self.assertIsNone(act(back)); self.assertEqual(money.money("p2")["actual"], base + 1_500_000)
        self.err("invalid", stock.set_off_budget, u["u_fin"], rc[0].id, True, "x")

        # a price update is checked, then it is the WAC
        on_hand = sum(Decimal(str(x["qtyOnHand"])) for x in stock.balances() if x["itemId"] == panel.id)
        self.err("forbidden", stock.revalue_item, u["u_aud"], panel.id, {"unitCost": 1})
        self.err("invalid", stock.revalue_item, u["u_sk"], panel.id, {"unitCost": -5})
        self.err("invalid", stock.revalue_item, u["u_sk"], panel.id, {})
        self.err("invalid", stock.revalue_item, u["u_sk"], panel.id, {"unitCost": 150_000})
        pu = stock.revalue_item(u["u_sk"], panel.id, {"unitCost": 120_000, "reason": "Supplier invoice INV-88"})
        self.assertEqual((pu.movement_type, dec(pu.qty), dec(pu.unit_cost)), ("revaluation", on_hand, 120_000))
        self.assertEqual(stock.wac_of(panel.id), 150_000, "nothing changes until it is checked")
        self.err("conflict", stock.revalue_item, u["u_sk"], panel.id, {"unitCost": 130_000})
        self.assertTrue(any(i["id"] == pu.id and i["title"].startswith("Price update") and "120,000" in i["title"] for i in review.review_queue(u["u_fin"])))
        review.check(u["u_fin"], "stock_movement", pu.id, "checked")
        self.assertEqual(stock.wac_of(panel.id), 120_000)
        self.assertEqual(sum(Decimal(str(x["qtyOnHand"])) for x in stock.balances() if x["itemId"] == panel.id), on_hand, "quantities do not move")
        self.assertEqual(dec(act(paid).amount), 1_500_000, "stock already issued keeps its cost")
        self.assertEqual(dec(stock.issue_stock(u["u_sk"], {"itemId": panel.id, "qty": 1, "projectId": "p2"}).unit_cost), 120_000)
        voiding.void_record(u["u_dir"], "stock_movement", pu.id, "Wrong invoice")
        self.assertEqual(stock.wac_of(panel.id), 150_000, "removing it restores the old price")

        # edit an expense
        e = money.log_expense(u["u_ft1"], "p2", {"amount": 9_000_000, "description": "Solar panels", "category": "equipment", "attachmentIds": [self.photo(u["u_ft1"], "p2")]})
        review.check(u["u_fin"], "expense", e.id, "checked")
        m0 = money.money("p2")["actual"]
        self.err("forbidden", money.edit_expense, u["u_aud"], e.id, {"amount": 1})
        other_tech = User.objects.filter(pk="u_ft2").first()
        if other_tech:
            self.err("forbidden", money.edit_expense, other_tech, e.id, {"amount": 1})
        self.err("invalid", money.edit_expense, u["u_ft1"], e.id, {"amount": 9_000_000, "description": "Solar panels"})
        self.err("invalid", money.edit_expense, u["u_ft1"], e.id, {"amount": 0})
        e = money.edit_expense(u["u_fin"], e.id, {"amount": 90_000, "description": "Panel clamps"})
        self.assertEqual((dec(e.amount), e.description, e.review_status, e.review_version), (90_000, "Panel clamps", "pending", 2))
        self.assertFalse(Actual.objects.filter(source_ref__id=e.id).exists()); self.assertEqual(money.money("p2")["actual"], m0 - 9_000_000)
        self.assertTrue(ChronologyEvent.objects.filter(project_id="p2", summary__contains="amount ₦9,000,000 → ₦90,000", summary__endswith="back to Finance check").exists())
        review.check(u["u_fin"], "expense", e.id, "checked")
        self.assertEqual(dec(Actual.objects.get(source_ref__id=e.id).amount), 90_000)
        line = money.add_cost_item(u["u_fin"], "p2", {"category": "logistics", "label": "Transport", "plannedAmount": 100_000}); review.check(u["u_fin"], "cost_item", line.id, "checked")
        e = money.edit_expense(u["u_ft1"], e.id, {"costItemId": line.id}); self.assertEqual((e.cost_item_id, e.category), (line.id, "logistics"))
        e = money.edit_expense(u["u_ft1"], e.id, {"costItemId": "", "category": "civil"}); self.assertEqual((e.cost_item_id, e.category), (None, "civil"))

        # retire a duplicate
        self.err("conflict", stock.update_item, u["u_sk"], panel.id, {"isActive": False})
        dup = stock.find_or_create_item("HV 16kw batteries (ledger test)")
        stock.update_item(u["u_sk"], dup.id, {"isActive": False}); dup.refresh_from_db(); self.assertFalse(dup.is_active)
        van = stock.add_location(u["u_sk"], {"name": "Ledger test van", "type": "vehicle"})
        self.assertFalse(any(l["itemId"] == dup.id for l in stock.start_count(u["u_sk"], van.id).lines))
        self.assertTrue(stock.find_or_create_item("hv 16KW batteries (ledger test)").is_active, "stock arriving under the name brings it back")

    def test_set_on_hand_and_hide_items(self):
        """Akanimo, 2026-11-27: put Mr. Bidemi's counts straight onto the item, and hide what the store does not keep.
        Both go through checked adjustments. Mirrors the end of packages/api/test/ledger.test.mjs."""
        u = self.u; wh = stock.b.default_warehouse()
        it = stock.find_or_create_item("Deye battery 16 kWh (hide test)")
        self.err("forbidden", stock.adjust_stock, u["u_ft1"], it.id, {"qty": 86, "reason": "count"})
        self.err("invalid", stock.adjust_stock, u["u_sk"], it.id, {"qty": 86, "reason": " "})
        self.err("invalid", stock.adjust_stock, u["u_sk"], it.id, {"qty": -1, "reason": "count"})
        self.err("invalid", stock.adjust_stock, u["u_sk"], it.id, {"reason": "count"})
        self.err("invalid", stock.adjust_stock, u["u_sk"], it.id, {"qty": 0, "reason": "count"})
        up = stock.adjust_stock(u["u_sk"], it.id, {"qty": 86, "reason": "Store count by Mr. Bidemi"})
        self.assertEqual((up.movement_type, dec(up.qty), up.location_to_id, up.review_status), ("adjustment", 86, wh.id, "pending"))
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], 0)
        self.err("conflict", stock.adjust_stock, u["u_sk"], it.id, {"qty": 80, "reason": "recount"})
        self.assertTrue(any(i["id"] == up.id and i["title"] == f"Adjustment · {it.name} +86" for i in review.review_queue(u["u_fin"])))
        review.check(u["u_fin"], "stock_movement", up.id, "checked")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], 86)
        down = stock.adjust_stock(u["u_sk"], it.id, {"qty": 80, "reason": "recount"})
        self.assertEqual((dec(down.qty), down.location_from_id), (6, wh.id)); self.assertEqual(stock.available(it.id), 80)
        review.check(u["u_fin"], "stock_movement", down.id, "checked")
        self.err("forbidden", stock.retire_item, u["u_ft1"], it.id, {"reason": "x"})
        self.err("invalid", stock.retire_item, u["u_sk"], it.id, {})
        stock.retire_item(u["u_sk"], it.id, {"reason": "Not part of the store count"})
        it.refresh_from_db(); self.assertFalse(it.is_active)
        wd = StockMovement.objects.get(item=it, movement_type="adjustment", review_status="pending")
        self.assertEqual((dec(wd.qty), wd.location_from_id), (80, wh.id))
        self.err("conflict", stock.retire_item, u["u_sk"], it.id, {"reason": "x"})
        review.check(u["u_fin"], "stock_movement", wd.id, "checked")
        self.assertEqual(stock.balance_of(it.id)["qtyOnHand"], 0)
        z = stock.find_or_create_item("Never stocked (hide test)")
        stock.retire_item(u["u_sk"], z.id, {}); z.refresh_from_db()
        self.assertFalse(z.is_active); self.assertFalse(StockMovement.objects.filter(item=z).exists())

    def test_adding_to_a_checked_visit_reopens_the_review(self):
        u = self.u
        v = field.log_visit(u["u_ft1"], "p1", {"visitType": "inspection", "startedAt": "2026-09-10T09:00:00Z", "endedAt": "2026-09-10T10:00:00Z",
                                               "findings": "ok", "actionsTaken": "", "costTravel": 1000, "costLabour": 2000, "attachmentIds": [self.photo(u["u_ft1"])]})
        review.check(u["u_pm1"], "site_visit", v.id, "checked")
        v.refresh_from_db(); self.assertEqual(v.review_status, "checked")
        v = field.add_visit_photos(u["u_ft1"], v.id, {"attachmentIds": [self.photo(u["u_ft1"], caption="late evidence")]})
        self.assertEqual(v.review_status, "pending", "a checked record that is edited goes back for review")
        self.assertEqual(v.review_version, 2)
        self.assertIsNone(v.checked_by)
        self.assertTrue(any("re-entered review" in e.summary for e in v.project.events.all()))
