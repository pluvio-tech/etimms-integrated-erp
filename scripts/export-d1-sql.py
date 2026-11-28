import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB_PATH = ROOT / "prisma" / "dev.db"
OUT_PATH = ROOT / "scripts" / "d1-seed.json"

TABLE_ORDER = [
    "Location", "Department", "User", "UserSession",
    "FinancialYear", "FiscalPeriod", "TransactionCategory", "GlAccount",
    "StatutoryRateTable", "EtimsDevice", "Supplier", "Item", "BomRecipe",
    "Customer", "Lpo", "LpoLine", "Grn", "ProductionBatch",
    "JournalEntry", "JournalLine", "Document", "PurchaseExpense",
    "SalesInvoice", "SalesInvoiceLine", "StockMovement",
    "FixedAsset", "AssetDepreciation", "Employee", "EmploymentContract",
    "TimesheetEntry", "PayrollRun", "PayrollLine",
    "BankStatement", "TaxFiling", "PosCashUp", "EtimsPurchaseSync",
    "EtimsSubmissionQueue", "AuditDiscrepancyNote", "DebtReminderTemplate",
    "NotificationLog", "ClosingChecklist", "AuditLog",
]

conn = sqlite3.connect(str(DB_PATH))
tables, indexes, triggers = [], [], []
inserts_by_table = {t: [] for t in TABLE_ORDER}
other_inserts = []
buf = ""

for line in conn.iterdump():
    stripped = line.strip()
    if not stripped or stripped in ("BEGIN TRANSACTION;", "COMMIT;") or stripped.startswith("PRAGMA "):
        continue
    buf += line + "\n"
    if sqlite3.complete_statement(buf):
        stmt = buf.strip()
        buf = ""
        upper = stmt.upper()
        if "SQLITE_SEQUENCE" in upper:
            continue
        if upper.startswith("CREATE TABLE"):
            tables.append(stmt)
        elif upper.startswith("CREATE UNIQUE INDEX") or upper.startswith("CREATE INDEX"):
            indexes.append(stmt)
        elif upper.startswith("INSERT INTO"):
            matched = False
            for t in TABLE_ORDER:
                if stmt.startswith(f'INSERT INTO "{t}"'):
                    inserts_by_table[t].append(stmt)
                    matched = True
                    break
            if not matched:
                other_inserts.append(stmt)
        elif upper.startswith("CREATE TRIGGER"):
            triggers.append(stmt)

conn.close()

ordered_inserts = []
for t in TABLE_ORDER:
    ordered_inserts.extend(inserts_by_table[t])
ordered_inserts.extend(other_inserts)

ordered = tables + indexes + ordered_inserts + triggers
OUT_PATH.write_text(json.dumps({
    "counts": {
        "tables": len(tables),
        "indexes": len(indexes),
        "inserts": len(ordered_inserts),
        "triggers": len(triggers),
        "total": len(ordered),
    },
    "statements": ordered,
}), encoding="utf-8")

chunk_dir = ROOT / "scripts" / "d1-chunks"
chunk_dir.mkdir(exist_ok=True)
for old in chunk_dir.glob("chunk_*.sql"):
    old.unlink()

chunks = []
cur = ""
for s in ordered:
    if len(cur) + len(s) + 2 > 38000 and cur:
        chunks.append(cur)
        cur = ""
    cur += s + "\n"
if cur:
    chunks.append(cur)

for i, c in enumerate(chunks, 1):
    p = chunk_dir / f"chunk_{i}.sql"
    p.write_text(c, encoding="utf-8")
    print(f"chunk_{i}.sql ({len(c)} bytes)")
