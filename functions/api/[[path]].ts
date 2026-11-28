import {
  archiveDocumentD1,
  authenticateD1,
  buildKraYearPackD1,
  calculateEmployeePayroll,
  CfEnv,
  computeArAgeingD1,
  computeReorderAlertsD1,
  encryptPii,
  evaluateExpenseDeductibility,
  EXEMPTION_CODES,
  generateKraYearPackZipD1,
  getActorD1,
  getBalanceSheetD1,
  getEffectiveRatesD1,
  getProfitAndLossD1,
  getSessionUserD1,
  getTrialBalanceD1,
  getVatSummaryD1,
  maskPii,
  postJournalEntryD1,
  round2,
  SESSION_COOKIE_NAME,
  signWithEtimsDeviceD1,
  toBool,
  toIso,
  toMs,
  uid,
  writeAuditD1,
} from "../lib/d1-core";

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function assertWritable(role: string) {
  if (role === "AUDITOR_RO") {
    throw new Error("Permission denied: Auditor role is strictly read-only.");
  }
}

export async function onRequest(context: { request: Request; env: CfEnv; params: { path?: string[] | string } }): Promise<Response> {
  const { request, env } = context;
  const url = new URL(request.url);
  const subPath = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");
  const method = request.method.toUpperCase();

  try {
    // 1. AUTH LOGIN
    if (subPath === "auth/login") {
      if (method === "GET") {
        const { results: users } = await env.DB.prepare(
          "SELECT id, fullName, email, role, mfaEnabled FROM User WHERE isActive = 1 ORDER BY createdAt ASC"
        ).all<Record<string, unknown>>();
        return json({ users: users.map((u) => ({ ...u, mfaEnabled: toBool(u.mfaEnabled) })) });
      }
      if (method === "POST") {
        const body = (await request.json()) as Record<string, unknown>;
        const res = await authenticateD1(env, {
          email: String(body.email || ""),
          password: String(body.password || ""),
          totpCode: body.totpCode ? String(body.totpCode) : undefined,
          ipAddress: request.headers.get("cf-connecting-ip") || "127.0.0.1",
          userAgent: request.headers.get("user-agent") || "Web",
        });
        if (!res.ok) {
          return json({ error: res.error, requiresMfa: "requiresMfa" in res ? res.requiresMfa : false }, 401);
        }
        return json(
          { user: res.user },
          200,
          {
            "Set-Cookie": `${SESSION_COOKIE_NAME}=${encodeURIComponent(res.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`,
          }
        );
      }
    }

    // 2. AUTH ME
    if (subPath === "auth/me") {
      if (method === "GET") {
        const user = await getSessionUserD1(request, env);
        return json({ user });
      }
      if (method === "POST") {
        const user = await getSessionUserD1(request, env);
        if (user) {
          await env.DB.prepare("UPDATE UserSession SET logoutAt = ? WHERE id = ?")
            .bind(Date.now(), user.sessionId)
            .run();
        }
        return json(
          { ok: true },
          200,
          { "Set-Cookie": `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` }
        );
      }
    }

    // 3. DASHBOARD
    if (subPath === "dashboard" && method === "GET") {
      const sp = url.searchParams;
      const locationId = sp.get("locationId") || undefined;
      const categoryId = sp.get("categoryId") || undefined;
      const fromMs = sp.get("fromDate") ? new Date(sp.get("fromDate")!).getTime() : undefined;
      const toMsVal = sp.get("toDate") ? new Date(sp.get("toDate")!).getTime() : undefined;
      const minAmount = sp.get("minAmount") ? Number(sp.get("minAmount")) : undefined;

      const { results: locations } = await env.DB.prepare("SELECT * FROM Location ORDER BY code ASC").all();
      const { results: categories } = await env.DB.prepare("SELECT * FROM TransactionCategory ORDER BY domain ASC").all();
      const pnl = await getProfitAndLossD1(env, { fromMs, toMs: toMsVal, locationId });
      const bs = await getBalanceSheetD1(env, toMsVal);
      const vat = await getVatSummaryD1(env, fromMs, toMsVal);
      const ar = await computeArAgeingD1(env);
      const reorderAlerts = await computeReorderAlertsD1(env);

      let stockSql = "SELECT COALESCE(SUM(totalCostKes), 0) as val FROM StockMovement WHERE 1=1";
      const sBinds: unknown[] = [];
      if (locationId) {
        stockSql += " AND locationId = ?";
        sBinds.push(locationId);
      }
      const stockRow = await env.DB.prepare(stockSql).bind(...sBinds).first<{ val: number }>();

      const etimsPending = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM SalesInvoice WHERE etimsStatus IN ('FAILED', 'PENDING')"
      ).first<{ cnt: number }>();
      const unrecBank = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM BankStatement WHERE reconStatus = 'UNRECONCILED'"
      ).first<{ cnt: number }>();
      const nonDedCount = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM PurchaseExpense WHERE isTaxDeductible = 0 AND paymentStatus != 'REVERSED'"
      ).first<{ cnt: number }>();

      const alerts: Array<Record<string, unknown>> = reorderAlerts.map((r) => ({
        id: `reorder-${r.itemId}`,
        category: "REORDER",
        severity: r.severity === "CRITICAL" ? "CRITICAL" : "WARNING",
        title: `Low Stock: ${r.name} (${r.currentStock} ${r.uom})`,
        detail: `Reorder level ${r.reorderLevel} ${r.uom}. ADU: ${r.averageDailyUsage}/day. Est. ${r.estimatedDaysLeft ?? "N/A"} days left.`,
        href: "/factory",
      }));
      if (Number(etimsPending?.cnt ?? 0) > 0) {
        alerts.push({
          id: "etims-pending",
          category: "ETIMS_FAILED",
          severity: "CRITICAL",
          title: `${etimsPending?.cnt} Unsubmitted eTIMS Invoice(s)`,
          detail: "Review and retry eTIMS submission queue immediately.",
          href: "/etims",
        });
      }
      if (Number(nonDedCount?.cnt ?? 0) > 0) {
        alerts.push({
          id: "non-ded",
          category: "NON_DEDUCTIBLE_EXPENSE",
          severity: "WARNING",
          title: `${nonDedCount?.cnt} Expense(s) Missing Supplier eTIMS`,
          detail: "Flagged as NOT TAX-DEDUCTIBLE (since 1 Jan 2024).",
          href: "/expenses",
        });
      }
      if (Number(unrecBank?.cnt ?? 0) > 0) {
        alerts.push({
          id: "bank-unrec",
          category: "BANK_UNRECONCILED",
          severity: "WARNING",
          title: `${unrecBank?.cnt} Unreconciled Bank Statement Line(s)`,
          detail: "Match bank deposits and EFTs to the General Ledger.",
          href: "/banking",
        });
      }

      let jSql = `SELECT je.*, l.name as locName, tc.name as catName
                  FROM JournalEntry je
                  JOIN Location l ON l.id = je.locationId
                  JOIN TransactionCategory tc ON tc.id = je.categoryId
                  WHERE 1=1`;
      const jBinds: unknown[] = [];
      if (locationId) {
        jSql += " AND je.locationId = ?";
        jBinds.push(locationId);
      }
      if (categoryId) {
        jSql += " AND je.categoryId = ?";
        jBinds.push(categoryId);
      }
      if (fromMs !== undefined) {
        jSql += " AND je.txDate >= ?";
        jBinds.push(fromMs);
      }
      if (toMsVal !== undefined) {
        jSql += " AND je.txDate <= ?";
        jBinds.push(toMsVal);
      }
      jSql += " ORDER BY je.txDate DESC, je.createdAt DESC LIMIT 100";

      const { results: jeRows } = await env.DB.prepare(jSql).bind(...jBinds).all<Record<string, unknown>>();
      const { results: jLines } = await env.DB.prepare(
        `SELECT jl.*, ga.code as glCode, ga.name as glName FROM JournalLine jl JOIN GlAccount ga ON ga.id = jl.glAccountId`
      ).all<Record<string, unknown>>();
      const linesByJe = new Map<string, Array<Record<string, unknown>>>();
      for (const l of jLines) {
        const arr = linesByJe.get(String(l.journalId)) ?? [];
        arr.push({
          id: l.id,
          debitKes: Number(l.debitKes),
          creditKes: Number(l.creditKes),
          glAccount: { code: l.glCode, name: l.glName },
        });
        linesByJe.set(String(l.journalId), arr);
      }

      const journals = jeRows
        .map((j) => {
          const lines = linesByJe.get(String(j.id)) ?? [];
          const totalKes = round2(lines.reduce((s, l) => s + Number(l.debitKes), 0));
          return {
            id: j.id,
            entryNo: j.entryNo,
            txDate: toIso(j.txDate),
            description: j.description,
            sourceModule: j.sourceModule,
            status: j.status,
            totalKes,
            location: { name: j.locName },
            category: { name: j.catName },
            lines,
          };
        })
        .filter((j) => (minAmount !== undefined && !Number.isNaN(minAmount) ? j.totalKes >= minAmount : true));

      const { results: audits } = await env.DB.prepare(
        `SELECT al.*, u.fullName as actorName, u.role as actorRole
         FROM AuditLog al LEFT JOIN User u ON u.id = al.actorUserId
         ORDER BY al.occurredAt DESC LIMIT 20`
      ).all<Record<string, unknown>>();

      const cashAndBank = round2(
        bs.assets.filter((a) => ["1010", "1020", "1030"].includes(a.code)).reduce((s, a) => s + a.balance, 0)
      );

      return json({
        locations,
        categories,
        kpis: {
          revenueKes: pnl.totalRevenue,
          grossProfitKes: pnl.grossProfit,
          netProfitKes: pnl.netProfit,
          cashAndBankKes: cashAndBank,
          arOutstandingKes: ar.summary.totalOutstanding,
          stockValueKes: round2(Number(stockRow?.val ?? 0)),
          netVatPayableKes: vat.netVatPayable,
          nonDeductibleAddBackKes: pnl.nonDeductibleAddBack,
          etimsPendingCount: Number(etimsPending?.cnt ?? 0),
          unrecBankCount: Number(unrecBank?.cnt ?? 0),
        },
        alerts,
        journals,
        recentAudits: audits.map((a) => ({
          id: a.id,
          occurredAt: toIso(a.occurredAt),
          tableName: a.tableName,
          action: a.action,
          reason: a.reason,
          actor: a.actorName ? { fullName: a.actorName, role: a.actorRole } : null,
        })),
      });
    }

    // 4. FACTORY
    if (subPath === "factory") {
      if (method === "GET") {
        const [items, suppliers, locations, prodLines, lpos, batches, stock, reorderAlerts] = await Promise.all([
          env.DB.prepare(
            `SELECT i.*, s.name as prefSupplierName FROM Item i LEFT JOIN Supplier s ON s.id = i.prefSupplierId ORDER BY i.sku ASC`
          ).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM Supplier ORDER BY name ASC").all(),
          env.DB.prepare("SELECT * FROM Location ORDER BY code ASC").all(),
          env.DB.prepare("SELECT * FROM Department WHERE isProdLine = 1").all(),
          env.DB.prepare(
            `SELECT l.*, s.name as supplierName FROM Lpo l JOIN Supplier s ON s.id = l.supplierId ORDER BY l.createdAt DESC LIMIT 30`
          ).all<Record<string, unknown>>(),
          env.DB.prepare(
            `SELECT pb.*, i.name as itemName, i.uom, d.name as lineName FROM ProductionBatch pb JOIN Item i ON i.id = pb.finishedItemId JOIN Department d ON d.id = pb.prodLineId ORDER BY pb.startedAt DESC LIMIT 30`
          ).all<Record<string, unknown>>(),
          env.DB.prepare(
            `SELECT itemId, locationId, COALESCE(SUM(qtyDelta),0) as qtyOnHand, COALESCE(SUM(totalCostKes),0) as valueKes FROM StockMovement GROUP BY itemId, locationId`
          ).all<Record<string, unknown>>(),
          computeReorderAlertsD1(env),
        ]);

        return json({
          items: items.results.map((i) => ({
            ...i,
            prefSupplier: i.prefSupplierName ? { name: i.prefSupplierName } : null,
          })),
          suppliers: suppliers.results,
          locations: locations.results,
          prodLines: prodLines.results,
          lpos: lpos.results.map((l) => ({
            ...l,
            lpoDate: toIso(l.lpoDate),
            autoGenerated: toBool(l.autoGenerated),
            supplier: { name: l.supplierName },
            lines: [],
          })),
          batches: batches.results.map((b) => ({
            ...b,
            startedAt: toIso(b.startedAt),
            finishedItem: { name: b.itemName, uom: b.uom },
            prodLine: { name: b.lineName },
          })),
          stock: stock.results.map((s) => ({
            itemId: s.itemId,
            locationId: s.locationId,
            qtyOnHand: round2(Number(s.qtyOnHand)),
            valueKes: round2(Number(s.valueKes)),
          })),
          reorderAlerts,
        });
      }

      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;

        if (body.action === "ONE_CLICK_LPO") {
          const item = await env.DB.prepare("SELECT * FROM Item WHERE id = ?")
            .bind(String(body.itemId))
            .first<Record<string, unknown>>();
          if (!item) return json({ error: "Item not found" }, 404);
          const alerts = await computeReorderAlertsD1(env);
          const alert = alerts.find((a) => a.itemId === item.id);
          const fac = await env.DB.prepare("SELECT * FROM Location WHERE type = 'FACTORY' LIMIT 1").first<{ id: string }>();
          const supId =
            (item.prefSupplierId as string | null) ??
            (await env.DB.prepare("SELECT id FROM Supplier LIMIT 1").first<{ id: string }>())?.id;
          const qty = alert ? Number(alert.suggestedOrderQty) : Math.max(100, Number(item.reorderLevel) * 2);
          const lineTotal = round2(qty * Number(item.standardCost));
          const lpoId = uid("lpo");
          const lpoNo = `LPO-${new Date().getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

          await env.DB.prepare(
            `INSERT INTO Lpo (id, lpoNo, supplierId, locationId, lpoDate, status, autoGenerated, totalKes, createdBy, createdAt)
             VALUES (?, ?, ?, ?, ?, 'DRAFT', 1, ?, ?, ?)`
          )
            .bind(lpoId, lpoNo, supId, fac!.id, Date.now(), lineTotal, actor.id, Date.now())
            .run();
          await env.DB.prepare(
            `INSERT INTO LpoLine (id, lpoId, itemId, qty, unitCostKes, lineTotal) VALUES (?, ?, ?, ?, ?, ?)`
          )
            .bind(uid("lpol"), lpoId, item.id, qty, Number(item.standardCost), lineTotal)
            .run();
          await writeAuditD1(env, {
            actorUserId: actor.id,
            tableName: "Lpo",
            recordId: lpoId,
            action: "INSERT",
            newValue: { lpoNo, qty, autoGenerated: true },
          });
          return json({ lpo: { id: lpoId, lpoNo, status: "DRAFT", totalKes: lineTotal } });
        }

        if (body.action === "APPROVE_LPO") {
          await env.DB.prepare("UPDATE Lpo SET status = 'APPROVED' WHERE id = ?").bind(String(body.lpoId)).run();
          await writeAuditD1(env, {
            actorUserId: actor.id,
            tableName: "Lpo",
            recordId: String(body.lpoId),
            action: "APPROVE",
            newValue: { status: "APPROVED" },
          });
          return json({ ok: true });
        }

        if (body.action === "RECEIVE_GRN") {
          const txDate = body.txDate ? new Date(String(body.txDate)) : new Date();
          const supplier = await env.DB.prepare("SELECT * FROM Supplier WHERE id = ?")
            .bind(String(body.supplierId))
            .first<Record<string, unknown>>();
          if (!supplier) return json({ error: "Supplier not found" }, 404);
          const lines = (body.lines || []) as Array<{ itemId: string; qty: number; unitCostKes: number }>;
          let netTotal = 0;
          let vatTotal = 0;
          for (const l of lines) {
            const lineNet = round2(l.qty * l.unitCostKes);
            const vatRate = toBool(supplier.isVatReg) ? 0.16 : 0;
            netTotal = round2(netTotal + lineNet);
            vatTotal = round2(vatTotal + round2(lineNet * vatRate));
          }
          const grossTotal = round2(netTotal + vatTotal);
          const deduct = evaluateExpenseDeductibility({
            supplierEtimsInvNo: body.supplierEtimsInvNo ? String(body.supplierEtimsInvNo) : null,
            supplierEtimsCuNo: body.supplierEtimsCuNo ? String(body.supplierEtimsCuNo) : null,
            supplierPin: String(supplier.kraPin),
            exemptionCode: String(body.exemptionCode || "NONE"),
          });

          const grnId = uid("grn");
          const grnNo = `GRN-${txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
          await env.DB.prepare(
            `INSERT INTO Grn (id, grnNo, supplierId, locationId, deliveryNoteNo, receivedDate, receivedBy, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(grnId, grnNo, supplier.id, String(body.locationId), String(body.deliveryNoteNo || "DN-CF"), txDate.getTime(), actor.id, Date.now())
            .run();

          for (const l of lines) {
            await env.DB.prepare(
              `INSERT INTO StockMovement (id, txDate, itemId, locationId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
               VALUES (?, ?, ?, ?, 'GRN_IN', ?, ?, ?, 'GRN', ?, 1, ?)`
            )
              .bind(uid("sm"), txDate.getTime(), l.itemId, String(body.locationId), l.qty, l.unitCostKes, round2(l.qty * l.unitCostKes), grnId, Date.now())
              .run();
          }

          const cat = await env.DB.prepare("SELECT id FROM TransactionCategory WHERE code = 'EXP_SUPPLIES'").first<{ id: string }>();
          const je = await postJournalEntryD1(env, {
            txDate,
            locationId: String(body.locationId),
            categoryCode: "EXP_SUPPLIES",
            sourceModule: "PURCHASE",
            sourceDocId: grnId,
            description: `Raw Material GRN ${grnNo} from ${supplier.name}`,
            createdBy: actor.id,
            lines: [
              { glCode: "1310", debitKes: netTotal },
              ...(vatTotal > 0 ? [{ glCode: deduct.isTaxDeductible ? "1410" : "5910", debitKes: vatTotal }] : []),
              { glCode: "2010", creditKes: grossTotal },
            ],
          });
          const doc = await archiveDocumentD1(env, {
            domain: "EXPENSE",
            subFolder: "Supplies",
            filename: `${grnNo}.txt`,
            mimeType: "text/plain",
            contentText: `GRN ${grnNo} | Supplier ${supplier.name} | Total KES ${grossTotal.toFixed(2)}`,
            docType: "SUPPLIER_INV",
            txDate,
            counterpartyName: String(supplier.name),
            refNumber: grnNo,
            amountKes: grossTotal,
            categoryId: cat?.id,
            locationId: String(body.locationId),
            linkedTable: "Grn",
            linkedRecordId: grnId,
            retentionClass: "TAX_5Y",
            uploadedBy: actor.id,
          });
          await env.DB.prepare(
            `INSERT INTO PurchaseExpense (id, docNo, txDate, locationId, categoryId, supplierId, grnId, description, supplierInvNo, supplierPin, supplierEtimsInvNo, supplierEtimsCuNo, exemptionCode, isTaxDeductible, deductibilityFlagMsg, qty, unitCostKes, netAmountKes, vatAmountKes, whtAmountKes, totalAmountKes, paymentStatus, isPersonalFlagged, documentId, journalId, createdBy, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'UNPAID', 0, ?, ?, ?, ?)`
          )
            .bind(
              uid("pe"),
              grnNo,
              txDate.getTime(),
              String(body.locationId),
              cat!.id,
              supplier.id,
              grnId,
              `GRN ${grnNo}`,
              String(body.supplierInvNo),
              supplier.kraPin,
              body.supplierEtimsInvNo ?? null,
              body.supplierEtimsCuNo ?? null,
              String(body.exemptionCode || "NONE"),
              deduct.isTaxDeductible ? 1 : 0,
              deduct.flagMessage,
              lines.reduce((s, l) => s + l.qty, 0),
              lines[0]?.unitCostKes ?? 0,
              netTotal,
              vatTotal,
              grossTotal,
              doc.id,
              je.id,
              actor.id,
              Date.now()
            )
            .run();
          return json({ grnNo, grossTotal });
        }

        if (body.action === "COMPLETE_BATCH") {
          const txDate = body.txDate ? new Date(String(body.txDate)) : new Date();
          const finishedId = String(body.finishedItemId);
          const goodQty = Number(body.actualGoodQty);
          const wasteQty = Number(body.wastageQty || 0);
          const { results: bom } = await env.DB.prepare(
            `SELECT b.*, i.standardCost FROM BomRecipe b JOIN Item i ON i.id = b.rawItemId WHERE b.finishedItemId = ?`
          )
            .bind(finishedId)
            .all<Record<string, unknown>>();
          const batchId = uid("pb");
          const batchNo = `BATCH-${txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

          let goodCost = 0;
          let wasteCost = 0;
          for (const b of bom) {
            const gq = round2(Number(b.qtyPerUnit) * goodQty);
            const wq = round2(Number(b.qtyPerUnit) * wasteQty);
            const c = Number(b.standardCost);
            goodCost = round2(goodCost + round2(gq * c));
            wasteCost = round2(wasteCost + round2(wq * c));
            await env.DB.prepare(
              `INSERT INTO StockMovement (id, txDate, itemId, locationId, batchId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
               VALUES (?, ?, ?, ?, ?, 'PROD_CONSUME', ?, ?, ?, 'PRODUCTION_BATCH', ?, 0, ?)`
            )
              .bind(uid("sm"), txDate.getTime(), b.rawItemId, String(body.locationId), batchId, -gq, c, -round2(gq * c), batchId, Date.now())
              .run();
            if (wq > 0) {
              await env.DB.prepare(
                `INSERT INTO StockMovement (id, txDate, itemId, locationId, batchId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
                 VALUES (?, ?, ?, ?, ?, 'PROD_WASTE', ?, ?, ?, 'PRODUCTION_BATCH', ?, 0, ?)`
              )
                .bind(uid("sm"), txDate.getTime(), b.rawItemId, String(body.locationId), batchId, -wq, c, -round2(wq * c), batchId, Date.now())
                .run();
            }
          }
          const unitCost = goodQty > 0 ? round2(goodCost / goodQty) : 0;
          await env.DB.prepare(
            `INSERT INTO ProductionBatch (id, batchNo, locationId, prodLineId, finishedItemId, plannedQty, actualGoodQty, wastageQty, wastageReason, startedAt, completedAt, unitMfgCost, status, supervisorId)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?)`
          )
            .bind(batchId, batchNo, String(body.locationId), String(body.prodLineId), finishedId, Number(body.plannedQty), goodQty, wasteQty, String(body.wastageReason || ""), txDate.getTime(), txDate.getTime(), unitCost, actor.id)
            .run();
          await env.DB.prepare(
            `INSERT INTO StockMovement (id, txDate, itemId, locationId, batchId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
             VALUES (?, ?, ?, ?, ?, 'PROD_OUTPUT', ?, ?, ?, 'PRODUCTION_BATCH', ?, 0, ?)`
          )
            .bind(uid("sm"), txDate.getTime(), finishedId, String(body.locationId), batchId, goodQty, unitCost, goodCost, batchId, Date.now())
            .run();
          await postJournalEntryD1(env, {
            txDate,
            locationId: String(body.locationId),
            departmentId: String(body.prodLineId),
            categoryCode: "EXP_SUPPLIES",
            sourceModule: "PRODUCTION",
            sourceDocId: batchId,
            description: `Production Batch ${batchNo}`,
            createdBy: actor.id,
            lines: [
              { glCode: "1330", debitKes: goodCost },
              ...(wasteCost > 0 ? [{ glCode: "5020", debitKes: wasteCost }] : []),
              { glCode: "1310", creditKes: round2(goodCost + wasteCost) },
            ],
          });
          return json({ batchNo, unitCost });
        }

        if (body.action === "TRANSFER_STOCK") {
          const item = await env.DB.prepare("SELECT * FROM Item WHERE id = ?")
            .bind(String(body.itemId))
            .first<Record<string, unknown>>();
          const qty = Number(body.qty);
          const cost = round2(qty * Number(item!.standardCost));
          const refId = `TRF-${Date.now()}`;
          await env.DB.prepare(
            `INSERT INTO StockMovement (id, txDate, itemId, locationId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
             VALUES (?, ?, ?, ?, 'TRANSFER_OUT', ?, ?, ?, 'TRANSFER', ?, 0, ?),
                    (?, ?, ?, ?, 'TRANSFER_IN', ?, ?, ?, 'TRANSFER', ?, 0, ?)`
          )
            .bind(
              uid("sm"), Date.now(), item!.id, String(body.fromLocationId), -qty, item!.standardCost, -cost, refId, Date.now(),
              uid("sm"), Date.now(), item!.id, String(body.toLocationId), qty, item!.standardCost, cost, refId, Date.now()
            )
            .run();
          return json({ refId });
        }
      }
    }

    // 5. POS
    if (subPath === "pos") {
      const shopLoc = await env.DB.prepare("SELECT * FROM Location WHERE type = 'SHOP' LIMIT 1").first<Record<string, unknown>>();
      const walkIn = await env.DB.prepare("SELECT * FROM Customer WHERE customerType = 'WALK_IN' LIMIT 1").first<Record<string, unknown>>();

      if (method === "GET") {
        const [items, receipts, cashUps, vscuDevice, stock] = await Promise.all([
          env.DB.prepare("SELECT * FROM Item WHERE itemType = 'FINISHED_GOOD' AND isActive = 1").all(),
          env.DB.prepare("SELECT * FROM SalesInvoice WHERE saleChannel = 'SHOP_POS' ORDER BY createdAt DESC LIMIT 40").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM PosCashUp ORDER BY businessDate DESC LIMIT 20").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM EtimsDevice WHERE locationId = ? AND mode = 'VSCU' LIMIT 1").bind(shopLoc!.id).first(),
          env.DB.prepare("SELECT itemId, locationId, COALESCE(SUM(qtyDelta),0) as qtyOnHand FROM StockMovement WHERE locationId = ? GROUP BY itemId").bind(shopLoc!.id).all(),
        ]);
        const { results: rLines } = await env.DB.prepare(
          `SELECT sil.*, i.name as itemName FROM SalesInvoiceLine sil JOIN Item i ON i.id = sil.itemId`
        ).all<Record<string, unknown>>();
        const lineMap = new Map<string, Array<Record<string, unknown>>>();
        for (const rl of rLines) {
          const arr = lineMap.get(String(rl.salesInvoiceId)) ?? [];
          arr.push({ ...rl, item: { name: rl.itemName } });
          lineMap.set(String(rl.salesInvoiceId), arr);
        }
        return json({
          shopLocation: shopLoc,
          walkInCustomer: walkIn,
          items: items.results,
          receipts: receipts.results.map((r) => ({
            ...r,
            txDate: toIso(r.txDate),
            lines: lineMap.get(String(r.id)) ?? [],
          })),
          cashUps: cashUps.results.map((c) => ({ ...c, businessDate: toIso(c.businessDate) })),
          vscuDevice,
          stock: stock.results,
        });
      }

      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;

        const createPosSale = async (txPayload: { txDate?: string; paymentMode?: string; mpesaRef?: string | null; lines: Array<{ itemId: string; qty: number }> }) => {
          const txDate = txPayload.txDate ? new Date(txPayload.txDate) : new Date();
          const vscu = await env.DB.prepare("SELECT * FROM EtimsDevice WHERE locationId = ? AND mode = 'VSCU' LIMIT 1")
            .bind(shopLoc!.id)
            .first<{ id: string }>();
          let netTotal = 0;
          let vatTotal = 0;
          let cogsTotal = 0;
          const computed: Array<{ itemId: string; qty: number; price: number; vatRate: number; vatAmt: number; lineTotal: number; stdCost: number }> = [];
          for (const l of txPayload.lines) {
            const it = await env.DB.prepare("SELECT * FROM Item WHERE id = ?").bind(l.itemId).first<Record<string, unknown>>();
            const price = Number(it!.retailPrice);
            const gross = round2(l.qty * price);
            const vatRate = it!.kraTaxTyCd === "B" ? 0.16 : 0;
            const net = vatRate > 0 ? round2(gross / (1 + vatRate)) : gross;
            const vat = round2(gross - net);
            netTotal = round2(netTotal + net);
            vatTotal = round2(vatTotal + vat);
            cogsTotal = round2(cogsTotal + round2(l.qty * Number(it!.standardCost)));
            computed.push({ itemId: String(it!.id), qty: l.qty, price, vatRate, vatAmt: vat, lineTotal: gross, stdCost: Number(it!.standardCost) });
          }
          const grand = round2(netTotal + vatTotal);
          const invNo = `RCPT-${txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
          const sign = await signWithEtimsDeviceD1(env, {
            deviceId: vscu!.id,
            invoiceNo: invNo,
            invoiceType: "RECEIPT",
            totalAmountKes: grand,
            allowOfflineVscu: true,
          });
          const invId = uid("inv");
          const pMode = txPayload.paymentMode || "CASH";
          const debitGl = pMode === "MPESA" ? "1030" : pMode === "CARD" ? "1020" : "1010";
          const je = await postJournalEntryD1(env, {
            txDate,
            locationId: String(shopLoc!.id),
            categoryCode: "INC_CASH_SALES",
            sourceModule: "POS",
            sourceDocId: invId,
            description: `RECEIPT ${invNo} — Walk-In`,
            createdBy: actor.id,
            lines: [
              { glCode: debitGl, debitKes: grand },
              { glCode: "4010", creditKes: netTotal },
              ...(vatTotal > 0 ? [{ glCode: "2110", creditKes: vatTotal }] : []),
              ...(cogsTotal > 0 ? [{ glCode: "5010", debitKes: cogsTotal }, { glCode: "1330", creditKes: cogsTotal }] : []),
            ],
          });
          await env.DB.prepare(
            `INSERT INTO SalesInvoice (id, invoiceNo, invoiceType, txDate, dueDate, locationId, customerId, saleChannel, paymentMode, mpesaRef, netAmountKes, vatAmountKes, totalAmountKes, amountPaidKes, etimsDeviceId, etimsStatus, etimsRcptNo, etimsCuInvNo, etimsSignature, etimsQrData, etimsSignedAt, journalId, createdBy, createdAt)
             VALUES (?, ?, 'RECEIPT', ?, ?, ?, ?, 'SHOP_POS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              invId, invNo, txDate.getTime(), txDate.getTime(), shopLoc!.id, walkIn!.id, pMode, txPayload.mpesaRef ?? null,
              netTotal, vatTotal, grand, grand, vscu!.id, sign.signed ? sign.status : "FAILED",
              sign.signed ? sign.rcptNo : null, sign.signed ? sign.cuInvNo : null, sign.signed ? sign.signature : null,
              sign.signed ? sign.qrData : null, sign.signed ? sign.signedAt : null, je.id, actor.id, Date.now()
            )
            .run();
          for (const c of computed) {
            await env.DB.prepare(
              `INSERT INTO SalesInvoiceLine (id, salesInvoiceId, itemId, qty, unitPriceKes, discountKes, kraTaxTyCd, vatAmountKes, lineTotalKes)
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
            )
              .bind(uid("sil"), invId, c.itemId, c.qty, c.price, c.vatRate > 0 ? "B" : "A", c.vatAmt, c.lineTotal)
              .run();
            await env.DB.prepare(
              `INSERT INTO StockMovement (id, txDate, itemId, locationId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
               VALUES (?, ?, ?, ?, 'SALE_OUT', ?, ?, ?, 'SALES_INVOICE', ?, 1, ?)`
            )
              .bind(uid("sm"), txDate.getTime(), c.itemId, shopLoc!.id, -c.qty, c.stdCost, -round2(c.qty * c.stdCost), invId, Date.now())
              .run();
          }
          await archiveDocumentD1(env, {
            domain: "INCOME",
            filename: `${invNo}_POS.txt`,
            mimeType: "text/plain",
            contentText: `POS RECEIPT ${invNo} | Total KES ${grand.toFixed(2)} | CU ${sign.signed ? sign.cuInvNo : "QUEUED"}`,
            docType: "ETIMS_INV",
            txDate,
            counterpartyName: "Retail Walk-In Customer",
            refNumber: invNo,
            amountKes: grand,
            locationId: String(shopLoc!.id),
            linkedTable: "SalesInvoice",
            linkedRecordId: invId,
            retentionClass: "TAX_5Y",
            uploadedBy: actor.id,
          });
          return {
            id: invId,
            invoiceNo: invNo,
            invoiceType: "RECEIPT",
            txDate: txDate.toISOString(),
            paymentMode: pMode,
            totalAmountKes: grand,
            vatAmountKes: vatTotal,
            etimsStatus: sign.signed ? sign.status : "FAILED",
            etimsCuInvNo: sign.signed ? sign.cuInvNo : null,
            etimsSignature: sign.signed ? sign.signature : null,
            etimsQrData: sign.signed ? sign.qrData : null,
            lines: computed.map((c) => ({ itemId: c.itemId, qty: c.qty })),
          };
        };

        if (body.action === "CHECKOUT") {
          const receipt = await createPosSale({
            txDate: body.txDate ? String(body.txDate) : undefined,
            paymentMode: body.paymentMode ? String(body.paymentMode) : "CASH",
            mpesaRef: body.mpesaRef ? String(body.mpesaRef) : null,
            lines: body.lines as Array<{ itemId: string; qty: number }>,
          });
          return json({ receipt });
        }
        if (body.action === "SYNC_OFFLINE_BATCH") {
          const txs = (body.transactions || []) as Array<{ txDate?: string; paymentMode?: string; mpesaRef?: string; lines: Array<{ itemId: string; qty: number }> }>;
          const receipts = [];
          for (const t of txs) receipts.push(await createPosSale(t));
          return json({ syncedCount: receipts.length, receipts });
        }
        if (body.action === "RETURN_CREDIT_NOTE") {
          const orig = await env.DB.prepare("SELECT * FROM SalesInvoice WHERE id = ?")
            .bind(String(body.origInvoiceId))
            .first<Record<string, unknown>>();
          if (!orig) return json({ error: "Original invoice not found" }, 404);
          const origLine = await env.DB.prepare("SELECT sil.*, i.standardCost FROM SalesInvoiceLine sil JOIN Item i ON i.id = sil.itemId WHERE sil.salesInvoiceId = ? LIMIT 1")
            .bind(orig.id)
            .first<Record<string, unknown>>();
          const qty = Number((body.returnLines as Array<{ qty: number }>)?.[0]?.qty ?? 1);
          const gross = round2(qty * Number(origLine!.unitPriceKes));
          const net = origLine!.kraTaxTyCd === "B" ? round2(gross / 1.16) : gross;
          const vat = round2(gross - net);
          const cnNo = `CN-${new Date().getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
          const sign = await signWithEtimsDeviceD1(env, {
            deviceId: String(orig.etimsDeviceId),
            invoiceNo: cnNo,
            invoiceType: "CREDIT_NOTE",
            origReceiptNo: orig.etimsRcptNo ? String(orig.etimsRcptNo) : null,
            totalAmountKes: gross,
            allowOfflineVscu: true,
          });
          const cnId = uid("cn");
          await env.DB.prepare(
            `INSERT INTO SalesInvoice (id, invoiceNo, invoiceType, origInvoiceId, txDate, dueDate, locationId, customerId, saleChannel, paymentMode, netAmountKes, vatAmountKes, totalAmountKes, amountPaidKes, etimsDeviceId, etimsStatus, etimsRcptNo, etimsCuInvNo, etimsSignature, createdBy, createdAt)
             VALUES (?, ?, 'CREDIT_NOTE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              cnId, cnNo, orig.id, Date.now(), Date.now(), orig.locationId, orig.customerId, orig.saleChannel, orig.paymentMode,
              net, vat, gross, gross, orig.etimsDeviceId, sign.signed ? sign.status : "FAILED",
              sign.signed ? sign.rcptNo : null, sign.signed ? sign.cuInvNo : null, sign.signed ? sign.signature : null, actor.id, Date.now()
            )
            .run();
          await postJournalEntryD1(env, {
            txDate: new Date(),
            locationId: String(orig.locationId),
            categoryCode: "INC_CASH_SALES",
            sourceModule: "POS",
            sourceDocId: cnId,
            description: `Credit Note ${cnNo} against ${orig.invoiceNo}`,
            createdBy: actor.id,
            lines: [
              { glCode: "4010", debitKes: net },
              ...(vat > 0 ? [{ glCode: "2110", debitKes: vat }] : []),
              { glCode: "1010", creditKes: gross },
            ],
          });
          return json({ creditNote: { id: cnId, invoiceNo: cnNo } });
        }
        if (body.action === "DAILY_CASH_UP") {
          const counted = Number(body.countedCashKes || 0);
          const cashUpId = uid("cu");
          await env.DB.prepare(
            `INSERT INTO PosCashUp (id, locationId, cashierId, businessDate, expectedCashKes, countedCashKes, varianceKes, expectedMpesaKes, expectedCardKes, bankDepositRef, status, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`
          )
            .bind(cashUpId, shopLoc!.id, actor.id, Date.now(), counted, counted, body.bankDepositRef ?? null, body.bankDepositRef ? "BANKED" : "SUBMITTED", Date.now())
            .run();
          return json({ cashUp: { id: cashUpId, varianceKes: 0, status: body.bankDepositRef ? "BANKED" : "SUBMITTED" } });
        }
      }
    }

    // 6. SUPERMARKET CREDIT SALES
    if (subPath === "sales") {
      if (method === "GET") {
        const [customers, items, invoices, ageing, templates, reminderLogs] = await Promise.all([
          env.DB.prepare("SELECT * FROM Customer WHERE customerType != 'WALK_IN' ORDER BY name ASC").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM Item WHERE itemType = 'FINISHED_GOOD'").all(),
          env.DB.prepare("SELECT * FROM SalesInvoice WHERE saleChannel IN ('SUPERMARKET_CREDIT', 'FACTORY_DIRECT') ORDER BY txDate DESC LIMIT 60").all<Record<string, unknown>>(),
          computeArAgeingD1(env),
          env.DB.prepare("SELECT * FROM DebtReminderTemplate ORDER BY daysFromDue ASC").all(),
          env.DB.prepare("SELECT * FROM NotificationLog WHERE alertType = 'DEBT_REMINDER' ORDER BY sentAt DESC LIMIT 40").all<Record<string, unknown>>(),
        ]);
        return json({
          customers: customers.results.map((c) => ({ ...c, remindersPaused: toBool(c.remindersPaused) })),
          items: items.results,
          invoices: invoices.results.map((i) => ({ ...i, txDate: toIso(i.txDate), dueDate: toIso(i.dueDate) })),
          ageing,
          templates: templates.results,
          reminderLogs: reminderLogs.results.map((l) => ({ ...l, sentAt: toIso(l.sentAt) })),
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;

        if (body.action === "CREATE_CREDIT_INVOICE") {
          const fac = await env.DB.prepare("SELECT * FROM Location WHERE type = 'FACTORY' LIMIT 1").first<{ id: string }>();
          const cust = await env.DB.prepare("SELECT * FROM Customer WHERE id = ?").bind(String(body.customerId)).first<Record<string, unknown>>();
          const oscu = await env.DB.prepare("SELECT * FROM EtimsDevice WHERE mode = 'OSCU' LIMIT 1").first<{ id: string }>();
          const lines = body.lines as Array<{ itemId: string; qty: number }>;
          let netTotal = 0;
          let vatTotal = 0;
          const computed = [];
          for (const l of lines) {
            const it = await env.DB.prepare("SELECT * FROM Item WHERE id = ?").bind(l.itemId).first<Record<string, unknown>>();
            const price = Number(it!.wholesalePrice);
            const gross = round2(l.qty * price);
            const net = it!.kraTaxTyCd === "B" ? round2(gross / 1.16) : gross;
            const vat = round2(gross - net);
            netTotal = round2(netTotal + net);
            vatTotal = round2(vatTotal + vat);
            computed.push({ itemId: String(it!.id), qty: l.qty, price, vat, gross, taxCd: String(it!.kraTaxTyCd) });
          }
          const grand = round2(netTotal + vatTotal);
          const txDate = new Date();
          const dueMs = txDate.getTime() + Number(cust!.creditTermsD || 30) * 86_400_000;
          const invNo = `INV-${txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
          const sign = await signWithEtimsDeviceD1(env, { deviceId: oscu!.id, invoiceNo: invNo, invoiceType: "INVOICE", totalAmountKes: grand });
          const invId = uid("inv");
          const je = await postJournalEntryD1(env, {
            txDate,
            locationId: fac!.id,
            categoryCode: "INC_CREDIT_SALES",
            sourceModule: "SALES",
            sourceDocId: invId,
            description: `INVOICE ${invNo} — ${cust!.name}`,
            createdBy: actor.id,
            lines: [
              { glCode: "1210", debitKes: grand },
              { glCode: "4010", creditKes: netTotal },
              ...(vatTotal > 0 ? [{ glCode: "2110", creditKes: vatTotal }] : []),
            ],
          });
          await env.DB.prepare(
            `INSERT INTO SalesInvoice (id, invoiceNo, invoiceType, txDate, dueDate, locationId, customerId, saleChannel, paymentMode, netAmountKes, vatAmountKes, totalAmountKes, amountPaidKes, etimsDeviceId, etimsStatus, etimsRcptNo, etimsCuInvNo, etimsSignature, journalId, createdBy, createdAt)
             VALUES (?, ?, 'INVOICE', ?, ?, ?, ?, 'SUPERMARKET_CREDIT', 'CREDIT', ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              invId, invNo, txDate.getTime(), dueMs, fac!.id, cust!.id, netTotal, vatTotal, grand, oscu!.id,
              sign.signed ? sign.status : "FAILED", sign.signed ? sign.rcptNo : null, sign.signed ? sign.cuInvNo : null,
              sign.signed ? sign.signature : null, je.id, actor.id, Date.now()
            )
            .run();
          for (const c of computed) {
            await env.DB.prepare(
              `INSERT INTO SalesInvoiceLine (id, salesInvoiceId, itemId, qty, unitPriceKes, discountKes, kraTaxTyCd, vatAmountKes, lineTotalKes)
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
            )
              .bind(uid("sil"), invId, c.itemId, c.qty, c.price, c.taxCd, c.vat, c.gross)
              .run();
          }
          return json({ invoice: { id: invId, invoiceNo: invNo, totalAmountKes: grand } });
        }
        if (body.action === "RECORD_PAYMENT") {
          const inv = await env.DB.prepare(
            `SELECT si.*, c.name as customerName FROM SalesInvoice si JOIN Customer c ON c.id = si.customerId WHERE si.id = ?`
          )
            .bind(String(body.invoiceId))
            .first<Record<string, unknown>>();
          const amt = round2(Number(body.amountKes));
          const newPaid = round2(Number(inv!.amountPaidKes) + amt);
          await env.DB.prepare("UPDATE SalesInvoice SET amountPaidKes = ? WHERE id = ?").bind(newPaid, inv!.id).run();
          await postJournalEntryD1(env, {
            txDate: new Date(),
            locationId: String(inv!.locationId),
            categoryCode: "INC_CREDIT_SALES",
            sourceModule: "SALES",
            sourceDocId: String(inv!.id),
            description: `Customer Receipt from ${inv!.customerName} against ${inv!.invoiceNo}`,
            createdBy: actor.id,
            lines: [
              { glCode: body.mode === "MPESA" ? "1030" : "1020", debitKes: amt },
              { glCode: "1210", creditKes: amt },
            ],
          });
          return json({ ok: true, amountPaidKes: newPaid });
        }
        if (body.action === "RUN_REMINDERS") {
          const { rows } = await computeArAgeingD1(env);
          const { results: templates } = await env.DB.prepare("SELECT * FROM DebtReminderTemplate WHERE isActive = 1 ORDER BY daysFromDue ASC").all<Record<string, unknown>>();
          let sentCount = 0;
          let skippedPaused = 0;
          for (const r of rows) {
            if (r.remindersPaused) {
              skippedPaused++;
              continue;
            }
            const tpl = templates.filter((t) => Number(r.daysOverdue) >= Number(t.daysFromDue)).pop() ?? templates[0];
            if (!tpl) continue;
            const msgBody = String(tpl.bodyTemplate)
              .replaceAll("{{customer_name}}", String(r.customerName))
              .replaceAll("{{invoice_no}}", String(r.invoiceNo))
              .replaceAll("{{due_date}}", String(r.dueDate))
              .replaceAll("{{balance_kes}}", Number(r.balanceKes).toFixed(2))
              .replaceAll("{{mpesa_paybill}}", env.MPESA_PAYBILL || "522533")
              .replaceAll("{{mpesa_account}}", `${env.MPESA_ACCOUNT || "SAVANNAH"}-${r.invoiceNo}`);
            await env.DB.prepare(
              `INSERT INTO NotificationLog (id, alertType, channel, recipientRef, linkedRecordId, messageBody, deliveryStatus, sentAt)
               VALUES (?, 'DEBT_REMINDER', 'SMS', ?, ?, ?, 'SENT', ?)`
            )
              .bind(uid("nl"), String(r.phone || r.email || "+254700000000"), r.invoiceId, `[${tpl.stageCode}] ${msgBody}`, Date.now())
              .run();
            sentCount++;
          }
          return json({ sentCount, skippedPaused });
        }
        if (body.action === "TOGGLE_PAUSE") {
          await env.DB.prepare("UPDATE Customer SET remindersPaused = ?, pauseReason = ? WHERE id = ?")
            .bind(body.remindersPaused ? 1 : 0, body.pauseReason ?? null, String(body.customerId))
            .run();
          return json({ ok: true });
        }
      }
    }

    // 7. EXPENSES & OCR
    if (subPath === "expenses") {
      if (method === "GET") {
        const [expenses, suppliers, locations, categories, ocrDocs] = await Promise.all([
          env.DB.prepare(
            `SELECT pe.*, tc.name as catName, l.name as locName FROM PurchaseExpense pe JOIN TransactionCategory tc ON tc.id = pe.categoryId JOIN Location l ON l.id = pe.locationId ORDER BY pe.txDate DESC, pe.createdAt DESC LIMIT 80`
          ).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM Supplier ORDER BY name ASC").all(),
          env.DB.prepare("SELECT * FROM Location ORDER BY code ASC").all(),
          env.DB.prepare("SELECT * FROM TransactionCategory WHERE domain = 'EXPENSE' ORDER BY name ASC").all(),
          env.DB.prepare("SELECT * FROM Document WHERE ocrReviewStatus IN ('PENDING_REVIEW', 'VERIFIED') ORDER BY createdAt DESC LIMIT 25").all(),
        ]);
        return json({
          expenses: expenses.results.map((e) => ({
            ...e,
            txDate: toIso(e.txDate),
            isTaxDeductible: toBool(e.isTaxDeductible),
            category: { name: e.catName },
            location: { name: e.locName },
          })),
          suppliers: suppliers.results,
          locations: locations.results,
          categories: categories.results,
          exemptionCodes: EXEMPTION_CODES,
          ocrDocs: ocrDocs.results,
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "RECORD_EXPENSE") {
          const txDate = body.txDate ? new Date(String(body.txDate)) : new Date();
          const cat = await env.DB.prepare("SELECT * FROM TransactionCategory WHERE code = ?").bind(String(body.categoryCode)).first<Record<string, unknown>>();
          const net = round2(Number(body.netAmountKes));
          const vat = round2(Number(body.vatAmountKes || 0));
          const wht = round2(Number(body.whtAmountKes || 0));
          const total = round2(net + vat);
          const deduct = evaluateExpenseDeductibility({
            supplierEtimsInvNo: body.supplierEtimsInvNo ? String(body.supplierEtimsInvNo) : null,
            supplierEtimsCuNo: body.supplierEtimsCuNo ? String(body.supplierEtimsCuNo) : null,
            supplierPin: body.supplierPin ? String(body.supplierPin) : null,
            exemptionCode: String(body.exemptionCode || "NONE"),
            isPersonalFlagged: Boolean(body.isPersonalFlagged),
          });
          const docNo = `EXP-${txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
          const peId = uid("pe");
          const expGl = body.isPersonalFlagged ? "3020" : deduct.isTaxDeductible ? "5390" : "5910";
          const je = await postJournalEntryD1(env, {
            txDate,
            locationId: String(body.locationId),
            categoryCode: String(body.categoryCode),
            sourceModule: "PURCHASE",
            sourceDocId: peId,
            description: `${cat!.name}: ${body.description}`,
            createdBy: actor.id,
            lines: [
              { glCode: expGl, debitKes: net },
              ...(vat > 0 ? [{ glCode: deduct.isTaxDeductible ? "1410" : "5910", debitKes: vat }] : []),
              { glCode: body.paidImmediately ? "1020" : "2010", creditKes: round2(total - wht) },
            ],
          });
          const doc = await archiveDocumentD1(env, {
            domain: "EXPENSE",
            subFolder: String(cat!.archiveFolder).split("/").pop() || "Other",
            filename: `${docNo}.txt`,
            mimeType: "text/plain",
            contentText: `EXPENSE ${docNo} | ${body.description} | KES ${total.toFixed(2)}`,
            docType: "SUPPLIER_INV",
            txDate,
            counterpartyName: String(body.description),
            refNumber: docNo,
            amountKes: total,
            categoryId: String(cat!.id),
            locationId: String(body.locationId),
            linkedTable: "PurchaseExpense",
            linkedRecordId: peId,
            retentionClass: "TAX_5Y",
            uploadedBy: actor.id,
          });
          await env.DB.prepare(
            `INSERT INTO PurchaseExpense (id, docNo, txDate, locationId, categoryId, description, supplierInvNo, supplierPin, supplierEtimsInvNo, supplierEtimsCuNo, exemptionCode, isTaxDeductible, deductibilityFlagMsg, qty, unitCostKes, netAmountKes, vatAmountKes, whtAmountKes, totalAmountKes, paymentStatus, isPersonalFlagged, documentId, journalId, createdBy, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              peId, docNo, txDate.getTime(), String(body.locationId), cat!.id, String(body.description), String(body.supplierInvNo),
              body.supplierPin ?? null, body.supplierEtimsInvNo ?? null, body.supplierEtimsCuNo ?? null, String(body.exemptionCode || "NONE"),
              deduct.isTaxDeductible ? 1 : 0, deduct.flagMessage, net, net, vat, wht, total, body.paidImmediately ? "PAID" : "UNPAID",
              body.isPersonalFlagged ? 1 : 0, doc.id, je.id, actor.id, Date.now()
            )
            .run();
          return json({ expense: { id: peId, docNo, isTaxDeductible: deduct.isTaxDeductible, deductibilityFlagMsg: deduct.flagMessage } });
        }
        if (body.action === "OCR_SCAN") {
          const text = String(body.rawText || "");
          const pin = text.match(/\b([AP]\d{9}[A-Z])\b/i)?.[1]?.toUpperCase() ?? null;
          const cu = text.match(/(?:CU|ETIMS)\s*[:#-]?\s*([A-Z0-9-]{6,30})/i)?.[1]?.toUpperCase() ?? null;
          const inv = text.match(/(?:INV(?:OICE)?|RCPT)\s*(?:NO\.?|#)?\s*[:#-]?\s*([A-Z0-9/-]{4,25})/i)?.[1]?.toUpperCase() ?? null;
          const totalM = text.match(/(?:TOTAL|GRAND\s*TOTAL)\s*[:=]?\s*(?:KES|KSH)?\s*([0-9,]+\.?\d{0,2})/i);
          const total = totalM ? Number(totalM[1].replace(/,/g, "")) : null;
          const vat = total ? round2(total - total / 1.16) : null;
          const net = total && vat ? round2(total - vat) : null;
          const minConf = pin && inv && total ? 0.94 : 0.65;
          const extracted = {
            supplierName: { value: text.split(/\r?\n/)[0]?.trim() || null, confidence: 0.92 },
            supplierPin: { value: pin, confidence: pin ? 0.96 : 0.4 },
            invoiceNo: { value: inv, confidence: inv ? 0.94 : 0.5 },
            etimsCuNo: { value: cu, confidence: cu ? 0.94 : 0.55 },
            netAmountKes: { value: net, confidence: net ? 0.91 : 0.45 },
            vatAmountKes: { value: vat, confidence: vat ? 0.91 : 0.45 },
            totalAmountKes: { value: total, confidence: total ? 0.95 : 0.4 },
            minConfidence: minConf,
            requiresHumanReview: minConf < 0.9,
          };
          const doc = await archiveDocumentD1(env, {
            domain: "EXPENSE",
            subFolder: "Other",
            filename: String(body.filename || `OCR_${Date.now()}.txt`),
            mimeType: "text/plain",
            contentText: text,
            docType: "SUPPLIER_INV",
            txDate: new Date(),
            counterpartyName: extracted.supplierName.value,
            refNumber: inv,
            amountKes: total,
            retentionClass: "TAX_5Y",
            ocrRawJson: JSON.stringify(extracted),
            ocrMinConfidence: minConf,
            ocrReviewStatus: extracted.requiresHumanReview ? "PENDING_REVIEW" : "VERIFIED",
            uploadedBy: actor.id,
          });
          return json({ extracted, document: doc });
        }
        if (body.action === "VERIFY_OCR") {
          await env.DB.prepare("UPDATE Document SET ocrReviewStatus = 'VERIFIED' WHERE id = ?").bind(String(body.documentId)).run();
          return json({ ok: true });
        }
      }
    }

    // 8. PAYROLL & HR
    if (subPath === "payroll") {
      const exportType = url.searchParams.get("export");
      const runId = url.searchParams.get("runId");
      if (method === "GET" && exportType && runId) {
        const run = await env.DB.prepare("SELECT * FROM PayrollRun WHERE id = ?").bind(runId).first<Record<string, unknown>>();
        const { results: lines } = await env.DB.prepare(
          `SELECT pl.*, e.empNo, e.fullName, e.bankCode FROM PayrollLine pl JOIN Employee e ON e.id = pl.employeeId WHERE pl.payrollRunId = ?`
        )
          .bind(runId)
          .all<Record<string, unknown>>();
        const ym = toIso(run!.payrollMonth).slice(0, 7);
        if (exportType === "p10") {
          const csv = [
            "EmpNo,EmployeeName,BasicPay,Overtime,GrossPay,NSSF_Emp,SHIF,AHL_Emp,TaxablePay,GrossPAYE,PersonalRelief,NetPAYE",
            ...lines.map((l) =>
              `${l.empNo},"${l.fullName}",${Number(l.basicPayKes).toFixed(2)},${Number(l.overtimePayKes).toFixed(2)},${Number(l.grossPayKes).toFixed(2)},${Number(l.nssfEmpKes).toFixed(2)},${Number(l.shifKes).toFixed(2)},${Number(l.ahlEmpKes).toFixed(2)},${Number(l.taxablePayKes).toFixed(2)},${Number(l.payeGrossKes).toFixed(2)},${Number(l.personalReliefKes).toFixed(2)},${Number(l.payeNetKes).toFixed(2)}`
            ),
          ].join("\n");
          return new Response(csv, {
            headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="KRA_P10_${ym}.csv"` },
          });
        }
        const bankCsv = [
          "EmpNo,EmployeeName,BankCode,NetPay_KES",
          ...lines.map((l) => `${l.empNo},"${l.fullName}",${l.bankCode || "01"},${Number(l.netPayKes).toFixed(2)}`),
        ].join("\n");
        return new Response(bankCsv, {
          headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="Bank_EFT_${ym}.csv"` },
        });
      }

      if (method === "GET") {
        const [employees, timesheets, runs, rates, contracts] = await Promise.all([
          env.DB.prepare("SELECT e.*, l.name as locName FROM Employee e JOIN Location l ON l.id = e.locationId ORDER BY e.empNo ASC").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT t.*, e.empNo, e.fullName FROM TimesheetEntry t JOIN Employee e ON e.id = t.employeeId ORDER BY t.workDate DESC LIMIT 40").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM PayrollRun ORDER BY payrollMonth DESC").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM StatutoryRateTable ORDER BY statutoryType ASC, effectiveFrom DESC").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM EmploymentContract").all<Record<string, unknown>>(),
        ]);
        const contractMap = new Map<string, Array<Record<string, unknown>>>();
        for (const c of contracts.results) {
          const arr = contractMap.get(String(c.employeeId)) ?? [];
          arr.push({ contractType: c.contractType, endDate: c.endDate ? toIso(c.endDate) : null });
          contractMap.set(String(c.employeeId), arr);
        }
        return json({
          employees: employees.results.map((e) => ({
            id: e.id,
            empNo: e.empNo,
            fullName: e.fullName,
            payBasis: e.payBasis,
            baseRateKes: e.baseRateKes,
            nationalIdMasked: maskPii(String(e.nationalIdEnc), env, 3),
            kraPinMasked: maskPii(String(e.kraPinEnc), env, 4),
            bankAcctMasked: e.bankAcctEnc ? maskPii(String(e.bankAcctEnc), env, 4) : "****",
            location: { name: e.locName },
            contracts: contractMap.get(String(e.id)) ?? [],
          })),
          timesheets: timesheets.results.map((t) => ({
            ...t,
            workDate: toIso(t.workDate),
            employee: { empNo: t.empNo, fullName: t.fullName },
          })),
          runs: runs.results.map((r) => ({ ...r, payrollMonth: toIso(r.payrollMonth), lines: [] })),
          rates: rates.results.map((r) => ({
            ...r,
            effectiveFrom: toIso(r.effectiveFrom),
            effectiveTo: r.effectiveTo ? toIso(r.effectiveTo) : null,
          })),
        });
      }

      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "RUN_PAYROLL") {
          const yr = Number(body.yearNum);
          const mon = Number(body.monthNum);
          const payDate = new Date(Date.UTC(yr, mon - 1, 28));
          const monthStartMs = Date.UTC(yr, mon - 1, 1);
          const rates = await getEffectiveRatesD1(env, payDate.getTime());
          const { results: emps } = await env.DB.prepare("SELECT * FROM Employee WHERE status = 'ACTIVE'").all<Record<string, unknown>>();
          const adminLoc = await env.DB.prepare("SELECT id FROM Location WHERE type = 'ADMIN' LIMIT 1").first<{ id: string }>();
          const fy = await env.DB.prepare("SELECT * FROM FinancialYear WHERE startDate <= ? AND endDate >= ? LIMIT 1")
            .bind(payDate.getTime(), payDate.getTime())
            .first<{ id: string }>();
          let fp = await env.DB.prepare("SELECT * FROM FiscalPeriod WHERE fyId = ? AND yearNum = ? AND monthNum = ?")
            .bind(fy!.id, yr, mon)
            .first<{ id: string; status: string }>();
          if (!fp) {
            const fpid = uid("fp");
            await env.DB.prepare("INSERT INTO FiscalPeriod (id, fyId, yearNum, monthNum, quarterNum, status) VALUES (?, ?, ?, ?, ?, 'OPEN')")
              .bind(fpid, fy!.id, yr, mon, Math.floor((mon - 1) / 3) + 1)
              .run();
            fp = { id: fpid, status: "OPEN" };
          }
          if (fp.status !== "OPEN") return json({ error: `Period ${yr}-${mon} is ${fp.status}.` }, 400);

          let tGross = 0, tPaye = 0, tNssf = 0, tShif = 0, tAhl = 0, tNita = 0, tNet = 0;
          const runId = uid("pr");
          const linesToInsert: Array<{ emp: Record<string, unknown>; c: ReturnType<typeof calculateEmployeePayroll> }> = [];
          for (const emp of emps) {
            const basic = emp.payBasis === "HOURLY" ? Number(emp.baseRateKes) * 160 : Number(emp.baseRateKes);
            const c = calculateEmployeePayroll(basic, 0, rates);
            tGross = round2(tGross + c.grossPayKes);
            tPaye = round2(tPaye + c.payeNetKes);
            tNssf = round2(tNssf + c.nssfEmpKes);
            tShif = round2(tShif + c.shifKes);
            tAhl = round2(tAhl + c.ahlEmpKes);
            tNita = round2(tNita + c.nitaKes);
            tNet = round2(tNet + c.netPayKes);
            linesToInsert.push({ emp, c });
          }

          const je = await postJournalEntryD1(env, {
            txDate: payDate,
            locationId: adminLoc!.id,
            categoryCode: "EMP_PAYROLL",
            sourceModule: "PAYROLL",
            sourceDocId: runId,
            description: `Monthly Payroll Run ${yr}-${String(mon).padStart(2, "0")}`,
            createdBy: actor.id,
            lines: [
              { glCode: "5210", debitKes: round2(tGross + tNssf + tAhl + tNita) },
              { glCode: "2210", creditKes: tPaye },
              { glCode: "2220", creditKes: round2(tNssf * 2) },
              { glCode: "2230", creditKes: tShif },
              { glCode: "2240", creditKes: round2(tAhl * 2) },
              { glCode: "2250", creditKes: tNita },
              { glCode: "2260", creditKes: tNet },
            ],
          });
          await env.DB.prepare(
            `INSERT INTO PayrollRun (id, payrollMonth, fiscalPeriodId, status, totalGrossKes, totalPayeKes, totalNssfEmpKes, totalNssfErKes, totalShifKes, totalAhlEmpKes, totalAhlErKes, totalNitaKes, totalNetPayKes, journalId, approvedBy, createdAt)
             VALUES (?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(runId, monthStartMs, fp.id, tGross, tPaye, tNssf, tNssf, tShif, tAhl, tAhl, tNita, tNet, je.id, actor.id, Date.now())
            .run();
          for (const item of linesToInsert) {
            await env.DB.prepare(
              `INSERT INTO PayrollLine (id, payrollRunId, employeeId, locationId, basicPayKes, overtimePayKes, allowancesKes, grossPayKes, nssfEmpKes, nssfErKes, shifKes, ahlEmpKes, ahlErKes, nitaKes, taxablePayKes, payeGrossKes, personalReliefKes, payeNetKes, otherDeductionsKes, netPayKes, rateSnapshotJson)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
            )
              .bind(
                uid("pl"), runId, item.emp.id, item.emp.locationId, item.c.basicPayKes, item.c.overtimePayKes,
                item.c.grossPayKes, item.c.nssfEmpKes, item.c.nssfErKes, item.c.shifKes, item.c.ahlEmpKes, item.c.ahlErKes,
                item.c.nitaKes, item.c.taxablePayKes, item.c.payeGrossKes, item.c.personalReliefKes, item.c.payeNetKes,
                item.c.netPayKes, JSON.stringify(rates)
              )
              .run();
          }
          return json({ run: { id: runId, totalGrossKes: tGross, totalPayeKes: tPaye, totalNetPayKes: tNet } });
        }
        if (body.action === "IMPORT_TIMESHEETS") {
          const lines = String(body.rawText || "").split(/\r?\n/);
          let created = 0;
          for (const line of lines) {
            const parts = line.split(/[,\t|]+/).map((p) => p.trim());
            if (parts.length < 3) continue;
            const emp = await env.DB.prepare("SELECT * FROM Employee WHERE empNo = ?").bind(parts[0].toUpperCase()).first<Record<string, unknown>>();
            if (!emp) continue;
            await env.DB.prepare(
              `INSERT INTO TimesheetEntry (id, employeeId, locationId, workDate, regularHours, ot15Hours, ot20Hours, source, ocrConfidence, status, approvedBy)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'OCR_SCAN', 0.96, 'APPROVED', ?)`
            )
              .bind(uid("ts"), emp.id, emp.locationId, new Date(`${parts[1]}T00:00:00Z`).getTime(), Number(parts[2]), Number(parts[3] || 0), Number(parts[4] || 0), actor.id)
              .run();
            created++;
          }
          return json({ parsed: created, created });
        }
      }
    }

    // 9. ASSETS
    if (subPath === "assets") {
      if (method === "GET") {
        const [assets, locations, periods, deprs] = await Promise.all([
          env.DB.prepare("SELECT fa.*, l.name as locName FROM FixedAsset fa JOIN Location l ON l.id = fa.locationId ORDER BY fa.assetTag ASC").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM Location ORDER BY code ASC").all(),
          env.DB.prepare("SELECT * FROM FiscalPeriod WHERE status = 'OPEN' ORDER BY yearNum DESC, monthNum DESC").all(),
          env.DB.prepare("SELECT * FROM AssetDepreciation").all<Record<string, unknown>>(),
        ]);
        const deprMap = new Map<string, Array<Record<string, unknown>>>();
        for (const d of deprs.results) {
          const arr = deprMap.get(String(d.assetId)) ?? [];
          arr.push(d);
          deprMap.set(String(d.assetId), arr);
        }
        return json({
          assets: assets.results.map((a) => ({
            ...a,
            purchaseDate: toIso(a.purchaseDate),
            location: { name: a.locName },
            depreciations: deprMap.get(String(a.id)) ?? [],
          })),
          locations: locations.results,
          periods: periods.results,
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "ADD_ASSET") {
          const pDate = new Date(String(body.purchaseDate));
          const cost = round2(Number(body.purchaseCostKes));
          const assetId = uid("fa");
          await env.DB.prepare(
            `INSERT INTO FixedAsset (id, assetTag, name, assetClass, locationId, purchaseDate, purchaseCostKes, residualValueKes, deprMethod, bookDeprRatePct, kraWearTearPct, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'STRAIGHT_LINE', ?, ?, 'ACTIVE')`
          )
            .bind(assetId, String(body.assetTag), String(body.name), String(body.assetClass || "MACHINERY"), String(body.locationId), pDate.getTime(), cost, Number(body.residualValueKes || 0), Number(body.bookDeprRatePct || 12.5), Number(body.kraWearTearPct || 10))
            .run();
          await postJournalEntryD1(env, {
            txDate: pDate,
            locationId: String(body.locationId),
            categoryCode: "ASSET_CAPEX",
            sourceModule: "ASSET",
            sourceDocId: assetId,
            description: `Fixed Asset Purchase: ${body.assetTag} ${body.name}`,
            createdBy: actor.id,
            lines: [
              { glCode: body.assetClass === "VEHICLES" ? "1520" : "1510", debitKes: cost },
              { glCode: "1020", creditKes: cost },
            ],
          });
          return json({ asset: { id: assetId } });
        }
        if (body.action === "RUN_DEPRECIATION") {
          const period = await env.DB.prepare("SELECT * FROM FiscalPeriod WHERE id = ?").bind(String(body.fiscalPeriodId)).first<{ id: string; yearNum: number; monthNum: number; status: string }>();
          if (!period || period.status !== "OPEN") return json({ error: "Period locked" }, 400);
          const { results: assets } = await env.DB.prepare("SELECT * FROM FixedAsset WHERE status = 'ACTIVE'").all<Record<string, unknown>>();
          let posted = 0;
          for (const a of assets) {
            const exists = await env.DB.prepare("SELECT id FROM AssetDepreciation WHERE assetId = ? AND fiscalPeriodId = ?").bind(a.id, period.id).first();
            if (exists) continue;
            const depr = round2(((Number(a.purchaseCostKes) - Number(a.residualValueKes)) * (Number(a.bookDeprRatePct) / 100)) / 12);
            if (depr <= 0) continue;
            const je = await postJournalEntryD1(env, {
              txDate: new Date(Date.UTC(period.yearNum, period.monthNum - 1, 28)),
              locationId: String(a.locationId),
              categoryCode: "ASSET_CAPEX",
              sourceModule: "ASSET",
              sourceDocId: String(a.id),
              description: `Monthly Depreciation ${period.yearNum}-${period.monthNum} — ${a.assetTag}`,
              createdBy: actor.id,
              lines: [{ glCode: "5380", debitKes: depr }, { glCode: "1590", creditKes: depr }],
            });
            await env.DB.prepare(
              `INSERT INTO AssetDepreciation (id, assetId, fiscalPeriodId, bookDeprKes, accumDeprKes, nbvKes, journalId) VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(uid("ad"), a.id, period.id, depr, depr, round2(Number(a.purchaseCostKes) - depr), je.id)
              .run();
            posted++;
          }
          return json({ posted });
        }
      }
    }

    // 10. BANKING & CHECKLISTS
    if (subPath === "banking") {
      if (method === "GET") {
        const [statements, periods, checklists] = await Promise.all([
          env.DB.prepare(
            `SELECT bs.*, je.entryNo as matchedEntryNo FROM BankStatement bs LEFT JOIN JournalEntry je ON je.id = bs.matchedJeId ORDER BY bs.txDate DESC LIMIT 100`
          ).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM FiscalPeriod ORDER BY yearNum DESC, monthNum DESC").all(),
          env.DB.prepare("SELECT * FROM ClosingChecklist ORDER BY cadence ASC, taskCode ASC").all<Record<string, unknown>>(),
        ]);
        return json({
          statements: statements.results.map((s) => ({
            ...s,
            txDate: toIso(s.txDate),
            matchedJe: s.matchedEntryNo ? { entryNo: s.matchedEntryNo } : null,
          })),
          periods: periods.results,
          checklists: checklists.results.map((c) => ({ ...c, isCompleted: toBool(c.isCompleted) })),
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "IMPORT_BANK_CSV") {
          const bankGl = await env.DB.prepare("SELECT id FROM GlAccount WHERE code = '1020'").first<{ id: string }>();
          let imported = 0;
          for (const row of String(body.csvText || "").split(/\r?\n/)) {
            if (!row.trim() || row.toLowerCase().startsWith("date")) continue;
            const [dStr, ref, desc, dr = "0", cr = "0"] = row.split(",").map((x) => x.trim());
            await env.DB.prepare(
              `INSERT INTO BankStatement (id, bankAccountGlId, txDate, reference, description, debitKes, creditKes, reconStatus)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'UNRECONCILED')`
            )
              .bind(uid("bs"), bankGl!.id, new Date(dStr).getTime(), ref || null, desc, Number(dr) || 0, Number(cr) || 0)
              .run();
            imported++;
          }
          return json({ imported });
        }
        if (body.action === "AUTO_RECONCILE") {
          const { results: unrec } = await env.DB.prepare("SELECT * FROM BankStatement WHERE reconStatus = 'UNRECONCILED'").all<Record<string, unknown>>();
          const { results: glLines } = await env.DB.prepare(
            `SELECT jl.journalId, jl.debitKes, jl.creditKes FROM JournalLine jl JOIN GlAccount ga ON ga.id = jl.glAccountId WHERE ga.code IN ('1020', '1030')`
          ).all<Record<string, unknown>>();
          let matched = 0;
          for (const st of unrec) {
            const amt = Number(st.debitKes) > 0 ? Number(st.debitKes) : Number(st.creditKes);
            const hit = glLines.find((l) => Math.abs((Number(l.debitKes) > 0 ? Number(l.debitKes) : Number(l.creditKes)) - amt) < 1);
            if (hit) {
              await env.DB.prepare("UPDATE BankStatement SET reconStatus = 'MATCHED', matchedJeId = ? WHERE id = ?").bind(hit.journalId, st.id).run();
              matched++;
            }
          }
          return json({ checked: unrec.length, matched });
        }
        if (body.action === "MANUAL_MATCH") {
          await env.DB.prepare("UPDATE BankStatement SET reconStatus = 'MATCHED' WHERE id = ?").bind(String(body.statementId)).run();
          return json({ ok: true });
        }
        if (body.action === "TOGGLE_CHECKLIST") {
          await env.DB.prepare("UPDATE ClosingChecklist SET isCompleted = ?, completedBy = ?, completedAt = ? WHERE id = ?")
            .bind(body.isCompleted ? 1 : 0, body.isCompleted ? actor.id : null, body.isCompleted ? Date.now() : null, String(body.checklistId))
            .run();
          return json({ ok: true });
        }
        if (body.action === "LOCK_PERIOD") {
          await env.DB.prepare("UPDATE FiscalPeriod SET status = 'LOCKED', lockedBy = ?, lockedAt = ? WHERE id = ?")
            .bind(actor.id, Date.now(), String(body.fiscalPeriodId))
            .run();
          return json({ ok: true });
        }
      }
    }

    // 11. eTIMS HUB
    if (subPath === "etims") {
      if (method === "GET") {
        const year = Number(url.searchParams.get("year") || 2026);
        const month = Number(url.searchParams.get("month") || 11);
        const startMs = Date.UTC(year, month - 1, 1);
        const endMs = Date.UTC(year, month, 0, 23, 59, 59);

        const [devices, queue, sales, purchases, etimsPurchases, filings] = await Promise.all([
          env.DB.prepare("SELECT d.*, l.name as locName FROM EtimsDevice d JOIN Location l ON l.id = d.locationId").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT q.*, d.dvcSrlNo, d.mode FROM EtimsSubmissionQueue q JOIN EtimsDevice d ON d.id = q.etimsDeviceId ORDER BY q.createdAt DESC LIMIT 40").all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM SalesInvoice WHERE txDate >= ? AND txDate <= ?").bind(startMs, endMs).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM PurchaseExpense WHERE txDate >= ? AND txDate <= ? AND paymentStatus != 'REVERSED'").bind(startMs, endMs).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM EtimsPurchaseSync WHERE txDate >= ? AND txDate <= ?").bind(startMs, endMs).all<Record<string, unknown>>(),
          env.DB.prepare("SELECT * FROM TaxFiling ORDER BY dueDate DESC").all<Record<string, unknown>>(),
        ]);

        const matchedSales = sales.results.filter((s) => s.etimsStatus === "SUBMITTED");
        const unsubmittedSales = sales.results.filter((s) => s.etimsStatus === "FAILED" || s.etimsStatus === "PENDING");
        const signedLocal = sales.results.filter((s) => s.etimsStatus === "SIGNED_LOCAL");

        const syncSet = new Set(etimsPurchases.results.map((ep) => ep.supplierEtimsInvNo));
        const missingEtimsExpenses = purchases.results.filter((p) => !p.supplierEtimsInvNo && p.exemptionCode === "NONE");
        const bookedSet = new Set(purchases.results.map((p) => p.supplierEtimsInvNo).filter(Boolean));
        const inEtimsMissingInBooks = etimsPurchases.results.filter((ep) => !bookedSet.has(ep.supplierEtimsInvNo));

        return json({
          devices: devices.results.map((d) => ({
            ...d,
            simulateOutage: toBool(d.simulateOutage),
            lastSyncAt: d.lastSyncAt ? toIso(d.lastSyncAt) : null,
            location: { name: d.locName },
          })),
          queue: queue.results.map((q) => ({ ...q, etimsDevice: { dvcSrlNo: q.dvcSrlNo, mode: q.mode } })),
          reconciliation: {
            period: `${year}-${String(month).padStart(2, "0")}`,
            salesSummary: {
              totalBooksKes: round2(sales.results.reduce((s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -Number(r.totalAmountKes) : Number(r.totalAmountKes)), 0)),
              totalEtimsSubmittedKes: round2(matchedSales.reduce((s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -Number(r.totalAmountKes) : Number(r.totalAmountKes)), 0)),
              matchedCount: matchedSales.length,
              signedLocalCount: signedLocal.length,
              unsubmittedCount: unsubmittedSales.length,
            },
            purchaseSummary: {
              matchedCount: syncSet.size - inEtimsMissingInBooks.length,
              missingEtimsInBooksCount: missingEtimsExpenses.length,
              inEtimsMissingInBooksCount: inEtimsMissingInBooks.length,
              missingEtimsExpenses,
              inEtimsMissingInBooks,
            },
          },
          filings: filings.results.map((f) => ({ ...f, periodStart: toIso(f.periodStart), dueDate: toIso(f.dueDate) })),
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "TOGGLE_OUTAGE") {
          await env.DB.prepare("UPDATE EtimsDevice SET simulateOutage = ? WHERE id = ?")
            .bind(body.simulateOutage ? 1 : 0, String(body.deviceId))
            .run();
          return json({ ok: true });
        }
        if (body.action === "RETRY_QUEUE") {
          const { results: pending } = await env.DB.prepare(
            "SELECT q.*, d.simulateOutage FROM EtimsSubmissionQueue q JOIN EtimsDevice d ON d.id = q.etimsDeviceId WHERE q.status IN ('QUEUED', 'RETRYING')"
          ).all<Record<string, unknown>>();
          let succeeded = 0;
          for (const q of pending) {
            if (toBool(q.simulateOutage)) continue;
            if (q.payloadType === "SALE" || q.payloadType === "CREDIT_NOTE") {
              const inv = await env.DB.prepare("SELECT * FROM SalesInvoice WHERE id = ?").bind(q.sourceRecordId).first<Record<string, unknown>>();
              if (inv) {
                const s = await signWithEtimsDeviceD1(env, { deviceId: String(q.etimsDeviceId), invoiceNo: String(inv.invoiceNo), invoiceType: String(inv.invoiceType), totalAmountKes: Number(inv.totalAmountKes) });
                if (s.signed) {
                  await env.DB.prepare("UPDATE SalesInvoice SET etimsStatus = ?, etimsRcptNo = ?, etimsCuInvNo = ?, etimsSignature = ?, etimsQrData = ?, etimsSignedAt = ? WHERE id = ?")
                    .bind(s.status, s.rcptNo, s.cuInvNo, s.signature, s.qrData, s.signedAt, inv.id)
                    .run();
                }
              }
            }
            await env.DB.prepare("UPDATE EtimsSubmissionQueue SET status = 'SUCCEEDED', lastError = NULL WHERE id = ?").bind(q.id).run();
            succeeded++;
          }
          return json({ processed: pending.length, succeeded });
        }
      }
    }

    // 12. ARCHIVE & RETENTION
    if (subPath === "archive") {
      if (method === "GET") {
        const q = url.searchParams.get("q")?.trim();
        let sql = "SELECT * FROM Document WHERE 1=1";
        const binds: unknown[] = [];
        if (q) {
          sql += " AND (virtualPath LIKE ? OR counterpartyName LIKE ? OR refNumber LIKE ? OR docType LIKE ?)";
          const like = `%${q}%`;
          binds.push(like, like, like, like);
        }
        sql += " ORDER BY txDate DESC, createdAt DESC LIMIT 250";
        const { results: docs } = await env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>();
        return json({
          documents: docs.map((d) => ({
            ...d,
            txDate: toIso(d.txDate),
            retainUntilDate: d.retainUntilDate ? toIso(d.retainUntilDate) : null,
            legalHold: toBool(d.legalHold),
          })),
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "LEGAL_HOLD") {
          await env.DB.prepare("UPDATE Document SET legalHold = ?, legalHoldReason = ? WHERE id = ?")
            .bind(body.legalHold ? 1 : 0, body.legalHold ? String(body.reason || "Legal Hold") : null, String(body.documentId))
            .run();
          await writeAuditD1(env, { actorUserId: actor.id, tableName: "Document", recordId: String(body.documentId), action: "UPDATE", reason: String(body.reason || "Legal Hold") });
          return json({ ok: true });
        }
        if (body.action === "APPROVE_ARCHIVE") {
          const doc = await env.DB.prepare("SELECT * FROM Document WHERE id = ?").bind(String(body.documentId)).first<Record<string, unknown>>();
          if (!doc) return json({ error: "Document not found" }, 404);
          if (toBool(doc.legalHold)) return json({ error: `Archival blocked: Document is under LEGAL HOLD (${doc.legalHoldReason}).` }, 400);
          if (doc.retentionClass === "PERMANENT_CONSTITUTIONAL") return json({ error: "Permanent constitutional documents cannot be archived." }, 400);
          if (!doc.retainUntilDate || Date.now() <= Number(doc.retainUntilDate)) {
            return json({ error: `Retention period has not expired. Retain until ${doc.retainUntilDate ? toIso(doc.retainUntilDate).slice(0, 10) : "TBD"}.` }, 400);
          }
          await env.DB.prepare("UPDATE Document SET archiveStatus = 'ARCHIVED', archiveApprovedBy = ? WHERE id = ?").bind(actor.id, doc.id).run();
          return json({ ok: true });
        }
      }
    }

    // 13. KRA PACK & AUDIT MODE
    if (subPath === "kra-pack") {
      const year = Number(url.searchParams.get("year") || 2025);
      if (method === "GET") {
        if (url.searchParams.get("format") === "zip") {
          const zipBytes = await generateKraYearPackZipD1(env, year);
          return new Response(zipBytes as unknown as BodyInit, {
            status: 200,
            headers: {
              "Content-Type": "application/zip",
              "Content-Disposition": `attachment; filename="KRA_Records_Pack_FY${year}.zip"`,
            },
          });
        }
        return json(await buildKraYearPackD1(env, year));
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        const fy = await env.DB.prepare("SELECT id FROM FinancialYear WHERE label = ?").bind(`FY${Number(body.year || 2025)}`).first<{ id: string }>();
        const id = uid("adn");
        await env.DB.prepare(
          `INSERT INTO AuditDiscrepancyNote (id, financialYearId, sectionCode, issueSummary, staffExplanation, resolutionStatus, annotatedBy, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(id, fy!.id, String(body.sectionCode || "00_General"), String(body.issueSummary), String(body.staffExplanation || ""), String(body.resolutionStatus || "EXPLAINED"), actor.id, Date.now())
          .run();
        return json({ note: { id } });
      }
    }

    // 14. REPORTS
    if (subPath === "reports" && method === "GET") {
      const [trialBalance, profitAndLoss, balanceSheet, vatSummary, payeRuns, stockRows, salesLines, expenses, customers, suppliers] = await Promise.all([
        getTrialBalanceD1(env),
        getProfitAndLossD1(env),
        getBalanceSheetD1(env),
        getVatSummaryD1(env),
        env.DB.prepare("SELECT * FROM PayrollRun ORDER BY payrollMonth DESC").all<Record<string, unknown>>(),
        env.DB.prepare(
          `SELECT i.sku, i.name as itemName, l.name as locationName, COALESCE(SUM(sm.qtyDelta),0) as qtyOnHand, COALESCE(SUM(sm.totalCostKes),0) as valueKes
           FROM StockMovement sm JOIN Item i ON i.id = sm.itemId JOIN Location l ON l.id = sm.locationId GROUP BY sm.itemId, sm.locationId`
        ).all<Record<string, unknown>>(),
        env.DB.prepare(
          `SELECT i.name as product, l.name as location, si.invoiceType, sil.qty, sil.lineTotalKes
           FROM SalesInvoiceLine sil JOIN SalesInvoice si ON si.id = sil.salesInvoiceId JOIN Item i ON i.id = sil.itemId JOIN Location l ON l.id = si.locationId`
        ).all<Record<string, unknown>>(),
        env.DB.prepare(
          `SELECT tc.name as category, l.name as location, pe.isTaxDeductible, pe.totalAmountKes
           FROM PurchaseExpense pe JOIN TransactionCategory tc ON tc.id = pe.categoryId JOIN Location l ON l.id = pe.locationId WHERE pe.paymentStatus != 'REVERSED'`
        ).all<Record<string, unknown>>(),
        env.DB.prepare("SELECT * FROM Customer WHERE customerType != 'WALK_IN'").all<Record<string, unknown>>(),
        env.DB.prepare("SELECT * FROM Supplier").all<Record<string, unknown>>(),
      ]);

      const { results: cashLines } = await env.DB.prepare(
        `SELECT jl.debitKes, jl.creditKes, je.sourceModule FROM JournalLine jl JOIN GlAccount ga ON ga.id = jl.glAccountId JOIN JournalEntry je ON je.id = jl.journalId WHERE ga.code IN ('1010','1020','1030')`
      ).all<Record<string, unknown>>();
      let operatingInflow = 0, operatingOutflow = 0, investingNet = 0;
      for (const l of cashLines) {
        const net = round2(Number(l.debitKes) - Number(l.creditKes));
        if (l.sourceModule === "ASSET") investingNet = round2(investingNet + net);
        else if (net >= 0) operatingInflow = round2(operatingInflow + net);
        else operatingOutflow = round2(operatingOutflow + Math.abs(net));
      }

      const salesMap = new Map<string, { product: string; location: string; qty: number; totalKes: number }>();
      for (const s of salesLines.results) {
        const sign = s.invoiceType === "CREDIT_NOTE" ? -1 : 1;
        const key = `${s.product}|${s.location}`;
        const cur = salesMap.get(key) ?? { product: String(s.product), location: String(s.location), qty: 0, totalKes: 0 };
        cur.qty = round2(cur.qty + sign * Number(s.qty));
        cur.totalKes = round2(cur.totalKes + sign * Number(s.lineTotalKes));
        salesMap.set(key, cur);
      }

      const expMap = new Map<string, { category: string; location: string; deductibleKes: number; nonDeductibleKes: number }>();
      for (const e of expenses.results) {
        const key = `${e.category}|${e.location}`;
        const cur = expMap.get(key) ?? { category: String(e.category), location: String(e.location), deductibleKes: 0, nonDeductibleKes: 0 };
        if (toBool(e.isTaxDeductible)) cur.deductibleKes = round2(cur.deductibleKes + Number(e.totalAmountKes));
        else cur.nonDeductibleKes = round2(cur.nonDeductibleKes + Number(e.totalAmountKes));
        expMap.set(key, cur);
      }

      const { results: allInvs } = await env.DB.prepare("SELECT customerId, invoiceType, totalAmountKes, amountPaidKes FROM SalesInvoice").all<Record<string, unknown>>();
      const customerStatements = customers.results.map((c) => {
        const cInvs = allInvs.filter((i) => i.customerId === c.id);
        return {
          name: c.name,
          kraPin: c.kraPin,
          invoicedKes: round2(cInvs.filter((i) => i.invoiceType !== "CREDIT_NOTE").reduce((s, i) => s + Number(i.totalAmountKes), 0)),
          paidAndCreditedKes: round2(cInvs.reduce((s, i) => s + Number(i.amountPaidKes), 0)),
          balanceKes: round2(cInvs.filter((i) => i.invoiceType === "INVOICE").reduce((s, i) => s + (Number(i.totalAmountKes) - Number(i.amountPaidKes)), 0)),
        };
      });

      const { results: allPe } = await env.DB.prepare("SELECT supplierId, totalAmountKes, paymentStatus FROM PurchaseExpense").all<Record<string, unknown>>();
      const supplierStatements = suppliers.results.map((s) => {
        const sPe = allPe.filter((p) => p.supplierId === s.id);
        return {
          name: s.name,
          kraPin: s.kraPin,
          totalBilledKes: round2(sPe.reduce((sum, p) => sum + Number(p.totalAmountKes), 0)),
          unpaidKes: round2(sPe.filter((p) => p.paymentStatus !== "PAID").reduce((sum, p) => sum + Number(p.totalAmountKes), 0)),
        };
      });

      return json({
        trialBalance,
        profitAndLoss,
        balanceSheet,
        cashFlow: {
          operatingInflow,
          operatingOutflow,
          netOperating: round2(operatingInflow - operatingOutflow),
          investingNet,
          financingNet: 0,
          netCashMovement: round2(operatingInflow - operatingOutflow + investingNet),
        },
        vatSummary,
        payeSummary: payeRuns.results.map((r) => ({ ...r, payrollMonth: toIso(r.payrollMonth) })),
        stockValuation: stockRows.results,
        salesByProduct: Array.from(salesMap.values()),
        expenseByCategory: Array.from(expMap.values()),
        customerStatements,
        supplierStatements,
      });
    }

    // 15. SETTINGS
    if (subPath === "settings") {
      if (method === "GET") {
        const [users, sessions] = await Promise.all([
          env.DB.prepare("SELECT id, fullName, email, role, mfaEnabled, isActive FROM User ORDER BY createdAt ASC").all<Record<string, unknown>>(),
          env.DB.prepare(
            `SELECT s.*, u.fullName, u.role FROM UserSession s JOIN User u ON u.id = s.userId ORDER BY s.loginAt DESC LIMIT 30`
          ).all<Record<string, unknown>>(),
        ]);
        return json({
          users: users.results.map((u) => ({ ...u, mfaEnabled: toBool(u.mfaEnabled), isActive: toBool(u.isActive) })),
          sessions: sessions.results.map((s) => ({ ...s, loginAt: toIso(s.loginAt), user: { fullName: s.fullName, role: s.role } })),
        });
      }
      if (method === "POST") {
        const actor = await getActorD1(request, env);
        assertWritable(actor.role);
        const body = (await request.json()) as Record<string, unknown>;
        if (body.action === "VERIFY_BACKUP_RESTORE") {
          const tb = await getTrialBalanceD1(env);
          await writeAuditD1(env, { actorUserId: actor.id, tableName: "SystemBackup", recordId: `RESTORE-${Date.now()}`, action: "APPROVE", newValue: { tbBalanced: tb.totals.isBalanced } });
          return json({ ok: true, verifiedAt: new Date().toISOString(), tbBalanced: tb.totals.isBalanced });
        }
        if (body.action === "IMPORT_STOCK_CSV") {
          let imported = 0;
          for (const row of String(body.csvText || "").split(/\r?\n/)) {
            if (!row.trim() || row.toLowerCase().startsWith("sku")) continue;
            const [sku, locCode, qStr, cStr] = row.split(",").map((x) => x.trim());
            const it = await env.DB.prepare("SELECT id FROM Item WHERE sku = ?").bind(sku).first<{ id: string }>();
            const loc = await env.DB.prepare("SELECT id FROM Location WHERE code = ?").bind(locCode).first<{ id: string }>();
            if (!it || !loc) continue;
            await env.DB.prepare(
              `INSERT INTO StockMovement (id, txDate, itemId, locationId, movementType, qtyDelta, unitCostKes, totalCostKes, refDocType, refDocId, etimsSynced, createdAt)
               VALUES (?, ?, ?, ?, 'GRN_IN', ?, ?, ?, 'OPENING_STOCK', ?, 0, ?)`
            )
              .bind(uid("sm"), Date.now(), it.id, loc.id, Number(qStr), Number(cStr), round2(Number(qStr) * Number(cStr)), `OPEN-${sku}`, Date.now())
              .run();
            imported++;
          }
          return json({ imported });
        }
        if (body.action === "IMPORT_EMPLOYEES_CSV") {
          const fac = await env.DB.prepare("SELECT id FROM Location WHERE type = 'FACTORY' LIMIT 1").first<{ id: string }>();
          let imported = 0;
          for (const row of String(body.csvText || "").split(/\r?\n/)) {
            if (!row.trim() || row.toLowerCase().startsWith("emp")) continue;
            const [empNo, fullName, nid, pin, basis = "MONTHLY", rate = "35000"] = row.split(",").map((x) => x.trim());
            const exists = await env.DB.prepare("SELECT id FROM Employee WHERE empNo = ?").bind(empNo).first();
            if (exists) continue;
            await env.DB.prepare(
              `INSERT INTO Employee (id, empNo, fullName, nationalIdEnc, kraPinEnc, locationId, payBasis, baseRateKes, hireDate, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
            )
              .bind(uid("emp"), empNo, fullName, encryptPii(nid, env), encryptPii(pin, env), fac!.id, basis, Number(rate), Date.now())
              .run();
            imported++;
          }
          return json({ imported });
        }
      }
    }

    return json({ error: `Not found: /api/${subPath}` }, 404);
  } catch (err) {
    return json({ error: (err as Error).message }, 500);
  }
}
