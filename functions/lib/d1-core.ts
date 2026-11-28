import crypto from "crypto";
import bcrypt from "bcryptjs";
import JSZip from "jszip";
import * as XLSX from "xlsx";

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta: Record<string, unknown> }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<Array<{ results: T[] }>>;
  exec(query: string): Promise<unknown>;
}

export interface CfEnv {
  DB: D1Database;
  APP_ENC_KEY?: string;
  SESSION_SECRET?: string;
  COMPANY_NAME?: string;
  COMPANY_KRA_PIN?: string;
  MPESA_PAYBILL?: string;
  MPESA_ACCOUNT?: string;
}

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function uid(prefix = "cf"): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export function toMs(d: Date | string | number): number {
  if (typeof d === "number") return d;
  if (d instanceof Date) return d.getTime();
  return new Date(d).getTime();
}

export function toIso(val: unknown): string {
  if (val === null || val === undefined) return new Date().toISOString();
  if (typeof val === "number") return new Date(val).toISOString();
  if (typeof val === "string") {
    if (/^\d+$/.test(val)) return new Date(Number(val)).toISOString();
    return new Date(val).toISOString();
  }
  return new Date().toISOString();
}

export function toBool(val: unknown): boolean {
  return val === true || val === 1 || val === "1";
}

// ---------- Crypto & TOTP ----------
const DEFAULT_KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function getAesKey(env: CfEnv): Buffer {
  const hex = env.APP_ENC_KEY || DEFAULT_KEY_HEX;
  const buf = Buffer.from(hex, "hex");
  return buf.length === 32 ? buf : crypto.createHash("sha256").update(hex).digest();
}

export function encryptPii(plaintext: string, env: CfEnv): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getAesKey(env), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptPii(ciphertext: string, env: CfEnv): string {
  if (!ciphertext || !ciphertext.includes(":")) return ciphertext;
  const [ivHex, tagHex, encHex] = ciphertext.split(":");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getAesKey(env), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
}

export function maskPii(ciphertextOrPlain: string, env: CfEnv, visibleTail = 4): string {
  try {
    const plain = ciphertextOrPlain.includes(":") ? decryptPii(ciphertextOrPlain, env) : ciphertextOrPlain;
    if (plain.length <= visibleTail) return "*".repeat(plain.length);
    return `${"*".repeat(Math.max(4, plain.length - visibleTail))}${plain.slice(-visibleTail)}`;
  } catch {
    return "****";
  }
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32ToBuf(b32: string): Buffer {
  const clean = b32.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function verifyTotpToken(secretBase32: string, token: string): boolean {
  const clean = token.trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const now = Date.now();
  const key = base32ToBuf(secretBase32);
  for (let w = -1; w <= 1; w++) {
    const counter = Math.floor((now + w * 30_000) / 1000 / 30);
    const cBuf = Buffer.alloc(8);
    cBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    cBuf.writeUInt32BE(counter >>> 0, 4);
    const hmac = crypto.createHmac("sha1", key).update(cBuf).digest();
    const off = hmac[hmac.length - 1] & 0x0f;
    const code =
      (((hmac[off] & 0x7f) << 24) |
        ((hmac[off + 1] & 0xff) << 16) |
        ((hmac[off + 2] & 0xff) << 8) |
        (hmac[off + 3] & 0xff)) %
      1_000_000;
    if (code.toString().padStart(6, "0") === clean) return true;
  }
  return false;
}

// ---------- Auth & Audit ----------
export const SESSION_COOKIE_NAME = "ke_erp_session";

function signToken(sessionId: string, userId: string, env: CfEnv): string {
  const secret = env.SESSION_SECRET || "savannah-millers-erp-session-signing-secret-2026-ke";
  const payload = `${sessionId}.${userId}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

function verifyToken(token: string, env: CfEnv): { sessionId: string; userId: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [sessionId, userId, sig] = parts;
  const secret = env.SESSION_SECRET || "savannah-millers-erp-session-signing-secret-2026-ke";
  const expected = crypto.createHmac("sha256", secret).update(`${sessionId}.${userId}`).digest("hex");
  return sig === expected ? { sessionId, userId } : null;
}

export async function authenticateD1(
  env: CfEnv,
  params: { email: string; password: string; totpCode?: string; ipAddress?: string; userAgent?: string }
) {
  const user = await env.DB.prepare("SELECT * FROM User WHERE email = ?")
    .bind(params.email.toLowerCase().trim())
    .first<Record<string, unknown>>();
  if (!user || !toBool(user.isActive)) {
    return { ok: false as const, error: "Invalid credentials or inactive account." };
  }
  const passOk = await bcrypt.compare(params.password, String(user.passwordHash));
  if (!passOk) {
    return { ok: false as const, error: "Invalid email or password." };
  }
  if (toBool(user.mfaEnabled) && user.totpSecretEnc) {
    if (!params.totpCode) {
      return { ok: false as const, requiresMfa: true, error: "2FA authenticator code required." };
    }
    const sec = decryptPii(String(user.totpSecretEnc), env);
    if (!verifyTotpToken(sec, params.totpCode)) {
      return { ok: false as const, requiresMfa: true, error: "Invalid 2FA authenticator code." };
    }
  }
  const sid = uid("sess");
  await env.DB.prepare(
    "INSERT INTO UserSession (id, userId, ipAddress, userAgent, loginAt) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(sid, user.id, params.ipAddress || "127.0.0.1", params.userAgent || "Web", Date.now())
    .run();

  return {
    ok: true as const,
    token: signToken(sid, String(user.id), env),
    user: {
      id: String(user.id),
      fullName: String(user.fullName),
      email: String(user.email),
      role: String(user.role),
      defaultLocId: user.defaultLocId ? String(user.defaultLocId) : null,
      mfaEnabled: toBool(user.mfaEnabled),
      sessionId: sid,
    },
  };
}

export async function getSessionUserD1(req: Request, env: CfEnv) {
  const cookie = req.headers.get("cookie") || "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]+)`));
  if (!match) return null;
  const parsed = verifyToken(decodeURIComponent(match[1]), env);
  if (!parsed) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.fullName, u.email, u.role, u.defaultLocId, u.mfaEnabled, u.isActive, s.id as sessionId, s.logoutAt, s.revokedReason
     FROM UserSession s JOIN User u ON u.id = s.userId WHERE s.id = ?`
  )
    .bind(parsed.sessionId)
    .first<Record<string, unknown>>();
  if (!row || row.logoutAt || row.revokedReason || !toBool(row.isActive)) return null;
  return {
    id: String(row.id),
    fullName: String(row.fullName),
    email: String(row.email),
    role: String(row.role),
    defaultLocId: row.defaultLocId ? String(row.defaultLocId) : null,
    mfaEnabled: toBool(row.mfaEnabled),
    sessionId: String(row.sessionId),
  };
}

export async function getActorD1(req: Request, env: CfEnv) {
  const sessionUser = await getSessionUserD1(req, env);
  if (sessionUser) return sessionUser;
  const admin = await env.DB.prepare("SELECT * FROM User WHERE role = 'ADMIN' AND isActive = 1 LIMIT 1").first<
    Record<string, unknown>
  >();
  if (!admin) throw new Error("No active Admin user found.");
  return {
    id: String(admin.id),
    fullName: String(admin.fullName),
    email: String(admin.email),
    role: String(admin.role),
    defaultLocId: admin.defaultLocId ? String(admin.defaultLocId) : null,
    mfaEnabled: toBool(admin.mfaEnabled),
    sessionId: null as string | null,
  };
}

export async function writeAuditD1(
  env: CfEnv,
  p: {
    actorUserId?: string | null;
    sessionId?: string | null;
    tableName: string;
    recordId: string;
    action: string;
    oldValue?: unknown;
    newValue?: unknown;
    reason?: string | null;
  }
) {
  await env.DB.prepare(
    `INSERT INTO AuditLog (occurredAt, actorUserId, sessionId, tableName, recordId, action, oldValue, newValue, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      Date.now(),
      p.actorUserId ?? null,
      p.sessionId ?? null,
      p.tableName,
      p.recordId,
      p.action,
      p.oldValue !== undefined ? JSON.stringify(p.oldValue) : null,
      p.newValue !== undefined ? JSON.stringify(p.newValue) : null,
      p.reason ?? null
    )
    .run();
}

