import { lockCostVariants, postInventoryCost } from "../inventory/inventory-cost";
import { Prisma } from "@prisma/client";
import { atomic, changeDebt } from "../purchases/purchases-transaction";
import { createHash } from "node:crypto";
import { uuid } from "../purchases/purchases.query";
import { requireSupplierLedger, lockSupplier } from "../purchases/supplier-debt";
import { validateReturnSource } from "../purchases/vendor-return-source";
import { money } from "../purchases/purchases.input";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { HttpError } from "../../shared/http/http-error";
import { lotHandling } from "../inventory/services/lot-handling";
import { LotStatusService } from "../inventory/services/lot-status.service";

export interface CreateVendorReturnItemInput {
  variantId: string;
  lotId?: string | null;
  lotItemId?: string | null;
  returnQty: number;
  returnUnitPrice?: number;
  source?: "SELLABLE" | "DAMAGED_STOCK";
  itemCondition?: "RESTOCKABLE" | "DAMAGED_QUARANTINE";
}

export interface CreateVendorReturnInput {
  requestId?: string;
  supplierId: string;
  receiptId?: string | null;
  returnCode?: string;
  items: CreateVendorReturnItemInput[];
}

export interface VendorReturnQuery {
  search?: string;
  page?: number;
  pageSize?: number;
  status?: string;
  supplierId?: string;
}

/**
 * Which units of a lot `units` returned units were, out of its stock before the return: first those quarantined for
 * being near expiry, then those still on the shelf, and the defective ones last (they do not go back as near-expiry
 * goods, so a slip reaches them only when nothing else is left). Returns the quarantine counts left after the return.
 */
export function quarantineAfterReturn(input: { stockBefore: number; quarantined: number; defective: number; units: number }) {
  const quarantined = Math.max(0, Math.min(input.quarantined, input.stockBefore));
  const defective = Math.max(0, Math.min(input.defective, quarantined));
  let rest = Math.max(0, input.units);
  const fromNearExpiry = Math.min(quarantined - defective, rest); rest -= fromNearExpiry;
  const fromShelf = Math.min(Math.max(0, input.stockBefore - quarantined), rest); rest -= fromShelf;
  const fromDefective = Math.min(defective, rest);
  return { quarantined: quarantined - fromNearExpiry - fromDefective, defective: defective - fromDefective };
}

/**
 * Takes the returned units off the lot's quarantine (call it after the stock was taken off), in the order of
 * `quarantineAfterReturn`. When nothing quarantined is left the counts are cleared, and a lot that still holds goods
 * leaves the quarantine, as when a scrap order takes the last quarantined units (`scrapService`).
 */
async function releaseQuarantine(tx: Prisma.TransactionClient, lotItemId: string, units: number) {
  const lot = await tx.productLotItem.findUnique({ where: { id: lotItemId }, select: { quarantineQty: true, quarantineDefectiveQty: true, status: true, expirationDate: true } });
  if (!lot?.quarantineQty) return;
  const stock = await tx.inventoryBalance.aggregate({ where: { lotItemId }, _sum: { quantityOnHand: true, damagedQuantity: true } });
  const remaining = (stock._sum.quantityOnHand ?? 0) + (stock._sum.damagedQuantity ?? 0);
  const after = quarantineAfterReturn({ stockBefore: remaining + units, quarantined: lot.quarantineQty, defective: lot.quarantineDefectiveQty ?? 0, units });
  if (after.quarantined > 0) {
    await tx.productLotItem.update({ where: { id: lotItemId }, data: { quarantineQty: after.quarantined, quarantineDefectiveQty: after.defective > 0 ? after.defective : null } });
    return;
  }
  await tx.productLotItem.update({
    where: { id: lotItemId },
    data: remaining > 0 && lot.status === "QUARANTINED"
      ? { status: new LotStatusService().calculateStatus(lot.expirationDate), quarantineQty: null, quarantineDefectiveQty: null, quarantinedAt: null, quarantinedBy: null, quarantineNote: null }
      : { quarantineQty: null, quarantineDefectiveQty: null },
  });
}

/**
 * What one returned unit cost the shop, stored on the slip so the sales analysis can set it against the refund: the
 * lot's latest receipt cost, else the SKU's cost.
 */
