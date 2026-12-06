import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import {
  BadRequestException,
  NotFoundException,
} from "../../../shared/exceptions/http-exceptions";
import { Prisma } from "@prisma/client";
import { ProductUnitsService } from "./product-units.service";

type TemplateInput = {
  code?: unknown;
  name?: unknown;
  categoryId?: unknown;
  unitOfMeasure?: unknown;
  hasLotTracking?: unknown;
  description?: unknown;
  imageUrl?: unknown;
  isActive?: unknown;
  units?: unknown;
};

const unitsService = new ProductUnitsService();

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

async function uploadBase64Image(dataUri: string, businessId: string): Promise<string> {
  const supabaseUrl = process.env.SUPABASE_URL || "https://vhivkicmqwjiypvbssbv.supabase.co";
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const rawBucket = process.env.SUPABASE_BUCKET || "SEP";
  const bucket = rawBucket.replace(/^"|"$/g, "");

  if (!serviceKey) return dataUri;

  const matches = dataUri.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
  if (!matches) return dataUri;

  const mime = matches[1];
  const rawBase64 = matches[2];
  const buffer = Buffer.from(rawBase64, "base64");
  const ext = mime.split("/")[1]?.replace("jpeg", "jpg") || "png";
  const filePath = `products/${businessId}/${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;

  try {
    const uploadRes = await fetch(`${supabaseUrl}/storage/v1/object/${bucket}/${filePath}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        apiKey: serviceKey,
        "Content-Type": mime,
      },
      body: buffer,
    });
    if (uploadRes.ok) {
      return `${supabaseUrl}/storage/v1/object/public/${bucket}/${filePath}`;
    }
  } catch {
    // fallback to original string if upload fails
  }
  return dataUri;
}

export async function processAndUploadImages(rawImageUrl: unknown, businessId: string): Promise<string | null> {
  if (!rawImageUrl || typeof rawImageUrl !== "string") return null;
  const trimmed = rawImageUrl.trim();
  if (!trimmed) return null;

  // Nếu là mảng JSON chứa nhiều ảnh
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        const uploadedArr = await Promise.all(
          arr.map(async (item) => {
            if (typeof item === "string" && item.startsWith("data:image/")) {
              return uploadBase64Image(item, businessId);
            }
            return item;
          })
        );
        return JSON.stringify(uploadedArr);
      }
    } catch {
      // ignore
    }
  }

  // Nếu là 1 ảnh data:image/ duy nhất
  if (trimmed.startsWith("data:image/")) {
    return uploadBase64Image(trimmed, businessId);
  }

  return trimmed;
}