// ---------- Archive & Retention ----------
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function buildVirtualPath(domain: string, txDate: Date, subFolder: string | undefined, filename: string) {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const yr = txDate.getUTCFullYear();
  const mon = MONTHS[txDate.getUTCMonth()];
  if (domain === "INCOME") return `Business Records/Income/${yr}/${mon}/${safeName}`;
  if (domain === "EXPENSE") return `Business Records/Expenses/${subFolder || "Other"}/${safeName}`;
  if (domain === "ASSET") return `Business Records/Assets/${safeName}`;
  if (domain === "TAX") return `Business Records/Taxes/${subFolder || "VAT Returns"}/${safeName}`;
  return `Business Records/Employees/${safeName}`;
}

export function computeRetentionMs(retentionClass: string, clockStartMs: number | null): number | null {
  if (retentionClass === "PERMANENT_CONSTITUTIONAL" || clockStartMs === null) return null;
  const d = new Date(clockStartMs);
  if (retentionClass === "TAX_5Y") return Date.UTC(d.getUTCFullYear() + 5, 11, 31);
  if (retentionClass === "ACCOUNTING_7Y" || retentionClass === "DIRECTORS_MINUTES_7Y" || retentionClass === "ASSET_LIFETIME") {
    d.setUTCFullYear(d.getUTCFullYear() + 7);
    return d.getTime();
  }
  d.setUTCFullYear(d.getUTCFullYear() + 5);
  return d.getTime();
}

export async function archiveDocumentD1(
  env: CfEnv,
  p: {
    domain: string;
    subFolder?: string;
    filename: string;
    mimeType: string;
    contentText: string;
    docType: string;
    txDate: Date;
    counterpartyName?: string | null;
    refNumber?: string | null;
    amountKes?: number | null;
    categoryId?: string | null;
    locationId?: string | null;
    linkedTable?: string | null;
    linkedRecordId?: string | null;
    retentionClass: string;
    ocrRawJson?: string | null;
    ocrMinConfidence?: number | null;
    ocrReviewStatus?: string;
    uploadedBy: string;
    sessionId?: string | null;
  }
) {
  const rawBuf = Buffer.from(p.contentText, "utf8");
  const contentBase64 = rawBuf.toString("base64");
  const hash = sha256Hex(rawBuf);
  const virtualPath = buildVirtualPath(p.domain, p.txDate, p.subFolder, p.filename);
  const clockStart =
    p.retentionClass === "EMPLOYMENT_POST_EXIT_5Y" || p.retentionClass === "ASSET_LIFETIME"
      ? null
      : p.txDate.getTime();
  const retainUntil = computeRetentionMs(p.retentionClass, clockStart);
  const id = uid("doc");

  await env.DB.prepare(
    `INSERT INTO Document (id, virtualPath, storageKey, sha256Hash, mimeType, fileSizeBytes, contentBase64, docType, txDate, counterpartyName, refNumber, amountKes, categoryId, locationId, linkedTable, linkedRecordId, retentionClass, retentionClockStart, retainUntilDate, legalHold, archiveStatus, ocrRawJson, ocrMinConfidence, ocrReviewStatus, uploadedBy, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      virtualPath,
      `vault/${hash.slice(0, 8)}-${p.filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
      hash,
      p.mimeType,
      rawBuf.byteLength,
      contentBase64,
      p.docType,
      p.txDate.getTime(),
      p.counterpartyName ?? null,
      p.refNumber ?? null,
      p.amountKes ?? null,
      p.categoryId ?? null,
      p.locationId ?? null,
      p.linkedTable ?? null,
      p.linkedRecordId ?? null,
      p.retentionClass,
      clockStart,
      retainUntil,
      p.ocrRawJson ?? null,
      p.ocrMinConfidence ?? null,
      p.ocrReviewStatus ?? "NOT_NEEDED",
      p.uploadedBy,
      Date.now()
    )
    .run();

  await writeAuditD1(env, {
    actorUserId: p.uploadedBy,
    sessionId: p.sessionId,
    tableName: "Document",
    recordId: id,
    action: "INSERT",
    newValue: { virtualPath, sha256Hash: hash, retentionClass: p.retentionClass },
  });

  return { id, virtualPath, sha256Hash: hash };
}

// ---------- Accounting & GL Posting ----------
export async function postJournalEntryD1(
  env: CfEnv,
  p: {
    txDate: Date;
    locationId: string;
    departmentId?: string | null;
    categoryCode: string;
    sourceModule: string;
    sourceDocId: string;
    description: string;
    createdBy: string;
    sessionId?: string | null;
    lines: Array<{ glCode: string; debitKes?: number; creditKes?: number; locationId?: string; departmentId?: string | null; taxCode?: string | null }>;
  }
) {
  const yearNum = p.txDate.getUTCFullYear();
  const monthNum = p.txDate.getUTCMonth() + 1;
  const quarterNum = Math.floor((monthNum - 1) / 3) + 1;
  const ms = p.txDate.getTime();

  const fy = await env.DB.prepare("SELECT * FROM FinancialYear WHERE startDate <= ? AND endDate >= ? LIMIT 1")
    .bind(ms, ms)
    .first<Record<string, unknown>>();
  if (!fy) throw new Error(`No Financial Year configured covering ${p.txDate.toISOString().slice(0, 10)}.`);

  let period = await env.DB.prepare("SELECT * FROM FiscalPeriod WHERE fyId = ? AND yearNum = ? AND monthNum = ?")
    .bind(fy.id, yearNum, monthNum)
    .first<Record<string, unknown>>();
  if (!period) {
    const pid = uid("fp");
    await env.DB.prepare(
      "INSERT INTO FiscalPeriod (id, fyId, yearNum, monthNum, quarterNum, status) VALUES (?, ?, ?, ?, ?, 'OPEN')"
    )
      .bind(pid, fy.id, yearNum, monthNum, quarterNum)
      .run();
    period = { id: pid, status: "OPEN" };
  }
  if (period.status !== "OPEN") {
    throw new Error(`Fiscal period ${yearNum}-${String(monthNum).padStart(2, "0")} is ${period.status}. Backdated posting is blocked.`);
  }

  const cat = await env.DB.prepare("SELECT * FROM TransactionCategory WHERE code = ?")
    .bind(p.categoryCode)
    .first<Record<string, unknown>>();
  if (!cat) throw new Error(`Unknown category ${p.categoryCode}`);

  const nonZero = p.lines.filter((l) => round2(l.debitKes ?? 0) > 0 || round2(l.creditKes ?? 0) > 0);
  let dr = 0;
  let cr = 0;
  for (const l of nonZero) {
    dr = round2(dr + round2(l.debitKes ?? 0));
    cr = round2(cr + round2(l.creditKes ?? 0));
  }
  if (Math.abs(dr - cr) > 0.01) throw new Error(`Unbalanced journal entry: ${dr} != ${cr}`);

  const { results: accts } = await env.DB.prepare("SELECT id, code FROM GlAccount").all<{ id: string; code: string }>();
  const acctMap = new Map(accts.map((a) => [a.code, a.id]));

  const jeId = uid("je");
  const entryNo = `JE-${yearNum}${String(monthNum).padStart(2, "0")}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

  await env.DB.prepare(
    `INSERT INTO JournalEntry (id, entryNo, txDate, fiscalPeriodId, locationId, departmentId, categoryId, sourceModule, sourceDocId, description, status, createdBy, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?)`
  )
    .bind(
      jeId,
      entryNo,
      ms,
      period.id,
      p.locationId,
      p.departmentId ?? null,
      cat.id,
      p.sourceModule,
      p.sourceDocId,
      p.description,
      p.createdBy,
      Date.now()
    )
    .run();

  for (const l of nonZero) {
    const glId = acctMap.get(l.glCode);
    if (!glId) throw new Error(`Unknown GL account ${l.glCode}`);
    await env.DB.prepare(
      `INSERT INTO JournalLine (id, journalId, glAccountId, locationId, departmentId, debitKes, creditKes, taxCode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        uid("jl"),
        jeId,
        glId,
        l.locationId ?? p.locationId,
        l.departmentId ?? p.departmentId ?? null,
        round2(l.debitKes ?? 0),
        round2(l.creditKes ?? 0),
        l.taxCode ?? null
      )
      .run();
  }

  await writeAuditD1(env, {
    actorUserId: p.createdBy,
    sessionId: p.sessionId,
    tableName: "JournalEntry",
    recordId: jeId,
    action: "INSERT",
    newValue: { entryNo, dr, cr, sourceModule: p.sourceModule },
  });

  return { id: jeId, entryNo };
}

