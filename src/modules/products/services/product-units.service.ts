import { Prisma } from "@prisma/client";

import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import {
  BadRequestException,
  NotFoundException,
} from "../../../shared/exceptions/http-exceptions";
import { generateUnitBarcode } from "./unit-code";

type UnitInput = {
  name?: unknown;
  factor?: unknown;
  salePrice?: unknown;
  variantIds?: unknown;
};

type VariantUnitInput = {
  barcode?: unknown;
  salePrice?: unknown;
  isActive?: unknown;
};

/** Quy đổi tồn kho đơn vị cơ sở sang số lượng của một đơn vị lớn. */
export function unitQuantityFromBase(baseQuantity: number, factor: number): number {
  if (!Number.isFinite(baseQuantity) || !Number.isFinite(factor) || factor <= 0) return 0;
  return Math.floor((baseQuantity + 1e-9) / factor);
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

function moneyOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new BadRequestException("Giá bán của đơn vị không hợp lệ.");
  }
  return Math.round(amount * 100) / 100;
}

function decimalOrNull(value: number | null) {
  return value === null ? null : new Prisma.Decimal(value);
}

async function assertBarcodeFree(
  db: Prisma.TransactionClient | typeof prisma,
  businessId: string,
  barcode: string,
  ignoreVariantUnitId?: string,
) {
  const [variant, lotItem, variantUnit] = await Promise.all([
    db.productVariant.findFirst({ where: { businessId, barcode }, select: { id: true } }),
    db.productLotItem.findFirst({ where: { businessId, barcode }, select: { id: true } }),
    db.productVariantUnit.findFirst({
      where: { businessId, barcode, ...(ignoreVariantUnitId ? { id: { not: ignoreVariantUnitId } } : {}) },
      select: { id: true },
    }),
  ]);
  if (variant || lotItem || variantUnit) {
    throw new BadRequestException(`Mã vạch "${barcode}" đã được dùng cho hàng hóa khác.`);
  }
}

export class ProductUnitsService {
  /**
   * Dam bao mau san pham co dung mot don vi co so. Ten don vi co so lay tu
   * ProductTemplate.unitOfMeasure de code cu van doc duoc.
   */
  async ensureBaseUnit(
    db: Prisma.TransactionClient | typeof prisma,
    businessId: string,
    templateId: string,
    rawName: unknown,
  ): Promise<string> {
    const name = text(rawName) || "Cái";
    const existing = await db.productUnit.findFirst({ where: { templateId, isBase: true } });
    if (existing) {
      if (existing.name !== name) {
        const clash = await db.productUnit.findFirst({
          where: { templateId, name, id: { not: existing.id } },
        });
        if (clash) {
          // Don vi cung ten da ton tai: gop no thanh don vi co so thay vi bao loi.
          await db.productUnit.delete({ where: { id: existing.id } }).catch(() => undefined);
          await db.productUnit.update({
            where: { id: clash.id },
            data: { isBase: true, factor: 1, updatedAt: new Date() },
          });
          return clash.id;
        }
        await db.productUnit.update({
          where: { id: existing.id },
          data: { name, factor: 1, updatedAt: new Date() },
        });
      }
      return existing.id;
    }

    const sameName = await db.productUnit.findFirst({ where: { templateId, name } });
    if (sameName) {
      await db.productUnit.update({
        where: { id: sameName.id },
        data: { isBase: true, factor: 1, updatedAt: new Date() },
      });
      return sameName.id;
    }

    const created = await db.productUnit.create({
      data: { businessId, templateId, name, factor: 1, isBase: true, sortOrder: 0 },
    });
    return created.id;
  }

