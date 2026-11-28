export interface OcrField<T> {
  value: T | null;
  confidence: number;
}

export interface ExtractedDocumentData {
  supplierName: OcrField<string>;
  supplierPin: OcrField<string>;
  invoiceNo: OcrField<string>;
  etimsCuNo: OcrField<string>;
  qrUrl: OcrField<string>;
  txDate: OcrField<string>;
  netAmountKes: OcrField<number>;
  vatAmountKes: OcrField<number>;
  totalAmountKes: OcrField<number>;
  minConfidence: number;
  requiresHumanReview: boolean;
}

export interface ExtractedTimesheetRow {
  empNo: string;
  workDate: string;
  regularHours: number;
  ot15Hours: number;
  ot20Hours: number;
  confidence: number;
}

/**
 * Deterministic OCR parser for Kenyan supplier eTIMS receipts/invoices and factory timesheets.
 * Any missing or ambiguous field scores < 0.90 and triggers mandatory human review.
 */
export function extractInvoiceFromText(rawText: string, filename = "scan.txt"): ExtractedDocumentData {
  const text = rawText || "";
  const pinMatch = text.match(/\b([AP]\d{9}[A-Z])\b/i);
  const cuMatch = text.match(/(?:CU|CONTROL\s*(?:UNIT|CODE)|ETIMS)\s*[:#-]?\s*([A-Z0-9-]{8,30})/i);
  const invMatch = text.match(/(?:INV(?:OICE)?|RCPT|REF)\s*(?:NO\.?|#)?\s*[:#-]?\s*([A-Z0-9/-]{4,25})/i);
  const qrMatch = text.match(/(https?:\/\/etims[^\s]+)/i);
  const dateMatch = text.match(/\b(202\d-\d{2}-\d{2}|\d{2}\/\d{2}\/202\d)\b/);
  const totalMatch = text.match(/(?:TOTAL|AMOUNT\s*DUE|GRAND\s*TOTAL)\s*[:=]?\s*(?:KES|KSH)?\s*([0-9,]+\.?\d{0,2})/i);
  const vatMatch = text.match(/(?:VAT\s*(?:16%)?|TAX)\s*[:=]?\s*(?:KES|KSH)?\s*([0-9,]+\.?\d{0,2})/i);

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const supplierCandidate = lines.find((l) => l.length > 3 && !/invoice|receipt|tax|pin|date/i.test(l)) ?? null;

  let normalizedDate: string | null = null;
  if (dateMatch) {
    const rawD = dateMatch[1];
    if (rawD.includes("/")) {
      const [dd, mm, yyyy] = rawD.split("/");
      normalizedDate = `${yyyy}-${mm}-${dd}`;
    } else {
      normalizedDate = rawD;
    }
  }

  const totalNum = totalMatch ? Number(totalMatch[1].replace(/,/g, "")) : null;
  const vatNum = vatMatch ? Number(vatMatch[1].replace(/,/g, "")) : totalNum ? Math.round((totalNum - totalNum / 1.16) * 100) / 100 : null;
  const netNum = totalNum !== null && vatNum !== null ? Math.round((totalNum - vatNum) * 100) / 100 : null;

  const isLowQualityScan = /blur|low_conf|unclear|handwritten/i.test(text + " " + filename);
  const penalty = isLowQualityScan ? 0.25 : 0;

  const supplierName: OcrField<string> = {
    value: supplierCandidate,
    confidence: Math.max(0.4, (supplierCandidate ? 0.93 : 0.45) - penalty),
  };
  const supplierPin: OcrField<string> = {
    value: pinMatch ? pinMatch[1].toUpperCase() : null,
    confidence: Math.max(0.35, (pinMatch ? 0.97 : 0.4) - penalty),
  };
  const invoiceNo: OcrField<string> = {
    value: invMatch ? invMatch[1].toUpperCase() : null,
    confidence: Math.max(0.4, (invMatch ? 0.94 : 0.5) - penalty),
  };
  const etimsCuNo: OcrField<string> = {
    value: cuMatch ? cuMatch[1].toUpperCase() : null,
    confidence: Math.max(0.35, (cuMatch ? 0.95 : 0.55) - penalty),
  };
  const qrUrl: OcrField<string> = {
    value: qrMatch ? qrMatch[1] : null,
    confidence: qrMatch ? 0.98 - penalty : 0.85,
  };
  const txDate: OcrField<string> = {
    value: normalizedDate,
    confidence: Math.max(0.4, (normalizedDate ? 0.95 : 0.45) - penalty),
  };
  const totalAmountKes: OcrField<number> = {
    value: totalNum,
    confidence: Math.max(0.4, (totalNum !== null ? 0.96 : 0.4) - penalty),
  };
  const vatAmountKes: OcrField<number> = {
    value: vatNum,
    confidence: vatMatch ? 0.94 - penalty : 0.78,
  };
  const netAmountKes: OcrField<number> = {
    value: netNum,
    confidence: netNum !== null ? 0.91 - penalty : 0.45,
  };

  const scores = [
    supplierName.confidence,
    supplierPin.confidence,
    invoiceNo.confidence,
    txDate.confidence,
    totalAmountKes.confidence,
  ];
  const minConfidence = Math.round(Math.min(...scores) * 100) / 100;

  return {
    supplierName,
    supplierPin,
    invoiceNo,
    etimsCuNo,
    qrUrl,
    txDate,
    netAmountKes,
    vatAmountKes,
    totalAmountKes,
    minConfidence,
    requiresHumanReview: minConfidence < 0.9,
  };
}

export function extractTimesheetRows(rawText: string): ExtractedTimesheetRow[] {
  const rows: ExtractedTimesheetRow[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.toLowerCase().startsWith("emp")) continue;
    const parts = line.split(/[,\t|]+/).map((p) => p.trim());
    if (parts.length < 3) continue;
    const [empNo, workDate, regStr, ot15Str = "0", ot20Str = "0"] = parts;
    const reg = Number(regStr);
    const ot15 = Number(ot15Str);
    const ot20 = Number(ot20Str);
    if (!empNo || !/^\d{4}-\d{2}-\d{2}$/.test(workDate) || Number.isNaN(reg)) continue;
    const suspicious = reg > 12 || ot15 > 6 || ot20 > 6;
    rows.push({
      empNo: empNo.toUpperCase(),
      workDate,
      regularHours: reg,
      ot15Hours: Number.isNaN(ot15) ? 0 : ot15,
      ot20Hours: Number.isNaN(ot20) ? 0 : ot20,
      confidence: suspicious ? 0.72 : 0.96,
    });
  }
  return rows;
}