export async function getTrialBalanceD1(
  env: CfEnv,
  filters?: { fromMs?: number; toMs?: number; locationId?: string }
) {
  const { results: accounts } = await env.DB.prepare("SELECT * FROM GlAccount ORDER BY code ASC").all<{
    id: string;
    code: string;
    name: string;
    accountType: string;
    subType: string | null;
  }>();

  let sql = `SELECT jl.glAccountId, jl.debitKes, jl.creditKes FROM JournalLine jl JOIN JournalEntry je ON je.id = jl.journalId WHERE 1=1`;
  const binds: unknown[] = [];
  if (filters?.locationId) {
    sql += ` AND jl.locationId = ?`;
    binds.push(filters.locationId);
  }
  if (filters?.fromMs !== undefined) {
    sql += ` AND je.txDate >= ?`;
    binds.push(filters.fromMs);
  }
  if (filters?.toMs !== undefined) {
    sql += ` AND je.txDate <= ?`;
    binds.push(filters.toMs);
  }

  const { results: lines } = await env.DB.prepare(sql).bind(...binds).all<{
    glAccountId: string;
    debitKes: number;
    creditKes: number;
  }>();

  const agg = new Map<string, { debit: number; credit: number }>();
  for (const l of lines) {
    const cur = agg.get(l.glAccountId) ?? { debit: 0, credit: 0 };
    cur.debit = round2(cur.debit + Number(l.debitKes));
    cur.credit = round2(cur.credit + Number(l.creditKes));
    agg.set(l.glAccountId, cur);
  }

  const rows: Array<{
    accountId: string;
    code: string;
    name: string;
    accountType: string;
    subType: string | null;
    debitTotal: number;
    creditTotal: number;
    netDebit: number;
    netCredit: number;
  }> = [];
  let sumNetDebit = 0;
  let sumNetCredit = 0;
  let sumGrossDebit = 0;
  let sumGrossCredit = 0;

  for (const a of accounts) {
    const s = agg.get(a.id) ?? { debit: 0, credit: 0 };
    if (s.debit === 0 && s.credit === 0) continue;
    const net = round2(s.debit - s.credit);
    const netDebit = net > 0 ? net : 0;
    const netCredit = net < 0 ? Math.abs(net) : 0;
    sumGrossDebit = round2(sumGrossDebit + s.debit);
    sumGrossCredit = round2(sumGrossCredit + s.credit);
    sumNetDebit = round2(sumNetDebit + netDebit);
    sumNetCredit = round2(sumNetCredit + netCredit);
    rows.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      accountType: a.accountType,
      subType: a.subType,
      debitTotal: s.debit,
      creditTotal: s.credit,
      netDebit,
      netCredit,
    });
  }

  return {
    rows,
    totals: {
      grossDebit: sumGrossDebit,
      grossCredit: sumGrossCredit,
      netDebit: sumNetDebit,
      netCredit: sumNetCredit,
      isBalanced: Math.abs(sumNetDebit - sumNetCredit) < 0.02,
    },
  };
}

