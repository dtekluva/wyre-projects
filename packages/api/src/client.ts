// In-memory API for the frontend-first phases. Same surface the Django backend will implement.
// Enforces: RBAC (§2), stage gates (§3), actor capture (§4), maker-checker + segregation of duties (§4.13, §5),
// money & stock rules (§0, §4.4, §4.10, §4.15, §11).
import { can as canFn, maySelfReview, rolesOn as rolesOnFn, type Permission } from "./rbac";
import { TOOL_CATEGORIES, STOCK_REQUEST_STATUS_LABEL, NARRATIVE_TTL_HOURS, kindOfFile, type AttachmentKind, type VoidKind, type StockRequest, type StockRequestStatus, type Expense, type ProjectNarrative } from "./types";
import { buildProjectReport, demoNarrative } from "./report";
import { CONTRACT_STATUS_LABEL, VAT_PAYMENT_METHOD_LABEL, VAT_TREATMENT_LABEL, type ContractStatus, type ClientInvoice, type InvoiceReceipt, type VatPayment, type VatPaymentMethod, type VatTreatment } from "./types";
import { DEFAULT_VAT_RATE, vatOn } from "./vat";
import { STAGES } from "./gates";
import * as seed from "./mock/data";
import * as seed2 from "./mock/data2";
import * as seed3 from "./mock/data3";
import {
  DOC_TYPE_LABEL, COST_CATEGORY_LABEL, MOVEMENT_LABEL, PROJECT_TYPE_LABEL, type ProjectType,
  type User, type InviteInput, UNNAMED_VENDOR, type Extraction, ASSET_TYPES, type Project, type ProjectMembership, type Document, type Attachment, type ChronologyEvent, type Approval, type Threshold,
  type Stage, type GateStatus, type DocType, type RoleCode, type EventType, type ReviewStatus,
  type Vendor, type InventoryItem, type StockLocation, type CostItem, type PurchaseOrder, type PurchaseItem, type GoodsReceipt, type Asset,
  type StockMovement, type StockBalance, type Actual, type ChangeOrder, type Retention, type QbBill, type CostCategory, type ProjectMoney, type AssetType,
  type AppNotification, type SiteVisit, type Issue, type CommissioningRecord, type HseIncident, type WarrantyClaim, type StockCount, type VisitType, type IssueCategory, type IssueSeverity,
  type IssueStatus, type HseType, type WarrantyStatus, type MeterIntegrity, VISIT_TYPE_LABEL, HSE_TYPE_LABEL, COMMISSIONING_TEMPLATE,
} from "./types";

export class ApiError extends Error {
  constructor(message: string, public code: "forbidden" | "invalid" | "not_found" | "conflict") { super(message); }
}

export type ReviewKind = "document" | "attachment" | "goods_receipt" | "stock_movement" | "cost_item" | "site_visit" | "issue" | "commissioning" | "hse" | "warranty" | "client_invoice" | "vat_payment" | "expense";
export interface ReviewItem {
  kind: ReviewKind; id: string; projectId?: string; title: string; subtitle: string; amount?: number;
  submittedBy: string; submittedAt: string; ageDays: number; overdue: boolean;
  item: Document | Attachment | GoodsReceipt | StockMovement | CostItem | SiteVisit | Issue | CommissioningRecord | HseIncident | WarrantyClaim | Expense | ClientInvoice | VatPayment;
}

/** Spec §4.1 — fields captured when a project is opened (stage 0, RAG green, nothing committed yet) */
export interface NewProjectInput {
  name: string; clientName: string; branchName: string; location: string;
  projectType: ProjectType; systemCapacityKwp?: number;
  /** net of VAT — the number the contract is written in. `contractValue` is accepted as an alias and treated as NET */
  contractValueNet?: number; contractValue?: number; vatRate?: number; vatTreatment?: VatTreatment;
  /** tick when the signed contract is already in hand; otherwise the project opens as a draft */
  contractReceived?: boolean;
  approvedBudget?: number; retentionPercent?: number;
  pmId: string; leadEngineerId: string;
  /** planned completion date of stage 0 (proposal sign-off), YYYY-MM-DD */
  proposalDueDate?: string;
  /** planned handover (stage 6 exit), YYYY-MM-DD — the date people actually know at the start */
  targetHandoverDate?: string;
}

type Listener = () => void;
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
const round = (n: number) => Math.round(n * 100) / 100;
const GLOBAL: RoleCode[] = ["director", "finance", "store_keeper", "auditor"];
const CATS: CostCategory[] = ["equipment", "civil", "labour", "logistics", "permits", "contingency", "om"];

export class MockApi {
  users: User[] = clone(seed.users);
  projects: Project[] = clone(seed.projects);
  memberships: ProjectMembership[] = clone(seed.memberships);
  documents: Document[] = clone(seed.documents);
  attachments: Attachment[] = clone([...seed.attachments, ...seed3.attachments]);
  events: ChronologyEvent[] = clone(seed.events);
  approvals: Approval[] = clone(seed.approvals);
  thresholds: Threshold[] = clone(seed.thresholds);
  // phase 2
  vendors: Vendor[] = clone(seed2.vendors);
  locations: StockLocation[] = clone([...seed2.locations, ...seed3.locations]);
  items: InventoryItem[] = clone(seed2.items);
  costItems: CostItem[] = clone(seed2.costItems);
  purchaseOrders: PurchaseOrder[] = clone(seed2.purchaseOrders);
  goodsReceipts: GoodsReceipt[] = clone(seed2.goodsReceipts);
  assets: Asset[] = clone(seed2.assets);
  movements: StockMovement[] = clone([...seed2.movements, ...seed3.movements]);
  actuals: Actual[] = clone(seed2.actuals);
  changeOrders: ChangeOrder[] = clone(seed2.changeOrders);
  retentions: Retention[] = clone(seed2.retentions);
  clientInvoices: ClientInvoice[] = clone(seed3.clientInvoices);
  vatPayments: VatPayment[] = clone(seed3.vatPayments);
  qbBills: QbBill[] = clone(seed2.qbBills);
  // phase 3
  visits: SiteVisit[] = clone(seed3.visits);
  issues: Issue[] = clone(seed3.issues);
  commissionings: CommissioningRecord[] = clone(seed3.commissionings);
  hseIncidents: HseIncident[] = clone(seed3.hseIncidents);
  warrantyClaims: WarrantyClaim[] = clone(seed3.warrantyClaims);
  stockCounts: StockCount[] = clone(seed3.stockCounts);
  stockRequests: StockRequest[] = clone(seed3.stockRequests);
  expenses: Expense[] = [];
  narratives: ProjectNarrative[] = [];

  private listeners = new Set<Listener>();
  private seq = 1000;
  private static KEY = "wyre.tracker.state.v3";
  private static PERSISTED = ["projects","memberships","documents","attachments","events","approvals","thresholds",
    "vendors","locations","items","costItems","purchaseOrders","goodsReceipts","assets","movements","actuals","changeOrders","retentions","qbBills","visits","issues","commissionings","hseIncidents","warrantyClaims","stockCounts","stockRequests","expenses","narratives","extractions","clientInvoices","vatPayments","seq"] as const;