export async function returnedUnitCost(
  tx: Prisma.TransactionClient, businessId: string, lotItemId: string | null, skuCost: Prisma.Decimal.Value | null,
): Promise<number> {
  const receiptLine = lotItemId
    ? await tx.purchaseReceiptItem.findFirst({
      where: { lotItemId, receipt: { businessId, status: "RECEIVED" } },
      orderBy: { receipt: { receivedAt: "desc" } },
      select: { actualCost: true },
    })
    : null;
  return receiptLine ? Number(receiptLine.actualCost) : Number(skuCost ?? 0);
}

export class VendorReturnsService {
  async listReturns(
    businessId: string,
    query: VendorReturnQuery = {},
    userRole: string = "OWNER",
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const skip = (page - 1) * pageSize;

    const where: Prisma.VendorReturnWhereInput = {
      businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(query.search
        ? {
            OR: [
              { returnCode: { contains: query.search, mode: "insensitive" } },
              { supplier: { name: { contains: query.search, mode: "insensitive" } } },
              { receipt: { receiptCode: { contains: query.search, mode: "insensitive" } } },
            ],
          }
        : {}),
    };

    const [total, records] = await Promise.all([
      prisma.vendorReturn.count({ where }),
      prisma.vendorReturn.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: "desc" },
        include: {
          supplier: {
            select: {
              id: true,
              supplierCode: true,
              name: true,
              phone: true,
              debtAmount: true,
            },
          },
          receipt: {
            select: {
              id: true,
              receiptCode: true,
              receivedAt: true,
            },
          },
          createdByUser: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
          vendorReturnItems: {
            include: {
              variant: {
                include: {
                  template: {
                    select: {
                      name: true,
                      unitOfMeasure: true,
                    },
                  },
                },
              },
              lotItem: {
                select: {
                  id: true,
                  lotId: true,
                  expirationDate: true,
                  manufacturingDate: true,
                  lot: {
                    select: {
                      lotNumber: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const isStaff = userRole !== "OWNER";
    const data = records.map((vr) => {
      const items = vr.vendorReturnItems.map((item) => {
        const variantObj = item.variant
          ? {
              id: item.variant.id,
              sku: item.variant.sku,
              barcode: item.variant.barcode,
              name: item.variant.template?.name,
              unitOfMeasure: item.variant.template?.unitOfMeasure,
              ...(isStaff ? {} : { costPrice: Number(item.variant.costPrice) }),
            }
          : null;

        return {
          id: item.id,
          returnId: item.returnId,
          variantId: item.variantId,
          lotId: item.lotItemId,
          lotItemId: item.lotItemId,
          returnQty: item.returnQty,
          ...(isStaff ? {} : { returnUnitPrice: Number(item.returnUnitPrice), unitCost: item.unitCost == null ? null : Number(item.unitCost),
          stockCostValue: item.unitCost == null ? null : Number(item.unitCost.mul(item.returnQty).toFixed(2)),
          costDifference: item.unitCost == null ? null : Number(item.unitCost.minus(item.returnUnitPrice).mul(item.returnQty).toFixed(2)) }),
          variant: variantObj,
          lot: item.lotItem
            ? {
                id: item.lotItem.id,
                lotId: item.lotItem.lotId,
                lotNumber: item.lotItem.lot?.lotNumber,
                expirationDate: item.lotItem.expirationDate,
                manufacturingDate: item.lotItem.manufacturingDate,
              }
            : null,
        };
      });

      return {
        id: vr.id,
        returnCode: vr.returnCode,
        createdAt: vr.createdAt,
        status: vr.status,
        ...(isStaff ? {} : { totalReturnValue: Number(vr.totalReturnValue) }),
        supplierId: vr.supplierId,
        receiptId: vr.receiptId,
        receipt: vr.receipt ?? null,
        supplier: vr.supplier ? {
          ...vr.supplier,
          currentDebt: Number(vr.supplier.debtAmount ?? 0),
        } : null,
        createdByUser: vr.createdByUser,
        items,
      };
    });

    return {
      items: data,
      data,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  /**
   * Where a lot came from and what is on hand of it now, so a return slip can be filled in from the lot alone.
   * The supplier comes from the latest received receipt of the lot; a lot with no receipt (opening stock) has none.
   */
  async lotSource(businessId: string, lotItemId: string) {
    const lot = await prisma.productLotItem.findFirst({
      where: { id: lotItemId, businessId },
      select: {
        id: true,
        variantId: true,
        expirationDate: true,
        lot: { select: { lotNumber: true } },
        variant: { select: { sku: true, costPrice: true, template: { select: { name: true } } } },
      },
    });
    if (!lot) throw new HttpError(404, "Không tìm thấy lô hàng.");

    const [balance, line, handling] = await Promise.all([
      prisma.inventoryBalance.findFirst({ where: { businessId, variantId: lot.variantId, lotItemId: lot.id }, select: { quantityOnHand: true } }),
      prisma.purchaseReceiptItem.findFirst({
        where: { lotItemId: lot.id, receipt: { businessId, status: "RECEIVED" } },
        orderBy: { receipt: { receivedAt: "desc" } },
        select: { actualCost: true, receipt: { select: { id: true, receiptCode: true, supplier: { select: { id: true, name: true, isActive: true } } } } },
      }),
      lotHandling(businessId, lot.id),
    ]);
    const info = handling?.return ?? null;

    return {
      lotItemId: lot.id,
      lotNumber: lot.lot.lotNumber,
      variantId: lot.variantId,
      sku: lot.variant.sku,
      productName: lot.variant.template.name,
      expirationDate: lot.expirationDate ? lot.expirationDate.toISOString().slice(0, 10) : null,
      quantityOnHand: balance?.quantityOnHand ?? 0,
      unitCost: Number(lot.variant.costPrice),
      // A lot no receipt holds goes back to its SKU's supplier in the catalog, when there is one (always an active one).
      supplier: line ? { id: line.receipt.supplier.id, name: line.receipt.supplier.name, isActive: line.receipt.supplier.isActive } : info?.supplier ? { ...info.supplier, isActive: true } : null,
      supplierFrom: line ? "RECEIPT" as const : info?.supplier ? "CATALOG" as const : null,
      receipt: line ? { id: line.receipt.id, code: line.receipt.receiptCode, unitCost: Number(line.actualCost) } : null,
      /** The near-expiry terms the lot was bought on: whether this supplier takes it back and the share of cost refunded. */
      returnTerms: {
        returnable: info ? (info.status === "NOT_STATED" ? null : info.refundPct !== null) : null,
        refundPct: info?.refundPct ?? null,
        source: info?.source ?? "NONE",
      },
      /**
       * Whether the lot can go back today under its terms (in its window, within the supplier's cap for the cycle), how
       * many units, and how much of it is quarantined. The slip is not refused when it cannot: a supplier may take goods
       * back for other reasons, so the screen warns instead.
       */
      returnInfo: info,
      quarantine: handling ? { state: handling.quarantine, quantity: handling.quarantined, stock: handling.stock, defective: handling.defective } : null,
      // What earlier slips already took back from this lot, so the new slip is for what is left.
      returned: handling?.returned ?? { quantity: 0, slips: 0, lastAt: null },
    };
  }

  async getSuppliers(businessId: string) {
    const suppliers = await prisma.supplier.findMany({
      where: { businessId, isActive: true },
      select: {
        id: true,
        supplierCode: true,
        name: true,
        phone: true,
        debtAmount: true,
      },
      orderBy: { name: "asc" },
    });

    return suppliers.map((s) => ({
      ...s,
      currentDebt: Number(s.debtAmount ?? 0),
    }));
  }

  async createReturn(
    businessId: string,
    userId: string,
    body: CreateVendorReturnInput,
    userRole: string = "OWNER",
    permissionCodes: string[] = [],
  ) {
    const hasPermission = userRole === "OWNER" || permissionCodes.includes("vendor_returns.create");
    if (!hasPermission) {
      throw new HttpError(403, "Chỉ Chủ cửa hàng (OWNER) mới có quyền tạo phiếu trả hàng cho nhà cung cấp.");
    }

    await requireSupplierLedger();
    if (!body.receiptId) throw new HttpError(400, "Phiếu trả NCC phải chọn phiếu nhận gốc để đối chiếu giảm trừ.");
    if (!body.supplierId) {
      throw new HttpError(400, "Vui lòng chọn nhà cung cấp.");
    }

    if (!body.items || !Array.isArray(body.items) || body.items.length === 0) {
      throw new HttpError(400, "Phiếu trả hàng phải có ít nhất một sản phẩm.");
    }
    const requestId = uuid(body.requestId, "requestId");
    const requestFingerprint = createHash("sha256").update(JSON.stringify({ supplierId: body.supplierId, receiptId: body.receiptId, returnCode: body.returnCode?.trim() ?? null,
      items: body.items.map(item => {
        if (!item || !Number.isSafeInteger(Number(item.returnQty)) || Number(item.returnQty) <= 0 || (item.returnUnitPrice != null && !Number.isFinite(Number(item.returnUnitPrice)))) throw new HttpError(400, "Dòng trả hàng không hợp lệ.");
        return { variantId: item.variantId, lotItemId: item.lotItemId || item.lotId || null, returnQty: Number(item.returnQty), returnUnitPrice: item.returnUnitPrice == null ? null : Number(item.returnUnitPrice), damaged: item.source === "DAMAGED_STOCK" || item.itemCondition === "DAMAGED_QUARANTINE" };
      }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) })).digest("hex");

    return await atomic(
      async (tx) => {
        // 1. Check Supplier & Row Lock
        await lockSupplier(tx, businessId, body.supplierId);
        const prior = await tx.supplierDebtAudit.findFirst({ where: { id: requestId } });
        if (prior) {
          const detail = prior.detail as { fingerprint?: string; returnId?: string };
          if (prior.businessId !== businessId || prior.supplierId !== body.supplierId || prior.createdBy !== userId || prior.action !== "VENDOR_RETURN" || detail.fingerprint !== requestFingerprint || !detail.returnId) throw new HttpError(409, "Mã phiếu trả đã được dùng cho nội dung khác.");
          const saved = await tx.vendorReturn.findFirst({ where: { id: detail.returnId, businessId, supplierId: body.supplierId } });
          if (!saved) throw new HttpError(409, "Cần đối chiếu lịch sử phiếu trả.");
          return { ...saved, totalReturnValue: Number(saved.totalReturnValue), debtReduced: Number(saved.totalReturnValue), repeated: true };
        }

        const supplier = await tx.supplier.findFirst({
          where: { id: body.supplierId, businessId },
        });

        if (!supplier) {
          throw new HttpError(404, "Không tìm thấy nhà cung cấp.");
        }

        if (!supplier.isActive) {
          throw new HttpError(400, "Nhà cung cấp đã ngừng hoạt động.");
        }

        if (body.receiptId) {
          const linkedReceipt = await tx.purchaseReceipt.findFirst({
            where: { id: body.receiptId, businessId, supplierId: supplier.id },
            select: { id: true, status: true },
          });
          if (!linkedReceipt) {
            throw new HttpError(404, "Không tìm thấy phiếu nhập gốc thuộc nhà cung cấp đã chọn.");
          }
          if (linkedReceipt.status !== "RECEIVED") {
            throw new HttpError(400, "Chỉ được liên kết với phiếu nhập kho ở trạng thái Đã nhận (RECEIVED).");
          }
        }

        // 2. Validate Items & Stock Lock
        await lockCostVariants(tx, businessId, body.items.map(item => item.variantId));
        const validatedLines: Array<{
          variantId: string;
          lotItemId: string | null;
          returnQty: number;
          returnUnitPrice: number;
          /** AVCO at posting; separate from the supplier credit price. */
          unitCost: number;
          isDamaged: boolean;
          balance: {
            id: string;
            quantityOnHand: number;
            damagedQuantity: number;
            outOfStockSince: Date | null;
          };
        }> = [];

        let totalReturnValue = 0;
        const sourceRows = new Set<string>();

        for (const item of body.items) {
          const returnQty = Number(item.returnQty);
          if (!Number.isSafeInteger(returnQty) || returnQty <= 0) {
            throw new HttpError(400, "Số lượng trả hàng phải lớn hơn 0.");
          }

          const variant = await tx.productVariant.findFirst({
            where: { id: item.variantId, businessId },
          });

          if (!variant) {
            throw new HttpError(404, `Không tìm thấy sản phẩm ${item.variantId}.`);
          }

          if (variant.isLockedForAudit) {
            throw new HttpError(409, "Product is currently locked for stock audit");
          }

          const passedLot = item.lotItemId || item.lotId;
          let resolvedLotItemId: string | null = null;
          if (passedLot) {
            const lotItem = await tx.productLotItem.findFirst({
              where: {
                businessId,
                OR: [
                  { id: passedLot, variantId: item.variantId },
                  { lotId: passedLot, variantId: item.variantId },
                ],
              },
            });
            if (lotItem?.isLockedForAudit) {
              throw new HttpError(409, "Lot is currently locked for stock audit (F07).");
            }
            if (!lotItem) throw new HttpError(400, "Lô trả không thuộc SKU/cửa hàng đã chọn.");
            resolvedLotItemId = lotItem.id;
          }

          const balance = await tx.inventoryBalance.findFirst({
            where: {
              businessId,
              variantId: item.variantId,
              lotItemId: resolvedLotItemId,
            },
          });

          const isDamaged = item.source === "DAMAGED_STOCK" || item.itemCondition === "DAMAGED_QUARANTINE";
          const sourceKey = `${balance?.id ?? "missing"}:${isDamaged}`;
          if (sourceRows.has(sourceKey)) throw new HttpError(400, "SKU/lô và nguồn tồn bị lặp trên phiếu trả. Hãy gộp số lượng vào một dòng.");
          sourceRows.add(sourceKey);
          const currentStock = isDamaged ? (balance?.damagedQuantity ?? 0) : (balance?.quantityOnHand ?? 0);

          if (returnQty > currentStock) {
            throw new HttpError(400, "Insufficient on-hand stock for vendor return");
          }

          const returnUnitPrice =
            item.returnUnitPrice != null && Number.isFinite(Number(item.returnUnitPrice))
              ? Number(item.returnUnitPrice)
              : Number(variant.costPrice.toFixed(2));

          if (returnUnitPrice < 0) {
            throw new HttpError(400, "Đơn giá trả hàng không hợp lệ.");
          }
          money(String(returnUnitPrice), "returnUnitPrice");

          totalReturnValue += returnQty * returnUnitPrice;

          const unitCost = Number(variant.costPrice);

          validatedLines.push({
            variantId: item.variantId,
            lotItemId: resolvedLotItemId,
            returnQty,
            returnUnitPrice,
            unitCost,
            isDamaged,
            balance: {
              id: balance!.id,
              quantityOnHand: balance?.quantityOnHand ?? 0,
              damagedQuantity: balance?.damagedQuantity ?? 0,
              outOfStockSince: balance?.outOfStockSince ?? null,
            },
          });
        }

        await validateReturnSource(tx, businessId, supplier.id, body.receiptId!, validatedLines);
        totalReturnValue = Number(new Prisma.Decimal(totalReturnValue).toFixed(2));
        money(String(totalReturnValue), "totalReturnValue", 14);

        // 3. Generate returnCode
        const timestamp = Date.now().toString().slice(-6);
        const randomSuffix = Math.floor(1000 + Math.random() * 9000);
        const returnCode =
          body.returnCode?.trim() || `VRET-${timestamp}-${randomSuffix}`;

        // 4. Create vendor_returns record
        const vendorReturn = await tx.vendorReturn.create({
          data: {
            businessId,
            supplierId: supplier.id,
            receiptId: body.receiptId || null,
            returnCode,
            totalReturnValue,
            status: "COMPLETED",
            createdBy: userId,
          },
        });

        // Deadlock prevention: sort items by variantId + lotItemId
        validatedLines.sort((a, b) =>
          (a.variantId + (a.lotItemId || "")).localeCompare(b.variantId + (b.lotItemId || "")),
        );

        // 5. Deduct Stock & Record Immutable Ledger
        for (const line of validatedLines) {
          const valuation = await postInventoryCost(tx, { businessId, variantId: line.variantId, quantityChanged: -line.returnQty,
            referenceDocType: "VENDOR_RETURN", referenceDocId: vendorReturn.id, createdBy: userId });
          await tx.vendorReturnItem.create({
            data: {
              returnId: vendorReturn.id,
              variantId: line.variantId,
              lotItemId: line.lotItemId,
              returnQty: line.returnQty,
              returnUnitPrice: line.returnUnitPrice,
              unitCost: valuation.unitCost,
            },
          });

          let newOnHand = line.balance.quantityOnHand;

          if (line.isDamaged) {
            await tx.inventoryBalance.update({
              where: { id: line.balance.id },
              data: {
                damagedQuantity: line.balance.damagedQuantity - line.returnQty,
                updatedAt: new Date(),
              },
            });
            if (line.lotItemId) await releaseQuarantine(tx, line.lotItemId, line.returnQty);
          } else {
            newOnHand = line.balance.quantityOnHand - line.returnQty;
            const outOfStockSince = newOnHand === 0 ? new Date() : line.balance.outOfStockSince;

            await tx.inventoryBalance.update({
              where: { id: line.balance.id },
              data: {
                quantityOnHand: newOnHand,
                outOfStockSince,
                updatedAt: new Date(),
              },
            });
            // Quarantined units of a lot can still go back to the supplier: they leave the quarantine first.
            if (line.lotItemId) await releaseQuarantine(tx, line.lotItemId, line.returnQty);
          }

          const totalCostValue = valuation.valueChanged;

          await tx.inventoryLedger.create({
            data: {
              businessId,
              variantId: line.variantId,
              lotItemId: line.lotItemId,
              transactionType: "VENDOR_RETURN",
              quantityChanged: -line.returnQty,
              balanceAfter: newOnHand,
              unitCost: valuation.unitCost,
              totalCostValue,
              referenceDocType: "VENDOR_RETURN",
              referenceDocId: vendorReturn.id,
              createdBy: userId,
            },
          });
        }

        // 6. Supplier Debt Reduction
        await changeDebt(tx, businessId, supplier.id, new Prisma.Decimal(totalReturnValue).negated());
        await tx.supplierDebtAudit.create({ data: { id: requestId, businessId, supplierId: supplier.id, action: "VENDOR_RETURN", createdBy: userId,
          detail: { fingerprint: requestFingerprint, returnId: vendorReturn.id, returnCode, reason: "Ghi nhận giảm trừ từ phiếu trả NCC" } } });

        return {
          ...vendorReturn,
          totalReturnValue,
          debtReduced: totalReturnValue,
        };
      },
    );
  }

  async getReturnById(businessId: string, id: string, userRole: string = "OWNER") {
    const record = await prisma.vendorReturn.findFirst({
      where: { id, businessId },
      include: {
        supplier: {
          select: {
            id: true,
            supplierCode: true,
            name: true,
            phone: true,
            debtAmount: true,
          },
        },
        receipt: {
          select: {
            id: true,
            receiptCode: true,
            receivedAt: true,
          },
        },
        createdByUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
        vendorReturnItems: {
          include: {
            variant: {
              include: {
                template: {
                  select: {
                    name: true,
                    unitOfMeasure: true,
                  },
                },
              },
            },
            lotItem: {
              include: {
                lot: true,
              },
            },
          },
        },
      },
    });

    if (!record) {
      throw new HttpError(404, "Không tìm thấy phiếu trả hàng nhà cung cấp.");
    }

    const isStaff = userRole !== "OWNER";
    const items = record.vendorReturnItems.map((item) => {
      const variantObj = item.variant
        ? {
            id: item.variant.id,
            sku: item.variant.sku,
            barcode: item.variant.barcode,
            name: item.variant.template?.name,
            unitOfMeasure: item.variant.template?.unitOfMeasure,
            ...(isStaff ? {} : { costPrice: Number(item.variant.costPrice) }),
          }
        : null;

      return {
        id: item.id,
        returnId: item.returnId,
        variantId: item.variantId,
        lotId: item.lotItemId,
        lotItemId: item.lotItemId,
        returnQty: item.returnQty,
        ...(isStaff ? {} : { returnUnitPrice: Number(item.returnUnitPrice), unitCost: item.unitCost == null ? null : Number(item.unitCost),
          stockCostValue: item.unitCost == null ? null : Number(item.unitCost.mul(item.returnQty).toFixed(2)),
          costDifference: item.unitCost == null ? null : Number(item.unitCost.minus(item.returnUnitPrice).mul(item.returnQty).toFixed(2)) }),
        variant: variantObj,
        lot: item.lotItem
          ? {
              id: item.lotItem.id,
              lotId: item.lotItem.lotId,
              lotNumber: item.lotItem.lot?.lotNumber,
              expirationDate: item.lotItem.expirationDate,
              manufacturingDate: item.lotItem.manufacturingDate,
            }
          : null,
      };
    });

    return {
      id: record.id,
      returnCode: record.returnCode,
      createdAt: record.createdAt,
      status: record.status,
      ...(isStaff ? {} : { totalReturnValue: Number(record.totalReturnValue) }),
      supplierId: record.supplierId,
      receiptId: record.receiptId,
      receipt: record.receipt ?? null,
      supplier: record.supplier ? {
        ...record.supplier,
        currentDebt: Number(record.supplier.debtAmount ?? 0),
      } : null,
      createdByUser: record.createdByUser,
      items,
    };
  }
}

export const vendorReturnsService = new VendorReturnsService();