export async function getProfitAndLossD1(
  env: CfEnv,
  filters?: { fromMs?: number; toMs?: number; locationId?: string }
) {
  const tb = await getTrialBalanceD1(env, filters);
  const incomeRows = tb.rows
    .filter((r) => r.accountType === "INCOME")
    .map((r) => ({ ...r, amount: round2(r.creditTotal - r.debitTotal) }));
  const expenseRows = tb.rows
    .filter((r) => r.accountType === "EXPENSE")
    .map((r) => ({ ...r, amount: round2(r.debitTotal - r.creditTotal) }));
  const cogsRows = expenseRows.filter((r) => r.subType === "COGS");
  const opexRows = expenseRows.filter((r) => r.subType !== "COGS");

  const totalRevenue = round2(incomeRows.reduce((s, r) => s + r.amount, 0));
  const totalCogs = round2(cogsRows.reduce((s, r) => s + r.amount, 0));
  const grossProfit = round2(totalRevenue - totalCogs);
  const totalOpex = round2(opexRows.reduce((s, r) => s + r.amount, 0));
  const netProfit = round2(grossProfit - totalOpex);

  let ndSql = `SELECT COALESCE(SUM(netAmountKes), 0) as total FROM PurchaseExpense WHERE isTaxDeductible = 0 AND paymentStatus != 'REVERSED'`;
  const binds: unknown[] = [];
  if (filters?.locationId) {
    ndSql += ` AND locationId = ?`;
    binds.push(filters.locationId);
  }
  if (filters?.fromMs !== undefined) {
    ndSql += ` AND txDate >= ?`;
    binds.push(filters.fromMs);
  }
  if (filters?.toMs !== undefined) {
    ndSql += ` AND txDate <= ?`;
    binds.push(filters.toMs);
  }
  const ndRow = await env.DB.prepare(ndSql).bind(...binds).first<{ total: number }>();
  const nonDeductibleAddBack = round2(Number(ndRow?.total ?? 0));

  return {
    incomeRows,
    cogsRows,
    opexRows,
    totalRevenue,
    totalCogs,
    grossProfit,
    totalOpex,
    netProfit,
    nonDeductibleAddBack,
    adjustedTaxableProfit: round2(netProfit + nonDeductibleAddBack),
  };
}

export async function getBalanceSheetD1(env: CfEnv, toMs?: number) {
  const tb = await getTrialBalanceD1(env, toMs ? { toMs } : undefined);
  const pnl = await getProfitAndLossD1(env, toMs ? { toMs } : undefined);
  const assets = tb.rows.filter((r) => r.accountType === "ASSET").map((r) => ({ ...r, balance: round2(r.debitTotal - r.creditTotal) }));
  const liabilities = tb.rows.filter((r) => r.accountType === "LIABILITY").map((r) => ({ ...r, balance: round2(r.creditTotal - r.debitTotal) }));
  const equity = tb.rows.filter((r) => r.accountType === "EQUITY").map((r) => ({ ...r, balance: round2(r.creditTotal - r.debitTotal) }));
  const totalAssets = round2(assets.reduce((s, r) => s + r.balance, 0));
  const totalLiabilities = round2(liabilities.reduce((s, r) => s + r.balance, 0));
  const baseEquity = round2(equity.reduce((s, r) => s + r.balance, 0));
  const totalEquity = round2(baseEquity + pnl.netProfit);
  return {
    assets,
    liabilities,
    equity,
    currentPeriodEarnings: pnl.netProfit,
    totalAssets,
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity: round2(totalLiabilities + totalEquity),
    isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.05,
  };
}

export async function getVatSummaryD1(env: CfEnv, fromMs?: number, toMs?: number) {
  let sSql = `SELECT invoiceType, netAmountKes, vatAmountKes FROM SalesInvoice WHERE 1=1`;
  let pSql = `SELECT vatAmountKes, isTaxDeductible FROM PurchaseExpense WHERE paymentStatus != 'REVERSED'`;
  const binds: unknown[] = [];
  if (fromMs !== undefined) {
    sSql += ` AND txDate >= ?`;
    pSql += ` AND txDate >= ?`;
    binds.push(fromMs);
  }
  if (toMs !== undefined) {
    sSql += ` AND txDate <= ?`;
    pSql += ` AND txDate <= ?`;
    binds.push(toMs);
  }
  const { results: sales } = await env.DB.prepare(sSql).bind(...binds).all<{ invoiceType: string; netAmountKes: number; vatAmountKes: number }>();
  const { results: purchases } = await env.DB.prepare(pSql).bind(...binds).all<{ vatAmountKes: number; isTaxDeductible: number }>();

  let outputVat = 0;
  let taxableSales = 0;
  let zeroOrExemptSales = 0;
  for (const s of sales) {
    const sign = s.invoiceType === "CREDIT_NOTE" ? -1 : 1;
    outputVat = round2(outputVat + sign * Number(s.vatAmountKes));
    if (Number(s.vatAmountKes) > 0) taxableSales = round2(taxableSales + sign * Number(s.netAmountKes));
    else zeroOrExemptSales = round2(zeroOrExemptSales + sign * Number(s.netAmountKes));
  }
  let claimableInputVat = 0;
  let blockedInputVatNonEtims = 0;
  for (const p of purchases) {
    if (toBool(p.isTaxDeductible)) claimableInputVat = round2(claimableInputVat + Number(p.vatAmountKes));
    else blockedInputVatNonEtims = round2(blockedInputVatNonEtims + Number(p.vatAmountKes));
  }
  return {
    taxableSales,
    zeroOrExemptSales,
    outputVat,
    claimableInputVat,
    blockedInputVatNonEtims,
    netVatPayable: round2(outputVat - claimableInputVat),
  };
}

// ---------- eTIMS & 1 Jan 2024 Rule ----------
export const EXEMPTION_CODES = [
  "NONE",
  "EMOLUMENTS",
  "IMPORTS",
  "INVESTMENT_ALLOWANCES",
  "INTEREST",
  "AIRLINE_TICKETING",
  "BANK_FEES",
  "FINAL_WHT",
  "NON_RESIDENT_SERVICES",
];

export function evaluateExpenseDeductibility(p: {
  supplierEtimsInvNo?: string | null;
  supplierEtimsCuNo?: string | null;
  supplierPin?: string | null;
  exemptionCode: string;
  isPersonalFlagged?: boolean;
}) {
  if (p.isPersonalFlagged) {
    return { isTaxDeductible: false, flagMessage: "PERSONAL EXPENSE — Excluded from business tax deductions" };
  }
  if (p.supplierEtimsInvNo?.trim() && p.supplierEtimsCuNo?.trim() && p.supplierPin?.trim()) {
    return { isTaxDeductible: true, flagMessage: null };
  }
  if (EXEMPTION_CODES.includes(p.exemptionCode) && p.exemptionCode !== "NONE") {
    return { isTaxDeductible: true, flagMessage: `EXEMPT (${p.exemptionCode})` };
  }
  return { isTaxDeductible: false, flagMessage: "NOT TAX-DEDUCTIBLE (since 1 Jan 2024)" };
}

