// Types for the F08 disposal dossier (Nghị định 320/2025/NĐ-CP and Thông tư 20/2026/TT-BTC).
// The dossier is the set of documents a business must keep to deduct a loss of expired or
// damaged goods from its corporate income tax.

/**
 * The legal basis the dossier states. Nghị định 320/2025/NĐ-CP replaced Thông tư 78/2014 and
 * Thông tư 96/2015 for the deductible loss of goods (Điều 9, khoản 2, điểm i7),
 * Thông tư 20/2026/TT-BTC khoản 9 Điều 3 điểm g lists the documents the dossier must hold, and
 * Thông tư 173/2013/TT-BTC lists the disposal methods.
 */
export const TAX_LEGISLATION =
  "Nghị định 320/2025/NĐ-CP Điều 9 khoản 2 điểm i7; Thông tư 20/2026/TT-BTC khoản 9 Điều 3 điểm g; " +
  "Thông tư 173/2013/TT-BTC Điều 4";

/**
 * The cause of the loss as stated in the dossier. EXPIRED is the natural biochemical change the tax
 * rules accept without further justification; DAMAGED, QUALITY_FAIL and OLD_STOCK need their own
 * justification in the dossier.
 */
export const SCRAP_CAUSE_CODES = ["EXPIRED", "OLD_STOCK", "DAMAGED", "QUALITY_FAIL"] as const;
export type ScrapCauseCode = (typeof SCRAP_CAUSE_CODES)[number];

/**
 * The causes an order may still carry although the shop may no longer pick them. An order raised
 * before a code was replaced keeps the code it was written with.
 */
export const LEGACY_SCRAP_CAUSE_CODES = ["DAMAGED_TRANSIT"] as const;
export type LegacyScrapCauseCode = (typeof LEGACY_SCRAP_CAUSE_CODES)[number];

/** Every cause an order may carry, the pickable ones and the ones that were taken off the list. */
export type AnyScrapCauseCode = ScrapCauseCode | LegacyScrapCauseCode;

/**
 * How the goods were destroyed. These are the methods the shop may pick.
 *
 * The list follows Điều 4 Thông tư 173/2013/TT-BTC: hủy đốt, hủy chôn, biện pháp cơ học và
 * hình thức khác theo quy định pháp luật (vứt rác).
 */
export const DISPOSAL_METHODS = [
  "INCINERATION",
  "BURIAL",
  "LANDFILL",
  "MECHANICAL",
] as const;
export type DisposalMethod = (typeof DISPOSAL_METHODS)[number];

/**
 * The methods an order may still carry although the shop may no longer pick them. An order raised
 * before a method was taken off the list keeps the method it was written with.
 */
export const LEGACY_DISPOSAL_METHODS = ["CHEMICAL", "CONTRACTOR"] as const;
export type LegacyDisposalMethod = (typeof LEGACY_DISPOSAL_METHODS)[number];

/** Every method an order may carry, the pickable ones and the ones that were taken off the list. */
export type AnyDisposalMethod = DisposalMethod | LegacyDisposalMethod;

/** Vietnamese labels, so the raw code never reaches the user. */
export const scrapCauseCodeLabel: Record<AnyScrapCauseCode, string> = {
  EXPIRED: "Hết hạn sử dụng",
  OLD_STOCK: "Tồn kho lâu ngày",
  DAMAGED: "Hư hỏng",
  QUALITY_FAIL: "Không đạt chất lượng",
  DAMAGED_TRANSIT: "Hư hỏng trong vận chuyển",
};

export const disposalMethodLabel: Record<AnyDisposalMethod, string> = {
  INCINERATION: "Đốt cháy",
  BURIAL: "Chôn lấp",
  LANDFILL: "Vứt rác",
  MECHANICAL: "Biện pháp cơ học",
  CHEMICAL: "Sử dụng hóa chất",
  CONTRACTOR: "Thuê đơn vị tiêu hủy",
};

/**
 * The label of the method an order carries. An order raised before a method was taken off the
 * list keeps the method it was written with, so the raw code is shown instead of nothing.
 */
export function disposalMethodText(method: string | null | undefined): string {
  if (!method) return "Chưa ghi nhận";
  return disposalMethodLabel[method as AnyDisposalMethod] ?? method;
}

/** The minimum number of witnesses the council must have. */
export const MIN_DISPOSAL_WITNESSES = 2;

/** One row of the bảng kê xuất nhập tồn that the tax dossier must carry. */
export interface DossierLedgerLine {
  date: string;
  transactionType: string;
  quantity: number;
  unitCost: number;
  totalValue: number;
  note: string;
}

/** The dossier as the backend assembles it. The frontend turns it into a printable PDF. */
export interface DisposalDossierReport {
  scrapCode: string;
  businessName: string;
  businessAddress: string | null;
  step1_council: {
    leader: string;
    accountant: string | null;
    createdDate: string | null;
  };
  step2_inspection: {
    productName: string;
    sku: string;
    lotNumber: string | null;
    expiryDate: string | null;
    quantity: number;
    unitCost: number;
    totalValue: number;
    /** The condition of the goods (the lot status). The cause of the loss is stated in step 3. */
    condition: string;
    createdDate: string | null;
  };
  step3_decision: {
    causeCode: ScrapCauseCode | null;
    /** The detail of the loss in the words of the staff. Null when the cause does not need one. */
    causeDetail: string | null;
    /** The method of the order. It may be one the shop can no longer pick, if the order was
     * raised before that method was taken off the list. */
    disposalMethod: AnyDisposalMethod | null;
    disposalLocation: string | null;
    approvedBy: string | null;
    approvedDate: string | null;
    witnesses: string[];
  };
  step4_execution: {
    status: string;
  };
  step5_disposal: {
    actualDate: string | null;
    confirmedBy: string | null;
  };
  step6_archive_bangke: {
    bangKeXuatNhapTon: DossierLedgerLine[];
  };
  tax_fields: {
    /** The tax code of the business that owns the order. Null when it was never recorded. */
    businessTaxCode: string | null;
    totalLossValue: number;
    compensatedAmount: number;
    /** The provision already set aside for this loss. The whole amount is subtracted. */
    provisionAmount: number;
    /** The loss that may be written off for tax: the loss, minus the compensation and the
     * provision that was already deducted before. */
    deductibleLoss: number;
    taxLegislation: string;
  };
}