  /**
   * Dong bo danh sach don vi lon cua mot mau san pham. Don vi co so do ensureBaseUnit lo.
   * Don vi nao khong con trong danh sach thi xoa (cac dong ProductVariantUnit xoa theo).
   */
  async syncTemplateUnits(
    businessId: string,
    templateId: string,
    baseName: unknown,
    rawUnits: unknown,
  ) {
    const units = Array.isArray(rawUnits) ? (rawUnits as UnitInput[]) : [];

    return prisma.$transaction(
      async (tx) => {
        await this.ensureBaseUnit(tx, businessId, templateId, baseName);

        const baseKey = (text(baseName) || "Cái").toLowerCase();
        const seen = new Set<string>([baseKey]);
        let order = 1;

        for (const raw of units) {
          const name = text(raw.name);
          if (!name) continue;
          const key = name.toLowerCase();
          if (key === baseKey) continue;
          if (seen.has(key)) {
            throw new BadRequestException(`Đơn vị "${name}" bị lặp trong danh sách.`);
          }
          seen.add(key);

          const factor = Math.trunc(Number(raw.factor));
          if (!Number.isFinite(factor) || factor < 2) {
            throw new BadRequestException(`Đơn vị "${name}" phải quy đổi từ 2 đơn vị cơ sở trở lên.`);
          }

          await tx.productUnit.upsert({
            where: { templateId_name: { templateId, name } },
            create: {
              businessId,
              templateId,
              name,
              factor,
              isBase: false,
              salePrice: decimalOrNull(moneyOrNull(raw.salePrice)),
              sortOrder: order++,
              isActive: true,
            },
            update: {
              factor,
              salePrice: decimalOrNull(moneyOrNull(raw.salePrice)),
              sortOrder: order++,
              isActive: true,
              updatedAt: new Date(),
            },
          });
        }

        const existing = await tx.productUnit.findMany({
          where: { businessId, templateId, isBase: false },
          select: { id: true, name: true },
        });
        const removeIds = existing.filter((unit) => !seen.has(unit.name.toLowerCase())).map((unit) => unit.id);
        if (removeIds.length > 0) {
          await tx.productUnit.deleteMany({ where: { id: { in: removeIds } } });
        }

        const variants = await tx.productVariant.findMany({
          where: { businessId, templateId },
          select: { id: true },
        });
        await this.ensureVariantUnits(tx, businessId, templateId, variants.map((variant) => variant.id));
      },
      { timeout: 30000 },
    );
  }

  /**
   * Tao dong ProductVariantUnit cho cac bien the moi sinh. Goi ben trong transaction tao
   * bien the de mot bien the khong bao gio ton tai ma thieu don vi lon.
   */
  async ensureVariantUnits(
    tx: Prisma.TransactionClient,
    businessId: string,
    templateId: string,
    variantIds: string[],
  ) {
    if (variantIds.length === 0) return;

    const units = await tx.productUnit.findMany({
      where: { businessId, templateId, isBase: false, isActive: true },
      orderBy: { sortOrder: "asc" },
    });
    if (units.length === 0) return;

    const existing = await tx.productVariantUnit.findMany({
      where: { businessId, variantId: { in: variantIds } },
      select: { variantId: true, unitId: true },
    });
    const have = new Set(existing.map((row) => `${row.variantId}|${row.unitId}`));

    for (const variantId of variantIds) {
      for (const unit of units) {
        if (have.has(`${variantId}|${unit.id}`)) continue;
        await tx.productVariantUnit.create({
          data: {
            businessId,
            variantId,
            unitId: unit.id,
            barcode: await generateUnitBarcode(businessId, tx),
            salePrice: unit.salePrice ?? undefined,
          },
        });
      }
    }
  }