export async function signWithEtimsDeviceD1(
  env: CfEnv,
  p: {
    deviceId: string;
    invoiceNo: string;
    invoiceType: string;
    origReceiptNo?: string | null;
    totalAmountKes: number;
    allowOfflineVscu?: boolean;
  }
) {
  const dev = await env.DB.prepare("SELECT * FROM EtimsDevice WHERE id = ?").bind(p.deviceId).first<Record<string, unknown>>();
  if (!dev) throw new Error("eTIMS device not found.");

  if (toBool(dev.simulateOutage)) {
    if (dev.mode === "VSCU" && p.allowOfflineVscu) {
      const hrs = dev.lastSyncAt ? (Date.now() - Number(dev.lastSyncAt)) / 3_600_000 : 0;
      if (hrs >= 24) {
        return { signed: false as const, status: "FAILED" as const, error: "VSCU_24H_LOCKOUT: Offline >24 hours." };
      }
      const rcptNo = `VSCU-${dev.kraBhfId}-${Date.now().toString().slice(-6)}`;
      const cuInvNo = `${dev.dvcSrlNo}/${rcptNo}`;
      const sig = sha256Hex(`${dev.kraTin}|${cuInvNo}|${p.totalAmountKes}`).slice(0, 24).toUpperCase();
      return {
        signed: true as const,
        status: "SIGNED_LOCAL" as const,
        rcptNo,
        cuInvNo,
        signature: sig,
        qrData: `https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=${dev.kraTin}${dev.kraBhfId}${sig}`,
        signedAt: Date.now(),
      };
    }
    return { signed: false as const, status: "FAILED" as const, error: `KRA ${dev.mode} endpoint unreachable (simulated outage).` };
  }

  const prefix = dev.mode === "OSCU" ? "OSCU" : "VSCU";
  const rcptNo = `${prefix}-${dev.kraBhfId}-${Math.floor(100000 + Math.random() * 899999)}`;
  const cuInvNo = `${dev.dvcSrlNo}/${rcptNo}`;
  const sig = sha256Hex(`${dev.kraTin}|${cuInvNo}|${p.invoiceType}|${p.origReceiptNo ?? ""}|${p.totalAmountKes}`)
    .slice(0, 24)
    .toUpperCase();
  const now = Date.now();
  await env.DB.prepare("UPDATE EtimsDevice SET lastSyncAt = ? WHERE id = ?").bind(now, dev.id).run();
  return {
    signed: true as const,
    status: "SUBMITTED" as const,
    rcptNo,
    cuInvNo,
    signature: sig,
    qrData: `https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=${dev.kraTin}${dev.kraBhfId}${sig}`,
    signedAt: now,
  };
}

// ---------- Alerts, Ageing & Reorder ----------
export async function computeArAgeingD1(env: CfEnv, asOfMs = Date.now()) {
  const { results: invoices } = await env.DB.prepare(
    `SELECT si.*, c.name as customerName, c.kraPin, c.phoneE164, c.email, c.whatsappE164, c.remindersPaused, c.pauseReason
     FROM SalesInvoice si JOIN Customer c ON c.id = si.customerId
     WHERE si.invoiceType = 'INVOICE' AND si.saleChannel = 'SUPERMARKET_CREDIT'
     ORDER BY si.dueDate ASC`
  ).all<Record<string, unknown>>();

  const rows: Array<Record<string, unknown>> = [];
  const summary = { current: 0, days1to30: 0, days31to60: 0, days61to90: 0, days90Plus: 0, totalOutstanding: 0 };

  for (const inv of invoices) {
    const balance = round2(Number(inv.totalAmountKes) - Number(inv.amountPaidKes));
    if (balance <= 0.01) continue;
    const dueMs = Number(inv.dueDate);
    const daysOverdue = Math.floor((asOfMs - dueMs) / 86_400_000);
    let bucket = "CURRENT";
    if (daysOverdue <= 0) {
      summary.current = round2(summary.current + balance);
    } else if (daysOverdue <= 30) {
      bucket = "1_30";
      summary.days1to30 = round2(summary.days1to30 + balance);
    } else if (daysOverdue <= 60) {
      bucket = "31_60";
      summary.days31to60 = round2(summary.days31to60 + balance);
    } else if (daysOverdue <= 90) {
      bucket = "61_90";
      summary.days61to90 = round2(summary.days61to90 + balance);
    } else {
      bucket = "90_PLUS";
      summary.days90Plus = round2(summary.days90Plus + balance);
    }
    summary.totalOutstanding = round2(summary.totalOutstanding + balance);
    rows.push({
      invoiceId: inv.id,
      invoiceNo: inv.invoiceNo,
      customerId: inv.customerId,
      customerName: inv.customerName,
      kraPin: inv.kraPin,
      phone: inv.phoneE164,
      email: inv.email,
      whatsapp: inv.whatsappE164,
      remindersPaused: toBool(inv.remindersPaused),
      pauseReason: inv.pauseReason,
      txDate: toIso(inv.txDate).slice(0, 10),
      dueDate: toIso(inv.dueDate).slice(0, 10),
      totalAmountKes: Number(inv.totalAmountKes),
      amountPaidKes: Number(inv.amountPaidKes),
      balanceKes: balance,
      daysOverdue,
      bucket,
    });
  }
  return { rows, summary };
}

export async function computeReorderAlertsD1(env: CfEnv, asOfMs = Date.now()) {
  const { results: rawItems } = await env.DB.prepare(
    `SELECT i.*, s.name as prefSupplierName FROM Item i LEFT JOIN Supplier s ON s.id = i.prefSupplierId
     WHERE i.itemType IN ('RAW_MATERIAL', 'PACKAGING') AND i.isActive = 1`
  ).all<Record<string, unknown>>();

  const { results: stockSums } = await env.DB.prepare(
    `SELECT itemId, COALESCE(SUM(qtyDelta), 0) as qty FROM StockMovement GROUP BY itemId`
  ).all<{ itemId: string; qty: number }>();
  const stockMap = new Map(stockSums.map((s) => [s.itemId, round2(Number(s.qty))]));

  const thirtyAgo = asOfMs - 30 * 86_400_000;
  const { results: usageSums } = await env.DB.prepare(
    `SELECT itemId, COALESCE(SUM(ABS(qtyDelta)), 0) as used FROM StockMovement
     WHERE movementType IN ('PROD_CONSUME', 'PROD_WASTE') AND txDate >= ? AND txDate <= ? GROUP BY itemId`
  )
    .bind(thirtyAgo, asOfMs)
    .all<{ itemId: string; used: number }>();
  const usageMap = new Map(usageSums.map((u) => [u.itemId, Number(u.used)]));

  const { results: openLpos } = await env.DB.prepare(
    `SELECT ll.itemId, COALESCE(SUM(ll.qty), 0) as qty FROM LpoLine ll JOIN Lpo l ON l.id = ll.lpoId
     WHERE l.status IN ('DRAFT', 'APPROVED', 'PARTIAL_RECEIVED') GROUP BY ll.itemId`
  ).all<{ itemId: string; qty: number }>();
  const openMap = new Map(openLpos.map((o) => [o.itemId, Number(o.qty)]));

  const alerts: Array<Record<string, unknown>> = [];
  for (const item of rawItems) {
    const id = String(item.id);
    const currentStock = stockMap.get(id) ?? 0;
    const reorderLevel = Number(item.reorderLevel);
    const adu = round2((usageMap.get(id) ?? 0) / 30);
    const daysLeft = adu > 0 ? round2(currentStock / adu) : null;
    const leadTime = Number(item.leadTimeDays || 7);
    const isBelow = currentStock <= reorderLevel;
    const isNear = currentStock <= reorderLevel * 1.15 || (daysLeft !== null && daysLeft <= leadTime + 2);
    if (isBelow || isNear) {
      const target = Number(item.maxStockLevel) > 0 ? Number(item.maxStockLevel) : reorderLevel * 2.5;
      const openQty = openMap.get(id) ?? 0;
      const suggested = Math.max(0, round2(target - (currentStock + openQty) + adu * leadTime));
      alerts.push({
        itemId: id,
        sku: item.sku,
        name: item.name,
        uom: item.uom,
        currentStock,
        reorderLevel,
        safetyStock: Number(item.safetyStock),
        averageDailyUsage: adu,
        estimatedDaysLeft: daysLeft,
        suggestedOrderQty: suggested,
        severity: isBelow ? "CRITICAL" : "NEAR_REORDER",
        prefSupplierId: item.prefSupplierId,
        prefSupplierName: item.prefSupplierName,
        unitCostKes: Number(item.standardCost),
      });
    }
  }
  return alerts;
}