async function nextTemplateCode(businessId: string) {
  const year = new Date().getFullYear();
  const prefix = `TMP-${year}-`;
  const last = await prisma.productTemplate.findFirst({
    where: { businessId, code: { startsWith: prefix } },
    orderBy: { code: "desc" },
    select: { code: true },
  });
  const sequence = last?.code ? Number(last.code.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(Number.isFinite(sequence) ? sequence : 1).padStart(4, "0")}`;
}

export class ProductTemplatesService {
  private async resolveCategory(businessId: string, categoryId: unknown) {
    if (!categoryId) return null;
    const id = text(categoryId);
    if (!id) return null;
    const category = await prisma.category.findFirst({ where: { id, businessId } });
    if (!category) throw new BadRequestException("Danh mục không thuộc cửa hàng hiện tại");
    return category.id;
  }

  async create(businessId: string, data: TemplateInput) {
    const name = text(data.name);
    if (!businessId || !name) throw new BadRequestException("Tên mẫu sản phẩm là bắt buộc");
    if (name.length > 255) throw new BadRequestException("Tên mẫu sản phẩm tối đa 255 ký tự");

    const duplicate = await prisma.productTemplate.findFirst({ where: { businessId, name } });
    if (duplicate) throw new BadRequestException("Tên mẫu sản phẩm đã tồn tại");

    let code = text(data.code).toUpperCase();
    if (code) {
      const dupCode = await prisma.productTemplate.findFirst({ where: { businessId, code } });
      if (dupCode) throw new BadRequestException(`Mã sản phẩm "${code}" đã tồn tại trong cửa hàng`);
    } else {
      code = await nextTemplateCode(businessId);
    }

    const categoryId = await this.resolveCategory(businessId, data.categoryId);
    const uploadedImageUrl = await processAndUploadImages(data.imageUrl, businessId);

    const template = await prisma.productTemplate.create({
      data: {
        businessId,
        code,
        name,
        categoryId,
        unitOfMeasure: text(data.unitOfMeasure) || "Cái",
        hasLotTracking: Boolean(data.hasLotTracking),
        description: text(data.description) || null,
        imageUrl: uploadedImageUrl,
        isActive: data.isActive === undefined ? true : Boolean(data.isActive),
      },
    });

    // Don vi co so luon duoc tao; cac don vi lon chi ghi khi client gui kem.
    if (data.units !== undefined) {
      await unitsService.syncTemplateUnits(businessId, template.id, template.unitOfMeasure, data.units);
    } else {
      await prisma.$transaction((tx) =>
        unitsService.ensureBaseUnit(tx, businessId, template.id, template.unitOfMeasure),
      );
    }
    return template;
  }

  async update(businessId: string, templateId: string, data: TemplateInput) {
    const template = await prisma.productTemplate.findFirst({
      where: { id: templateId, businessId },
      include: { _count: { select: { productVariants: true } } },
    });
    if (!template) throw new NotFoundException("Không tìm thấy mẫu sản phẩm");

    const patch: Prisma.ProductTemplateUncheckedUpdateInput = {};
    if (data.code !== undefined) {
      const code = text(data.code).toUpperCase();
      if (!code) throw new BadRequestException("Mã mẫu sản phẩm không được để trống");
      const dupCode = await prisma.productTemplate.findFirst({
        where: { businessId, code, id: { not: templateId } },
      });
      if (dupCode) throw new BadRequestException(`Mã sản phẩm "${code}" đã tồn tại trong cửa hàng`);
      patch.code = code;
    }
    if (data.name !== undefined) {
      const name = text(data.name);
      if (!name) throw new BadRequestException("Tên mẫu sản phẩm là bắt buộc");
      const duplicate = await prisma.productTemplate.findFirst({
        where: { businessId, name, id: { not: templateId } },
      });
      if (duplicate) throw new BadRequestException("Tên mẫu sản phẩm đã tồn tại");
      patch.name = name;
    }
    if (data.categoryId !== undefined) {
      patch.categoryId = await this.resolveCategory(businessId, data.categoryId);
    }
    if (data.unitOfMeasure !== undefined) {
      patch.unitOfMeasure = text(data.unitOfMeasure) || "Cái";
    }
    if (data.hasLotTracking !== undefined) {
      patch.hasLotTracking = Boolean(data.hasLotTracking);
    }
    if (data.description !== undefined) {
      patch.description = text(data.description) || null;
    }
    if (data.imageUrl !== undefined) {
      patch.imageUrl = await processAndUploadImages(data.imageUrl, businessId);
    }
    if (data.isActive !== undefined) {
      const isActive = Boolean(data.isActive);
      if (isActive && template._count.productVariants === 0) {
        throw new BadRequestException("Cần sinh ít nhất một biến thể trước khi đưa sản phẩm vào kinh doanh");
      }
      patch.isActive = isActive;
    }

    const updated = await prisma.productTemplate.update({
      where: { id: templateId },
      data: { ...patch, updatedAt: new Date() },
    });

    if (data.units !== undefined) {
      await unitsService.syncTemplateUnits(businessId, templateId, updated.unitOfMeasure, data.units);
    } else if (data.unitOfMeasure !== undefined) {
      // Chi doi ten don vi co so, khong dung den cac don vi lon da cau hinh.
      await prisma.$transaction((tx) =>
        unitsService.ensureBaseUnit(tx, businessId, templateId, updated.unitOfMeasure),
      );
    }

    return updated;
  }

  async list(businessId: string) {
    if (!businessId) throw new BadRequestException("businessId la bat buoc");
    return prisma.productTemplate.findMany({
      where: { businessId },
      include: { _count: { select: { productVariants: true } } },
      orderBy: { createdAt: "desc" },
    });
  }

  async getById(businessId: string, templateId: string) {
    const template = await prisma.productTemplate.findFirst({
      where: { id: templateId, businessId },
      include: {
        category: { include: { parent: true } },
        units: {
          include: {
            variantUnits: {
              select: { id: true, variantId: true, barcode: true, salePrice: true, isActive: true },
            },
          },
          orderBy: [{ isBase: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
        },
        productVariants: {
          include: {
            variantAttributeValues: {
              include: {
                attribute: { select: { id: true, name: true } },
                attributeValue: { select: { id: true, value: true } },
              },
            },
            inventoryBalances: {
              select: {
                quantityOnHand: true,
                lotItemId: true,
                lotItem: {
                  select: {
                    id: true,
                    barcode: true,
                    manufacturingDate: true,
                    expirationDate: true,
                    status: true,
                    lot: { select: { lotNumber: true } },
                    shelfCell: {
                      select: { level: true, slot: true, shelf: { select: { code: true } } },
                    },
                  },
                },
              },
            },
            defaultShelfCell: {
              select: { id: true, level: true, slot: true, shelf: { select: { code: true } } },
            },
            units: {
              include: {
                unit: { select: { id: true, name: true, factor: true, isBase: true } },
              },
            },
          },
          orderBy: { sku: "asc" },
        },
      },
    });
    if (!template) throw new NotFoundException("Không tìm thấy mẫu sản phẩm");

    // Ton kho luu theo don vi co so. Tra them so luong quy doi theo tung don vi de
    // man hinh chinh sua hien duoc "con bao nhieu thung/hop".
    const unitsWithStock = template.units.map((unit) => ({
      ...unit,
      variantUnits: unit.variantUnits.map((variantUnit) => {
        const variant = template.productVariants.find((item) => item.id === variantUnit.variantId);
        const baseQty = (variant?.inventoryBalances || []).reduce(
          (sum, balance) => sum + Number(balance.quantityOnHand ?? 0),
          0,
        );
        return {
          ...variantUnit,
          onHandBase: baseQty,
          onHand: unit.factor > 0 ? Math.floor(baseQty / unit.factor) : 0,
        };
      }),
    }));

    const productVariants = template.productVariants.map((variant) => {
      const baseQty = (variant.inventoryBalances || []).reduce(
        (sum, balance) => sum + Number(balance.quantityOnHand ?? 0),
        0,
      );
      // Tach ton theo tung lo de man hinh chinh sua hien duoc chi tiet lo nao con bao nhieu.
      const lotMap = new Map<
        string,
        {
          lotItemId: string;
          lotNumber: string;
          barcode: string | null;
          manufacturingDate: Date | null;
          expirationDate: Date | null;
          status: string;
          shelf: { code: string; level: number; slot: number } | null;
          quantityOnHand: number;
        }
      >();
      for (const balance of variant.inventoryBalances || []) {
        if (!balance.lotItemId || !balance.lotItem) continue;
        const lot = balance.lotItem;
        const current = lotMap.get(balance.lotItemId) || {
          lotItemId: balance.lotItemId,
          lotNumber: lot.lot?.lotNumber || "",
          barcode: lot.barcode ?? null,
          manufacturingDate: lot.manufacturingDate ?? null,
          expirationDate: lot.expirationDate ?? null,
          status: lot.status,
          shelf: lot.shelfCell
            ? { code: lot.shelfCell.shelf?.code || "", level: lot.shelfCell.level, slot: lot.shelfCell.slot }
            : null,
          quantityOnHand: 0,
        };
        current.quantityOnHand += Number(balance.quantityOnHand ?? 0);
        lotMap.set(balance.lotItemId, current);
      }
      return {
        ...variant,
        onHand: baseQty,
        lots: [...lotMap.values()],
        defaultShelf: variant.defaultShelfCell
          ? {
              id: variant.defaultShelfCell.id,
              code: variant.defaultShelfCell.shelf?.code || "",
              level: variant.defaultShelfCell.level,
              slot: variant.defaultShelfCell.slot,
            }
          : null,
        units: variant.units.map((row) => ({
          ...row,
          onHandBase: baseQty,
          onHand: row.unit.factor > 0 ? Math.floor(baseQty / row.unit.factor) : 0,
        })),
      };
    });

    return { ...template, units: unitsWithStock, productVariants };
  }

  async delete(businessId: string, templateId: string) {
    const template = await prisma.productTemplate.findFirst({
      where: { id: templateId, businessId },
      include: {
        productVariants: {
          select: {
            id: true,
            _count: {
              select: {
                inventoryLedger: true,
                orderItems: true,
                purchaseOrderItems: true,
              },
            },
          },
        },
      },
    });
    if (!template) throw new NotFoundException("Không tìm thấy mẫu sản phẩm để xóa");

    // Kiểm tra xem đã có giao dịch kho hoặc đơn hàng chưa
    const hasTransactions = template.productVariants.some(
      (v) =>
        v._count.inventoryLedger > 0 ||
        v._count.orderItems > 0 ||
        v._count.purchaseOrderItems > 0
    );

    if (hasTransactions) {
      // Đã có lịch sử giao dịch: chuyển trạng thái thành ngừng kinh doanh để bảo toàn số liệu kế toán
      await prisma.productTemplate.update({
        where: { id: templateId },
        data: { isActive: false, updatedAt: new Date() },
      });
      await prisma.productVariant.updateMany({
        where: { templateId },
        data: { isActive: false, updatedAt: new Date() },
      });
      return {
        message: "Sản phẩm đã có lịch sử giao dịch kho/đơn hàng. Hệ thống đã chuyển sang trạng thái 'Ngừng bán'.",
        softDeleted: true,
      };
    }

    // Chưa có giao dịch: xóa sạch các bảng liên quan an toàn
    const variantIds = template.productVariants.map((v) => v.id);
    await prisma.$transaction(async (tx) => {
      if (variantIds.length > 0) {
        await tx.variantAttributeValue.deleteMany({ where: { variantId: { in: variantIds } } });
        await tx.inventoryBalance.deleteMany({ where: { variantId: { in: variantIds } } });
        await tx.productLotItem.deleteMany({ where: { variantId: { in: variantIds } } });
        await tx.productVariant.deleteMany({ where: { id: { in: variantIds } } });
      }
      await tx.productTemplate.delete({ where: { id: templateId } });
    });

    return { message: "Đã xóa hoàn toàn mẫu sản phẩm và các biến thể liên quan.", softDeleted: false };
  }
}