  /** Synchronous key-value storage (web: localStorage). Native apps hydrate asynchronously via serialize()/hydrate() instead. */
  private storage: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } | null =
    typeof localStorage !== "undefined" ? localStorage : null;
  setStorage(s: MockApi["storage"]) { this.storage = s; this.load(); }
  constructor() { this.load(); }
  private load() {
    try {
      const raw = this.storage?.getItem(MockApi.KEY) ?? null;
      if (!raw) return;
      this.hydrate(raw);
    } catch { /* ignore corrupt state */ }
  }
  /** Full state as JSON (for async persistence, e.g. AsyncStorage on native). */
  serialize(): string {
    const st: Record<string, unknown> = {};
    for (const k of MockApi.PERSISTED) st[k] = (this as unknown as Record<string, unknown>)[k];
    return JSON.stringify(st);
  }
  /** Replace state from serialize() output. Notifies listeners. */
  hydrate(json: string | Record<string, unknown>) {
    const st = typeof json === "string" ? JSON.parse(json) : json;
    for (const k of MockApi.PERSISTED) if (st[k] !== undefined) (this as unknown as Record<string, unknown>)[k] = st[k];
    this.listeners.forEach((fn) => fn());
  }
  private persist() {
    try { this.storage?.setItem(MockApi.KEY, this.serialize()); } catch { /* quota / private mode */ }
  }
  /** Restore the seed data set. */
  reset() {
    try { this.storage?.removeItem(MockApi.KEY); } catch { /* ignore */ }
    Object.assign(this, { projects: clone(seed.projects), memberships: clone(seed.memberships), documents: clone(seed.documents), attachments: clone([...seed.attachments, ...seed3.attachments]),
      events: clone(seed.events), approvals: clone(seed.approvals), thresholds: clone(seed.thresholds),
      vendors: clone(seed2.vendors), locations: clone([...seed2.locations, ...seed3.locations]), items: clone(seed2.items), costItems: clone(seed2.costItems), purchaseOrders: clone(seed2.purchaseOrders),
      goodsReceipts: clone(seed2.goodsReceipts), assets: clone(seed2.assets), movements: clone([...seed2.movements, ...seed3.movements]), actuals: clone(seed2.actuals),
      changeOrders: clone(seed2.changeOrders), retentions: clone(seed2.retentions), clientInvoices: clone(seed3.clientInvoices), vatPayments: clone(seed3.vatPayments), qbBills: clone(seed2.qbBills),
      visits: clone(seed3.visits), issues: clone(seed3.issues), commissionings: clone(seed3.commissionings), hseIncidents: clone(seed3.hseIncidents), warrantyClaims: clone(seed3.warrantyClaims), stockCounts: clone(seed3.stockCounts), seq: 1000 });
    this.emit();
  }
  isDirty() { try { return (this.storage?.getItem(MockApi.KEY) ?? null) !== null; } catch { return false; } }

  subscribe(fn: Listener) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { this.persist(); this.listeners.forEach((fn) => fn()); }
  /** `${prefix}_${8 hex}` — same format the backend accepts as a client-supplied id (optimistic apply / offline replay). */
  protected id = (p: string) => { this.seq++; const r = (typeof crypto !== "undefined" && "getRandomValues" in crypto) ? Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("") : Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0"); return `${p}_${r}`; };
  private now = () => new Date().toISOString();
  thresholdNum(key: string, fallback: number) { const t = this.thresholds.find((x) => x.key === key); return t ? Number(t.value) : fallback; }

  // ---------- users & access ----------
  getUsers() { return this.users; }
  getUser(id: string) { const u = this.users.find((x) => x.id === id); if (!u) throw new ApiError("User not found", "not_found"); return u; }
  /** Display-safe lookup: returns a placeholder instead of throwing when the store has not hydrated yet
   *  (remote sign-out, or the first render before the snapshot lands). Use in render paths; `getUser` in rules. */
  userOrStub(id?: string): User {
    const u = id ? this.users.find((x) => x.id === id) : undefined;
    return u ?? { id: id ?? "", name: id ?? "—", email: "", roles: [], initials: "—" };
  }
  userName(id?: string) { return id ? this.users.find((x) => x.id === id)?.name ?? id : "—"; }
  rolesOn(userId: string, projectId?: string): RoleCode[] {
    const u = this.users.find((x) => x.id === userId);
    return u ? rolesOnFn(u, projectId, this.memberships) : [];
  }
  /** Permission follows the role, on every project — see rbac.rolesOn. An unknown user has no permissions
   *  rather than being an error: the store is briefly empty while a remote session signs out, and a render
   *  then must not throw. */
  can(userId: string, perm: Permission, projectId?: string) {
    const u = this.users.find((x) => x.id === userId);
    if (!u) return false;
    if (canFn(u, perm, projectId, this.memberships)) return true;
    // A project may delegate one permission to one named person — mirrors rbac.DELEGATED on the server.
    // A techlead assigns commissioning per site so the tech who did the install records their own readings.
    if (perm === "commissioning.create" && projectId) {
      return this.projects.some((p) => p.id === projectId && p.commissioningAssigneeId === userId);
    }
    return false;
  }
  /** can the user do this on ANY project they belong to (for nav / listing) */
  canAnywhere(userId: string, perm: Permission) { return this.can(userId, perm) || this.projects.some((p) => this.can(userId, perm, p.id)); }
  private require(userId: string, perm: Permission, projectId?: string) {
    if (!this.can(userId, perm, projectId)) throw new ApiError(`Your role does not allow "${perm}" here`, "forbidden");
  }
  hasGlobal(userId: string) { return this.getUser(userId).roles.some((r) => GLOBAL.includes(r)); }

  // ---------- lookups ----------
  vendorName(id?: string) { return id ? this.vendors.find((v) => v.id === id)?.name ?? id : "—"; }
  item(id: string) { const it = this.items.find((i) => i.id === id); if (!it) throw new ApiError("Item not found", "not_found"); return it; }
  itemName(id: string) { return this.items.find((i) => i.id === id)?.name ?? id; }
  locationName(id?: string) { return id ? this.locations.find((l) => l.id === id)?.name ?? id : "—"; }
  projectCode(id?: string) { return id ? this.projects.find((p) => p.id === id)?.code ?? id : "—"; }

  // ---------- projects ----------
  /** The portfolio is company-wide: any signed-in member of staff sees every project. Membership decides what
   *  you may DO on a project, which `can()` still enforces — not whether you may look at it. */
  listProjects(_userId: string): Project[] { return this.projects; }
  /** Projects this user is assigned to — for "my work" views and for pickers that must not offer a project
   *  the user would be refused on. */
  myProjects(userId: string): Project[] {
    const mine = new Set(this.memberships.filter((m) => m.userId === userId && !m.revokedAt).map((m) => m.projectId));
    return this.projects.filter((p) => mine.has(p.id));
  }
  /** Projects where this user may actually perform `perm` (membership or a global role). */
  projectsFor(userId: string, perm: Permission): Project[] { return this.projects.filter((p) => this.can(userId, perm, p.id)); }
  private raw(id: string) { const p = this.projects.find((x) => x.id === id); if (!p) throw new ApiError("Project not found", "not_found"); return p; }
  getProject(_userId: string, id: string): Project { return this.raw(id); }
  listMemberships(projectId: string) { return this.memberships.filter((m) => m.projectId === projectId && !m.revokedAt); }

  /** project.create is granted by base role (Admin, PM) — there is no project to be a member of yet */
  canCreateProject(userId: string) { return canFn(this.getUser(userId), "project.create", undefined, this.memberships); }
  nextProjectCode() {
    const year = new Date().getFullYear();
    const used = this.projects.map((p) => p.code.match(/^WYR-(\d{4})-(\d+)$/)).filter((m): m is RegExpMatchArray => !!m && Number(m[1]) === year).map((m) => Number(m[2]));
    return `WYR-${year}-${String((used.length ? Math.max(...used) : 0) + 1).padStart(3, "0")}`;
  }
  createProject(actorId: string, input: NewProjectInput): Project {
    if (!this.canCreateProject(actorId)) throw new ApiError('Your role does not allow "project.create"', "forbidden");
    const req = (v: string | undefined, label: string) => { const t = (v ?? "").trim(); if (!t) throw new ApiError(`${label} is required`, "invalid"); return t; };
    const name = req(input.name, "Project name"), clientName = req(input.clientName, "Client"), branchName = req(input.branchName, "Branch / site"), location = req(input.location, "Location");
    if (!(input.projectType in PROJECT_TYPE_LABEL)) throw new ApiError("Unknown project type", "invalid");
    const money = (v: number | undefined, label: string, fallback = 0) => { const n = v === undefined || v === null || Number.isNaN(v) ? fallback : Number(v); if (!Number.isFinite(n) || n < 0) throw new ApiError(`${label} must be zero or more`, "invalid"); return round(n); };
    const contractValueNet = money(input.contractValueNet ?? input.contractValue, "Contract value"); const approvedBudget = money(input.approvedBudget, "Approved budget");
    if (approvedBudget > contractValueNet && contractValueNet > 0) throw new ApiError("Approved budget cannot exceed the net contract value", "invalid");
    const vatRate = input.vatRate === undefined || input.vatRate === null ? DEFAULT_VAT_RATE : Number(input.vatRate);
    if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) throw new ApiError("VAT rate must be between 0 and 100 %", "invalid");
    const vatTreatment: VatTreatment = input.vatTreatment ?? "standard";
    if (!(vatTreatment in VAT_TREATMENT_LABEL)) throw new ApiError("Unknown VAT treatment", "invalid");
    const vatAmount = vatOn(contractValueNet, vatRate, vatTreatment); const contractValue = contractValueNet + vatAmount;
    const retentionPercent = input.retentionPercent === undefined ? this.thresholdNum("retention.percent", 5) : Number(input.retentionPercent);
    if (!Number.isFinite(retentionPercent) || retentionPercent < 0 || retentionPercent > 20) throw new ApiError("Retention must be between 0 and 20 %", "invalid");
    if (input.systemCapacityKwp !== undefined && !(Number(input.systemCapacityKwp) > 0)) throw new ApiError("System capacity must be a positive number of kWp", "invalid");
    if (input.proposalDueDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.proposalDueDate)) throw new ApiError("Proposal due date must be YYYY-MM-DD", "invalid");
    if (input.targetHandoverDate && !/^\d{4}-\d{2}-\d{2}$/.test(input.targetHandoverDate)) throw new ApiError("Target handover must be YYYY-MM-DD", "invalid");
    if (input.proposalDueDate && input.targetHandoverDate && input.targetHandoverDate < input.proposalDueDate) throw new ApiError("Target handover cannot be before the proposal sign-off", "invalid");
    const pm = this.getUser(input.pmId); if (!pm.roles.includes("techlead")) throw new ApiError(`${pm.name} is not a Tech Lead`, "invalid");
    const le = this.getUser(input.leadEngineerId); if (!le.roles.includes("techlead")) throw new ApiError(`${le.name} is not a Tech Lead`, "invalid");
    if (this.projects.some((p) => p.name.trim().toLowerCase() === name.toLowerCase())) throw new ApiError("A project with that name already exists", "conflict");
    const at = this.now();
    const p: Project = {
      id: this.id("p"), code: this.nextProjectCode(), name, clientName, branchName, location,
      projectType: input.projectType, systemCapacityKwp: input.systemCapacityKwp ? Number(input.systemCapacityKwp) : undefined,
      stage: 0, rag: "green", pmId: pm.id, leadEngineerId: le.id,
      contractValueNet, vatRate, vatTreatment, vatAmount, contractValue, approvedBudget, committed: 0, actual: 0,
      contractStatus: input.contractReceived ? "received" : "draft", contractReceivedOn: input.contractReceived ? at.slice(0, 10) : undefined, contractReceivedBy: input.contractReceived ? actorId : undefined,
      stagePlanned: { ...(input.proposalDueDate ? { 0: input.proposalDueDate } : {}), ...(input.targetHandoverDate ? { 6: input.targetHandoverDate } : {}) }, stageActual: {},
      retentionPercent, openIssues: { critical: 0, high: 0, medium: 0, low: 0 },
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId,
    };
    this.projects.push(p);
    this.log(p.id, actorId, "project_created", `Project created — ${p.code} · ${PROJECT_TYPE_LABEL[p.projectType]} · ${this.fmt(contractValueNet)} net of VAT`, undefined, { model: "Project", id: p.id });
    for (const [uid, role] of [[pm.id, "techlead"], [le.id, "techlead"]] as const) {
      this.memberships.push({ id: this.id("m"), projectId: p.id, userId: uid, role, grantedBy: actorId, grantedAt: at });
      this.log(p.id, actorId, "role_granted", `${this.userName(uid)} granted ${role}`);
    }
    this.emit();
    return p;
  }

  // ---------- chronology ----------
  listEvents(projectId?: string): ChronologyEvent[] {
    const ev = projectId ? this.events.filter((e) => e.projectId === projectId) : this.events;
    return [...ev].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  }
  private log(projectId: string | undefined, actorId: string, eventType: EventType, summary: string, detail?: string, ref?: ChronologyEvent["ref"]) {
    if (!projectId) return;
    this.events.push({ id: this.id("ev"), projectId, occurredAt: this.now(), actorId, eventType, summary, detail, ref });
    const p = this.raw(projectId); p.updatedAt = this.now(); p.updatedBy = actorId;
  }

  // ---------- documents & attachments ----------
  listDocuments(projectId: string) { return this.documents.filter((d) => d.projectId === projectId).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)); }
  listAttachments(projectId: string) { return this.attachments.filter((a) => a.projectId === projectId).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)); }

  addDocument(actorId: string, projectId: string, input: { docType: DocType; title: string; fileName?: string; sizeBytes?: number; issuer?: string; expiresAt?: string; blob?: Blob }): Document {
    this.require(actorId, "document.create", projectId);
    const at = this.now();
    const prior = this.documents.filter((d) => d.projectId === projectId && d.docType === input.docType).length;
    const doc: Document = {
      id: this.id("doc"), projectId, docType: input.docType, title: input.title, status: "submitted",
      issuedAt: at, expiresAt: input.expiresAt, issuer: input.issuer, version: prior + 1,
      fileName: input.fileName ?? input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-") + ".pdf", sizeBytes: input.sizeBytes ?? input.blob?.size ?? 320_000,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1,
    };
    this.documents.push(doc);
    this.log(projectId, actorId, "document_added", `${DOC_TYPE_LABEL[doc.docType]} — "${doc.title}" submitted (pending check)`, undefined, { model: "Document", id: doc.id });
    this.emit(); return doc;
  }

  addAttachment(actorId: string, projectId: string, input: { fileName: string; caption?: string; kind?: AttachmentKind; linkedTo?: Attachment["linkedTo"]; gps?: Attachment["gps"]; blob?: Blob; sizeBytes?: number }): Attachment {
    this.require(actorId, "attachment.create", projectId);
    const at = this.now();
    const att: Attachment = {
      id: this.id("att"), projectId, fileName: input.fileName,
      // The bytes decide what this is. The server re-derives it from the upload; this keeps the local guess honest.
      mime: input.blob?.type || (input.kind === "document" ? "application/pdf" : input.kind === "video" ? "video/mp4" : "image/jpeg"),
      sizeBytes: input.sizeBytes ?? input.blob?.size ?? 1_400_000, kind: input.kind ?? (input.blob?.type ? kindOfFile(input.blob.type, input.fileName) : kindOfFile(undefined, input.fileName)), capturedAt: at,
      sha256: Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join(""),
      uploadedBy: actorId, uploadedAt: at, linkedTo: input.linkedTo, caption: input.caption, gps: input.gps,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1,
    };
    this.attachments.push(att);
    this.log(projectId, actorId, "attachment_added", `Uploaded ${att.fileName}${att.caption ? " — " + att.caption : ""} (pending check)`, undefined, { model: "Attachment", id: att.id });
    this.emit(); return att;
  }

  /** Evidence attached to an approval-bearing object (e.g. a write-off): the Approval is its four-eyes check (§4.13), so it is not queued separately. */
  addEvidence(actorId: string, input: { fileName: string; caption?: string; projectId?: string; linkedTo?: Attachment["linkedTo"]; blob?: Blob; sizeBytes?: number }): Attachment {
    this.require(actorId, "attachment.create", input.projectId);
    const at = this.now();
    const att: Attachment = { id: this.id("att"), projectId: input.projectId ?? "", fileName: input.fileName, mime: "image/jpeg", sizeBytes: input.sizeBytes ?? input.blob?.size ?? 1_200_000, kind: "image", capturedAt: at,
      sha256: Array.from({ length: 64 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join(""), uploadedBy: actorId, uploadedAt: at, linkedTo: input.linkedTo, caption: input.caption,
      reviewStatus: "checked", submittedBy: actorId, submittedAt: at, reviewVersion: 1, checkComment: "Verified through the linked approval" };
    this.attachments.push(att); return att;
  }

  // ---------- maker-checker ----------
  private checkPerm(kind: ReviewKind): Permission {
    return ({ document: "document.check", attachment: "attachment.check", goods_receipt: "goods_receipt.check", stock_movement: "inventory.check", cost_item: "cost.check",
      site_visit: "visit.check", issue: "issue.check", commissioning: "commissioning.check", hse: "hse.check", warranty: "warranty.check", client_invoice: "billing.manage", vat_payment: "billing.manage", expense: "cost.check" } as const)[kind];
  }
  private findReviewable(kind: ReviewKind, id: string) {
    const list = ({ document: this.documents, attachment: this.attachments, goods_receipt: this.goodsReceipts, stock_movement: this.movements, cost_item: this.costItems,
      site_visit: this.visits, issue: this.issues, commissioning: this.commissionings, hse: this.hseIncidents, warranty: this.warrantyClaims, client_invoice: this.clientInvoices, vat_payment: this.vatPayments, expense: this.expenses } as Record<ReviewKind, { id: string }[]>)[kind];
    const it = list.find((x) => x.id === id); if (!it) throw new ApiError("Item not found", "not_found");
    return it as ReviewItem["item"];
  }
  reviewQueue(userId: string): ReviewItem[] {
    const nowMs = Date.now(); const items: ReviewItem[] = [];
    const escalation = this.thresholdNum("check.escalation_days", 3);
    const push = (kind: ReviewKind, it: ReviewItem["item"], projectId: string | undefined, title: string, subtitle: string, amount?: number) => {
      if (it.reviewStatus !== "pending" || (it as { voidedAt?: string }).voidedAt) return;
      if (it.submittedBy === userId && !maySelfReview(this.userOrStub(userId))) return; // segregation of duties
      if (!this.can(userId, this.checkPerm(kind), projectId)) return;
      const ageDays = Math.floor((nowMs - new Date(it.submittedAt).getTime()) / 86400000);
      items.push({ kind, id: it.id, projectId, title, subtitle, amount, submittedBy: it.submittedBy, submittedAt: it.submittedAt, ageDays, overdue: ageDays > escalation, item: it });
    };
    this.documents.forEach((d) => push("document", d, d.projectId, d.title, DOC_TYPE_LABEL[d.docType]));
    this.attachments.forEach((a) => push("attachment", a, a.projectId, a.caption ?? a.fileName, a.linkedTo ? `${a.linkedTo.model}: ${a.linkedTo.label}` : a.kind === "image" ? "Photo" : a.kind === "video" ? "Video" : "File"));
    this.goodsReceipts.forEach((g) => { const po = this.purchaseOrders.find((p) => p.id === g.poId);
      push("goods_receipt", g, g.projectId, `${g.grnNumber} · ${this.vendorName(po?.vendorId)}`, `${g.lines.length} line${g.lines.length > 1 ? "s" : ""} against ${po?.poNumber}`, this.grnValue(g)); });
    // "receipt" included: a receipt against a PO arrives already checked, but stock taken in without
    // one is pending and has to be reviewable. Mirrors the backend queryset in review._collect.
    this.movements.filter((m) => ["receipt", "issue", "return", "transfer", "revaluation", "adjustment"].includes(m.movementType) && m.sourceRef?.model !== "SiteVisit").forEach((m) =>
      push("stock_movement", m, m.projectId, this.movementTitle(m, " · "), [m.sourceRef?.label, m.offBudget ? "not charged to the project" : ""].filter(Boolean).join(" · "), m.totalCost));
    this.costItems.forEach((c) => push("cost_item", c, c.projectId, c.label, `Budget line · ${COST_CATEGORY_LABEL[c.category]}`, c.plannedAmount));
    this.expenses.forEach((e) => push("expense", e, e.projectId, `Expense · ${e.description}`, `${COST_CATEGORY_LABEL[e.category]} · ${e.date}${e.payee ? ` · ${e.payee}` : ""} · ${e.attachmentIds.length} receipt${e.attachmentIds.length === 1 ? "" : "s"}`, e.amount));
    this.visits.forEach((v) => push("site_visit", v, v.projectId, `${VISIT_TYPE_LABEL[v.visitType]} visit · ${v.startedAt.slice(0, 10)}`, `${v.technicianIds.map((t) => this.userName(t)).join(", ")} · ${v.parts.length} part line${v.parts.length === 1 ? "" : "s"} · ${v.attachmentIds.length} photo${v.attachmentIds.length === 1 ? "" : "s"}`, v.costTotal));
    this.issues.forEach((i) => push("issue", i, i.projectId, `${i.status === "resolved" ? "Resolution" : "Issue report"} · ${i.title}`, `${i.severity} · ${i.category}${i.status === "resolved" ? " · after photo attached" : ""}`, i.costToResolve || undefined));
    this.commissionings.forEach((c) => push("commissioning", c, c.projectId, `Commissioning record · ${c.result}`, `${c.items.filter((i) => i.pass).length}/${c.items.length} checklist pass · meter integrity ${Object.values(c.meter).every(Boolean) ? "pass" : "FAIL"}`));
    this.hseIncidents.forEach((h) => push("hse", h, h.projectId, `HSE · ${HSE_TYPE_LABEL[h.type]}`, `${h.severity} · ${h.description.slice(0, 70)}`));
    this.warrantyClaims.forEach((w) => push("warranty", w, w.projectId, `Warranty claim · ${this.assets.find((a) => a.id === w.assetId)?.serial ?? w.assetId}`, `${w.status} · ${this.vendorName(w.vendorId)}`, w.costRecovered || undefined));
    this.clientInvoices.forEach((i) => push("client_invoice", i, i.projectId, `Invoice ${i.invoiceNumber} · ${this.raw(i.projectId).clientName}`, `${i.description} · net ${this.fmt(i.netAmount)} + VAT ${this.fmt(i.vatAmount)}`, i.grossAmount));
    this.vatPayments.forEach((v) => push("vat_payment", v, v.projectId, `VAT payment · ${this.fmt(v.amount)}`, `${VAT_PAYMENT_METHOD_LABEL[v.method]} · ${v.paidOn}${v.note ? ` · ${v.note}` : ""}`, v.amount));
    return items.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
  }
  pendingChecks(projectId: string) {
    return this.documents.filter((d) => d.projectId === projectId && d.reviewStatus === "pending" && !d.voidedAt).length
      + this.attachments.filter((a) => a.projectId === projectId && a.reviewStatus === "pending" && !a.voidedAt).length
      + this.goodsReceipts.filter((g) => g.projectId === projectId && g.reviewStatus === "pending" && !g.voidedAt).length
      + this.movements.filter((m) => m.projectId === projectId && m.reviewStatus === "pending" && !m.voidedAt && m.movementType !== "write_off").length
      + this.costItems.filter((c) => c.projectId === projectId && c.reviewStatus === "pending" && !c.voidedAt).length
      + this.visits.filter((v) => v.projectId === projectId && v.reviewStatus === "pending" && !v.voidedAt).length
      + this.issues.filter((i) => i.projectId === projectId && i.reviewStatus === "pending" && !i.voidedAt).length
      + this.commissionings.filter((c) => c.projectId === projectId && c.reviewStatus === "pending").length
      + this.hseIncidents.filter((h) => h.projectId === projectId && h.reviewStatus === "pending").length
      + this.warrantyClaims.filter((w) => w.projectId === projectId && w.reviewStatus === "pending").length
      + this.clientInvoices.filter((i) => i.projectId === projectId && i.reviewStatus === "pending" && !i.voidedAt).length
      + this.vatPayments.filter((v) => v.projectId === projectId && v.reviewStatus === "pending" && !v.voidedAt).length
      + this.expenses.filter((e) => e.projectId === projectId && e.reviewStatus === "pending" && !e.voidedAt).length;
  }

  check(kind: ReviewKind, id: string, actorId: string, decision: Exclude<ReviewStatus, "pending">, comment?: string) {
    const item = this.findReviewable(kind, id);
    const projectId = "projectId" in item ? (item as { projectId?: string }).projectId : undefined;
    if (item.reviewStatus !== "pending") throw new ApiError("Already reviewed", "conflict");
    if (item.submittedBy === actorId && !maySelfReview(this.userOrStub(actorId))) throw new ApiError("You cannot check your own submission (segregation of duties)", "forbidden");
    this.require(actorId, this.checkPerm(kind), projectId);
    if (decision === "rejected" && !comment?.trim()) throw new ApiError("A comment is required to reject", "invalid");
    const at = this.now();
    item.reviewStatus = decision; item.checkedBy = actorId; item.checkedAt = at; item.checkComment = comment?.trim() || undefined;
    const ok = decision === "checked";
    let label = "";
    switch (kind) {
      case "document": { const d = item as Document; d.status = ok ? "approved" : "submitted"; d.updatedAt = at; d.updatedBy = actorId; label = d.title; break; }
      case "attachment": { const a = item as Attachment; label = a.caption ?? a.fileName; break; }
      case "cost_item": { const c = item as CostItem; c.updatedAt = at; c.updatedBy = actorId; label = `budget line ${c.label}`; break; }
      case "goods_receipt": { const g = item as GoodsReceipt; label = g.grnNumber; if (ok) this.postGoodsReceipt(g, actorId); break; }
      case "stock_movement": { const m = item as StockMovement; label = this.movementTitle(m, " "); if (ok) this.postMovementEffects(m, actorId); break; }
      case "site_visit": { const v = item as SiteVisit; v.updatedAt = at; v.updatedBy = actorId; label = `${VISIT_TYPE_LABEL[v.visitType]} visit ${v.startedAt.slice(0, 10)}`;
        for (const part of v.parts) { const m = this.movements.find((x) => x.id === part.movementId); if (!m || m.reviewStatus !== "pending") continue;
          m.reviewStatus = decision; m.checkedBy = actorId; m.checkedAt = at; if (ok) this.postMovementEffects(m, actorId); }
        if (ok && v.costTravel + v.costLabour > 0) this.actuals.push({ id: this.id("act"), projectId: v.projectId, category: "om", source: "visit", sourceRef: { model: "SiteVisit", id: v.id, label: `${VISIT_TYPE_LABEL[v.visitType]} visit — travel + labour` },
          amount: v.costTravel + v.costLabour, date: at, attachmentIds: v.attachmentIds, createdBy: actorId });
        break; }
      case "issue": { const i = item as Issue; i.updatedAt = at; i.updatedBy = actorId; label = i.title;
        if (i.status === "resolved") { if (ok) { i.status = "closed"; if (i.costToResolve > 0) this.actuals.push({ id: this.id("act"), projectId: i.projectId, category: "om", source: "issue", sourceRef: { model: "Issue", id: i.id, label: `Issue resolved — ${i.title}` }, amount: i.costToResolve, date: at, attachmentIds: i.afterAttachmentIds, createdBy: actorId }); }
          else { i.status = "in_progress"; i.resolvedAt = undefined; i.resolvedBy = undefined; } }
        else if (!ok) i.status = "wont_fix";
        break; }
      case "expense": { const e = item as Expense; e.updatedAt = at; e.updatedBy = actorId; label = `expense ${this.fmt(e.amount)} · ${e.description}`;
        if (ok) this.actuals.push({ id: this.id("act"), projectId: e.projectId, costItemId: e.costItemId, category: e.category, source: "expense",
          sourceRef: { model: "Expense", id: e.id, label: `${e.description}${e.payee ? ` — ${e.payee}` : ""}` }, amount: e.amount, date: `${e.date}T12:00:00.000Z`, attachmentIds: e.attachmentIds, createdBy: actorId });
        break; }
      case "commissioning": { const c = item as CommissioningRecord; c.updatedAt = at; c.updatedBy = actorId; label = `commissioning record (${c.result})`;
        if (ok && c.result !== "fail") this.emitCommissioningEvidence(c, actorId); break; }
      case "hse": { const h = item as HseIncident; h.updatedAt = at; h.updatedBy = actorId; label = `HSE ${HSE_TYPE_LABEL[h.type]}`; break; }
      case "vat_payment": { const v = item as VatPayment; v.updatedAt = at; v.updatedBy = actorId; label = `VAT payment ${this.fmt(v.amount)}`; break; }
      case "client_invoice": { const i = item as ClientInvoice; i.updatedAt = at; i.updatedBy = actorId; label = `invoice ${i.invoiceNumber} · ${this.fmt(i.grossAmount)} gross`; break; }
      case "warranty": { const w = item as WarrantyClaim; w.updatedAt = at; w.updatedBy = actorId; label = `warranty claim ${this.assets.find((a) => a.id === w.assetId)?.serial ?? ""}`;
        if (ok && w.costRecovered > 0 && ["accepted", "refunded", "replaced"].includes(w.status) && !this.actuals.some((a) => a.sourceRef.id === w.id))
          this.actuals.push({ id: this.id("act"), projectId: w.projectId, category: "om", source: "warranty", sourceRef: { model: "WarrantyClaim", id: w.id, label: `Warranty recovery — ${this.vendorName(w.vendorId)}` }, amount: -w.costRecovered, date: at, attachmentIds: [], createdBy: actorId });
        break; }
    }
    const model = { document: "Document", attachment: "Attachment", goods_receipt: "GoodsReceipt", stock_movement: "StockMovement", cost_item: "CostItem", site_visit: "SiteVisit", issue: "Issue", commissioning: "CommissioningRecord", hse: "HseIncident", warranty: "WarrantyClaim", client_invoice: "ClientInvoice", vat_payment: "VatPayment", expense: "Expense" }[kind];
    this.log(projectId, actorId, ok ? "check_passed" : "check_rejected", `${ok ? "Checked" : "Rejected"}: ${label}`, comment?.trim() || undefined, { model, id });
    this.emit();
  }

  // ---------- stage gates ----------
  gateStatus(projectId: string): GateStatus {
    const p = this.raw(projectId); const def = STAGES[p.stage];
    if (def.terminal) return { stage: p.stage, name: def.name, items: [], ready: false, approverRoles: [], terminal: true };
    const items = def.evidence.map((docType) => {
      const doc = this.documents.filter((d) => d.projectId === projectId && d.docType === docType && !d.voidedAt).sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
      const state = !doc ? "missing" : doc.reviewStatus === "checked" ? "ok" : doc.reviewStatus === "pending" ? "pending" : "rejected";
      return { docType, label: DOC_TYPE_LABEL[docType], state, document: doc } as const;
    });
    const pendingApproval = this.approvals.find((a) => a.projectId === projectId && a.kind === "gate" && a.status === "pending");
    return { stage: p.stage, name: def.name, nextStage: (p.stage + 1) as Stage, items: [...items], ready: items.every((i) => i.state === "ok"),
      approverRoles: def.approverRoles, pendingApproval, terminal: false };
  }
  requestGate(projectId: string, actorId: string): Approval {
    this.require(actorId, "gate.request", projectId);
    const g = this.gateStatus(projectId);
    if (g.terminal) throw new ApiError("Project is closed", "conflict");
    if (g.pendingApproval) throw new ApiError("A gate approval is already pending", "conflict");
    // The checklist informs, it no longer blocks. What is missing goes into the description so the
    // approver signs off knowingly, and so a gate passed with gaps reads differently later.
    const next = STAGES[g.nextStage!];
    const outstanding = g.items.filter((i) => i.state !== "ok").map((i) => i.label);
    const ap: Approval = {
      id: this.id("ap"), projectId, kind: "gate", title: `Gate ${g.stage} → ${g.nextStage} · ${STAGES[g.stage].short} → ${next.short}`,
      description: outstanding.length
        ? `Requested with ${outstanding.length} of ${g.items.length} evidence items outstanding: ${outstanding.join(", ")}.`
        : `All gate-${g.stage} evidence checked: ${g.items.map((i) => i.label).join(", ")}.`,
      requestedBy: actorId, requestedAt: this.now(), requiredRoles: g.approverRoles, decisions: [], status: "pending", targetStage: g.nextStage,
    };
    this.approvals.push(ap);
    this.log(projectId, actorId, "gate_requested", `${ap.title} — approval requested`, undefined, { model: "Approval", id: ap.id });
    this.emit(); return ap;
  }

  // ---------- approvals ----------
  listApprovals(f: { projectId?: string; status?: Approval["status"]; kind?: Approval["kind"] } = {}) {
    return this.approvals.filter((a) => (!f.projectId || a.projectId === f.projectId) && (!f.status || a.status === f.status) && (!f.kind || a.kind === f.kind))
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }
  approvalsFor(userId: string) { return this.listApprovals({ status: "pending" }).filter((a) => this.canDecide(userId, a).ok); }
  canDecide(userId: string, a: Approval): { ok: boolean; reason?: string; role?: RoleCode } {
    if (a.status !== "pending") return { ok: false, reason: "Already decided" };
    if (a.requestedBy === userId && !maySelfReview(this.userOrStub(userId))) return { ok: false, reason: "You raised this — segregation of duties" };
    const perm: Permission = a.kind === "gate" ? "gate.approve" : a.kind === "write_off" ? "writeoff.approve" : "po.approve";
    if (!this.can(userId, perm, a.projectId)) return { ok: false, reason: "Your role cannot approve this" };
    const mine = this.rolesOn(userId, a.projectId ?? "__global__");
    const decided = new Set(a.decisions.map((d) => d.role));
    const role = a.requiredRoles.find((r) => mine.includes(r) && !decided.has(r));
    if (!role) return { ok: false, reason: decided.size ? "Your role has already decided" : "Not one of the required approver roles" };
    return { ok: true, role };
  }
  decide(approvalId: string, actorId: string, decision: "approved" | "rejected", comment?: string) {
    const a = this.approvals.find((x) => x.id === approvalId); if (!a) throw new ApiError("Approval not found", "not_found");
    const c = this.canDecide(actorId, a); if (!c.ok) throw new ApiError(c.reason!, "forbidden");
    if (decision === "rejected" && !comment?.trim()) throw new ApiError("A comment is required to reject", "invalid");
    const note = comment?.trim() || undefined; const at = this.now();
    a.decisions.push({ approverId: actorId, role: c.role!, decision, at, comment: note });
    const ref = { model: "Approval", id: a.id };
    if (decision === "rejected") {
      a.status = "rejected";
      this.applyApprovalOutcome(a, actorId, false);
      this.log(a.projectId, actorId, "approval_decided", `Rejected: ${a.title}`, note, ref);
    } else {
      // requiredRoles is AND wherever money is attached — a PO over the director threshold genuinely
    // needs Finance AND a Director. A gate lists the roles trusted to move a project on, and any ONE
    // of them signing is enough. Mirrors approvals.decide on the server.
    const done = a.kind === "gate"
      ? a.decisions.some((d) => d.decision === "approved")
      : a.requiredRoles.every((r) => a.decisions.some((d) => d.role === r && d.decision === "approved"));
      if (done) {
        a.status = "approved";
        this.applyApprovalOutcome(a, actorId, true);
        if (a.kind === "gate" && a.targetStage !== undefined && a.projectId) {
          const p = this.raw(a.projectId); const from = p.stage; p.stage = a.targetStage; p.stageActual[a.targetStage] = at;
          this.log(a.projectId, actorId, "stage_change", `Stage ${from} → ${a.targetStage} · now in ${STAGES[a.targetStage].name}`, undefined, ref);
        } else {
          this.log(a.projectId, actorId, a.kind === "po" ? "po_approved" : a.kind === "change_order" ? "change_order" : a.kind === "write_off" ? "stock_movement" : a.kind === "retention" ? "retention" : "approval_decided",
            `Approved: ${a.title}`, note, ref);
        }
      } else {
        const waiting = a.requiredRoles.filter((r) => !a.decisions.some((d) => d.role === r));
        this.log(a.projectId, actorId, "approval_decided", `${a.title} — approved by ${c.role}; awaiting ${waiting.join(", ")}`, note, ref);
      }
    }
    this.emit();
  }
  /** side effects of an approval reaching a terminal state */
  private applyApprovalOutcome(a: Approval, actorId: string, approved: boolean) {
    const at = this.now();
    if (a.kind === "po") { const po = this.purchaseOrders.find((p) => p.approvalId === a.id); if (po) { po.status = approved ? "approved" : "rejected"; po.updatedAt = at; po.updatedBy = actorId; } }
    if (a.kind === "change_order") {
      const co = this.changeOrders.find((x) => x.approvalId === a.id);
      if (co) { co.status = approved ? "approved" : "rejected"; co.updatedAt = at; co.updatedBy = actorId; if (approved) { const p = this.raw(co.projectId); p.approvedBudget += co.costDelta; } }
    }
    if (a.kind === "write_off") {
      const m = this.movements.find((x) => x.approvalId === a.id);
      if (m) { m.reviewStatus = approved ? "checked" : "rejected"; m.checkedBy = actorId; m.checkedAt = at;
        if (approved) (m.serials ?? []).forEach((s) => { const as = this.assets.find((x) => x.serial === s); if (as) { as.status = "decommissioned"; as.updatedAt = at; as.updatedBy = actorId; } }); }
    }
    if (a.kind === "retention" && approved && a.projectId) { const r = this.retentions.find((x) => x.projectId === a.projectId); if (r) { r.releasedAt = at; r.releasedBy = actorId; r.approvalId = a.id; } }
    if (a.kind === "stock_count") {
      const sc = this.stockCounts.find((x) => x.approvalId === a.id); if (!sc) return;
      sc.status = approved ? "approved" : "rejected"; sc.updatedAt = at; sc.updatedBy = actorId;
      if (approved) for (const l of sc.lines) {
        if (!l.variance) continue; const wac = this.wacOf(l.itemId); const up = l.variance > 0;
        this.movements.push({ id: this.id("mv"), itemId: l.itemId, movementType: "adjustment", qty: Math.abs(l.variance), locationFromId: up ? undefined : sc.locationId, locationToId: up ? sc.locationId : undefined,
          unitCost: wac, totalCost: Math.abs(l.variance) * wac, reason: `Stock count ${sc.countDate}: ${l.note ?? "variance"}`, sourceRef: { model: "StockCount", id: sc.id, label: `Count ${sc.countDate}` }, attachmentIds: l.attachmentId ? [l.attachmentId] : [],
          createdBy: sc.countedBy, createdAt: at, approvalId: a.id, reviewStatus: "checked", submittedBy: sc.countedBy, submittedAt: at, checkedBy: actorId, checkedAt: at, reviewVersion: 1 });
      }
    }
  }

  // ---------- memberships ----------
  grantMembership(actorId: string, projectId: string, userId: string, role: RoleCode) {
    this.require(actorId, "membership.manage", projectId);
    if (this.memberships.some((m) => m.projectId === projectId && m.userId === userId && m.role === role && !m.revokedAt)) throw new ApiError("Already a member with that role", "conflict");
    this.memberships.push({ id: this.id("m"), projectId, userId, role, grantedBy: actorId, grantedAt: this.now() });
    this.log(projectId, actorId, "role_granted", `${this.userName(userId)} granted ${role}`);
    this.emit();
  }
  /** Delegate (or clear, with userId undefined) who records commissioning on this project. */
  assignCommissioning(actorId: string, projectId: string, userId?: string) {
    this.require(actorId, "membership.manage", projectId);
    const p = this.raw(projectId);
    if (userId) {
      if (p.commissioningAssigneeId === userId) throw new ApiError(`${this.userName(userId)} is already assigned`, "conflict");
      p.commissioningAssigneeId = userId;
      this.log(projectId, actorId, "commissioning_assigned", `${this.userName(userId)} assigned to commission this site`);
    } else {
      if (!p.commissioningAssigneeId) throw new ApiError("Nobody is assigned", "conflict");
      const was = this.userName(p.commissioningAssigneeId);
      p.commissioningAssigneeId = undefined;
      this.log(projectId, actorId, "commissioning_assigned", `${was} unassigned from commissioning`);
    }
    this.emit();
    return p;
  }
  /** Demo-mode invite: creates the user locally. The live build sends an email — see RemoteApi. */
  inviteUser(actorId: string, input: InviteInput) {
    this.require(actorId, "users.manage");
    const name = input.name.trim(), email = input.email.trim().toLowerCase(), username = input.username.trim().toLowerCase();
    if (!name) throw new ApiError("Name is required", "invalid");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError("A valid email address is required", "invalid");
    // mirrors USERNAME_RE in backend/tracker/services/accounts.py
    if (!/^[a-z0-9][a-z0-9._-]{0,38}[a-z0-9]$/.test(username)) throw new ApiError("Username can use letters, numbers, dots, dashes and underscores (2-40 characters)", "invalid");
    if (!input.roles.length) throw new ApiError("Pick at least one role", "invalid");
    if (this.users.some((u) => u.username === username)) throw new ApiError(`${username} is already taken`, "conflict");
    if (this.users.some((u) => u.email.toLowerCase() === email)) throw new ApiError(`${email} already has an account`, "conflict");
    const u: User = { id: this.id("u"), name, email, username, roles: input.roles, initials: name.split(" ").map((x: string) => x[0]).slice(0, 2).join("").toUpperCase(), status: "invited" };
    this.users.push(u);
    this.emit();
    return { user: u, emailed: false };
  }
  resendInvite(actorId: string, userId: string) {
    this.require(actorId, "users.manage");
    const u = this.users.find((x) => x.id === userId); if (!u) throw new ApiError("Not found", "not_found");
    if (u.status !== "invited") throw new ApiError(`${u.name} has already set a password`, "conflict");
    return { user: u, emailed: false };
  }
  revokeInvite(actorId: string, userId: string) {
    this.require(actorId, "users.manage");
    const i = this.users.findIndex((x) => x.id === userId); if (i < 0) throw new ApiError("Not found", "not_found");
    if (this.users[i].status !== "invited") throw new ApiError(`${this.users[i].name} has already signed in — deactivate the account instead`, "conflict");
    this.users.splice(i, 1);
    this.emit();
  }
  /** Active people other than `id` who can still manage users — the anti-lockout guard. */
  private otherAdmins(id: string) { return this.users.filter((u) => u.id !== id && u.status !== "disabled" && canFn(u, "users.manage", undefined, this.memberships)); }
  setUserRoles(actorId: string, userId: string, roles: RoleCode[]) {
    this.require(actorId, "users.manage");
    const u = this.users.find((x) => x.id === userId); if (!u) throw new ApiError("Not found", "not_found");
    const next = [...new Set(roles)];
    if (!next.length) throw new ApiError("Everyone needs at least one role", "invalid");
    const before = u.roles;
    u.roles = next;
    if (!this.otherAdmins(actorId).length && !this.can(actorId, "users.manage")) {
      u.roles = before;
      throw new ApiError("That would leave nobody able to manage users. Give someone else the role first.", "invalid");
    }
    this.emit(); return u;
  }
  setUserActive(actorId: string, userId: string, active: boolean) {
    this.require(actorId, "users.manage");
    const u = this.users.find((x) => x.id === userId); if (!u) throw new ApiError("Not found", "not_found");
    if (u.id === actorId && !active) throw new ApiError("You cannot deactivate your own account", "invalid");
    const isAdmin = canFn(u, "users.manage", undefined, this.memberships);
    if (!active && isAdmin && !this.otherAdmins(actorId).length) throw new ApiError("That is the last account that can manage users", "invalid");
    const now = u.status === "disabled" ? false : true;
    if (now === active) throw new ApiError(`${u.name} is already ${active ? "active" : "deactivated"}`, "conflict");
    u.status = active ? "active" : "disabled";
    this.emit(); return u;
  }
  deleteUser(actorId: string, userId: string) {
    this.require(actorId, "users.manage");
    const i = this.users.findIndex((x) => x.id === userId); if (i < 0) throw new ApiError("Not found", "not_found");
    if (userId === actorId) throw new ApiError("You cannot delete your own account", "invalid");
    const u = this.users[i];
    if (canFn(u, "users.manage", undefined, this.memberships) && !this.otherAdmins(actorId).length) throw new ApiError("That is the last account that can manage users", "invalid");
    // mirrors the server: 18 models reference User with PROTECT, so anyone with history is undeletable
    const touched = this.events.some((e) => e.actorId === userId) || this.memberships.some((m) => m.userId === userId && !m.revokedAt)
      || this.projects.some((p) => p.pmId === userId || p.leadEngineerId === userId);
    if (touched) throw new ApiError(`${u.name} has history in the system and cannot be deleted — their name is attached to work that has to stay auditable. Deactivate the account instead.`, "conflict");
    this.users.splice(i, 1);
    this.emit();
  }
  revokeMembership(actorId: string, membershipId: string) {
    const m = this.memberships.find((x) => x.id === membershipId); if (!m) throw new ApiError("Not found", "not_found");
    this.require(actorId, "membership.manage", m.projectId);
    m.revokedAt = this.now();
    this.log(m.projectId, actorId, "role_revoked", `${this.userName(m.userId)} revoked ${m.role}`);
    this.emit();
  }
  // ---------- notifications (§8) ----------
  /** Live mode replaces this from the server; the mock derives nothing, so the bell is simply empty. */
  notifications: AppNotification[] = [];
  listNotifications(): AppNotification[] { return this.notifications; }
  unreadCount(): number { return this.notifications.filter((n) => !n.readAt).length; }
  async markRead(_ids?: string[]): Promise<void> {
    const at = this.now();
    this.notifications = this.notifications.map((n) => (!_ids || _ids.includes(n.id) ? { ...n, readAt: n.readAt ?? at } : n));
    this.emit();
  }
  async refreshNotifications(): Promise<void> { /* mock has no server */ }

  listThresholds() { return this.thresholds; }

  /** Resolve a download link for a stored file. The mock has no server, so it returns what the record carries. */
  async fileUrl(kind: "document" | "attachment", id: string): Promise<string | null> {
    const row = kind === "document" ? this.documents.find((d) => d.id === id) : this.attachments.find((a) => a.id === id);
    return row?.url ?? null;
  }

  // ======================================================================
  // Phase 2 — money
  // ======================================================================
  listCostItems(projectId: string) { return this.costItems.filter((c) => c.projectId === projectId); }
  /** Correct a budget line. A checked one goes back for checking — only checked lines count toward
   *  planned spend, so a changed number must not inherit the old one's sign-off. */
  updateCostItem(actorId: string, costItemId: string, input: { label?: string; category?: CostCategory; plannedAmount?: number }) {
    const c = this.costItems.find((x) => x.id === costItemId);
    if (!c) throw new ApiError("Budget line not found", "not_found");
    this.require(actorId, "cost.create", c.projectId);
    const changed: string[] = [];
    if (input.label !== undefined) { const l = input.label.trim(); if (!l) throw new ApiError("Label is required", "invalid"); if (l !== c.label) { c.label = l; changed.push("label"); } }
    if (input.category !== undefined && input.category !== c.category) { c.category = input.category; changed.push("category"); }
    if (input.plannedAmount !== undefined) { const a = Number(input.plannedAmount); if (!(a > 0)) throw new ApiError("Amount must be greater than zero", "invalid"); if (a !== c.plannedAmount) { c.plannedAmount = a; changed.push("amount"); } }
    if (!changed.length) throw new ApiError("Nothing to change", "invalid");
    const at = this.now();
    c.updatedAt = at; c.updatedBy = actorId;
    if (c.reviewStatus === "checked") { c.reviewStatus = "pending"; c.submittedBy = actorId; c.submittedAt = at; c.reviewVersion = (c.reviewVersion ?? 1) + 1; c.checkedBy = undefined; c.checkedAt = undefined; c.checkComment = undefined; }
    this.emit();
    return c;
  }
  addCostItem(actorId: string, projectId: string, input: { category: CostCategory; label: string; plannedAmount: number }): CostItem {
    this.require(actorId, "cost.create", projectId);
    if (!(input.plannedAmount > 0) || !input.label.trim()) throw new ApiError("Label and a positive amount are required", "invalid");
    const at = this.now();
    const c: CostItem = { id: this.id("ci"), projectId, category: input.category, label: input.label.trim(), plannedAmount: input.plannedAmount,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.costItems.push(c);
    this.log(projectId, actorId, "cost_item", `Budget line "${c.label}" ${this.fmt(c.plannedAmount)} submitted (pending Finance check)`, undefined, { model: "CostItem", id: c.id });
    this.emit(); return c;
  }
  private fmt(n: number) { return "₦" + Math.round(n).toLocaleString("en-NG"); }
  private offBudgetNote(note?: string) { const v = (note ?? "").trim(); if (!v) throw new ApiError("Say why this stock is not a cost to the project", "invalid"); return v.slice(0, 300); }
  private movementTitle(m: StockMovement, sep: string) {
    if (m.movementType === "revaluation") return `${MOVEMENT_LABEL.revaluation}${sep}${this.itemName(m.itemId)} → ${this.fmt(m.unitCost)}`;
    if (m.movementType === "adjustment") return `${MOVEMENT_LABEL.adjustment}${sep}${this.itemName(m.itemId)} ${m.locationToId ? "+" : "−"}${m.qty}`;
    return `${MOVEMENT_LABEL[m.movementType]}${sep}${this.itemName(m.itemId)} × ${m.qty}`;
  }

  listPOs(projectId?: string) { return this.purchaseOrders.filter((p) => !projectId || p.projectId === projectId).sort((a, b) => b.raisedAt.localeCompare(a.raisedAt)); }
  poRemaining(item: PurchaseItem, poId: string) {
    const pendingQty = this.goodsReceipts.filter((g) => g.poId === poId && g.reviewStatus === "pending").flatMap((g) => g.lines).filter((l) => l.purchaseItemId === item.id).reduce((s, l) => s + l.qty, 0);
    return item.qty - item.qtyReceived - pendingQty;
  }
  createPO(actorId: string, projectId: string, input: { vendorId?: string; vendorName?: string; notes?: string; items: { inventoryItemId?: string; costItemId?: string; description: string; qty: number; unitCost: number }[] }): PurchaseOrder {
    this.require(actorId, "po.create", projectId);
    const lines = input.items.filter((i) => i.description.trim() && i.qty > 0 && i.unitCost > 0);
    if (!lines.length) throw new ApiError("Add at least one line with quantity and unit cost", "invalid");
    // A vendor is optional. A typed name starts being tracked, exactly like a stock item; blank falls
    // back to a standing placeholder so the asset register and reconciliation still have something.
    let vendorId = input.vendorId && this.vendors.some((v) => v.id === input.vendorId) ? input.vendorId : "";
    if (!vendorId) {
      const typed = (input.vendorName ?? "").trim();
      const found = this.vendors.find((v) => v.name.toLowerCase() === (typed || UNNAMED_VENDOR).toLowerCase());
      vendorId = found ? found.id : this.addVendorRaw(typed || UNNAMED_VENDOR);
    }
    const at = this.now();
    const items: PurchaseItem[] = lines.map((l) => ({ id: this.id("pi"), inventoryItemId: l.inventoryItemId || undefined, costItemId: l.costItemId || undefined, description: l.description.trim(), qty: l.qty, unitCost: l.unitCost, lineTotal: l.qty * l.unitCost, qtyReceived: 0 }));
    const total = items.reduce((s, i) => s + i.lineTotal, 0);
    const requiredRoles: RoleCode[] = total >= this.thresholdNum("po.director_threshold", 5_000_000) ? ["finance", "director"] : ["finance"];
    const poNumber = `PO-${new Date().getFullYear()}-${String(this.purchaseOrders.length + 27).padStart(3, "0")}`;
    const ap: Approval = { id: this.id("ap"), projectId, kind: "po", title: `${poNumber} · ${this.vendorName(vendorId)}`,
      description: `${items.map((i) => `${i.qty} × ${i.description}`).join("; ")}. ${requiredRoles.length > 1 ? "≥ director threshold → Finance + Director." : "Finance approval."}`,
      requestedBy: actorId, requestedAt: at, requiredRoles, decisions: [], status: "pending", amount: total };
    this.approvals.push(ap);
    const po: PurchaseOrder = { id: this.id("po"), projectId, poNumber, vendorId, status: "pending_approval", raisedBy: actorId, raisedAt: at, items, total, notes: input.notes?.trim() || undefined,
      approvalId: ap.id, createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId };
    this.purchaseOrders.push(po);
    this.log(projectId, actorId, "po_raised", `${poNumber} raised — ${this.vendorName(input.vendorId)}, ${this.fmt(total)} (awaiting ${requiredRoles.join(" + ")})`, undefined, { model: "PurchaseOrder", id: po.id });
    this.emit(); return po;
  }

  listGRNs(projectId?: string) { return this.goodsReceipts.filter((g) => !projectId || g.projectId === projectId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)); }
  grnValue(g: GoodsReceipt) { const po = this.purchaseOrders.find((p) => p.id === g.poId); return g.lines.reduce((s, l) => s + l.qty * (po?.items.find((i) => i.id === l.purchaseItemId)?.unitCost ?? 0), 0); }
  receiveGoods(actorId: string, poId: string, input: { lines: { purchaseItemId: string; qty: number; serials?: string[]; condition?: "good" | "damaged" }[]; attachmentIds: string[]; notes?: string; locationId?: string }): GoodsReceipt {
    const po = this.purchaseOrders.find((p) => p.id === poId); if (!po) throw new ApiError("PO not found", "not_found");
    this.require(actorId, "goods_receipt.create", po.projectId);
    if (!["approved", "partially_delivered"].includes(po.status)) throw new ApiError(`PO is ${po.status.replace("_", " ")} — only approved POs can be received`, "conflict");
    if (!input.attachmentIds.length) throw new ApiError("A delivery note / receipt image is required", "invalid");
    const lines = input.lines.filter((l) => l.qty > 0);
    if (!lines.length) throw new ApiError("Enter a received quantity", "invalid");
    for (const l of lines) {
      const it = po.items.find((i) => i.id === l.purchaseItemId); if (!it) throw new ApiError("Unknown PO line", "invalid");
      const rem = this.poRemaining(it, po.id); if (l.qty > rem) throw new ApiError(`${it.description}: only ${rem} outstanding on this PO`, "invalid");
      if (it.inventoryItemId && this.item(it.inventoryItemId).isSerialised) {
        const ser = (l.serials ?? []).map((s) => s.trim()).filter(Boolean);
        if (ser.length !== l.qty) throw new ApiError(`${it.description}: ${l.qty} serial number${l.qty > 1 ? "s" : ""} required (got ${ser.length})`, "invalid");
        if (new Set(ser).size !== ser.length) throw new ApiError("Duplicate serials in the same line", "invalid");
        const dup = ser.find((s) => this.assets.some((a) => a.serial === s)); if (dup) throw new ApiError(`Serial ${dup} already exists in the asset register`, "conflict");
        if (ser.some((s) => /[^\x20-\x7E]/.test(s))) throw new ApiError("Serials must be plain ASCII (hidden characters found)", "invalid");
        l.serials = ser;
      }
    }
    const at = this.now();
    const g: GoodsReceipt = { id: this.id("grn"), projectId: po.projectId, poId, grnNumber: `GRN-${new Date().getFullYear()}-${String(this.goodsReceipts.length + 10).padStart(3, "0")}`,
      receivedAt: at, receivedBy: actorId, lines: lines.map((l) => ({ purchaseItemId: l.purchaseItemId, qty: l.qty, serials: l.serials, condition: l.condition ?? "good" })),
      attachmentIds: input.attachmentIds, locationId: input.locationId ?? this.mainLocationId() ?? "", notes: input.notes?.trim() || undefined,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.goodsReceipts.push(g);
    this.log(po.projectId, actorId, "delivery", `${g.grnNumber} — ${lines.map((l) => `${l.qty} × ${po.items.find((i) => i.id === l.purchaseItemId)!.description}`).join(", ")} received against ${po.poNumber} (pending check)`, undefined, { model: "GoodsReceipt", id: g.id });
    this.emit(); return g;
  }
  /** On GRN check: stock lines → receipt movements + assets; service lines → actuals; PO status. */
  private postGoodsReceipt(g: GoodsReceipt, actorId: string) {
    const po = this.purchaseOrders.find((p) => p.id === g.poId)!; const at = this.now();
    for (const l of g.lines) {
      const it = po.items.find((i) => i.id === l.purchaseItemId)!; it.qtyReceived += l.qty;
      if (it.inventoryItemId) {
        const inv = this.item(it.inventoryItemId);
        const m: StockMovement = { id: this.id("mv"), itemId: inv.id, movementType: "receipt", qty: l.qty, locationToId: g.locationId, unitCost: it.unitCost, totalCost: l.qty * it.unitCost, projectId: g.projectId,
          sourceRef: { model: "GoodsReceipt", id: g.id, label: g.grnNumber }, serials: l.serials, attachmentIds: g.attachmentIds, createdBy: g.receivedBy, createdAt: at,
          reviewStatus: "checked", submittedBy: g.receivedBy, submittedAt: g.receivedAt, checkedBy: actorId, checkedAt: at, reviewVersion: 1 };
        this.movements.push(m);
        (l.serials ?? []).forEach((s) => this.assets.push({ id: this.id("as"), inventoryItemId: inv.id, assetType: (["panel","inverter","battery","meter","ct","ats","cable","mounting"].includes(inv.category) ? inv.category : "other") as AssetType,
          make: inv.make ?? "", model: inv.model ?? inv.name, serial: s, unitCost: it.unitCost, vendorId: po.vendorId, purchaseItemId: it.id, grnId: g.id, status: l.condition === "damaged" ? "faulty" : "in_stock",
          locationId: g.locationId, createdAt: at, createdBy: g.receivedBy, updatedAt: at, updatedBy: actorId }));
      } else {
        const cat = this.costItems.find((c) => c.id === it.costItemId)?.category ?? "equipment";
        this.actuals.push({ id: this.id("act"), projectId: g.projectId, costItemId: it.costItemId, category: cat, source: "goods_receipt", sourceRef: { model: "GoodsReceipt", id: g.id, label: `${g.grnNumber} · ${it.description}` },
          amount: l.qty * it.unitCost, date: at, vendorId: po.vendorId, attachmentIds: g.attachmentIds, createdBy: actorId });
      }
    }
    po.status = po.items.every((i) => i.qtyReceived >= i.qty) ? "delivered" : "partially_delivered"; po.updatedAt = at; po.updatedBy = actorId;
  }

  listActuals(projectId: string) { return this.actuals.filter((a) => a.projectId === projectId).sort((a, b) => b.date.localeCompare(a.date)); }
  listChangeOrders(projectId: string) { return this.changeOrders.filter((c) => c.projectId === projectId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  raiseChangeOrder(actorId: string, projectId: string, input: { title: string; reason: string; scopeDelta: string; costDelta: number; timeDeltaDays: number }): ChangeOrder {
    this.require(actorId, "change_order.create", projectId);
    if (!input.title.trim() || !input.reason.trim()) throw new ApiError("Title and reason are required", "invalid");
    const p = this.raw(projectId); const at = this.now();
    const big = Math.abs(input.costDelta) >= this.thresholdNum("co.director_threshold", 2_000_000) || Math.abs(input.costDelta) >= p.contractValue * this.thresholdNum("co.director_pct", 10) / 100;
    const requiredRoles: RoleCode[] = big ? ["finance", "director"] : ["finance"];
    const coNumber = `CO-${String(this.changeOrders.filter((c) => c.projectId === projectId).length + 1).padStart(2, "0")}`;
    const ap: Approval = { id: this.id("ap"), projectId, kind: "change_order", title: `${coNumber} · ${input.title.trim()}`, description: `${input.scopeDelta.trim() || "—"}. ${input.reason.trim()} ${big ? "Above director threshold → Finance + Director." : "Finance only."}`,
      requestedBy: actorId, requestedAt: at, requiredRoles, decisions: [], status: "pending", amount: input.costDelta };
    this.approvals.push(ap);
    const co: ChangeOrder = { id: this.id("co"), projectId, coNumber, title: input.title.trim(), reason: input.reason.trim(), scopeDelta: input.scopeDelta.trim(), costDelta: input.costDelta, timeDeltaDays: input.timeDeltaDays,
      status: "pending_approval", approvalId: ap.id, createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId };
    this.changeOrders.push(co);
    this.log(projectId, actorId, "change_order", `${coNumber} raised — ${co.title}, ${this.fmt(co.costDelta)}, ${co.timeDeltaDays} d (awaiting ${requiredRoles.join(" + ")})`, undefined, { model: "ChangeOrder", id: co.id });
    this.emit(); return co;
  }
  retention(projectId: string): Retention {
    const p = this.raw(projectId);
    return this.retentions.find((r) => r.projectId === projectId) ?? { projectId, percent: p.retentionPercent, amountHeld: p.stage >= 6 ? Math.round(p.contractValueNet * p.retentionPercent / 100) : 0, releaseConditions: `Held from handover · released after ${this.thresholdNum("dlp.months", 12)}-month DLP` };
  }
  requestRetentionRelease(actorId: string, projectId: string) {
    this.require(actorId, "retention.request", projectId);
    const r = this.retention(projectId);
    if (r.releasedAt) throw new ApiError("Retention already released", "conflict");
    if (!r.amountHeld) throw new ApiError("No retention is held on this project yet", "conflict");
    if (this.approvals.some((a) => a.projectId === projectId && a.kind === "retention" && a.status === "pending")) throw new ApiError("Release already requested", "conflict");
    if (!this.retentions.some((x) => x.projectId === projectId)) this.retentions.push(r);
    const requesterIsFinance = this.rolesOn(actorId, projectId).includes("finance");
    const ap: Approval = { id: this.id("ap"), projectId, kind: "retention", title: `Retention release · ${this.fmt(r.amountHeld)}`, description: r.releaseConditions,
      requestedBy: actorId, requestedAt: this.now(), requiredRoles: requesterIsFinance ? ["director"] : ["finance", "director"], decisions: [], status: "pending", amount: r.amountHeld };
    this.approvals.push(ap);
    this.log(projectId, actorId, "retention", `Retention release requested — ${this.fmt(r.amountHeld)}`, undefined, { model: "Approval", id: ap.id });
    this.emit(); return ap;
  }

  money(projectId: string): ProjectMoney {
    const p = this.raw(projectId);
    const ci = this.costItems.filter((c) => c.projectId === projectId && c.reviewStatus === "checked" && !c.voidedAt);
    const planned = ci.length ? ci.reduce((s, c) => s + c.plannedAmount, 0) : p.approvedBudget;
    const pos = this.purchaseOrders.filter((o) => o.projectId === projectId && !o.voidedAt && ["approved", "partially_delivered", "delivered", "closed"].includes(o.status));
    const committed = pos.reduce((s, o) => s + o.total, 0);
    const acts = this.actuals.filter((a) => a.projectId === projectId);
    const actual = acts.reduce((s, a) => s + a.amount, 0);
    const changeOrders = this.changeOrders.filter((c) => c.projectId === projectId && c.status === "approved").reduce((s, c) => s + c.costDelta, 0);
    const byCategory = Object.fromEntries(CATS.map((c) => [c, { planned: 0, committed: 0, actual: 0 }])) as ProjectMoney["byCategory"];
    ci.forEach((c) => { byCategory[c.category].planned += c.plannedAmount; });
    pos.forEach((o) => o.items.forEach((i) => { const cat = this.costItems.find((c) => c.id === i.costItemId)?.category ?? "equipment"; byCategory[cat].committed += i.lineTotal; }));
    acts.forEach((a) => { byCategory[a.category].actual += a.amount; });
    const vb = this.vatBlock(p, changeOrders);
    return { planned, committed, actual, variance: planned - actual, burnPct: planned > 0 ? Math.round(actual / planned * 100) : 0, forecast: Math.max(committed, actual), byCategory, changeOrders, retentionHeld: this.retention(projectId).amountHeld, ...vb };
  }

  // ---------- tools: bought for the team, held by a person ----------
  /** The location that stands for "with <person>" — created the first time something is handed to them. */
  holderLocation(userId: string): StockLocation {
    const u = this.getUser(userId); const id = `loc_person_${u.id}`;
    let l = this.locations.find((x) => x.id === id);
    if (!l) { l = { id, name: u.name, type: "person", custodianId: u.id, isActive: true }; this.locations.push(l); }
    return l;
  }
  isTool(itemId: string) { const it = this.items.find((i) => i.id === itemId); return !!it && TOOL_CATEGORIES.includes(it.category); }
  /** Hand a tool from the store to a person. Checked like any transfer; value unchanged. */
  assignTool(actorId: string, input: { itemId: string; qty: number; serials?: string[]; userId: string; note?: string }): StockMovement {
    this.require(actorId, "tools.assign");
    if (!this.isTool(input.itemId)) throw new ApiError("Only tools and PPE are handed to people — issue project stock to a project instead", "invalid");
    const to = this.holderLocation(input.userId); const from = this.mainLocationId(); if (!from) throw new ApiError("No warehouse location configured", "conflict");
    return this.moveStock(actorId, { itemId: input.itemId, qty: input.qty, serials: input.serials, fromId: from, toId: to.id, label: `Handed to ${to.name}${input.note ? ` — ${input.note.trim()}` : ""}` });
  }
  /** One person hands a tool to another. */
  handOverTool(actorId: string, input: { itemId: string; qty: number; serials?: string[]; fromUserId: string; toUserId: string; note?: string }): StockMovement {
    this.require(actorId, "tools.assign");
    if (!this.isTool(input.itemId)) throw new ApiError("Only tools and PPE are handed between people", "invalid");
    const from = this.holderLocation(input.fromUserId); const to = this.holderLocation(input.toUserId);
    return this.moveStock(actorId, { itemId: input.itemId, qty: input.qty, serials: input.serials, fromId: from.id, toId: to.id, label: `${from.name} → ${to.name}${input.note ? ` — ${input.note.trim()}` : ""}` });
  }
  /** Back to the store. */
  returnTool(actorId: string, input: { itemId: string; qty: number; serials?: string[]; userId: string; note?: string }): StockMovement {
    this.require(actorId, "tools.assign");
    const from = this.holderLocation(input.userId); const to = this.mainLocationId(); if (!to) throw new ApiError("No warehouse location configured", "conflict");
    return this.moveStock(actorId, { itemId: input.itemId, qty: input.qty, serials: input.serials, fromId: from.id, toId: to, label: `Returned by ${from.name}${input.note ? ` — ${input.note.trim()}` : ""}` });
  }
  /** Who holds what: balances at person locations, tools and PPE only. */
  toolHoldings() {
    return this.balances().filter((b) => b.qtyOnHand > 0 && this.isTool(b.itemId) && this.locations.find((l) => l.id === b.locationId)?.type === "person")
      .map((b) => ({ ...b, userId: this.locations.find((l) => l.id === b.locationId)!.custodianId!, serials: this.assets.filter((a) => a.inventoryItemId === b.itemId && a.locationId === b.locationId && a.status === "in_stock").map((a) => a.serial) }));
  }
  /** What the team has spent on tools and PPE: checked receipts, by month (last 12) and by category. No budget — the user chose none. */
  toolsSpend(months = 12) {
    const rc = this.movements.filter((m) => m.movementType === "receipt" && m.reviewStatus === "checked" && !m.voidedAt && this.isTool(m.itemId));
    const now = new Date(this.now()); const keys: string[] = [];
    for (let i = months - 1; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
    const byMonth = keys.map((k) => ({ month: k, amount: Math.round(rc.filter((m) => m.createdAt.slice(0, 7) === k).reduce((s, m) => s + m.totalCost, 0) * 100) / 100 }));
    const byCategory = TOOL_CATEGORIES.map((c) => ({ category: c, amount: Math.round(rc.filter((m) => this.items.find((i) => i.id === m.itemId)?.category === c).reduce((s, m) => s + m.totalCost, 0) * 100) / 100 }));
    const total = Math.round(rc.reduce((s, m) => s + m.totalCost, 0) * 100) / 100;
    const thisMonth = byMonth[byMonth.length - 1]?.amount ?? 0; const ytd = Math.round(rc.filter((m) => m.createdAt.slice(0, 4) === String(now.getFullYear())).reduce((s, m) => s + m.totalCost, 0) * 100) / 100;
    return { byMonth, byCategory, total, thisMonth, ytd, count: rc.length };
  }

  // ---------- void (§4.14) ----------
  /** Wrong data that was entered — and maybe checked — stops counting everywhere but stays on the record with who
   *  voided it and why. Never deleted. A movement that already posted effects has them unwound here. */
  voidRecord(actorId: string, kind: VoidKind, id: string, reason: string): void {
    const lists: Record<VoidKind, { id: string; projectId?: string; voidedAt?: string; voidedBy?: string; voidReason?: string }[]> = {
      document: this.documents, attachment: this.attachments, stock_movement: this.movements, cost_item: this.costItems, client_invoice: this.clientInvoices, vat_payment: this.vatPayments,
      purchase_order: this.purchaseOrders, goods_receipt: this.goodsReceipts, site_visit: this.visits, issue: this.issues, expense: this.expenses };
    if (!(kind in lists)) throw new ApiError("That kind of record cannot be voided", "invalid");
    const rec = lists[kind].find((x) => x.id === id); if (!rec) throw new ApiError("Record not found", "not_found");
    this.require(actorId, "record.void", rec.projectId);
    const why = (reason ?? "").trim(); if (!why) throw new ApiError("A reason is required to void a record", "invalid");
    if (rec.voidedAt) throw new ApiError("Already voided", "conflict");
    const at = this.now(); let label = "";
    switch (kind) {
      case "document": { const d = rec as Document; label = `document ${d.title}`; break; }
      case "attachment": { const a = rec as Attachment; label = `file ${a.caption ?? a.fileName}`; break; }
      case "cost_item": { const c = rec as CostItem; label = `budget line ${c.label}`; break; }
      case "expense": {
        const e = rec as Expense; label = `expense ${e.description} · ${this.fmt(e.amount)}`;
        this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "Expense" && x.sourceRef.id === e.id));
        this.cascadeVoidAttachments(e.attachmentIds, actorId, at, "removed with the expense");
        break; }
      case "client_invoice": { const i = rec as ClientInvoice; label = `invoice ${i.invoiceNumber}`; break; }
      case "vat_payment": { const v = rec as VatPayment; label = `VAT payment ${this.fmt(v.amount)}`; break; }
      case "purchase_order": {
        const po = rec as PurchaseOrder; label = `purchase order ${po.poNumber}`;
        if (this.goodsReceipts.some((g) => g.poId === po.id && !g.voidedAt)) throw new ApiError(`${po.poNumber} has goods receipts against it — remove those first`, "conflict");
        const ap = this.approvals.find((a) => a.id === po.approvalId); if (ap && ap.status === "pending") ap.status = "cancelled";
        break; }
      case "goods_receipt": {
        const g = rec as GoodsReceipt; label = `goods receipt ${g.grnNumber}`;
        if (g.reviewStatus === "checked") this.unwindGoodsReceipt(g, actorId, at, why);
        this.cascadeVoidAttachments(g.attachmentIds, actorId, at, `removed with ${g.grnNumber}`);
        break; }
      case "site_visit": {
        const v = rec as SiteVisit; label = `${VISIT_TYPE_LABEL[v.visitType]} visit ${v.startedAt.slice(0, 10)}`;
        for (const m of this.movements.filter((x) => x.sourceRef?.model === "SiteVisit" && x.sourceRef.id === v.id && !x.voidedAt)) this.unwindMovement(m, actorId, at, `removed with the visit`);
        this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "SiteVisit" && x.sourceRef.id === v.id));
        this.cascadeVoidAttachments([...v.attachmentIds, ...(v.clientSignoff?.signatureAttachmentId ? [v.clientSignoff.signatureAttachmentId] : [])], actorId, at, "removed with the visit");
        for (const i of this.issues) if (i.linkedVisitId === v.id) i.linkedVisitId = undefined;
        break; }
      case "issue": {
        const i = rec as Issue; label = `issue ${i.title}`;
        this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "Issue" && x.sourceRef.id === i.id));
        this.cascadeVoidAttachments([...i.beforeAttachmentIds, ...i.attachmentIds, ...i.afterAttachmentIds], actorId, at, `removed with the issue`);
        break; }
      case "stock_movement": {
        const m = rec as StockMovement; label = `${MOVEMENT_LABEL[m.movementType]} · ${this.itemName(m.itemId)} × ${m.qty}`;
        if (m.sourceRef && ["GoodsReceipt", "SiteVisit"].includes(m.sourceRef.model)) throw new ApiError(`This movement was posted by a ${m.sourceRef.model === "GoodsReceipt" ? "goods receipt" : "site visit"} — void that record instead`, "conflict");
        if (m.reviewStatus === "checked") {
          // unwind what the check posted
          if (m.movementType === "receipt") for (const serial of m.serials ?? []) {
            const a = this.assets.find((x) => x.serial === serial); if (!a) continue;
            if (a.status !== "in_stock") throw new ApiError(`Serial ${serial} from this receipt has since been ${a.status.replace("_", " ")} — void that first`, "conflict");
            this.assets.splice(this.assets.indexOf(a), 1);
          }
          if (m.movementType === "issue") for (const serial of m.serials ?? []) {
            const a = this.assets.find((x) => x.serial === serial); if (!a) continue;
            Object.assign(a, { status: "in_stock", projectId: undefined, installDate: undefined, locationId: m.locationFromId, updatedAt: at, updatedBy: actorId });
          }
          this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "StockMovement" && x.sourceRef.id === m.id));
          // the balance the void leaves behind must still be non-negative
          const it = this.items.find((x) => x.id === m.itemId);
          const after = (() => { const save = m.voidedAt; m.voidedAt = at; const b = this.balanceOf(m.itemId, m.locationToId ?? m.locationFromId ?? this.mainLocationId() ?? ""); m.voidedAt = save; return b.qtyOnHand; })();
          if (after < 0) throw new ApiError(`Voiding this would leave ${it?.name ?? m.itemId} at ${after} — void the later issues first`, "conflict");
        }
        break; }
    }
    Object.assign(rec, { voidedAt: at, voidedBy: actorId, voidReason: why });
    this.log(rec.projectId, actorId, "void", `Voided ${label} — ${why}`, undefined, { model: { document: "Document", attachment: "Attachment", stock_movement: "StockMovement", cost_item: "CostItem", client_invoice: "ClientInvoice", vat_payment: "VatPayment", purchase_order: "PurchaseOrder", goods_receipt: "GoodsReceipt", site_visit: "SiteVisit", issue: "Issue", expense: "Expense" }[kind], id });
    this.emit();
  }

  /** Cascade: the files that belonged to a removed record go with it. */
  private cascadeVoidAttachments(ids: readonly string[], actorId: string, at: string, why: string) {
    for (const id of ids) { const a = this.attachments.find((x) => x.id === id); if (a && !a.voidedAt) Object.assign(a, { voidedAt: at, voidedBy: actorId, voidReason: why }); }
  }
  /** Unwind one checked movement's effects and mark it removed. Shared by the movement, receipt and visit paths. */
  private unwindMovement(m: StockMovement, actorId: string, at: string, why: string) {
    if (m.reviewStatus === "checked") {
      if (m.movementType === "receipt") for (const serial of m.serials ?? []) {
        const a = this.assets.find((x) => x.serial === serial); if (!a) continue;
        if (a.status !== "in_stock") throw new ApiError(`Serial ${serial} has since been ${a.status.replace("_", " ")} — remove that first`, "conflict");
        this.assets.splice(this.assets.indexOf(a), 1);
      }
      if (m.movementType === "issue") for (const serial of m.serials ?? []) {
        const a = this.assets.find((x) => x.serial === serial); if (a) Object.assign(a, { status: "in_stock", projectId: undefined, installDate: undefined, locationId: m.locationFromId, updatedAt: at, updatedBy: actorId });
      }
      this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "StockMovement" && x.sourceRef.id === m.id));
    }
    Object.assign(m, { voidedAt: at, voidedBy: actorId, voidReason: why });
    const bal = this.balanceOf(m.itemId, m.locationToId ?? m.locationFromId ?? this.mainLocationId() ?? "").qtyOnHand;
    if (bal < 0) throw new ApiError(`Removing this would leave ${this.itemName(m.itemId)} at ${bal} — remove the later issues first`, "conflict");
  }
  /** A checked goods receipt: its movements and assets go, the cost it posted goes, the PO's received quantities and status step back. */
  private unwindGoodsReceipt(g: GoodsReceipt, actorId: string, at: string, why: string) {
    for (const m of this.movements.filter((x) => x.sourceRef?.model === "GoodsReceipt" && x.sourceRef.id === g.id && !x.voidedAt)) this.unwindMovement(m, actorId, at, `removed with ${g.grnNumber}: ${why}`);
    this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "GoodsReceipt" && x.sourceRef.id === g.id));
    const po = this.purchaseOrders.find((p) => p.id === g.poId); if (!po) return;
    for (const l of g.lines) { const it = po.items.find((i) => i.id === l.purchaseItemId); if (it) it.qtyReceived = Math.max(0, it.qtyReceived - l.qty); }
    po.status = po.items.every((i) => i.qtyReceived >= i.qty) ? "delivered" : po.items.some((i) => i.qtyReceived > 0) ? "partially_delivered" : "approved";
    po.updatedAt = at; po.updatedBy = actorId;
  }

  /** Take a project back to an earlier stage so the schedule can be corrected and the gates exited again properly.
   *  Actual exit dates from the target stage onward are cleared; planned dates, documents, money and stock stay. */
  rollbackStage(actorId: string, projectId: string, input: { toStage: Stage; reason: string }): Project {
    this.require(actorId, "stage.rollback", projectId); const p = this.raw(projectId);
    const to = Number(input.toStage) as Stage; if (!STAGES.some((x) => x.stage === to)) throw new ApiError("Unknown stage", "invalid");
    if (to >= p.stage) throw new ApiError(`The project is at stage ${p.stage} — pick an earlier stage`, "invalid");
    const why = (input.reason ?? "").trim(); if (!why) throw new ApiError("A reason is required", "invalid");
    const from = p.stage; const at = this.now();
    for (const s of STAGES) if (s.stage >= to) delete p.stageActual[s.stage as Stage];
    for (const ap of this.approvals) if (ap.projectId === projectId && ap.kind === "gate" && ap.status === "pending") ap.status = "cancelled";
    p.stage = to; p.updatedAt = at; p.updatedBy = actorId;
    this.log(projectId, actorId, "stage_rollback", `Stage rolled back ${from} · ${STAGES[from].name} → ${to} · ${STAGES[to].name} — ${why}`, undefined, { model: "Project", id: p.id });
    this.emit(); return p;
  }

  // ---------- VAT & client billing ----------
  /** The base for VAT is the NET contract plus approved change orders. Everything gross is derived from it. */
  private vatBlock(p: Project, changeOrders: number) {
    const contractNet = p.contractValueNet + changeOrders;
    const vatDue = vatOn(contractNet, p.vatRate, p.vatTreatment);
    const invs = this.clientInvoices.filter((i) => i.projectId === p.id && i.reviewStatus === "checked" && !i.voidedAt);
    const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
    const invoicedNet = sum(invs.map((i) => i.netAmount)), invoicedVat = sum(invs.map((i) => i.vatAmount));
    const received = sum(invs.flatMap((i) => i.receipts.map((r) => r.amount)));
    const vatSettled = sum(this.vatPayments.filter((v) => v.projectId === p.id && v.reviewStatus === "checked" && !v.voidedAt).map((v) => v.amount));
    return { contractNet, vatRate: p.vatRate, vatDue, contractGross: contractNet + vatDue, invoicedNet, invoicedVat, received, vatSettled,
      vatOutstanding: Math.max(0, Math.round((vatDue - vatSettled) * 100) / 100) };
  }
  listInvoices(projectId: string) { return this.clientInvoices.filter((i) => i.projectId === projectId).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt)); }

  /** The schedule: planned exit date per stage. Stages already exited are history and stay as they were; the rest
   *  must run in stage order. Every changed date is one chronology line, so a slipping plan leaves a trail. */
  setStagePlan(actorId: string, projectId: string, input: { planned: Partial<Record<Stage, string | null>> }): Project {
    this.require(actorId, "project.update", projectId); const p = this.raw(projectId);
    const next: Partial<Record<Stage, string>> = { ...p.stagePlanned };
    const changes: string[] = [];
    for (const [k, v] of Object.entries(input.planned ?? {})) {
      const st = Number(k) as Stage; if (!STAGES.some((x) => x.stage === st)) throw new ApiError(`Unknown stage ${k}`, "invalid");
      const val = v ? String(v).slice(0, 10) : undefined;
      if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) throw new ApiError(`Stage ${st} date must be YYYY-MM-DD`, "invalid");
      if ((p.stagePlanned[st] ?? undefined) === val) continue;
      if (st < p.stage) throw new ApiError(`Stage ${st} · ${STAGES[st].name} has already been exited — its plan is history`, "conflict");
      if (val) next[st] = val; else delete next[st];
      changes.push(`Stage ${st} · ${STAGES[st].name} — planned exit ${p.stagePlanned[st] ? this.fmtDate(p.stagePlanned[st]!) : "none"} → ${val ? this.fmtDate(val) : "none"}`);
    }
    if (!changes.length) throw new ApiError("Nothing changed", "invalid");
    let prev: string | undefined;
    for (const s of STAGES) { const d = next[s.stage as Stage]; if (!d) continue; if (prev && d < prev) throw new ApiError(`Stage ${s.stage} · ${s.name} cannot be planned before the stage above it`, "invalid"); prev = d; }
    const at = this.now(); p.stagePlanned = next; p.updatedAt = at; p.updatedBy = actorId;
    for (const c of changes) this.log(projectId, actorId, "plan_updated", c, undefined, { model: "Project", id: p.id });
    this.emit(); return p;
  }
  private fmtDate(iso: string) { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }); }

  /** What was entered at creation — name, client, site, type, capacity, owners — editable after the fact. Same rules
   *  as creation; a new owner is granted membership, the old one keeps theirs; every changed field is one chronology line. */
  updateProjectDetails(actorId: string, projectId: string, input: { name?: string; clientName?: string; branchName?: string; location?: string; projectType?: ProjectType; systemCapacityKwp?: number | null; pmId?: string; leadEngineerId?: string }): Project {
    this.require(actorId, "project.update", projectId); const p = this.raw(projectId);
    const text = (v: string | undefined, cur: string, label: string) => { if (v === undefined) return cur; const t = v.trim(); if (!t) throw new ApiError(`${label} is required`, "invalid"); return t; };
    const next = { name: text(input.name, p.name, "Project name"), clientName: text(input.clientName, p.clientName, "Client"), branchName: text(input.branchName, p.branchName, "Branch / site"), location: text(input.location, p.location, "Location"),
      projectType: input.projectType ?? p.projectType, systemCapacityKwp: input.systemCapacityKwp === undefined ? p.systemCapacityKwp : input.systemCapacityKwp === null || input.systemCapacityKwp === ("" as unknown) ? undefined : Number(input.systemCapacityKwp),
      pmId: input.pmId ?? p.pmId, leadEngineerId: input.leadEngineerId ?? p.leadEngineerId };
    if (!(next.projectType in PROJECT_TYPE_LABEL)) throw new ApiError("Unknown project type", "invalid");
    if (next.systemCapacityKwp !== undefined && !(next.systemCapacityKwp > 0)) throw new ApiError("System capacity must be a positive number of kWp", "invalid");
    if (next.name.toLowerCase() !== p.name.toLowerCase() && this.projects.some((x) => x.id !== p.id && x.name.trim().toLowerCase() === next.name.toLowerCase())) throw new ApiError("A project with that name already exists", "conflict");
    const pm = this.getUser(next.pmId); if (!pm.roles.includes("techlead")) throw new ApiError(`${pm.name} is not a Tech Lead`, "invalid");
    const le = this.getUser(next.leadEngineerId); if (!le.roles.includes("techlead")) throw new ApiError(`${le.name} is not a Tech Lead`, "invalid");
    const fields: [keyof typeof next, string, (v: unknown) => string][] = [
      ["name", "Name", String], ["clientName", "Client", String], ["branchName", "Branch / site", String], ["location", "Location", String],
      ["projectType", "Type", (v) => PROJECT_TYPE_LABEL[v as ProjectType]], ["systemCapacityKwp", "Capacity", (v) => v === undefined ? "—" : `${v} kWp`],
      ["pmId", "Project manager", (v) => this.userName(v as string)], ["leadEngineerId", "Lead engineer", (v) => this.userName(v as string)]];
    const changes = fields.filter(([k]) => (p[k] ?? undefined) !== (next[k] ?? undefined)).map(([k, label, f]) => `${label}: ${f(p[k])} → ${f(next[k])}`);
    if (!changes.length) throw new ApiError("Nothing changed", "invalid");
    const at = this.now();
    for (const uid of [next.pmId, next.leadEngineerId]) if (!this.memberships.some((m) => m.projectId === projectId && m.userId === uid)) { this.memberships.push({ id: this.id("m"), projectId, userId: uid, role: "techlead", grantedBy: actorId, grantedAt: at }); this.log(projectId, actorId, "role_granted", `${this.userName(uid)} granted techlead`); }
    Object.assign(p, next, { updatedAt: at, updatedBy: actorId });
    for (const c of changes) this.log(projectId, actorId, "project_updated", c, undefined, { model: "Project", id: p.id });
    this.emit(); return p;
  }

  /** Everything commercial on the project, editable after creation — a draft contract firms up, a budget is approved,
   *  retention is agreed. Director or Finance; every change is logged with the before figures. */
  updateCommercials(actorId: string, projectId: string, input: { contractValueNet?: number; vatRate?: number; vatTreatment?: VatTreatment; approvedBudget?: number; retentionPercent?: number }): Project {
    this.require(actorId, "contract.manage", projectId); const p = this.raw(projectId);
    const num = (v: number | undefined, cur: number, label: string, max?: number) => { if (v === undefined || v === null) return cur; const n = Number(v); if (!Number.isFinite(n) || n < 0 || (max !== undefined && n > max)) throw new ApiError(`${label} must be ${max !== undefined ? `between 0 and ${max}` : "zero or more"}`, "invalid"); return n; };
    const net = num(input.contractValueNet, p.contractValueNet, "Contract value");
    const rate = num(input.vatRate, p.vatRate, "VAT rate", 100);
    const treatment = input.vatTreatment ?? p.vatTreatment; if (!(treatment in VAT_TREATMENT_LABEL)) throw new ApiError("Unknown VAT treatment", "invalid");
    const budget = num(input.approvedBudget, p.approvedBudget, "Approved budget");
    const retention = num(input.retentionPercent, p.retentionPercent, "Retention", 20);
    if (budget > net && net > 0) throw new ApiError("Approved budget cannot exceed the net contract value", "invalid");
    const was = `${this.fmt(p.contractValueNet)} net · VAT ${p.vatRate}% · ${VAT_TREATMENT_LABEL[p.vatTreatment]} · budget ${this.fmt(p.approvedBudget)} · retention ${p.retentionPercent}%`;
    const vat = vatOn(net, rate, treatment); const at = this.now();
    Object.assign(p, { contractValueNet: net, vatRate: rate, vatTreatment: treatment, vatAmount: vat, contractValue: net + vat, approvedBudget: budget, retentionPercent: retention, updatedAt: at, updatedBy: actorId });
    this.log(projectId, actorId, "contract_updated", `Commercials updated — ${this.fmt(net)} net · VAT ${rate}% (${this.fmt(vat)}) · budget ${this.fmt(budget)} · retention ${retention}%`, `was ${was}`, { model: "Project", id: p.id });
    this.emit(); return p;
  }

  /** The signed contract arrived (or turned out not to have). Optionally points at the Contract document filed for it. */
  setContractStatus(actorId: string, projectId: string, input: { status: ContractStatus; receivedOn?: string; documentId?: string }): Project {
    this.require(actorId, "contract.manage", projectId); const p = this.raw(projectId);
    if (!(input.status in CONTRACT_STATUS_LABEL)) throw new ApiError("Unknown contract status", "invalid");
    if (input.status === p.contractStatus) throw new ApiError(`Contract is already ${input.status}`, "conflict");
    const at = this.now();
    if (input.status === "received") {
      const on = input.receivedOn || at.slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}/.test(on)) throw new ApiError("Date must be YYYY-MM-DD", "invalid");
      if (input.documentId && !this.documents.some((d) => d.id === input.documentId && d.projectId === projectId)) throw new ApiError("Document is not on this project", "invalid");
      Object.assign(p, { contractStatus: "received", contractReceivedOn: on, contractReceivedBy: actorId, contractDocumentId: input.documentId, updatedAt: at, updatedBy: actorId });
      this.log(projectId, actorId, "contract_received", `Contract received — ${this.fmt(p.contractValueNet)} net${input.documentId ? " · signed copy filed" : ""}`, undefined, { model: "Project", id: p.id });
    } else {
      Object.assign(p, { contractStatus: "draft", contractReceivedOn: undefined, contractReceivedBy: undefined, contractDocumentId: undefined, updatedAt: at, updatedBy: actorId });
      this.log(projectId, actorId, "contract_updated", "Contract set back to draft", undefined, { model: "Project", id: p.id });
    }
    this.emit(); return p;
  }

  /** What we billed the client. VAT defaults to the project rate; the invoice enters review like any other input. */
  raiseInvoice(actorId: string, projectId: string, input: { invoiceNumber: string; issuedAt?: string; description: string; netAmount: number; vatAmount?: number; attachmentIds?: string[] }): ClientInvoice {
    this.require(actorId, "billing.manage", projectId); const p = this.raw(projectId);
    const no = (input.invoiceNumber ?? "").trim(); if (!no) throw new ApiError("Invoice number is required", "invalid");
    if (this.clientInvoices.some((i) => i.projectId === projectId && i.invoiceNumber.toLowerCase() === no.toLowerCase())) throw new ApiError(`Invoice ${no} already exists on this project`, "conflict");
    const net = Number(input.netAmount); if (!Number.isFinite(net) || net <= 0) throw new ApiError("Net amount must be more than zero", "invalid");
    const vat = input.vatAmount === undefined || input.vatAmount === null || input.vatAmount === ("" as unknown) ? vatOn(net, p.vatRate, p.vatTreatment) : Number(input.vatAmount);
    if (!Number.isFinite(vat) || vat < 0) throw new ApiError("VAT amount cannot be negative", "invalid");
    const issuedAt = input.issuedAt || this.now().slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}/.test(issuedAt)) throw new ApiError("Invoice date must be YYYY-MM-DD", "invalid");
    const ids = input.attachmentIds ?? [];
    if (ids.some((id) => !this.attachments.some((a) => a.id === id && a.projectId === projectId))) throw new ApiError("File is not on this project", "invalid");
    const at = this.now();
    const inv: ClientInvoice = { id: this.id("inv"), projectId, invoiceNumber: no, issuedAt, description: (input.description ?? "").trim(), netAmount: net, vatAmount: vat, grossAmount: Math.round((net + vat) * 100) / 100,
      receipts: [], vatStatus: "outstanding", vatEvidenceIds: [], attachmentIds: ids,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.clientInvoices.push(inv);
    this.log(projectId, actorId, "invoice", `Invoice ${no} raised — ${this.fmt(net)} net + ${this.fmt(vat)} VAT (pending check)`, inv.description || undefined, { model: "ClientInvoice", id: inv.id });
    this.emit(); return inv;
  }

  /** Money in against a checked invoice. Cannot exceed the gross — an overpayment is a different conversation. */
  recordReceipt(actorId: string, invoiceId: string, input: { date?: string; amount: number; note?: string; attachmentIds?: string[] }): ClientInvoice {
    const inv = this.clientInvoices.find((i) => i.id === invoiceId); if (!inv) throw new ApiError("Invoice not found", "not_found");
    this.require(actorId, "billing.manage", inv.projectId);
    if (inv.reviewStatus !== "checked") throw new ApiError("The invoice must be checked before receipts are recorded against it", "conflict");
    const amount = Number(input.amount); if (!Number.isFinite(amount) || amount <= 0) throw new ApiError("Amount must be more than zero", "invalid");
    const got = inv.receipts.reduce((s, r) => s + r.amount, 0);
    if (got + amount > inv.grossAmount + 0.005) throw new ApiError(`Only ${this.fmt(inv.grossAmount - got)} is outstanding on ${inv.invoiceNumber}`, "invalid");
    const ids = input.attachmentIds ?? [];
    if (ids.some((id) => !this.attachments.some((a) => a.id === id && a.projectId === inv.projectId))) throw new ApiError("File is not on this project", "invalid");
    const at = this.now();
    const r: InvoiceReceipt = { id: this.id("rcpt"), date: input.date || at.slice(0, 10), amount, note: input.note?.trim() || undefined, attachmentIds: ids, recordedBy: actorId, recordedAt: at };
    inv.receipts = [...inv.receipts, r]; inv.updatedAt = at; inv.updatedBy = actorId;
    this.log(inv.projectId, actorId, "invoice", `${this.fmt(amount)} received against ${inv.invoiceNumber}${got + amount >= inv.grossAmount ? " — paid in full" : ""}`, r.note, { model: "ClientInvoice", id: inv.id });
    this.emit(); return inv;
  }

  listVatPayments(projectId: string) { return this.vatPayments.filter((v) => v.projectId === projectId).sort((a, b) => b.paidOn.localeCompare(a.paidOn)); }

  /** VAT paid on the project — a partial or the lot. Enters review; counts once Finance or a Director checks it. */
  recordVatPayment(actorId: string, projectId: string, input: { amount: number; paidOn?: string; method?: VatPaymentMethod; note?: string; attachmentIds?: string[] }): VatPayment {
    this.require(actorId, "billing.manage", projectId); this.raw(projectId);
    const amount = Number(input.amount); if (!Number.isFinite(amount) || amount <= 0) throw new ApiError("Amount must be more than zero", "invalid");
    const method: VatPaymentMethod = input.method ?? "remitted"; if (!(method in VAT_PAYMENT_METHOD_LABEL)) throw new ApiError("Unknown payment method", "invalid");
    const paidOn = input.paidOn || this.now().slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}/.test(paidOn)) throw new ApiError("Date must be YYYY-MM-DD", "invalid");
    const ids = input.attachmentIds ?? [];
    if (ids.some((id) => !this.attachments.some((a) => a.id === id && a.projectId === projectId))) throw new ApiError("File is not on this project", "invalid");
    const at = this.now();
    const v: VatPayment = { id: this.id("vatp"), projectId, amount: Math.round(amount * 100) / 100, paidOn, method, note: input.note?.trim() || undefined, attachmentIds: ids,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.vatPayments.push(v);
    this.log(projectId, actorId, "invoice", `VAT payment recorded — ${this.fmt(v.amount)} · ${VAT_PAYMENT_METHOD_LABEL[method]} (pending check)`, v.note, { model: "VatPayment", id: v.id });
    this.emit(); return v;
  }

  /** More receipts for a payment already recorded. A checked payment re-enters review per §4.13. */
  addVatPaymentReceipts(actorId: string, paymentId: string, input: { attachmentIds: string[] }): VatPayment {
    const v = this.vatPayments.find((x) => x.id === paymentId); if (!v) throw new ApiError("VAT payment not found", "not_found");
    this.require(actorId, "billing.manage", v.projectId);
    const ids = input.attachmentIds ?? []; if (!ids.length) throw new ApiError("Choose at least one file", "invalid");
    if (ids.some((id) => !this.attachments.some((a) => a.id === id && a.projectId === v.projectId))) throw new ApiError("File is not on this project", "invalid");
    const fresh = ids.filter((id) => !v.attachmentIds.includes(id)); if (!fresh.length) throw new ApiError("Those files are already attached", "conflict");
    const at = this.now(); v.attachmentIds = [...v.attachmentIds, ...fresh]; v.updatedAt = at; v.updatedBy = actorId;
    const reopened = v.reviewStatus === "checked";
    if (reopened) Object.assign(v, { reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: v.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(v.projectId, actorId, "invoice", `${fresh.length} receipt${fresh.length === 1 ? "" : "s"} added to the ${this.fmt(v.amount)} VAT payment${reopened ? " — record re-entered review" : ""}`, undefined, { model: "VatPayment", id: v.id });
    this.emit(); return v;
  }

  // ======================================================================
  // Phase 2 — stock & assets
  // ======================================================================
  balances(): StockBalance[] {
    const wac = new Map<string, { qty: number; wac: number }>(); const loc = new Map<string, number>(); const last = new Map<string, string>();
    const mv = this.movements.filter((m) => m.reviewStatus === "checked" && !m.voidedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const m of mv) {
      const w = wac.get(m.itemId) ?? { qty: 0, wac: 0 };
      const add = (l: string | undefined, q: number) => { if (!l) return; const k = `${m.itemId}|${l}`; loc.set(k, (loc.get(k) ?? 0) + q); };
      switch (m.movementType) {
        case "receipt": case "return": { const nq = w.qty + m.qty; w.wac = nq > 0 ? (w.qty * w.wac + m.qty * m.unitCost) / nq : m.unitCost; w.qty = nq; add(m.locationToId, m.qty); break; }
        case "issue": case "write_off": { w.qty -= m.qty; add(m.locationFromId, -m.qty); break; }
        case "adjustment": { if (m.locationToId) { w.qty += m.qty; add(m.locationToId, m.qty); } else { w.qty -= m.qty; add(m.locationFromId, -m.qty); } break; }
        case "transfer": { add(m.locationFromId, -m.qty); add(m.locationToId, m.qty); break; }
        case "revaluation": { w.wac = m.unitCost; break; }
      }
      wac.set(m.itemId, w); last.set(m.itemId, m.createdAt);
    }
    const out: StockBalance[] = [];
    for (const [k, qty] of loc) { const [itemId, locationId] = k.split("|"); const w = wac.get(itemId)!; const it = this.item(itemId);
      out.push({ itemId, locationId, qtyOnHand: qty, wacUnitCost: round(w.wac), value: round(qty * w.wac), lastMovementAt: last.get(itemId), belowReorder: qty <= it.reorderLevel }); }
    for (const it of this.items) if (!out.some((b) => b.itemId === it.id)) out.push({ itemId: it.id, locationId: this.mainLocationId() ?? "", qtyOnHand: 0, wacUnitCost: 0, value: 0, belowReorder: 0 <= it.reorderLevel });
    return out;
  }
  balanceOf(itemId: string, locationId = this.mainLocationId() ?? "") { return this.balances().find((b) => b.itemId === itemId && b.locationId === locationId) ?? { itemId, locationId, qtyOnHand: 0, wacUnitCost: 0, value: 0, belowReorder: true }; }
  wacOf(itemId: string) { const b = this.balances().find((x) => x.itemId === itemId); return b?.wacUnitCost ?? 0; }
  stockValue() { const bs = this.balances(); const byCat: Record<string, number> = {}; bs.forEach((b) => { const c = this.item(b.itemId).category; byCat[c] = (byCat[c] ?? 0) + b.value; }); return { total: round(bs.reduce((s, b) => s + b.value, 0)), byCategory: byCat }; }
  /** available = checked on-hand minus quantities reserved by pending issues / write-offs */
  available(itemId: string, locationId = this.mainLocationId() ?? "") {
    const pend = this.movements.filter((m) => m.itemId === itemId && m.reviewStatus === "pending" && !m.voidedAt && ["issue", "write_off", "transfer", "adjustment"].includes(m.movementType) && m.locationFromId === locationId).reduce((s, m) => s + m.qty, 0);
    return this.balanceOf(itemId, locationId).qtyOnHand - pend;
  }
  inStockSerials(itemId: string, locationId = this.mainLocationId() ?? "") {
    const reserved = new Set(this.movements.filter((m) => m.reviewStatus === "pending" && !m.voidedAt && m.itemId === itemId).flatMap((m) => m.serials ?? []));
    return this.assets.filter((a) => a.inventoryItemId === itemId && a.status === "in_stock" && a.locationId === locationId && !reserved.has(a.serial)).map((a) => a.serial);
  }
  listMovements(f: { itemId?: string; projectId?: string; type?: StockMovement["movementType"]; status?: ReviewStatus } = {}) {
    return this.movements.filter((m) => (!f.itemId || m.itemId === f.itemId) && (!f.projectId || m.projectId === f.projectId) && (!f.type || m.movementType === f.type) && (!f.status || m.reviewStatus === f.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  listAssets(f: { projectId?: string; itemId?: string; status?: Asset["status"] } = {}) {
    return this.assets.filter((a) => (!f.projectId || a.projectId === f.projectId) && (!f.itemId || a.inventoryItemId === f.itemId) && (!f.status || a.status === f.status));
  }

  private validateSerials(itemId: string, qty: number, serials: string[] | undefined, locationId: string) {
    const it = this.item(itemId); if (!it.isSerialised) return undefined;
    const ser = (serials ?? []).map((s) => s.trim()).filter(Boolean);
    if (ser.length !== qty) throw new ApiError(`${it.name} is serialised — ${qty} serial${qty > 1 ? "s" : ""} required (got ${ser.length})`, "invalid");
    const ok = new Set(this.inStockSerials(itemId, locationId));
    const bad = ser.find((s) => !ok.has(s)); if (bad) throw new ApiError(`Serial ${bad} is not in stock at ${this.locationName(locationId)} (or already reserved)`, "invalid");
    return ser;
  }
  issueStock(actorId: string, input: { itemId: string; qty: number; projectId: string; serials?: string[]; label?: string; locationId?: string; offBudget?: boolean; offBudgetNote?: string }): StockMovement {
    if (!this.can(actorId, "inventory.write") && !this.can(actorId, "inventory.request", input.projectId)) throw new ApiError("Only a Store Keeper (or a PM / Field Tech on the project) can issue stock", "forbidden");
    const loc = input.locationId ?? this.mainLocationId() ?? ""; const it = this.item(input.itemId);
    if (!(input.qty > 0)) throw new ApiError("Quantity must be positive", "invalid");
    const avail = this.available(it.id, loc); if (input.qty > avail) throw new ApiError(`Only ${avail} ${it.unit} of ${it.name} available at ${this.locationName(loc)} — no negative stock`, "invalid");
    const serials = this.validateSerials(it.id, input.qty, input.serials, loc);
    const offNote = input.offBudget ? this.offBudgetNote(input.offBudgetNote) : undefined;
    const wac = this.wacOf(it.id); const at = this.now();
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "issue", qty: input.qty, locationFromId: loc, unitCost: wac, totalCost: round(input.qty * wac), projectId: input.projectId,
      sourceRef: { model: "PickList", id: this.id("pl"), label: input.label?.trim() || "Pick list" }, serials, createdBy: actorId, createdAt: at,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1, ...(input.offBudget ? { offBudget: true, offBudgetNote: offNote } : {}) };
    this.movements.push(m);
    this.log(input.projectId, actorId, "stock_movement", `Issue requested — ${it.name} × ${input.qty} @ ${this.fmt(wac)}${input.offBudget ? " · not charged to the project" : ""} (pending check)`, undefined, { model: "StockMovement", id: m.id });
    this.emit(); return m;
  }
  returnStock(actorId: string, input: { itemId: string; qty: number; projectId: string; serials?: string[]; reason?: string; offBudget?: boolean; offBudgetNote?: string }): StockMovement {
    if (!this.can(actorId, "inventory.write") && !this.can(actorId, "inventory.request", input.projectId)) throw new ApiError("Not allowed", "forbidden");
    const it = this.item(input.itemId); if (!(input.qty > 0)) throw new ApiError("Quantity must be positive", "invalid");
    let serials: string[] | undefined;
    if (it.isSerialised) { serials = (input.serials ?? []).map((s) => s.trim()).filter(Boolean); if (serials.length !== input.qty) throw new ApiError(`${input.qty} serials required`, "invalid");
      const bad = serials.find((s) => !this.assets.some((a) => a.serial === s && a.projectId === input.projectId && a.status === "installed")); if (bad) throw new ApiError(`Serial ${bad} is not installed on this project`, "invalid"); }
    const offNote = input.offBudget ? this.offBudgetNote(input.offBudgetNote) : undefined;
    const wac = this.wacOf(it.id); const at = this.now();
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "return", qty: input.qty, locationToId: this.mainLocationId() ?? "", unitCost: wac, totalCost: round(input.qty * wac), projectId: input.projectId,
      sourceRef: { model: "Return", id: this.id("rt"), label: input.reason?.trim() || "Unused parts returned" }, serials, createdBy: actorId, createdAt: at, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1,
      ...(input.offBudget ? { offBudget: true, offBudgetNote: offNote } : {}) };
    this.movements.push(m);
    this.log(input.projectId, actorId, "stock_movement", `Return requested — ${it.name} × ${input.qty}${input.offBudget ? " · not credited to the project" : ""} (pending check)`, undefined, { model: "StockMovement", id: m.id });
    this.emit(); return m;
  }
  /** Whether a project's stock counts against its budget. Akanimo, 2026-11-26: 60 panels issued to Asokoro put
   *  ₦9M on a ₦9.8M budget; the panels are on the roof, but the cost is not the project's. Off the budget, the stock
   *  still counts as installed; only the actual goes. Back on, the actual returns at the movement's own cost. */
  setOffBudget(actorId: string, movementId: string, off: boolean, note?: string): StockMovement {
    const m = this.movements.find((x) => x.id === movementId); if (!m) throw new ApiError("Stock movement not found", "not_found");
    if (!this.can(actorId, "cost.check", m.projectId) && !this.can(actorId, "record.void", m.projectId)) throw new ApiError("Only Finance, a Tech Lead or a Director can change what counts against a budget", "forbidden");
    if (!(m.movementType === "issue" || m.movementType === "return") || !m.projectId) throw new ApiError("Only stock issued to or returned from a project touches its budget", "invalid");
    if (m.voidedAt) throw new ApiError("That movement was removed", "conflict");
    if (!!m.offBudget === off) throw new ApiError(off ? "It is already kept off the budget" : "It already counts in the budget", "conflict");
    const why = (note ?? "").trim(); if (off && !why) throw new ApiError("Say why this stock is not a cost to the project", "invalid");
    const at = this.now(); const label = `${this.itemName(m.itemId)} × ${m.qty}`;
    if (off) { m.offBudget = true; m.offBudgetNote = why; } else { delete m.offBudget; delete m.offBudgetNote; }
    if (m.reviewStatus === "checked") {
      this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "StockMovement" && x.sourceRef.id === m.id));
      if (!off) this.postMovementActual(m, actorId, m.checkedAt ?? at);
    }
    this.log(m.projectId, actorId, "stock_movement", off ? `Kept off the budget — ${label} · ${this.fmt(m.totalCost)}` : `Counted in the budget again — ${label} · ${this.fmt(m.totalCost)}`, off ? why : undefined, { model: "StockMovement", id: m.id });
    this.emit(); return m;
  }
  /** Change an item's unit price. A ledger row like any other — nothing moves, Finance or a Tech Lead checks it, and
   *  only then does the weighted-average cost become the new price. Stock already issued keeps the cost it went out at. */
  revalueItem(actorId: string, itemId: string, input: { unitCost: number; reason?: string }): StockMovement {
    if (!this.can(actorId, "inventory.write") && !this.can(actorId, "cost.check")) throw new ApiError("Only the Store Keeper or Finance can change a unit price", "forbidden");
    const it = this.item(itemId); const price = Number(input.unitCost);
    if (!Number.isFinite(price) || price < 0) throw new ApiError("The price must be zero or more", "invalid");
    const old = this.wacOf(it.id);
    if (round(price) === round(old)) throw new ApiError(`${it.name} is already ${this.fmt(old)} per ${it.unit}`, "invalid");
    if (this.movements.some((x) => x.itemId === it.id && x.movementType === "revaluation" && x.reviewStatus === "pending" && !x.voidedAt)) throw new ApiError(`A price update for ${it.name} is already waiting for a check`, "conflict");
    const onHand = this.balances().filter((b) => b.itemId === it.id).reduce((s, b) => s + b.qtyOnHand, 0);
    const at = this.now(); const why = input.reason?.trim() || undefined;
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "revaluation", qty: onHand, unitCost: round(price), totalCost: round(onHand * (price - old)),
      sourceRef: { model: "PriceUpdate", id: this.id("pu"), label: `${this.fmt(old)} → ${this.fmt(price)} per ${it.unit}` }, reason: why, createdBy: actorId, createdAt: at,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.movements.push(m);
    this.log(undefined, actorId, "stock_movement", `Price update requested — ${it.name}: ${this.fmt(old)} → ${this.fmt(price)} per ${it.unit} (pending check)`, why, { model: "StockMovement", id: m.id });
    this.emit(); return m;
  }
  /** Set what is on the shelf (Akanimo, 2026-11-27: Mr. Bidemi's counts go straight onto the item). The quantity at the
   *  location becomes `qty` through an adjustment for the difference, checked like any other movement. */
  adjustStock(actorId: string, itemId: string, input: { qty: number; reason: string; locationId?: string }): StockMovement {
    this.require(actorId, "inventory.write");
    const it = this.item(itemId); const loc = input.locationId ?? this.mainLocationId() ?? "";
    if (it.isSerialised) throw new ApiError(`${it.name} is tracked by serial number — take units in or write them off one by one`, "invalid");
    const target = Number(input.qty);
    if (input.qty === undefined || input.qty === null || !Number.isFinite(target) || target < 0) throw new ApiError("On hand must be zero or more", "invalid");
    const why = (input.reason ?? "").trim(); if (!why) throw new ApiError("Say where the figure comes from — a count, the store sheet", "invalid");
    if (this.movements.some((m) => m.itemId === it.id && m.movementType === "adjustment" && m.reviewStatus === "pending" && !m.voidedAt)) throw new ApiError(`A correction for ${it.name} is already waiting for a check`, "conflict");
    const now = this.balanceOf(it.id, loc).qtyOnHand; const diff = round(target - now);
    if (diff === 0) throw new ApiError(`${it.name} already shows ${now} ${it.unit}`, "invalid");
    const m = this.pushAdjustment(actorId, it, loc, diff, `${now} → ${round(target)} ${it.unit}`, why);
    this.emit(); return m;
  }
  /** Take an item off the stock lists (Akanimo, 2026-11-27: only inverters, batteries, controllers, CTs and meters are
   *  counted). Stock still showing is written to zero by adjustments that are checked like any other; the item hides at
   *  once, its history stays, and it can be brought back. */
  retireItem(actorId: string, itemId: string, input: { reason?: string } = {}): InventoryItem {
    this.require(actorId, "inventory.write");
    const it = this.item(itemId);
    if (it.isActive === false) throw new ApiError(`${it.name} is already hidden`, "conflict");
    if (this.movements.some((m) => m.itemId === it.id && m.reviewStatus === "pending" && !m.voidedAt)) throw new ApiError(`${it.name} has stock movements waiting for a check — check or remove those first`, "conflict");
    const held = this.balances().filter((b) => b.itemId === it.id && b.qtyOnHand !== 0);
    const why = (input.reason ?? "").trim();
    if (held.length && it.isSerialised) throw new ApiError(`${it.name} is tracked by serial number — write the units off first`, "invalid");
    if (held.length && !why) throw new ApiError(`${it.name} still shows stock — say why it can be written to zero`, "invalid");
    for (const b of held) this.pushAdjustment(actorId, it, b.locationId, round(-b.qtyOnHand), `${b.qtyOnHand} → 0 ${it.unit} (item hidden)`, why);
    it.isActive = false;
    this.log(undefined, actorId, "stock_movement", `Item hidden — ${it.name}${held.length ? " · stock written to zero, pending check" : ""}`, why || undefined);
    this.emit(); return it;
  }
  private pushAdjustment(actorId: string, it: InventoryItem, loc: string, diff: number, label: string, why: string): StockMovement {
    const wac = this.wacOf(it.id); const at = this.now(); const q = Math.abs(diff);
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "adjustment", qty: q, ...(diff > 0 ? { locationToId: loc } : { locationFromId: loc }), unitCost: wac, totalCost: round(q * wac),
      sourceRef: { model: "Correction", id: this.id("cr"), label: `On hand ${label}` }, reason: why, createdBy: actorId, createdAt: at,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.movements.push(m);
    this.log(undefined, actorId, "stock_movement", `On hand correction requested — ${it.name}: ${label} at ${this.locationName(loc)} (pending check)`, why, { model: "StockMovement", id: m.id });
    return m;
  }
  // ---- period summaries: one Claude paragraph per project and window, reused for 48 h ----
  /** The paragraph already asked for in the last 48 h for this project and window, unless it failed. */
  freshNarrative(projectId: string, windowKey: string) {
    const since = Date.now() - NARRATIVE_TTL_HOURS * 3600_000;
    return this.narratives.filter((n) => n.projectId === projectId && n.windowKey === windowKey && n.status !== "failed" && new Date(n.requestedAt).getTime() >= since)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0];
  }
  /** Ask for the opening paragraph of each project's period summary. Reuses anything asked for in the last 48 h, so
   *  opening the report again — or by someone else — never costs a second call. The live server writes it with Claude;
   *  the demo build states the record counts instead and says so. */
  requestNarratives(actorId: string, input: { from: string; to: string; windowKey: string; items: { projectId: string; id?: string }[] }): ProjectNarrative[] {
    if (!input.from || !input.to || input.from > input.to) throw new ApiError("Pick a complete period", "invalid");
    if (!input.windowKey) throw new ApiError("A period window is required", "invalid");
    const out: ProjectNarrative[] = []; const at = this.now();
    for (const it of (input.items ?? []).slice(0, 30)) {
      this.require(actorId, "project.read", it.projectId); this.raw(it.projectId);
      const fresh = this.freshNarrative(it.projectId, input.windowKey);
      if (fresh) { out.push(fresh); continue; }
      const n: ProjectNarrative = { id: it.id || this.id("nar"), projectId: it.projectId, windowKey: input.windowKey, periodFrom: input.from, periodTo: input.to,
        status: this.live ? "queued" : "done", text: "", error: "", modelName: this.live ? "" : "demo", costUsd: 0, requestedBy: actorId, requestedAt: at };
      if (!this.live) { n.text = demoNarrative(buildProjectReport(this, it.projectId, { from: input.from, to: input.to }, { money: false })); n.finishedAt = at; }
      this.narratives.push(n); out.push(n);
    }
    this.emit(); return out;
  }

  // ---- expenses: receipted spend outside a PO, checked by Finance, then an actual ----
  listExpenses(projectId?: string) {
    return this.expenses.filter((e) => !projectId || e.projectId === projectId).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  }
  logExpense(actorId: string, projectId: string, input: { costItemId?: string; category?: CostCategory; amount: number; date?: string; payee?: string; description: string; attachmentIds: string[] }): Expense {
    this.require(actorId, "expense.create", projectId);
    const p = this.raw(projectId); if (p.stage >= 8) throw new ApiError("This project is closed", "invalid");
    if (!(input.amount > 0)) throw new ApiError("Amount must be positive", "invalid");
    const description = (input.description ?? "").trim(); if (!description) throw new ApiError("Say what the money was spent on", "invalid");
    const attachmentIds = (input.attachmentIds ?? []).filter(Boolean);
    if (!attachmentIds.length) throw new ApiError("Attach the receipt — an expense without one cannot be checked", "invalid");
    let category = input.category; let costItemId: string | undefined;
    if (input.costItemId) {
      const ci = this.costItems.find((c) => c.id === input.costItemId);
      if (!ci || ci.projectId !== projectId || ci.reviewStatus !== "checked" || ci.voidedAt) throw new ApiError("Pick a checked budget line on this project", "invalid");
      category = ci.category; costItemId = ci.id;
    }
    if (!category || !(category in COST_CATEGORY_LABEL)) throw new ApiError(`Category must be one of: ${Object.keys(COST_CATEGORY_LABEL).join(", ")}`, "invalid");
    const at = this.now();
    const e: Expense = { id: this.id("exp"), projectId, costItemId, category, amount: round(input.amount), date: input.date || at.slice(0, 10), payee: input.payee?.trim() || undefined,
      description: description.slice(0, 200), attachmentIds, createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.expenses.push(e);
    this.log(projectId, actorId, "expense", `Expense logged — ${description} · ${this.fmt(e.amount)} (pending Finance check)`, e.payee, { model: "Expense", id: e.id });
    this.emit(); return e;
  }
  /** Correct an expense: amount, date, budget line, payee, what for. Whatever its state, the edited version goes back to
   *  Finance — a checked expense loses its actual until it is checked again. The person who logged it, Finance, a Tech
   *  Lead or a Director may edit; the timeline says what changed. */
  editExpense(actorId: string, expenseId: string, input: { amount?: number; date?: string; costItemId?: string | null; category?: CostCategory; payee?: string; description?: string }): Expense {
    const e = this.expenses.find((x) => x.id === expenseId); if (!e) throw new ApiError("Expense not found", "not_found");
    this.require(actorId, "expense.create", e.projectId);
    if (e.createdBy !== actorId && e.submittedBy !== actorId && !this.can(actorId, "cost.check", e.projectId) && !this.can(actorId, "record.void", e.projectId))
      throw new ApiError("Only the person who logged it, Finance, a Tech Lead or a Director can edit an expense", "forbidden");
    if (e.voidedAt) throw new ApiError("That expense was removed", "conflict");
    if (this.raw(e.projectId).stage >= 8) throw new ApiError("This project is closed", "invalid");
    const lineOf = (ciId: string | undefined, cat: CostCategory) => (ciId && this.costItems.find((c) => c.id === ciId)?.label) || COST_CATEGORY_LABEL[cat];
    const changes: string[] = [];
    let amount = e.amount; if (input.amount !== undefined) { if (!(Number(input.amount) > 0)) throw new ApiError("Amount must be positive", "invalid"); amount = round(Number(input.amount)); if (amount !== e.amount) changes.push(`amount ${this.fmt(e.amount)} → ${this.fmt(amount)}`); }
    let date = e.date; if (input.date && input.date !== e.date) { date = input.date; changes.push(`date ${e.date} → ${date}`); }
    let costItemId = e.costItemId; let category = e.category;
    if (input.costItemId) {
      const ci = this.costItems.find((c) => c.id === input.costItemId);
      if (!ci || ci.projectId !== e.projectId || ci.reviewStatus !== "checked" || ci.voidedAt) throw new ApiError("Pick a checked budget line on this project", "invalid");
      costItemId = ci.id; category = ci.category;
    } else if (input.costItemId === null || input.costItemId === "") { costItemId = undefined; category = input.category ?? e.category; }
    else if (input.category !== undefined && !costItemId) category = input.category;
    if (!category || !(category in COST_CATEGORY_LABEL)) throw new ApiError(`Category must be one of: ${Object.keys(COST_CATEGORY_LABEL).join(", ")}`, "invalid");
    if (costItemId !== e.costItemId || category !== e.category) changes.push(`budget line ${lineOf(e.costItemId, e.category)} → ${lineOf(costItemId, category)}`);
    let payee = e.payee; if (input.payee !== undefined) { const v = input.payee.trim() || undefined; if (v !== e.payee) { payee = v; changes.push(`paid to ${v ?? "—"}`); } }
    let description = e.description; if (input.description !== undefined) { const v = input.description.trim().slice(0, 200); if (!v) throw new ApiError("Say what the money was spent on", "invalid"); if (v !== e.description) { description = v; changes.push(`what for: ${v}`); } }
    if (!changes.length) throw new ApiError("Nothing changed", "invalid");
    const wasChecked = e.reviewStatus === "checked"; const at = this.now();
    this.actuals = this.actuals.filter((x) => !(x.sourceRef.model === "Expense" && x.sourceRef.id === e.id));
    Object.assign(e, { amount, date, costItemId, category, payee, description, updatedAt: at, updatedBy: actorId,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: e.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(e.projectId, actorId, "expense", `Expense edited — ${description}: ${changes.join("; ")}${wasChecked ? " · back to Finance check" : ""}`, undefined, { model: "Expense", id: e.id });
    this.emit(); return e;
  }

  // ---- stock requests: the operations team asks, the store keeper hands over, the project updates itself ----
  listStockRequests(f: { projectId?: string; status?: StockRequestStatus; requestedBy?: string } = {}) {
    return this.stockRequests.filter((r) => (!f.projectId || r.projectId === f.projectId) && (!f.status || r.status === f.status) && (!f.requestedBy || r.requestedBy === f.requestedBy))
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }
  requestLabel(r: StockRequest) { return r.lines.map((l) => `${this.itemName(l.itemId)} × ${l.qty}`).join(", "); }
  private stockRequest(id: string) { const r = this.stockRequests.find((x) => x.id === id); if (!r) throw new ApiError("Request not found", "not_found"); return r; }
  /** Ask the store for stock on a project. No serials, no WAC, nothing reserved — it is a request, and the store keeper
   *  decides what actually leaves the shelf. Anyone who may request stock on the project (PM, tech) can raise one. */
  requestStock(actorId: string, projectId: string, input: { lines: { itemId: string; qty: number }[]; note?: string; neededBy?: string }): StockRequest {
    this.require(actorId, "inventory.request", projectId);
    const p = this.raw(projectId);
    if (p.stage >= 8) throw new ApiError("This project is closed", "invalid");
    const merged = new Map<string, number>();
    for (const l of input.lines ?? []) {
      if (!l?.itemId) continue;
      const it = this.item(l.itemId); const q = Number(l.qty);
      if (!(q > 0)) throw new ApiError(`${it.name}: quantity must be positive`, "invalid");
      merged.set(it.id, (merged.get(it.id) ?? 0) + q);
    }
    if (!merged.size) throw new ApiError("Ask for at least one item", "invalid");
    const at = this.now();
    const r: StockRequest = { id: this.id("sr"), projectId, lines: [...merged].map(([itemId, qty]) => ({ itemId, qty })), note: input.note?.trim() || undefined,
      neededBy: input.neededBy || undefined, status: "requested", requestedBy: actorId, requestedAt: at, movementIds: [] };
    this.stockRequests.push(r);
    this.log(projectId, actorId, "stock_request", `Stock requested — ${this.requestLabel(r)}`, r.note, { model: "StockRequest", id: r.id });
    this.emit(); return r;
  }
  /** The store keeper hands the goods over. This IS the check (§4.13): the requester asked, a different person with
   *  inventory.write supplied, so each supplied line lands as a CHECKED issue — stock drops, serialised units install,
   *  the cost posts to the project — with no third signature. Short supply is allowed; nothing at all means decline. */
  fulfilRequest(actorId: string, requestId: string, input: { lines: { itemId: string; qty: number; serials?: string[] }[]; locationId?: string; note?: string }): StockRequest {
    this.require(actorId, "inventory.write");
    const r = this.stockRequest(requestId);
    if (r.status !== "requested") throw new ApiError(`Already ${STOCK_REQUEST_STATUS_LABEL[r.status].toLowerCase()}`, "conflict");
    if (r.requestedBy === actorId) throw new ApiError("You cannot fulfil your own request (segregation of duties)", "forbidden");
    const loc = input.locationId ?? this.mainLocationId() ?? "";
    const supplied = (input.lines ?? []).filter((l) => l && Number(l.qty) > 0);
    if (!supplied.length) throw new ApiError("Nothing supplied — decline the request instead", "invalid");
    const at = this.now(); const made: StockMovement[] = []; const note = input.note?.trim() || undefined;
    for (const s of supplied) {
      const line = r.lines.find((l) => l.itemId === s.itemId); if (!line) throw new ApiError(`${this.itemName(s.itemId)} was not requested`, "invalid");
      const qty = Number(s.qty); if (qty > line.qty) throw new ApiError(`${this.itemName(s.itemId)}: ${qty} supplied but only ${line.qty} requested`, "invalid");
      const it = this.item(s.itemId);
      const avail = this.available(it.id, loc); if (qty > avail) throw new ApiError(`Only ${avail} ${it.unit} of ${it.name} available at ${this.locationName(loc)} — no negative stock`, "invalid");
      const serials = this.validateSerials(it.id, qty, s.serials, loc);
      const wac = this.wacOf(it.id);
      const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "issue", qty, locationFromId: loc, unitCost: wac, totalCost: round(qty * wac), projectId: r.projectId,
        sourceRef: { model: "StockRequest", id: r.id, label: `Request by ${this.userName(r.requestedBy)}${r.note ? ` — ${r.note}` : ""}` }, serials, createdBy: actorId, createdAt: at,
        reviewStatus: "checked", submittedBy: r.requestedBy, submittedAt: at, checkedBy: actorId, checkedAt: at, checkComment: note, reviewVersion: 1 };
      this.movements.push(m); made.push(m);
      line.suppliedQty = qty; line.serials = serials;
    }
    for (const l of r.lines) if (l.suppliedQty === undefined) l.suppliedQty = 0;
    for (const m of made) this.postMovementEffects(m, actorId);
    r.status = "fulfilled"; r.fulfilledBy = actorId; r.fulfilledAt = at; r.fulfilNote = note; r.movementIds = made.map((m) => m.id);
    const short = r.lines.filter((l) => (l.suppliedQty ?? 0) < l.qty);
    this.log(r.projectId, actorId, "stock_request", `Stock handed over — ${made.map((m) => `${this.itemName(m.itemId)} × ${m.qty}`).join(", ")}`,
      short.length ? `Short: ${short.map((l) => `${this.itemName(l.itemId)} ${l.suppliedQty ?? 0}/${l.qty}`).join(", ")}${note ? ` · ${note}` : ""}` : note, { model: "StockRequest", id: r.id });
    this.emit(); return r;
  }
  declineRequest(actorId: string, requestId: string, reason: string): StockRequest {
    this.require(actorId, "inventory.write");
    const r = this.stockRequest(requestId);
    if (r.status !== "requested") throw new ApiError(`Already ${STOCK_REQUEST_STATUS_LABEL[r.status].toLowerCase()}`, "conflict");
    const why = reason?.trim(); if (!why) throw new ApiError("Say why the request is declined", "invalid");
    r.status = "declined"; r.declineReason = why; r.resolvedBy = actorId; r.resolvedAt = this.now();
    this.log(r.projectId, actorId, "stock_request", `Stock request declined — ${this.requestLabel(r)}`, why, { model: "StockRequest", id: r.id });
    this.emit(); return r;
  }
  /** The requester changes their mind, or the store tidies up. */
  cancelRequest(actorId: string, requestId: string): StockRequest {
    const r = this.stockRequest(requestId);
    if (r.status !== "requested") throw new ApiError(`Already ${STOCK_REQUEST_STATUS_LABEL[r.status].toLowerCase()}`, "conflict");
    if (r.requestedBy !== actorId && !this.can(actorId, "inventory.write")) throw new ApiError("Only the requester or the store can withdraw a request", "forbidden");
    r.status = "cancelled"; r.resolvedBy = actorId; r.resolvedAt = this.now();
    this.log(r.projectId, actorId, "stock_request", `Stock request withdrawn — ${this.requestLabel(r)}`, undefined, { model: "StockRequest", id: r.id });
    this.emit(); return r;
  }

  /** On check of an issue / return: assets move, project actual posts (issue = cost, return = credit). */
  private postMovementEffects(m: StockMovement, actorId: string) {
    const at = this.now(); const it = this.item(m.itemId);
    if (m.movementType === "issue") {
      (m.serials ?? []).forEach((s) => { const a = this.assets.find((x) => x.serial === s); if (!a) return; a.status = "installed"; a.projectId = m.projectId; a.installDate = at; a.locationId = undefined; a.updatedAt = at; a.updatedBy = actorId;
        if (it.warrantyMonths) { a.warrantyStart = at.slice(0, 10); const e = new Date(at); e.setMonth(e.getMonth() + it.warrantyMonths); a.warrantyEnd = e.toISOString().slice(0, 10); } });
      this.postMovementActual(m, actorId, at);
    }
    if (m.movementType === "transfer") {
      (m.serials ?? []).forEach((s) => { const a = this.assets.find((x) => x.serial === s); if (a && a.status === "in_stock") { a.locationId = m.locationToId; a.updatedAt = at; a.updatedBy = actorId; } });
    }
    if (m.movementType === "return") {
      (m.serials ?? []).forEach((s) => { const a = this.assets.find((x) => x.serial === s); if (!a) return; a.status = "in_stock"; a.projectId = undefined; a.locationId = m.locationToId; a.updatedAt = at; a.updatedBy = actorId; });
      this.postMovementActual(m, actorId, at);
    }
  }
  /** The project actual for a checked issue (a cost) or return (a credit) — unless it is kept off the budget. */
  private postMovementActual(m: StockMovement, actorId: string, date: string) {
    if (!m.projectId || m.offBudget || !(m.movementType === "issue" || m.movementType === "return")) return;
    const it = this.item(m.itemId); const p = this.raw(m.projectId);
    if (m.movementType === "issue") this.actuals.push({ id: this.id("act"), projectId: m.projectId, category: p.stage >= 7 ? "om" : "equipment", source: "issue", sourceRef: { model: "StockMovement", id: m.id, label: `${it.name} × ${m.qty}` },
      amount: m.totalCost, date, attachmentIds: m.attachmentIds ?? [], createdBy: actorId });
    else this.actuals.push({ id: this.id("act"), projectId: m.projectId, category: "equipment", source: "return", sourceRef: { model: "StockMovement", id: m.id, label: `${it.name} × ${m.qty} returned` },
      amount: -m.totalCost, date, attachmentIds: [], createdBy: actorId });
  }
  writeOff(actorId: string, input: { itemId: string; qty: number; reason: string; serials?: string[]; attachmentIds: string[]; projectId?: string }): StockMovement {
    this.require(actorId, "inventory.write");
    const it = this.item(input.itemId); if (!(input.qty > 0)) throw new ApiError("Quantity must be positive", "invalid");
    if (!input.reason.trim()) throw new ApiError("A reason is required", "invalid");
    if (!input.attachmentIds.length) throw new ApiError("A photo of the damaged / lost goods is required", "invalid");
    const avail = this.available(it.id); if (input.qty > avail) throw new ApiError(`Only ${avail} available`, "invalid");
    const serials = this.validateSerials(it.id, input.qty, input.serials, this.mainLocationId() ?? "");
    const wac = this.wacOf(it.id); const amount = round(input.qty * wac); const at = this.now();
    const requiredRoles: RoleCode[] = amount >= this.thresholdNum("writeoff.director_threshold", 500_000) ? ["finance", "director"] : ["finance"];
    const ap: Approval = { id: this.id("ap"), projectId: input.projectId, kind: "write_off", title: `Write-off · ${input.qty} × ${it.name} (${this.fmt(amount)})`, description: `${input.reason.trim()} ${requiredRoles.length > 1 ? "Above director threshold → Finance + Director." : "Below ₦500k → Finance only."}`,
      requestedBy: actorId, requestedAt: at, requiredRoles, decisions: [], status: "pending", amount };
    this.approvals.push(ap);
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "write_off", qty: input.qty, locationFromId: this.mainLocationId() ?? "", unitCost: wac, totalCost: amount, projectId: input.projectId, reason: input.reason.trim(), serials,
      attachmentIds: input.attachmentIds, createdBy: actorId, createdAt: at, approvalId: ap.id, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.movements.push(m);
    this.log(input.projectId, actorId, "stock_movement", `Write-off requested — ${it.name} × ${input.qty}, ${this.fmt(amount)} (awaiting ${requiredRoles.join(" + ")})`, input.reason.trim(), { model: "StockMovement", id: m.id });
    this.emit(); return m;
  }

  // ======================================================================
  // Phase 2 — QuickBooks reconciliation (nightly job in the backend; on-demand here)
  // ======================================================================
  listQbBills(): (QbBill & { poId?: string; poNumber?: string; confidence: "matched" | "suggested" | "unmatched"; note?: string })[] {
    return this.qbBills.map((b) => {
      if (b.matchStatus === "matched" && b.matchedPoId) { const po = this.purchaseOrders.find((p) => p.id === b.matchedPoId); return { ...b, poId: po?.id, poNumber: po?.poNumber, confidence: "matched" as const, note: "Matched manually" }; }
      const cands = this.purchaseOrders.filter((p) => p.projectId === b.projectId && !["pending_approval", "rejected"].includes(p.status) && this.vendorName(p.vendorId).toLowerCase() === b.vendorName.toLowerCase());
      const exact = cands.find((p) => Math.abs(p.total - b.totalAmount) <= Math.max(1, p.total * 0.01));
      if (exact) return { ...b, poId: exact.id, poNumber: exact.poNumber, confidence: "matched" as const, note: "Vendor + amount within 1%" };
      if (cands.length) { const c = cands[0]; return { ...b, poId: c.id, poNumber: c.poNumber, confidence: "suggested" as const, note: `Vendor matches ${c.poNumber} but amount differs by ${this.fmt(Math.abs(c.total - b.totalAmount))}` }; }
      return { ...b, confidence: "unmatched" as const, note: b.projectId ? "No PO from this vendor on the project" : "Bill has no project" };
    }).sort((a, b) => (a.confidence === "unmatched" ? 0 : a.confidence === "suggested" ? 1 : 2) - (b.confidence === "unmatched" ? 0 : b.confidence === "suggested" ? 1 : 2));
  }
  matchBill(actorId: string, billId: string, poId: string) {
    this.require(actorId, "recon.write");
    const b = this.qbBills.find((x) => x.id === billId); const po = this.purchaseOrders.find((p) => p.id === poId);
    if (!b || !po) throw new ApiError("Bill or PO not found", "not_found");
    b.matchedPoId = po.id; b.matchStatus = "matched"; if (!b.projectId) b.projectId = po.projectId;
    this.log(po.projectId, actorId, "reconciliation", `QB bill ${b.docNumber} (${this.fmt(b.totalAmount)}) matched to ${po.poNumber}`, undefined, { model: "QbBill", id: b.id });
    this.emit();
  }
  unmatchBill(actorId: string, billId: string) {
    this.require(actorId, "recon.write");
    const b = this.qbBills.find((x) => x.id === billId); if (!b) throw new ApiError("Bill not found", "not_found");
    b.matchedPoId = undefined; b.matchStatus = "unmatched"; this.emit();
  }

  // ======================================================================
  // Phase 3 — locations, transfers, stock counts
  // ======================================================================
  listLocations() { return this.locations.filter((l) => l.isActive); }
  /** The main warehouse. Mirrors base.default_warehouse() on the server: screens must not assume the
   *  demo id "loc_wh", which does not exist on a real database. */
  mainLocationId(): string | undefined {
    const live = this.locations.filter((l) => l.isActive !== false);
    return (live.find((l) => l.type === "warehouse") ?? live[0])?.id;
  }
  extractions: Extraction[] = [];
  listExtractions(sourceId: string) { return this.extractions.filter((e) => e.sourceId === sourceId && !["accepted", "rejected"].includes(e.status)); }
  /** The demo build has no backend to read anything, so this reports that plainly rather than faking a result. */
  /** Set by RemoteApi. The demo build has no backend to read anything, and should say so rather than
   *  leaving a request queued forever. */
  protected live = false;

  /** RemoteApi wraps these: it runs the local apply FIRST, then sends. Throwing here would stop the
   *  request ever reaching the server, so each one makes a sensible local guess the snapshot corrects. */
  receiveStock(actorId: string, _input: unknown): [] {
    this.require(actorId, "inventory.write");
    return [];                                   // the real movements arrive with the next snapshot
  }
  requestExtraction(actorId: string, sourceKind: string, sourceId: string, target = "document_meta", text = ""): Extraction {
    if (sourceKind === "dictation") this.require(actorId, "inventory.write");
    else if (target === "stock_lines") this.require(actorId, "inventory.write");
    else this.require(actorId, "document.update", this.documents.find((d) => d.id === sourceId)?.projectId);
    const e: Extraction = {
      id: this.id("ext"), sourceKind, sourceId, target,
      status: this.live ? "queued" : "failed",
      transcript: text, fields: null, modelName: "", costUsd: 0,
      error: this.live ? "" : "Reading files needs the live backend — this is the demo build",
      requestedBy: actorId, requestedAt: this.now(),
    };
    this.extractions.push(e);
    this.emit();
    return e;
  }
  acceptExtraction(actorId: string, id: string, _values?: Record<string, unknown>) {
    const e = this.extractions.find((x) => x.id === id); if (!e) throw new ApiError("Not found", "not_found");
    e.status = "accepted"; e.decidedBy = actorId; e.decidedAt = this.now();
    this.emit();
    return this.documents.find((d) => d.id === e.sourceId);
  }
  rejectExtraction(actorId: string, id: string) {
    const e = this.extractions.find((x) => x.id === id); if (!e) throw new ApiError("Not found", "not_found");
    e.status = "rejected"; e.decidedBy = actorId; e.decidedAt = this.now();
    this.emit();
    return e;
  }
  private addVendorRaw(name: string): string {
    const v: Vendor = { id: this.id("v"), name };
    this.vendors.push(v);
    return v.id;
  }
  addVendor(actorId: string, input: { name: string; category?: string }): Vendor {
    this.require(actorId, "catalogue.manage");
    const name = input.name.trim();
    if (!name) throw new ApiError("Vendor name is required", "invalid");
    if (this.vendors.some((v) => v.name.toLowerCase() === name.toLowerCase())) throw new ApiError(`${name} is already on the vendor list`, "conflict");
    const v: Vendor = { id: this.id("v"), name, category: input.category?.trim() || undefined };
    this.vendors.push(v); this.emit(); return v;
  }
  /** The item catalogue. Without it nothing can be received into stock, so a PO has nowhere to land. */
  addItem(actorId: string, input: { sku: string; name: string; category: AssetType; unit?: string; isSerialised?: boolean;
                                    reorderLevel?: number; reorderQty?: number; defaultVendorId?: string;
                                    make?: string; model?: string; warrantyMonths?: number }): InventoryItem {
    this.require(actorId, "catalogue.manage");
    const sku = input.sku.trim().toUpperCase(); const name = input.name.trim();
    if (!sku) throw new ApiError("SKU is required", "invalid");
    if (!name) throw new ApiError("Item name is required", "invalid");
    if (!ASSET_TYPES.includes(input.category)) throw new ApiError(`Category must be one of: ${ASSET_TYPES.join(", ")}`, "invalid");
    if (this.items.some((i) => i.sku.toLowerCase() === sku.toLowerCase())) throw new ApiError(`SKU ${sku} is already in use`, "conflict");
    if ((input.reorderLevel ?? 0) < 0 || (input.reorderQty ?? 0) < 0) throw new ApiError("Reorder figures cannot be negative", "invalid");
    if (input.defaultVendorId && !this.vendors.some((v) => v.id === input.defaultVendorId)) throw new ApiError("Unknown vendor", "invalid");
    const it: InventoryItem = { id: this.id("it"), sku, name, category: input.category, unit: input.unit?.trim() || "pcs",
      isSerialised: !!input.isSerialised, reorderLevel: input.reorderLevel ?? 0, reorderQty: input.reorderQty ?? 0,
      defaultVendorId: input.defaultVendorId || undefined, isActive: true,
      make: input.make?.trim() || undefined, model: input.model?.trim() || undefined,
      warrantyMonths: input.warrantyMonths || undefined };
    this.items.push(it); this.emit(); return it;
  }
  /** Fix what an item IS after the fact: its kind (a drill that landed as "other" becomes a tool and moves into
   *  Tools & PPE), its name, unit, or reorder figures. Item description, not a ledger quantity, so anyone who can
   *  take stock in can do it and nothing goes for review. */
  updateItem(actorId: string, itemId: string, input: { name?: string; category?: AssetType; unit?: string; reorderLevel?: number; reorderQty?: number; isActive?: boolean }): InventoryItem {
    this.require(actorId, "inventory.write");
    const it = this.item(itemId);
    if (input.category !== undefined) {
      if (!ASSET_TYPES.includes(input.category)) throw new ApiError(`Kind must be one of: ${ASSET_TYPES.join(", ")}`, "invalid");
      it.category = input.category;
    }
    if (input.name !== undefined) {
      const name = input.name.trim(); if (!name) throw new ApiError("Item name is required", "invalid");
      if (this.items.some((i) => i.id !== it.id && i.name.trim().toLowerCase() === name.toLowerCase())) throw new ApiError(`There is already an item called ${name}`, "conflict");
      it.name = name;
    }
    if (input.unit !== undefined) it.unit = input.unit.trim() || "pcs";
    if (input.reorderLevel !== undefined) { if (input.reorderLevel < 0) throw new ApiError("Reorder figures cannot be negative", "invalid"); it.reorderLevel = input.reorderLevel; }
    if (input.reorderQty !== undefined) { if (input.reorderQty < 0) throw new ApiError("Reorder figures cannot be negative", "invalid"); it.reorderQty = input.reorderQty; }
    // Retire a duplicate or an item no longer stocked. Only at zero, so nothing in the ledger is hidden by it.
    if (input.isActive !== undefined && input.isActive !== (it.isActive !== false)) {
      if (!input.isActive) {
        const held = this.balances().filter((b) => b.itemId === it.id).reduce((s, b) => s + b.qtyOnHand, 0);
        if (held !== 0) throw new ApiError(`${it.name} still has ${held} ${it.unit} in stock — retire it once it is at zero`, "conflict");
        if (this.movements.some((m) => m.itemId === it.id && m.reviewStatus === "pending" && !m.voidedAt)) throw new ApiError(`${it.name} has stock movements waiting for a check`, "conflict");
      }
      it.isActive = input.isActive;
    }
    this.emit(); return it;
  }
  addLocation(actorId: string, input: { name: string; type: StockLocation["type"]; custodianId?: string }): StockLocation {
    this.require(actorId, "inventory.write");
    if (!input.name.trim()) throw new ApiError("Name is required", "invalid");
    const l: StockLocation = { id: this.id("loc"), name: input.name.trim(), type: input.type, custodianId: input.custodianId, isActive: true };
    this.locations.push(l); this.emit(); return l;
  }
  transferStock(actorId: string, input: { itemId: string; qty: number; fromId: string; toId: string; serials?: string[]; label?: string }): StockMovement {
    this.require(actorId, "inventory.write");
    return this.moveStock(actorId, input);
  }
  private moveStock(actorId: string, input: { itemId: string; qty: number; fromId: string; toId: string; serials?: string[]; label?: string }): StockMovement {
    const it = this.item(input.itemId); if (!(input.qty > 0)) throw new ApiError("Quantity must be positive", "invalid");
    if (input.fromId === input.toId) throw new ApiError("Choose two different locations", "invalid");
    const avail = this.available(it.id, input.fromId); if (input.qty > avail) throw new ApiError(`Only ${avail} available at ${this.locationName(input.fromId)}`, "invalid");
    const serials = this.validateSerials(it.id, input.qty, input.serials, input.fromId);
    const wac = this.wacOf(it.id); const at = this.now();
    const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "transfer", qty: input.qty, locationFromId: input.fromId, locationToId: input.toId, unitCost: wac, totalCost: round(input.qty * wac), serials,
      sourceRef: { model: "Transfer", id: this.id("tr"), label: input.label?.trim() || `${this.locationName(input.fromId)} → ${this.locationName(input.toId)}` }, createdBy: actorId, createdAt: at,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.movements.push(m); this.emit(); return m;
  }
  listCounts() { return [...this.stockCounts].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  startCount(actorId: string, locationId: string): StockCount {
    this.require(actorId, "stockcount.create");
    if (this.stockCounts.some((c) => c.locationId === locationId && ["open", "submitted"].includes(c.status))) throw new ApiError("A count is already open for this location", "conflict");
    const at = this.now(); const bal = this.balances().filter((b) => b.locationId === locationId);
    const lines = this.items.filter((i) => i.isActive).map((i) => ({ itemId: i.id, expectedQty: bal.find((b) => b.itemId === i.id)?.qtyOnHand ?? 0, countedQty: null, variance: 0 }));
    const sc: StockCount = { id: this.id("sc"), locationId, countDate: at.slice(0, 10), countedBy: actorId, status: "open", lines, varianceValue: 0, createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId };
    this.stockCounts.push(sc); this.emit(); return sc;
  }
  enterCount(actorId: string, countId: string, lines: { itemId: string; countedQty: number | null; note?: string; attachmentId?: string }[]) {
    this.require(actorId, "stockcount.create");
    const sc = this.stockCounts.find((c) => c.id === countId); if (!sc) throw new ApiError("Count not found", "not_found");
    if (sc.status !== "open") throw new ApiError("Count is not open", "conflict");
    for (const l of lines) { const row = sc.lines.find((x) => x.itemId === l.itemId); if (!row) continue;
      row.countedQty = l.countedQty; row.variance = l.countedQty === null ? 0 : l.countedQty - row.expectedQty; if (l.note !== undefined) row.note = l.note; if (l.attachmentId) row.attachmentId = l.attachmentId; }
    sc.updatedAt = this.now(); sc.updatedBy = actorId; this.emit();
  }
  /** Submit for Finance approval. Lines outside tolerance (or any variance on serialised items) need a note. */
  submitCount(actorId: string, countId: string): Approval {
    this.require(actorId, "stockcount.create");
    const sc = this.stockCounts.find((c) => c.id === countId); if (!sc) throw new ApiError("Count not found", "not_found");
    if (sc.status !== "open") throw new ApiError("Count is not open", "conflict");
    const missing = sc.lines.filter((l) => l.countedQty === null); if (missing.length) throw new ApiError(`${missing.length} line${missing.length > 1 ? "s" : ""} not counted yet`, "invalid");
    const tol = this.thresholdNum("stockcount.tolerance_pct", 2) / 100; let value = 0;
    for (const l of sc.lines) { if (!l.variance) continue; const it = this.item(l.itemId); value += Math.abs(l.variance) * this.wacOf(l.itemId);
      const over = it.isSerialised ? true : Math.abs(l.variance) > Math.max(1, l.expectedQty * tol);
      if (over && !l.note?.trim()) throw new ApiError(`${it.name}: variance ${l.variance > 0 ? "+" : ""}${l.variance} is outside tolerance — a note is required`, "invalid"); }
    sc.varianceValue = round(value); const at = this.now();
    const ap: Approval = { id: this.id("ap"), kind: "stock_count", title: `Stock count ${sc.countDate} · ${this.locationName(sc.locationId)}`, description: `${sc.lines.filter((l) => l.variance).length} variance line${sc.lines.filter((l) => l.variance).length === 1 ? "" : "s"}, ${this.fmt(sc.varianceValue)} absolute value at WAC. Approval posts adjustments to the ledger.`,
      requestedBy: actorId, requestedAt: at, requiredRoles: ["finance"], decisions: [], status: "pending", amount: sc.varianceValue };
    this.approvals.push(ap); sc.approvalId = ap.id; sc.status = "submitted"; sc.updatedAt = at; sc.updatedBy = actorId; this.emit(); return ap;
  }

  // ======================================================================
  // Phase 3 — visits, issues, commissioning, HSE, warranty
  // ======================================================================
  listVisits(projectId?: string) { return this.visits.filter((v) => !projectId || v.projectId === projectId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)); }
  logVisit(actorId: string, projectId: string, input: { visitType: VisitType; startedAt: string; endedAt: string; technicianIds?: string[]; findings: string; actionsTaken: string; costTravel: number; costLabour: number;
      parts?: { itemId: string; qty: number; serials?: string[] }[]; locationId?: string; attachmentIds: string[]; issueIds?: string[]; clientSignoff?: SiteVisit["clientSignoff"]; gps?: SiteVisit["gps"]; offlineCapturedAt?: string }): SiteVisit {
    this.require(actorId, "visit.create", projectId);
    if (!input.findings.trim()) throw new ApiError("Findings are required", "invalid");
    if (!input.attachmentIds.length) throw new ApiError("At least one site photo is required", "invalid");
    if (new Date(input.endedAt).getTime() < new Date(input.startedAt).getTime()) throw new ApiError("Visit ends before it starts", "invalid");
    const loc = input.locationId ?? "loc_van1"; const at = this.now(); const visitId = this.id("vis");
    const parts: SiteVisit["parts"] = [];
    for (const p of input.parts ?? []) {
      if (!(p.qty > 0)) continue; const it = this.item(p.itemId);
      const avail = this.available(it.id, loc); if (p.qty > avail) throw new ApiError(`${it.name}: only ${avail} ${it.unit} at ${this.locationName(loc)}`, "invalid");
      const serials = this.validateSerials(it.id, p.qty, p.serials, loc); const wac = this.wacOf(it.id);
      const m: StockMovement = { id: this.id("mv"), itemId: it.id, movementType: "issue", qty: p.qty, locationFromId: loc, unitCost: wac, totalCost: round(p.qty * wac), projectId, serials,
        sourceRef: { model: "SiteVisit", id: visitId, label: "Parts used on visit" }, createdBy: actorId, createdAt: at, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
      this.movements.push(m); parts.push({ movementId: m.id, itemId: it.id, qty: p.qty, serials });
    }
    const costParts = parts.reduce((s, p) => s + (this.movements.find((m) => m.id === p.movementId)?.totalCost ?? 0), 0);
    const durationHrs = round((new Date(input.endedAt).getTime() - new Date(input.startedAt).getTime()) / 3600000);
    const v: SiteVisit = { id: visitId, projectId, visitType: input.visitType, startedAt: input.startedAt, endedAt: input.endedAt, technicianIds: input.technicianIds?.length ? input.technicianIds : [actorId], durationHrs,
      findings: input.findings.trim(), actionsTaken: input.actionsTaken.trim(), costTravel: input.costTravel || 0, costLabour: input.costLabour || 0, costParts, costTotal: (input.costTravel || 0) + (input.costLabour || 0) + costParts,
      parts, locationId: loc, attachmentIds: input.attachmentIds, issueIds: input.issueIds ?? [], clientSignoff: input.clientSignoff, gps: input.gps, offlineCapturedAt: input.offlineCapturedAt,
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.visits.push(v);
    this.log(projectId, actorId, "visit", `${VISIT_TYPE_LABEL[v.visitType]} visit logged — ${v.durationHrs} h, ${this.fmt(v.costTotal)} (pending check)`, v.findings, { model: "SiteVisit", id: v.id });
    this.emit(); return v;
  }

  /** Attach further photos to a visit. An edit to an already-checked record re-enters review (§4.13). */
  addVisitPhotos(actorId: string, visitId: string, input: { attachmentIds: string[] }): SiteVisit {
    const v = this.visits.find((x) => x.id === visitId); if (!v) throw new ApiError("Visit not found", "not_found");
    this.require(actorId, "visit.create", v.projectId);
    const ids = input.attachmentIds ?? [];
    if (!ids.length) throw new ApiError("Choose at least one photo", "invalid");
    if (ids.some((i) => !this.attachments.some((a) => a.id === i && a.projectId === v.projectId))) throw new ApiError("Photo is not on this project", "invalid");
    const fresh = ids.filter((i) => !v.attachmentIds.includes(i));
    if (!fresh.length) throw new ApiError("Those photos are already attached", "conflict");
    const at = this.now();
    v.attachmentIds = [...v.attachmentIds, ...fresh]; v.updatedAt = at; v.updatedBy = actorId;
    const reopened = v.reviewStatus === "checked";
    if (reopened) Object.assign(v, { reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: v.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(v.projectId, actorId, "visit", `${fresh.length} photo${fresh.length === 1 ? "" : "s"} added to the ${VISIT_TYPE_LABEL[v.visitType]} visit${reopened ? " — record re-entered review" : ""}`, undefined, { model: "SiteVisit", id: v.id });
    this.emit(); return v;
  }

  slaHours(sev: IssueSeverity) { const t = this.thresholds.find((x) => x.key === `sla.${sev}`); if (!t) return { critical: 24, high: 72, medium: 168, low: 720 }[sev]; return t.unit === "d" ? Number(t.value) * 24 : Number(t.value); }
  issueSla(i: Issue) { const due = new Date(i.slaDueAt).getTime(); const open = !["closed", "wont_fix"].includes(i.status); const left = (due - Date.now()) / 3600000; return { dueAt: i.slaDueAt, breached: open && left < 0, hoursLeft: Math.round(left), open }; }
  listIssues(f: { projectId?: string; status?: IssueStatus; openOnly?: boolean } = {}) {
    return this.issues.filter((i) => (!f.projectId || i.projectId === f.projectId) && (!f.status || i.status === f.status) && (!f.openOnly || (!i.voidedAt && !["closed", "wont_fix"].includes(i.status))))
      .sort((a, b) => b.raisedAt.localeCompare(a.raisedAt));
  }
  raiseIssue(actorId: string, projectId: string, input: { category: IssueCategory; severity: IssueSeverity; title: string; description: string; assetId?: string; beforeAttachmentIds: string[]; isSnag?: boolean; source?: Issue["source"]; linkedVisitId?: string }): Issue {
    this.require(actorId, "issue.create", projectId);
    if (!input.title.trim()) throw new ApiError("Title is required", "invalid");
    if (input.source !== "telemetry_alert" && !input.beforeAttachmentIds.length) throw new ApiError("A 'before' photo is required to raise an issue", "invalid");
    if (input.assetId && !this.assets.some((a) => a.id === input.assetId && a.projectId === projectId)) throw new ApiError("Asset is not on this project", "invalid");
    const at = this.now();
    const i: Issue = { id: this.id("iss"), projectId, assetId: input.assetId, category: input.category, severity: input.severity, title: input.title.trim(), description: input.description.trim(), raisedBy: actorId, raisedAt: at,
      source: input.source ?? "manual", status: "open", costToResolve: 0, linkedVisitId: input.linkedVisitId, attachmentIds: [], beforeAttachmentIds: input.beforeAttachmentIds, afterAttachmentIds: [], isSnag: !!input.isSnag,
      slaDueAt: new Date(new Date(at).getTime() + this.slaHours(input.severity) * 3600000).toISOString(), createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.issues.push(i);
    this.log(projectId, actorId, "issue", `Issue raised — ${i.severity.toUpperCase()} · ${i.title} (SLA ${this.slaHours(i.severity)} h)`, i.description, { model: "Issue", id: i.id });
    this.emit(); return i;
  }
  setIssueStatus(actorId: string, issueId: string, status: "in_progress" | "awaiting_parts", assigneeId?: string) {
    const i = this.issues.find((x) => x.id === issueId); if (!i) throw new ApiError("Issue not found", "not_found");
    this.require(actorId, "issue.update", i.projectId);
    if (["closed", "wont_fix", "resolved"].includes(i.status)) throw new ApiError(`Issue is ${i.status.replace("_", " ")}`, "conflict");
    i.status = status; if (assigneeId) i.assigneeId = assigneeId; i.updatedAt = this.now(); i.updatedBy = actorId;
    this.log(i.projectId, actorId, "issue", `${i.title} → ${status.replace("_", " ")}${assigneeId ? ` (assigned ${this.userName(assigneeId)})` : ""}`, undefined, { model: "Issue", id: i.id });
    this.emit();
  }
  /** Files at any point in an issue's life — before/after stay the state at raise and at resolve; this is everything
   *  between. Per §4.13 an already-checked issue re-enters review, so late evidence cannot slip in behind a check. */
  addIssuePhotos(actorId: string, issueId: string, input: { attachmentIds: string[] }): Issue {
    const i = this.issues.find((x) => x.id === issueId); if (!i) throw new ApiError("Issue not found", "not_found");
    this.require(actorId, "issue.update", i.projectId);
    const ids = input.attachmentIds ?? [];
    if (!ids.length) throw new ApiError("Choose at least one file", "invalid");
    if (ids.some((id) => !this.attachments.some((a) => a.id === id && a.projectId === i.projectId))) throw new ApiError("File is not on this project", "invalid");
    const already = new Set([...i.attachmentIds, ...i.beforeAttachmentIds, ...i.afterAttachmentIds]);
    const fresh = ids.filter((id) => !already.has(id));
    if (!fresh.length) throw new ApiError("Those files are already attached", "conflict");
    const at = this.now();
    i.attachmentIds = [...i.attachmentIds, ...fresh]; i.updatedAt = at; i.updatedBy = actorId;
    const reopened = i.reviewStatus === "checked";
    if (reopened) Object.assign(i, { reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: i.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(i.projectId, actorId, "issue", `${fresh.length} file${fresh.length === 1 ? "" : "s"} added to ${i.title}${reopened ? " — record re-entered review" : ""}`, undefined, { model: "Issue", id: i.id });
    this.emit(); return i;
  }
  /** Resolution re-enters review: an 'after' photo is mandatory; the checker closes it. */
  resolveIssue(actorId: string, issueId: string, input: { rootCause: string; resolution: string; afterAttachmentIds: string[]; costToResolve?: number; visitId?: string }) {
    const i = this.issues.find((x) => x.id === issueId); if (!i) throw new ApiError("Issue not found", "not_found");
    this.require(actorId, "issue.update", i.projectId);
    if (["closed", "wont_fix", "resolved"].includes(i.status)) throw new ApiError(`Issue is already ${i.status.replace("_", " ")}`, "conflict");
    if (!input.resolution.trim()) throw new ApiError("Resolution is required", "invalid");
    if (!input.afterAttachmentIds.length) throw new ApiError("An 'after' photo is required to resolve an issue", "invalid");
    const at = this.now();
    Object.assign(i, { status: "resolved", rootCause: input.rootCause.trim(), resolution: input.resolution.trim(), afterAttachmentIds: input.afterAttachmentIds, costToResolve: input.costToResolve || 0, linkedVisitId: input.visitId ?? i.linkedVisitId,
      resolvedBy: actorId, resolvedAt: at, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: i.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(i.projectId, actorId, "issue", `Resolved (pending check) — ${i.title}`, `${input.rootCause.trim()} → ${input.resolution.trim()}`, { model: "Issue", id: i.id });
    this.emit();
  }

  listCommissioning(projectId: string) { return this.commissionings.filter((c) => c.projectId === projectId).sort((a, b) => b.date.localeCompare(a.date)); }
  createCommissioning(actorId: string, projectId: string, input: { date: string; result: CommissioningRecord["result"]; notes: string; items: { key: string; measuredValue?: string; pass: boolean; comment?: string; attachmentId?: string }[]; meter: MeterIntegrity; clientWitness?: CommissioningRecord["clientWitness"]; attachmentIds: string[]; stationId?: string }): CommissioningRecord {
    this.require(actorId, "commissioning.create", projectId);
    const missing = COMMISSIONING_TEMPLATE.filter((t) => !input.items.some((i) => i.key === t.key)); if (missing.length) throw new ApiError(`Checklist incomplete: ${missing.map((m) => m.label).join(", ")}`, "invalid");
    const fails = input.items.filter((i) => !i.pass); if (input.result === "pass" && fails.length) throw new ApiError(`Result cannot be "pass" with ${fails.length} failed item${fails.length > 1 ? "s" : ""}`, "invalid");
    if (!input.attachmentIds.length) throw new ApiError("Commissioning photos are required", "invalid");
    const at = this.now();
    const c: CommissioningRecord = { id: this.id("com"), projectId, stationId: input.stationId, date: input.date, engineerId: actorId, result: input.result, notes: input.notes.trim(),
      items: COMMISSIONING_TEMPLATE.map((t) => { const i = input.items.find((x) => x.key === t.key)!; return { key: t.key, label: t.label, unit: t.unit, measuredValue: i.measuredValue, pass: i.pass, comment: i.comment, attachmentId: i.attachmentId }; }),
      meter: input.meter, clientWitness: input.clientWitness, attachmentIds: input.attachmentIds, createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.commissionings.push(c);
    this.log(projectId, actorId, "commissioning", `Commissioning record submitted — ${c.result} (${c.items.filter((i) => i.pass).length}/${c.items.length} pass) · pending check`, c.notes, { model: "CommissioningRecord", id: c.id });
    this.emit(); return c;
  }
  /** A checked commissioning record IS the gate-5 evidence: it emits the matching checked documents. */
  private emitCommissioningEvidence(c: CommissioningRecord, checkerId: string) {
    const at = this.now(); const meterOk = Object.values(c.meter).every(Boolean);
    const mk = (docType: DocType, title: string) => {
      if (this.documents.some((d) => d.projectId === c.projectId && d.docType === docType && d.reviewStatus === "checked" && !d.voidedAt)) return;
      const prior = this.documents.filter((d) => d.projectId === c.projectId && d.docType === docType).length;
      this.documents.push({ id: this.id("doc"), projectId: c.projectId, docType, title, status: "approved", issuedAt: c.date, issuer: this.userName(c.engineerId), version: prior + 1, fileName: `${docType}-${c.date}.pdf`, sizeBytes: 240_000,
        createdAt: at, createdBy: c.engineerId, updatedAt: at, updatedBy: checkerId, reviewStatus: "checked", submittedBy: c.engineerId, submittedAt: c.submittedAt, checkedBy: checkerId, checkedAt: at, checkComment: "Generated from checked commissioning record", reviewVersion: 1 });
    };
    mk("commissioning_record", `Commissioning record ${c.date} — ${c.result}`);
    if (meterOk) mk("meter_integrity", `Meter data-integrity checks ${c.date} — all pass`);
    if (c.clientWitness?.signatureAttachmentId) mk("client_witness", `Client witness — ${c.clientWitness.name}`);
    if (c.attachmentIds.length) mk("commissioning_photos", `Commissioning photos (${c.attachmentIds.length})`);
    this.log(c.projectId, checkerId, "commissioning", `Commissioning checked — gate-5 evidence generated${meterOk ? "" : " (meter integrity NOT satisfied)"}`, undefined, { model: "CommissioningRecord", id: c.id });
  }

  listHse(projectId?: string) { return this.hseIncidents.filter((h) => !projectId || h.projectId === projectId).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)); }
  reportHse(actorId: string, projectId: string, input: { type: HseType; severity: IssueSeverity; description: string; actions: string; occurredAt: string; visitId?: string; attachmentIds?: string[] }): HseIncident {
    this.require(actorId, "hse.create", projectId);
    if (!input.description.trim()) throw new ApiError("Description is required", "invalid");
    const at = this.now();
    const h: HseIncident = { id: this.id("hse"), projectId, visitId: input.visitId, type: input.type, severity: input.severity, description: input.description.trim(), actions: input.actions.trim(), occurredAt: input.occurredAt, reportedBy: actorId,
      attachmentIds: input.attachmentIds ?? [], createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.hseIncidents.push(h);
    this.log(projectId, actorId, "hse", `HSE ${HSE_TYPE_LABEL[h.type]} reported — ${h.severity} (pending check)`, h.description, { model: "HseIncident", id: h.id });
    this.emit(); return h;
  }

  listWarranty(projectId?: string) { return this.warrantyClaims.filter((w) => !projectId || w.projectId === projectId).sort((a, b) => b.claimedAt.localeCompare(a.claimedAt)); }
  raiseWarrantyClaim(actorId: string, projectId: string, input: { assetId: string; issueId?: string; notes: string }): WarrantyClaim {
    this.require(actorId, "warranty.create", projectId);
    const a = this.assets.find((x) => x.id === input.assetId && x.projectId === projectId); if (!a) throw new ApiError("Asset is not on this project", "invalid");
    if (a.warrantyEnd && a.warrantyEnd < this.now().slice(0, 10)) throw new ApiError(`Warranty on ${a.serial} expired ${a.warrantyEnd}`, "invalid");
    const at = this.now();
    const w: WarrantyClaim = { id: this.id("war"), projectId, assetId: a.id, issueId: input.issueId, vendorId: a.vendorId, claimedAt: at, status: "raised", costRecovered: 0, notes: input.notes.trim(),
      createdAt: at, createdBy: actorId, updatedAt: at, updatedBy: actorId, reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: 1 };
    this.warrantyClaims.push(w); if (input.issueId) { const i = this.issues.find((x) => x.id === input.issueId); if (i) i.warrantyClaimId = w.id; }
    this.log(projectId, actorId, "warranty", `Warranty claim raised — ${a.make} ${a.model} ${a.serial} → ${this.vendorName(a.vendorId)}`, w.notes, { model: "WarrantyClaim", id: w.id });
    this.emit(); return w;
  }
  updateWarrantyClaim(actorId: string, claimId: string, input: { status: WarrantyStatus; outcome?: string; costRecovered?: number }) {
    const w = this.warrantyClaims.find((x) => x.id === claimId); if (!w) throw new ApiError("Claim not found", "not_found");
    this.require(actorId, "warranty.create", w.projectId);
    const at = this.now();
    Object.assign(w, { status: input.status, outcome: input.outcome?.trim() || w.outcome, costRecovered: input.costRecovered ?? w.costRecovered, updatedAt: at, updatedBy: actorId,
      reviewStatus: "pending", submittedBy: actorId, submittedAt: at, reviewVersion: w.reviewVersion + 1, checkedBy: undefined, checkedAt: undefined, checkComment: undefined });
    this.log(w.projectId, actorId, "warranty", `Warranty claim → ${input.status}${input.costRecovered ? ` · ${this.fmt(input.costRecovered)} recovered` : ""} (pending check)`, input.outcome, { model: "WarrantyClaim", id: w.id });
    this.emit();
  }
}

export const api = new MockApi();