// ---------- Payroll Calculation ----------
export async function getEffectiveRatesD1(env: CfEnv, asOfMs: number) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM StatutoryRateTable WHERE effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo >= ?) ORDER BY effectiveFrom DESC`
  )
    .bind(asOfMs, asOfMs)
    .all<{ statutoryType: string; configJson: string }>();

  const latest = new Map<string, Record<string, unknown>>();
  for (const r of results) {
    if (!latest.has(r.statutoryType)) latest.set(r.statutoryType, JSON.parse(r.configJson));
  }
  const paye = latest.get("PAYE") as { bands?: Array<{ upTo: number | null; rate: number }>; personalRelief?: number } | undefined;
  const nssf = latest.get("NSSF") as { rate?: number; tier1Limit?: number; tier2Limit?: number } | undefined;
  const shif = latest.get("SHIF") as { rate?: number; minKes?: number } | undefined;
  const ahl = latest.get("AHL") as { empRate?: number; erRate?: number } | undefined;
  const nita = latest.get("NITA") as { perEmpKes?: number } | undefined;

  return {
    payeBands: paye?.bands ?? [
      { upTo: 24000, rate: 0.1 },
      { upTo: 32333, rate: 0.25 },
      { upTo: 500000, rate: 0.3 },
      { upTo: 800000, rate: 0.325 },
      { upTo: null, rate: 0.35 },
    ],
    personalReliefKes: paye?.personalRelief ?? 2400,
    nssfRate: nssf?.rate ?? 0.06,
    nssfTier1Limit: nssf?.tier1Limit ?? 9000,
    nssfTier2Limit: nssf?.tier2Limit ?? 108000,
    shifRate: shif?.rate ?? 0.0275,
    shifMinKes: shif?.minKes ?? 300,
    ahlEmpRate: ahl?.empRate ?? 0.015,
    ahlErRate: ahl?.erRate ?? 0.015,
    nitaPerEmpKes: nita?.perEmpKes ?? 50,
  };
}

export function calculateEmployeePayroll(
  basicPayKes: number,
  overtimePayKes: number,
  rates: Awaited<ReturnType<typeof getEffectiveRatesD1>>
) {
  const grossPayKes = round2(basicPayKes + overtimePayKes);
  const t1 = Math.min(grossPayKes, rates.nssfTier1Limit);
  const t2 = Math.max(0, Math.min(grossPayKes, rates.nssfTier2Limit) - rates.nssfTier1Limit);
  const nssfEmpKes = round2((t1 + t2) * rates.nssfRate);
  const shifKes = grossPayKes > 0 ? round2(Math.max(rates.shifMinKes, grossPayKes * rates.shifRate)) : 0;
  const ahlEmpKes = round2(grossPayKes * rates.ahlEmpRate);
  const ahlErKes = round2(grossPayKes * rates.ahlErRate);
  const taxablePayKes = round2(Math.max(0, grossPayKes - nssfEmpKes - shifKes - ahlEmpKes));

  let rem = taxablePayKes;
  let floor = 0;
  let payeGrossKes = 0;
  for (const b of rates.payeBands) {
    if (rem <= 0) break;
    const width = b.upTo === null ? rem : Math.max(0, b.upTo - floor);
    const slice = Math.min(rem, width);
    payeGrossKes = round2(payeGrossKes + slice * b.rate);
    rem = round2(rem - slice);
    if (b.upTo !== null) floor = b.upTo;
  }
  const payeNetKes = round2(Math.max(0, payeGrossKes - rates.personalReliefKes));
  const netPayKes = round2(Math.max(0, grossPayKes - nssfEmpKes - shifKes - ahlEmpKes - payeNetKes));
  return {
    basicPayKes: round2(basicPayKes),
    overtimePayKes: round2(overtimePayKes),
    grossPayKes,
    nssfEmpKes,
    nssfErKes: nssfEmpKes,
    shifKes,
    ahlEmpKes,
    ahlErKes,
    nitaKes: rates.nitaPerEmpKes,
    taxablePayKes,
    payeGrossKes,
    personalReliefKes: rates.personalReliefKes,
    payeNetKes,
    netPayKes,
  };
}

// ---------- KRA Year Pack & ZIP Builder ----------
function sheetFromRows(rows: Record<string, unknown>[], sheetName: string): Uint8Array {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ Note: "No records for this period" }]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as Uint8Array;
}

export async function buildKraYearPackD1(env: CfEnv, year: number) {
  const startMs = Date.UTC(year, 0, 1);
  const endMs = Date.UTC(year, 11, 31, 23, 59, 59);
  const fy = await env.DB.prepare("SELECT * FROM FinancialYear WHERE startDate <= ? AND endDate >= ? LIMIT 1")
    .bind(endMs, startMs)
    .first<Record<string, unknown>>();
  const tb = await getTrialBalanceD1(env, { fromMs: startMs, toMs: endMs });

  const { results: allPE } = await env.DB.prepare(
    `SELECT pe.*, s.name as supplierName, tc.code as catCode, tc.name as catName, l.name as locName
     FROM PurchaseExpense pe
     LEFT JOIN Supplier s ON s.id = pe.supplierId
     JOIN TransactionCategory tc ON tc.id = pe.categoryId
     JOIN Location l ON l.id = pe.locationId
     WHERE pe.txDate >= ? AND pe.txDate <= ? AND pe.paymentStatus != 'REVERSED'
     ORDER BY pe.txDate ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const sec1Purchases = allPE.filter((p) => p.grnId !== null || p.catCode === "EXP_SUPPLIES");
  const sec4Expenses = allPE.filter((p) => p.grnId === null && p.catCode !== "EXP_SUPPLIES");

  const { results: allSales } = await env.DB.prepare(
    `SELECT si.*, c.name as customerName, c.kraPin as customerPin, l.name as locName
     FROM SalesInvoice si
     JOIN Customer c ON c.id = si.customerId
     JOIN Location l ON l.id = si.locationId
     WHERE si.txDate >= ? AND si.txDate <= ? ORDER BY si.txDate ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const sec2CashSales = allSales.filter((s) => s.saleChannel === "SHOP_POS");
  const { results: cashUps } = await env.DB.prepare(
    `SELECT * FROM PosCashUp WHERE businessDate >= ? AND businessDate <= ? ORDER BY businessDate ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const { results: payrollRuns } = await env.DB.prepare(
    `SELECT * FROM PayrollRun WHERE payrollMonth >= ? AND payrollMonth <= ? ORDER BY payrollMonth ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const { results: payrollLines } = await env.DB.prepare(
    `SELECT pl.*, pr.payrollMonth, e.empNo, e.fullName as empName, l.name as locName
     FROM PayrollLine pl
     JOIN PayrollRun pr ON pr.id = pl.payrollRunId
     JOIN Employee e ON e.id = pl.employeeId
     JOIN Location l ON l.id = pl.locationId
     WHERE pr.payrollMonth >= ? AND pr.payrollMonth <= ? ORDER BY pr.payrollMonth ASC, e.empNo ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const { results: bankStatements } = await env.DB.prepare(
    `SELECT bs.*, je.entryNo as matchedEntryNo FROM BankStatement bs LEFT JOIN JournalEntry je ON je.id = bs.matchedJeId
     WHERE bs.txDate >= ? AND bs.txDate <= ? ORDER BY bs.txDate ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const { results: fixedAssets } = await env.DB.prepare(
    `SELECT fa.*, l.name as locName FROM FixedAsset fa JOIN Location l ON l.id = fa.locationId`
  ).all<Record<string, unknown>>();

  const { results: taxFilings } = await env.DB.prepare(
    `SELECT * FROM TaxFiling WHERE periodStart >= ? AND periodStart <= ? ORDER BY periodStart ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const { results: stockValuation } = await env.DB.prepare(
    `SELECT i.sku, i.name, i.itemType, COALESCE(SUM(sm.qtyDelta),0) as qtyOnHand, COALESCE(SUM(sm.totalCostKes),0) as valueKes
     FROM StockMovement sm JOIN Item i ON i.id = sm.itemId WHERE sm.txDate <= ? GROUP BY i.id`
  )
    .bind(endMs)
    .all<Record<string, unknown>>();

  const { results: docs } = await env.DB.prepare(
    `SELECT * FROM Document WHERE txDate >= ? AND txDate <= ? ORDER BY txDate ASC`
  )
    .bind(startMs, endMs)
    .all<Record<string, unknown>>();

  const kraCorrespondence = docs.filter((d) => d.docType === "KRA_CORRESPONDENCE");
  const discrepancyNotes = fy
    ? (
        await env.DB.prepare(
          `SELECT * FROM AuditDiscrepancyNote WHERE financialYearId = ? ORDER BY updatedAt DESC`
        )
          .bind(fy.id)
          .all<Record<string, unknown>>()
      ).results
    : [];

  const salesTotalExclVat = round2(
    allSales.reduce(
      (s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -Number(r.netAmountKes) : Number(r.netAmountKes)),
      0
    )
  );
  const glSalesRevenue = round2(
    tb.rows.filter((r) => r.accountType === "INCOME").reduce((s, r) => s + (r.creditTotal - r.debitTotal), 0)
  );
  const payrollTotalPaye = round2(payrollRuns.reduce((s, r) => s + Number(r.totalPayeKes), 0));
  const filedPayeReturns = round2(
    taxFilings.filter((t) => t.taxType === "PAYE").reduce((s, t) => s + Number(t.taxPayableKes), 0)
  );
  const glBankBalance = round2(
    tb.rows.filter((r) => r.code === "1020").reduce((s, r) => s + (r.debitTotal - r.creditTotal), 0)
  );

  const exceptions: Array<{ code: string; severity: string; section: string; reference: string; description: string }> = [];
  for (const p of allPE) {
    if (!toBool(p.isTaxDeductible)) {
      exceptions.push({
        code: "MISSING_ETIMS_EXPENSE",
        severity: "HIGH",
        section: p.grnId ? "01_Purchases" : "04_Expenses",
        reference: String(p.docNo),
        description: `${p.description} (KES ${Number(p.totalAmountKes).toFixed(2)}) flagged: ${p.deductibilityFlagMsg}`,
      });
    }
  }
  for (const s of allSales) {
    if (s.etimsStatus === "FAILED" || s.etimsStatus === "PENDING") {
      exceptions.push({
        code: "UNSUBMITTED_ETIMS_SALE",
        severity: "HIGH",
        section: "03_Sales_Ledger",
        reference: String(s.invoiceNo),
        description: `Sale KES ${Number(s.totalAmountKes).toFixed(2)} not yet transmitted to KRA eTIMS (${s.etimsStatus}).`,
      });
    }
  }
  for (const b of bankStatements) {
    if (b.reconStatus !== "MATCHED") {
      exceptions.push({
        code: "UNRECONCILED_BANK_ITEM",
        severity: "MEDIUM",
        section: "06_Bank_Statements",
        reference: String(b.reference || String(b.id).slice(0, 8)),
        description: `Bank line ${toIso(b.txDate).slice(0, 10)} "${b.description}" is ${b.reconStatus}.`,
      });
    }
  }

  return {
    year,
    financialYearId: fy?.id ?? null,
    companyName: env.COMPANY_NAME || "Savannah Millers Ltd",
    companyPin: env.COMPANY_KRA_PIN || "P051842910K",
    generatedAt: new Date().toISOString(),
    trialBalance: tb,
    tieOut: {
      salesSubLedgerNetKes: salesTotalExclVat,
      glRevenueNetKes: glSalesRevenue,
      salesVarianceKes: round2(salesTotalExclVat - glSalesRevenue),
      payrollTotalPayeKes: payrollTotalPaye,
      filedPayeReturnsKes: filedPayeReturns,
      payeVarianceKes: round2(payrollTotalPaye - filedPayeReturns),
      glBankClosingBalanceKes: glBankBalance,
      unreconciledBankLines: bankStatements.filter((b) => b.reconStatus !== "MATCHED").length,
      nonDeductibleExpensesKes: round2(
        allPE.filter((p) => !toBool(p.isTaxDeductible)).reduce((s, p) => s + Number(p.totalAmountKes), 0)
      ),
    },
    sections: {
      sec1Purchases,
      sec2CashSales,
      cashUps,
      sec3SalesLedger: allSales,
      sec4Expenses,
      sec5PayrollRuns: payrollRuns,
      sec5PayrollLines: payrollLines,
      sec6BankStatements: bankStatements,
      sec7Assets: fixedAssets,
      sec7TaxFilings: taxFilings,
      sec7StockValuation: stockValuation,
      sec7KraCorrespondence: kraCorrespondence,
    },
    documents: docs,
    exceptions,
    discrepancyNotes,
  };
}

export async function generateKraYearPackZipD1(env: CfEnv, year: number): Promise<Uint8Array> {
  const data = await buildKraYearPackD1(env, year);
  const zip = new JSZip();

  const coverText = [
    `KRA YEAR-OF-INCOME RECORDS PACK — FY ${year}`,
    `Taxpayer: ${data.companyName} | KRA PIN: ${data.companyPin}`,
    `Generated: ${data.generatedAt}`,
    ``,
    `=== COVER INDEX & TRIAL BALANCE RECONCILIATION ===`,
    `Trial Balance Balanced: ${data.trialBalance.totals.isBalanced ? "YES" : "NO"} (Debits KES ${data.trialBalance.totals.netDebit.toFixed(2)} / Credits KES ${data.trialBalance.totals.netCredit.toFixed(2)})`,
    `Section 1 - Purchase Invoices (eTIMS linked): ${data.sections.sec1Purchases.length} records`,
    `Section 2 - Cash Sales (POS Receipts & Cash-Ups): ${data.sections.sec2CashSales.length} receipts, ${data.sections.cashUps.length} cash-ups`,
    `Section 3 - Sales Ledger (incl. Supermarket Credit): ${data.sections.sec3SalesLedger.length} invoices | Variance vs GL: KES ${data.tieOut.salesVarianceKes.toFixed(2)}`,
    `Section 4 - Expense Invoices (Deductible vs Non-Deductible): ${data.sections.sec4Expenses.length} records`,
    `Section 5 - Salary Vouchers / Paymaster Roll: ${data.sections.sec5PayrollRuns.length} monthly runs | PAYE vs P10 Variance: KES ${data.tieOut.payeVarianceKes.toFixed(2)}`,
    `Section 6 - Bank Statements & Reconciliations: ${data.sections.sec6BankStatements.length} lines (${data.tieOut.unreconciledBankLines} unreconciled)`,
    `Section 7 - Assets (${data.sections.sec7Assets.length}), Tax Returns (${data.sections.sec7TaxFilings.length}), Stock Items (${data.sections.sec7StockValuation.length}), KRA Correspondence (${data.sections.sec7KraCorrespondence.length})`,
    ``,
    `=== PRE-SUBMISSION EXCEPTIONS (${data.exceptions.length}) ===`,
    ...data.exceptions.map((e, i) => `${i + 1}. [${e.severity}] ${e.section} | ${e.reference}: ${e.description}`),
  ].join("\n");

  zip.file("00_Cover_Index_and_Trial_Balance_Reconciliation.txt", coverText);
  zip.file(
    "00_Trial_Balance.xlsx",
    sheetFromRows(
      data.trialBalance.rows.map((r) => ({
        GLCode: r.code,
        AccountName: r.name,
        Type: r.accountType,
        NetDebit_KES: r.netDebit,
        NetCredit_KES: r.netCredit,
      })),
      "TrialBalance"
    )
  );
  zip.file("00_Exception_Report_Pre_Submission.xlsx", sheetFromRows(data.exceptions, "Exceptions"));
  zip.file(
    "01_Purchase_Invoices/01_Purchase_Register_with_eTIMS_Refs.xlsx",
    sheetFromRows(
      data.sections.sec1Purchases.map((p) => ({
        DocNo: p.docNo,
        Date: toIso(p.txDate).slice(0, 10),
        Supplier: p.supplierName ?? "",
        SupplierPIN: p.supplierPin ?? "",
        eTIMS_InvNo: p.supplierEtimsInvNo ?? "MISSING",
        eTIMS_CU_No: p.supplierEtimsCuNo ?? "MISSING",
        Total_KES: p.totalAmountKes,
        TaxDeductible: toBool(p.isTaxDeductible) ? "YES" : "NO",
      })),
      "Purchases"
    )
  );
  zip.file(
    "02_Cash_Sales_Records/02_Daily_POS_Cash_Sales.xlsx",
    sheetFromRows(
      data.sections.sec2CashSales.map((s) => ({
        ReceiptNo: s.invoiceNo,
        Date: toIso(s.txDate).slice(0, 10),
        Mode: s.paymentMode,
        Total_KES: s.totalAmountKes,
        eTIMS_Status: s.etimsStatus,
        eTIMS_CU: s.etimsCuInvNo ?? "",
      })),
      "POSCashSales"
    )
  );
  zip.file(
    "03_Sales_Ledger/03_Sales_Ledger_and_Customer_Balances.xlsx",
    sheetFromRows(
      data.sections.sec3SalesLedger.map((s) => ({
        InvoiceNo: s.invoiceNo,
        Type: s.invoiceType,
        Channel: s.saleChannel,
        Date: toIso(s.txDate).slice(0, 10),
        Customer: s.customerName,
        CustomerPIN: s.customerPin ?? "",
        Total_KES: s.totalAmountKes,
        Balance_KES: round2(Number(s.totalAmountKes) - Number(s.amountPaidKes)),
        eTIMS_CU: s.etimsCuInvNo ?? "",
      })),
      "SalesLedger"
    )
  );
  zip.file(
    "04_Expense_Invoices/04_Expense_Register_Deductibility.xlsx",
    sheetFromRows(
      data.sections.sec4Expenses.map((e) => ({
        DocNo: e.docNo,
        Date: toIso(e.txDate).slice(0, 10),
        Category: e.catName,
        Location: e.locName,
        eTIMS_InvNo: e.supplierEtimsInvNo ?? "MISSING",
        Exemption: e.exemptionCode,
        TaxDeductible: toBool(e.isTaxDeductible) ? "YES" : "NO",
        Total_KES: e.totalAmountKes,
      })),
      "Expenses"
    )
  );
  zip.file(
    "05_Salary_Vouchers_and_Paymaster_Roll/05_Annual_Paymaster_Roll_Aligned_to_P10.xlsx",
    sheetFromRows(
      data.sections.sec5PayrollLines.map((l) => ({
        Month: toIso(l.payrollMonth).slice(0, 7),
        EmpNo: l.empNo,
        Employee: l.empName,
        Location: l.locName,
        Gross_KES: l.grossPayKes,
        NSSF_Emp_KES: l.nssfEmpKes,
        SHIF_KES: l.shifKes,
        AHL_Emp_KES: l.ahlEmpKes,
        PAYE_Net_KES: l.payeNetKes,
        NetPay_KES: l.netPayKes,
      })),
      "PaymasterRoll"
    )
  );
  zip.file(
    "06_Bank_Statements_and_Reconciliations/06_Bank_Reconciliation.xlsx",
    sheetFromRows(
      data.sections.sec6BankStatements.map((b) => ({
        Date: toIso(b.txDate).slice(0, 10),
        Reference: b.reference ?? "",
        Description: b.description,
        Debit_KES: b.debitKes,
        Credit_KES: b.creditKes,
        Status: b.reconStatus,
        MatchedJE: b.matchedEntryNo ?? "",
      })),
      "BankRec"
    )
  );
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Fixed_Asset_Register.xlsx",
    sheetFromRows(data.sections.sec7Assets, "AssetRegister")
  );
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Stock_Valuation.xlsx",
    sheetFromRows(data.sections.sec7StockValuation, "StockValuation")
  );
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Tax_Returns_and_Receipts.xlsx",
    sheetFromRows(data.sections.sec7TaxFilings, "TaxFilings")
  );

  for (const d of data.documents) {
    if (d.contentBase64) {
      zip.file(`Archive_Files/${String(d.virtualPath)}`, Buffer.from(String(d.contentBase64), "base64"));
    }
  }

  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}