  async list(businessId: string, templateId: string) {
    const template = await prisma.productTemplate.findFirst({
      where: { id: templateId, businessId },
      select: { id: true },
    });
    if (!template) throw new NotFoundException("Không tìm thấy mẫu sản phẩm.");

    const [units, balances] = await Promise.all([
      prisma.productUnit.findMany({
        where: { businessId, templateId },
        include: {
          variantUnits: {
            select: { id: true, variantId: true, barcode: true, salePrice: true, isActive: true },
          },
        },
        orderBy: [{ isBase: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
      }),
      prisma.inventoryBalance.groupBy({
        by: ["variantId"],
        where: { businessId },
        _sum: { quantityOnHand: true },
      }),
    ]);

    // Ton kho luu theo don vi co so; so luong theo don vi lon duoc quy doi khi doc.
    const baseByVariant = new Map(
      balances.map((row) => [row.variantId, Number(row._sum.quantityOnHand ?? 0)]),
    );

    return units.map((unit) => ({
      ...unit,
      variantUnits: unit.variantUnits.map((variantUnit) => {
        const baseOnHand = baseByVariant.get(variantUnit.variantId) ?? 0;
        return {
          ...variantUnit,
          onHandBase: baseOnHand,
          onHand: unit.factor > 0 ? unitQuantityFromBase(baseOnHand, unit.factor) : 0,
        };
      }),
    }));
  }

  async create(businessId: string, templateId: string, body: UnitInput) {
    const template = await prisma.productTemplate.findFirst({
      where: { id: templateId, businessId },
      select: { id: true },
    });
    if (!template) throw new NotFoundException("Không tìm thấy mẫu sản phẩm.");

    const name = text(body.name);
    if (!name) throw new BadRequestException("Tên đơn vị là bắt buộc.");
    const factor = Math.trunc(Number(body.factor));
    if (!Number.isFinite(factor) || factor < 2) {
      throw new BadRequestException("Đơn vị lớn phải quy đổi từ 2 đơn vị cơ sở trở lên.");
    }

    const last = await prisma.productUnit.findFirst({
      where: { businessId, templateId },
      orderBy: { sortOrder: "desc" },
      select: { sortOrder: true },
    });

    const unit = await prisma.$transaction(async (tx) => {
      const created = await tx.productUnit.create({
        data: {
          businessId,
          templateId,
          name,
          factor,
          isBase: false,
          salePrice: decimalOrNull(moneyOrNull(body.salePrice)),
          sortOrder: (last?.sortOrder ?? 0) + 1,
        },
      });

      const variantIds = Array.isArray(body.variantIds)
        ? body.variantIds.map((id) => String(id))
        : undefined;
      if (variantIds && variantIds.length > 0) {
        await this.assignVariants(tx, businessId, templateId, created.id, variantIds);
      } else {
        const variants = await tx.productVariant.findMany({
          where: { businessId, templateId },
          select: { id: true },
        });
        await this.ensureVariantUnits(tx, businessId, templateId, variants.map((variant) => variant.id));
      }
      return created;
    }, { timeout: 30000 });

    return unit;
  }

  async update(businessId: string, unitId: string, body: UnitInput) {
    const unit = await prisma.productUnit.findFirst({ where: { id: unitId, businessId } });
    if (!unit) throw new NotFoundException("Không tìm thấy đơn vị.");
    if (unit.isBase) throw new BadRequestException("Không thể xóa hay đổi quy đổi của đơn vị cơ sở.");

    const patch: Prisma.ProductUnitUncheckedUpdateInput = { updatedAt: new Date() };
    if (body.name !== undefined) {
      const name = text(body.name);
      if (!name) throw new BadRequestException("Tên đơn vị là bắt buộc.");
      patch.name = name;
    }
    if (body.factor !== undefined) {
      const factor = Math.trunc(Number(body.factor));
      if (!Number.isFinite(factor) || factor < 2) {
        throw new BadRequestException("Đơn vị lớn phải quy đổi từ 2 đơn vị cơ sở trở lên.");
      }
      patch.factor = factor;
    }
    if (body.salePrice !== undefined) {
      patch.salePrice = decimalOrNull(moneyOrNull(body.salePrice));
    }

    return prisma.productUnit.update({ where: { id: unitId }, data: patch });
  }

  async remove(businessId: string, unitId: string) {
    const unit = await prisma.productUnit.findFirst({ where: { id: unitId, businessId } });
    if (!unit) throw new NotFoundException("Không tìm thấy đơn vị.");
    if (unit.isBase) throw new BadRequestException("Không thể xóa đơn vị cơ sở của sản phẩm.");
    await prisma.productUnit.delete({ where: { id: unitId } });
    return { id: unitId };
  }

  /**
   * Dat chinh xac danh sach bien the duoc dung mot don vi lon. Dung khi chi muon ban
   * "1 thung" cho mot vai bien the chu khong phai ca mau.
   */
  async setVariants(businessId: string, templateId: string, unitId: string, rawVariantIds: unknown) {
    const unit = await prisma.productUnit.findFirst({ where: { id: unitId, businessId, templateId } });
    if (!unit) throw new NotFoundException("Không tìm thấy đơn vị.");
    if (unit.isBase) throw new BadRequestException("Đơn vị cơ sở luôn áp dụng cho mọi biến thể.");

    const variantIds = Array.isArray(rawVariantIds) ? rawVariantIds.map((id) => String(id)) : [];

    await prisma.$transaction(async (tx) => {
      await this.assignVariants(tx, businessId, templateId, unitId, variantIds);
    }, { timeout: 30000 });

    return this.list(businessId, templateId);
  }

  private async assignVariants(
    tx: Prisma.TransactionClient,
    businessId: string,
    templateId: string,
    unitId: string,
    variantIds: string[],
  ) {
    const variants = await tx.productVariant.findMany({
      where: { businessId, templateId, id: { in: variantIds } },
      select: { id: true },
    });
    const owned = new Set(variants.map((variant) => variant.id));

    await tx.productVariantUnit.deleteMany({
      where: { businessId, unitId, variantId: { notIn: Array.from(owned) } },
    });

    const existing = await tx.productVariantUnit.findMany({
      where: { businessId, unitId, variantId: { in: Array.from(owned) } },
      select: { variantId: true },
    });
    const have = new Set(existing.map((row) => row.variantId));

    for (const variantId of owned) {
      if (have.has(variantId)) continue;
      await tx.productVariantUnit.create({
        data: {
          businessId,
          variantId,
          unitId,
          barcode: await generateUnitBarcode(businessId, tx),
        },
      });
    }
  }

  async updateVariantUnit(businessId: string, variantUnitId: string, body: VariantUnitInput) {
    const row = await prisma.productVariantUnit.findFirst({
      where: { id: variantUnitId, businessId },
      select: { id: true, unitId: true },
    });
    if (!row) throw new NotFoundException("Không tìm thấy đơn vị của biến thể.");

    const patch: Prisma.ProductVariantUnitUncheckedUpdateInput = { updatedAt: new Date() };
    if (body.barcode !== undefined) {
      const barcode = text(body.barcode);
      if (barcode) await assertBarcodeFree(prisma, businessId, barcode, variantUnitId);
      patch.barcode = barcode || null;
    }
    if (body.salePrice !== undefined) {
      patch.salePrice = decimalOrNull(moneyOrNull(body.salePrice));
    }
    if (body.isActive !== undefined) {
      patch.isActive = Boolean(body.isActive);
    }

    return prisma.productVariantUnit.update({ where: { id: variantUnitId }, data: patch });
  }

  /**
   * Tim hang hoa tu mot ma vach quet duoc. Uu tien tem cua lo hang, roi den tem cua don vi
   * (thung/hop), cuoi cung la ma cua bien the.
   */
  async resolveBarcode(businessId: string, rawBarcode: unknown, finance = false) {
    const barcode = text(rawBarcode);
    if (!barcode) throw new BadRequestException("Thiếu mã vạch cần quét.");

    const lotItem = await prisma.productLotItem.findFirst({
      where: { businessId, barcode },
      include: {
        lot: { select: { id: true, lotNumber: true } },
        variant: {
          include: {
            template: {
              select: { id: true, name: true, unitOfMeasure: true, hasLotTracking: true, imageUrl: true },
            },
          },
        },
      },
    });
    if (lotItem) {
      return {
        kind: "LOT_ITEM" as const,
        variant: this.mapVariant(lotItem.variant, finance),
        unit: {
          id: null,
          name: lotItem.variant.template.unitOfMeasure || "Cái",
          factor: 1,
          isBase: true,
        },
        lotItem: {
          id: lotItem.id,
          manufacturingDate: lotItem.manufacturingDate,
          expirationDate: lotItem.expirationDate,
          lotNumber: lotItem.lot.lotNumber,
        },
      };
    }

    const variantUnit = await prisma.productVariantUnit.findFirst({
      where: { businessId, barcode, isActive: true },
      include: {
        unit: { select: { id: true, name: true, factor: true, isBase: true } },
        variant: {
          include: {
            template: {
              select: { id: true, name: true, unitOfMeasure: true, hasLotTracking: true, imageUrl: true },
            },
          },
        },
      },
    });
    if (variantUnit) {
      return {
        kind: "VARIANT_UNIT" as const,
        variant: this.mapVariant(variantUnit.variant, finance),
        unit: variantUnit.unit,
        lotItem: null,
      };
    }

    const variant = await prisma.productVariant.findFirst({
      where: { businessId, barcode },
      include: {
        template: {
          select: { id: true, name: true, unitOfMeasure: true, hasLotTracking: true, imageUrl: true },
        },
      },
    });
    if (variant) {
      return {
        kind: "VARIANT" as const,
        variant: this.mapVariant(variant, finance),
        unit: {
          id: null,
          name: variant.template.unitOfMeasure || "Cái",
          factor: 1,
          isBase: true,
        },
        lotItem: null,
      };
    }

    throw new NotFoundException("Mã vạch chưa gắn với hàng hóa nào.");
  }

  private mapVariant(variant: {
    id: string;
    sku: string;
    barcode: string | null;
    basePrice: Prisma.Decimal;
    costPrice: Prisma.Decimal;
    template: {
      id: string;
      name: string;
      unitOfMeasure: string | null;
      hasLotTracking: boolean | null;
      imageUrl: string | null;
    };
  }, finance = false) {
    return {
      id: variant.id,
      sku: variant.sku,
      barcode: variant.barcode,
      basePrice: variant.basePrice,
      // F10: gia von chi Owner duoc xem.
      ...(finance ? { costPrice: variant.costPrice } : {}),
      productName: variant.template.name,
      templateId: variant.template.id,
      imageUrl: variant.template.imageUrl,
      unitOfMeasure: variant.template.unitOfMeasure,
      hasLotTracking: Boolean(variant.template.hasLotTracking),
    };
  }
}
