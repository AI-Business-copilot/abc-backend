import { Request, Response } from 'express';
import { prisma } from '../../../shared/infrastructure/database/prisma.client';
import { canReadFinance } from '../../../shared/finance/finance-access';
import { normalizeForSearch } from '../utils/search-normalize';

const num = (v: any) => Number(v ?? 0);

export class ProductListController {
  async list(req: Request, res: Response) {
    try {
      const businessId = String(res.locals.businessId || req.query.businessId || '');
      if (!businessId) return res.status(401).json({ message: 'B?n c?n dang nh?p d? xem s?n ph?m' });

      const keyword = normalizeForSearch(req.query.q);
      const categoryId = String(req.query.categoryId || '').trim();
      const status = String(req.query.status || '').trim();
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(60, Math.max(1, Number(req.query.pageSize) || 12));
      // F10: gia von / gia tri von / bien loi nhuan chi Owner duoc xem.
      const finance = canReadFinance(res.locals);

      const [templates, categories] = await Promise.all([
        prisma.productTemplate.findMany({
          where: { businessId },
          include: {
            category: { include: { parent: true } },
            units: {
              select: {
                id: true,
                name: true,
                factor: true,
                isBase: true,
                sortOrder: true,
                variantUnits: {
                  select: { id: true, variantId: true, barcode: true, salePrice: true, isActive: true },
                },
              },
              orderBy: [{ isBase: 'desc' as const }, { sortOrder: 'asc' as const }],
            },
            productVariants: {
              where: { isActive: true },
              include: {
                inventoryBalances: true,
                defaultShelfCell: { include: { shelf: { select: { code: true } } } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.category.findMany({ where: { businessId }, include: { parent: true }, orderBy: { name: 'asc' } }),
      ]);

      const mapped = templates.map((t: any) => {
        const variants = t.productVariants || [];
        const stockQty = variants.reduce(
          (sum: number, v: any) => sum + (v.inventoryBalances || []).reduce((s: number, b: any) => s + num(b.quantityOnHand), 0),
          0
        );
        // Tồn kho lưu theo đơn vị cơ sở; tồn theo đơn vị lớn được quy đổi khi đọc.
        const templateUnits = t.units || [];
        const baseQtyOf = (variant: any) =>
          (variant.inventoryBalances || []).reduce((s: number, b: any) => s + num(b.quantityOnHand), 0);
        const unitStockFor = (variant: any, baseQty: number) =>
          templateUnits
            .filter((unit: any) => {
              if (unit.isBase) return true;
              return (unit.variantUnits || []).some((row: any) => row.variantId === variant.id && row.isActive);
            })
            .map((unit: any) => {
              const row = (unit.variantUnits || []).find((item: any) => item.variantId === variant.id);
              return {
                unitId: unit.id,
                name: unit.name,
                factor: unit.factor,
                isBase: !!unit.isBase,
                barcode: row?.barcode ?? null,
                salePrice: row?.salePrice != null ? num(row.salePrice) : null,
                onHand: unit.factor > 0 ? Math.floor(baseQty / unit.factor) : 0,
              };
            });
        // Tồn theo từng đơn vị ở cấp sản phẩm: cộng số đơn vị nguyên vẹn của từng biến thể
        // (không gộp tồn lẻ của nhiều biến thể thành một đơn vị lớn không có thật).
        const templateUnitStock = templateUnits.map((unit: any) => {
          let onHand = 0;
          for (const variant of variants) {
            const applicable =
              unit.isBase ||
              (unit.variantUnits || []).some((row: any) => row.variantId === variant.id && row.isActive);
            if (!applicable) continue;
            const factor = Number(unit.factor) || 1;
            onHand += Math.floor(baseQtyOf(variant) / factor);
          }
          return {
            unitId: unit.id,
            name: unit.name,
            factor: unit.factor,
            isBase: !!unit.isBase,
            onHand,
          };
        });
        const baseUnitName =
          templateUnits.find((unit: any) => unit.isBase)?.name || t.unitOfMeasure || 'Cái';
        const stockValue = variants.reduce(
          (sum: number, v: any) =>
            sum + (v.inventoryBalances || []).reduce((s: number, b: any) => s + num(b.quantityOnHand) * num(v.costPrice), 0),
          0
        );
        const retailValue = variants.reduce(
          (sum: number, v: any) =>
            sum + (v.inventoryBalances || []).reduce((s: number, b: any) => s + num(b.quantityOnHand) * num(v.basePrice), 0),
          0
        );
        const avgCost = variants.length
          ? Math.round(variants.reduce((s: number, v: any) => s + num(v.costPrice), 0) / variants.length / 1000) * 1000
          : 0;
        const avgPrice = variants.length
          ? Math.round(variants.reduce((s: number, v: any) => s + num(v.basePrice), 0) / variants.length / 1000) * 1000
          : 0;

        const categoryPath = t.category
          ? t.category.parent
            ? `${t.category.parent.name} > ${t.category.name}`
            : t.category.name
          : null;

        return {
          id: t.id,
          code: t.code || `TMP-${t.id.slice(0, 6).toUpperCase()}`,
          name: t.name,
          description: t.description,
          imageUrl: t.imageUrl,
          unitOfMeasure: baseUnitName,
          hasLotTracking: !!t.hasLotTracking,
          isActive: t.isActive !== false,
          categoryId: t.categoryId,
          categoryName: t.category?.name || null,
          categoryPath,
          variantCount: variants.length,
          stockQty,
          units: templateUnitStock,
          // F10: gia von va gia tri von chi Owner duoc xem.
          ...(finance ? { stockValue, avgCost } : {}),
          retailValue,
          avgPrice,
          skus: variants.map((v: any) => {
            const baseQty = (v.inventoryBalances || []).reduce((s: number, b: any) => s + num(b.quantityOnHand), 0);
            return {
              id: v.id,
              sku: v.sku,
              barcode: v.barcode,
              basePrice: num(v.basePrice),
              ...(finance ? { costPrice: num(v.costPrice) } : {}),
              stockQty: baseQty,
              unitOfMeasure: baseUnitName,
              units: unitStockFor(v, baseQty),
              shelf: v.defaultShelfCell
                ? {
                    code: v.defaultShelfCell.shelf?.code ?? null,
                    level: v.defaultShelfCell.level,
                    slot: v.defaultShelfCell.slot,
                  }
                : null,
            };
          }),
        };
      });

      const activeCount = mapped.filter((m) => m.isActive).length;
      const totalStockValue = mapped.reduce((s, m) => s + (m.stockValue ?? 0), 0);
      const totalRetailValue = mapped.reduce((s, m) => s + m.retailValue, 0);
      const totalVariants = mapped.reduce((s, m) => s + m.variantCount, 0);

      const level1 = categories.filter((c) => !c.parentId);
      const level2 = categories.filter((c) => !!c.parentId);

      const parentCounts = level1
        .map((parent: any) => ({
          id: parent.id,
          name: parent.name,
          count: mapped.filter((m) => {
            const cat = categories.find((c: any) => c.id === m.categoryId);
            return cat && (cat.id === parent.id || cat.parentId === parent.id);
          }).length,
        }))
        .sort((a, b) => b.count - a.count);

      const stats = {
        totalTemplates: mapped.length,
        totalVariants,
        totalCategories: categories.length,
        level1Count: level1.length,
        level2Count: level2.length,
        activePercent: mapped.length ? Math.round((activeCount / mapped.length) * 100) : 0,
        // F10: tong gia tri von va bien loi nhuan chi Owner duoc xem.
        ...(finance
          ? {
              totalStockValue: Math.round(totalStockValue),
              grossMarginPercent:
                totalRetailValue > 0
                  ? Math.round(((totalRetailValue - totalStockValue) / totalRetailValue) * 100)
                  : 0,
            }
          : {}),
        missingCategoryCount: mapped.filter((m) => !m.categoryId).length,
        topCategories: parentCounts.slice(0, 2),
      };

      const categoryOptions = categories.map((c: any) => ({
        id: c.id,
        name: c.name,
        parentId: c.parentId,
        parentName: c.parent?.name || null,
        count: mapped.filter((m) =>
          c.parentId ? m.categoryId === c.id : m.categoryId === c.id || categories.some((x: any) => x.id === m.categoryId && x.parentId === c.id)
        ).length,
      }));

      let items = mapped;
      if (keyword) {
        // So kh?p tr�n chu?i d� chu?n ho�: g� c� d?u hay kh�ng d?u d?u ra c�ng k?t qu?.
        items = items.filter(
          (m) =>
            normalizeForSearch(m.name).includes(keyword) ||
            normalizeForSearch(m.code).includes(keyword) ||
            (m.skus || []).some(
              (s: any) =>
                normalizeForSearch(s.sku).includes(keyword) || normalizeForSearch(s.barcode).includes(keyword)
            )
        );
      }
      if (categoryId) {
        const childIds = categories.filter((c: any) => c.parentId === categoryId).map((c: any) => c.id);
        items = items.filter((m) => m.categoryId === categoryId || childIds.includes(m.categoryId));
      }
      if (status === 'active') items = items.filter((m) => m.isActive);
      if (status === 'inactive') items = items.filter((m) => !m.isActive);
      if (status === 'missing-category') items = items.filter((m) => !m.categoryId);

      const total = items.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const safePage = Math.min(page, totalPages);
      const paged = items.slice((safePage - 1) * pageSize, safePage * pageSize);

      return res.json({
        stats,
        categories: categoryOptions,
        items: paged,
        pagination: { page: safePage, pageSize, total, totalPages },
      });
    } catch (err: any) {
      console.error(err);
      return res.status(500).json({ message: err.message || 'L?i h? th?ng' });
    }
  }
}
