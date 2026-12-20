import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { date, money, object, requiredText } from "../purchases/purchases.input";

type Direction = "IN" | "OUT";
type FundType = "CASH" | "BANK";

const defaultCategories: Record<Direction, { code: string; name: string; description: string }[]> = {
  IN: [{ code: "OTHER_IN", name: "Thu khác", description: "Khoản thu ngoài bán hàng" }],
  OUT: [
    { code: "CASH_EXPENSE", name: "Chi tiền mặt", description: "Chi phí vận hành, mua sắm nhỏ" },
    { code: "CUSTOMER_REFUND", name: "Hoàn tiền khách", description: "Trả lại tiền cho khách hàng" },
    { code: "OTHER_OUT", name: "Chi khác", description: "Khoản chi ngoài danh mục" },
  ],
};

const optionalText = (value: unknown, name: string, max: number) =>
  value === undefined || value === null || value === "" ? null : requiredText(value, name, max);

function parsePage(query: Record<string, unknown>) {
  const page = Number(query.page ?? 1);
  const pageSize = Number(query.pageSize ?? 20);
  if (!Number.isInteger(page) || page < 1) throw new HttpError(400, "Trang phải là số nguyên dương.");
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    throw new HttpError(400, "Số dòng mỗi trang phải từ 1 đến 100.");
  }
  return { page, pageSize, skip: (page - 1) * pageSize };
}

/// Ngày từ mobile là ngày Việt Nam; dời mốc về UTC để khớp created_at lưu trên máy chủ.
function dateRange(query: Record<string, unknown>) {
  const from = date(query.from, "from");
  const to = date(query.to, "to");
  if (!from && !to) return undefined;
  return {
    ...(from ? { gte: new Date(from.getTime() - 7 * 3600_000) } : {}),
    ...(to ? { lt: new Date(to.getTime() + 24 * 3600_000 - 7 * 3600_000) } : {}),
  };
}

function parseDirection(value: unknown, field = "direction"): Direction {
  if (value !== "IN" && value !== "OUT") throw new HttpError(400, `${field} phải là IN hoặc OUT.`);
  return value;
}

function parseFundType(value: unknown): FundType {
  if (value !== "CASH" && value !== "BANK") throw new HttpError(400, "Quỹ phải là CASH hoặc BANK.");
  return value;
}

type VoucherRow = {
  id: string;
  businessId: string;
  fundType: string;
  direction: string;
  code: string;
  category: string;
  categoryDescription: string | null;
  recipientOrPayer: string | null;
  phone: string | null;
  amount: Prisma.Decimal;
  notes: string | null;
  status: string;
  createdBy: string;
  createdAt: Date | null;
};

function present(voucher: VoucherRow) {
  return {
    ...voucher,
    amount: voucher.amount.toFixed(2),
    createdAt: voucher.createdAt ? voucher.createdAt.toISOString() : null,
  };
}

/// Mã phiếu thân thiện với người dùng; va chạm rất hiếm nên để DB unique xử lý.
function nextCode(fundType: FundType, direction: Direction) {
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date()).replaceAll("-", "");
  const prefix = direction === "IN" ? "PT" : "PC";
  const suffix = fundType === "BANK" ? "NK" : "TM";
  return `${prefix}${suffix}${day}-${String(Date.now()).slice(-4)}`;
}

export class CashbookService {
  async listVouchers(businessId: string, query: Record<string, unknown>) {
    const { page, pageSize, skip } = parsePage(query);
    const fundType = query.fundType ?? "ALL";
    if (fundType !== "ALL" && fundType !== "CASH" && fundType !== "BANK") {
      throw new HttpError(400, "Bộ lọc quỹ không hợp lệ.");
    }
    const direction = query.direction ?? "ALL";
    if (direction !== "ALL" && direction !== "IN" && direction !== "OUT") {
      throw new HttpError(400, "Bộ lọc chiều phiếu không hợp lệ.");
    }
    const search = query.search === undefined || query.search === "" ? "" : requiredText(query.search, "search", 100).trim();
    const where: Prisma.CashVoucherWhereInput = {
      businessId,
      createdAt: dateRange(query),
      ...(fundType === "ALL" ? {} : { fundType }),
      ...(direction === "ALL" ? {} : { direction }),
      ...(search ? {
        OR: [
          { code: { contains: search, mode: "insensitive" } },
          { category: { contains: search, mode: "insensitive" } },
          { recipientOrPayer: { contains: search, mode: "insensitive" } },
          { notes: { contains: search, mode: "insensitive" } },
        ],
      } : {}),
    };
    const [items, total] = await Promise.all([
      prisma.cashVoucher.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip,
        take: pageSize,
      }),
      prisma.cashVoucher.count({ where }),
    ]);
    return {
      items: items.map(present),
      pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) },
    };
  }

  async createVoucher(businessId: string, userId: string, value: unknown) {
    const body = object(value);
    const fundType = parseFundType(body.fundType);
    const direction = parseDirection(body.direction);
    const category = requiredText(body.category, "category", 100);
    const normalizedCategory = category.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
    if (["SUPPLIER_PAYMENT", "TRA NCC", "TRA NHA CUNG CAP", "THANH TOAN NCC"].includes(normalizedCategory)) throw new HttpError(400, "Ghi nhận trả NCC tại Phiếu nhận & thanh toán để giảm đúng công nợ; không tạo phiếu chi riêng lần nữa.");
    const amount = money(body.amount, "amount");
    if (amount.isZero()) throw new HttpError(400, "Số tiền phiếu phải lớn hơn 0.");
    const code = body.code === undefined || body.code === ""
      ? nextCode(fundType, direction)
      : requiredText(body.code, "code", 50);
    try {
      const voucher = await prisma.cashVoucher.create({
        data: {
          businessId,
          fundType,
          direction,
          code,
          category,
          categoryDescription: optionalText(body.categoryDescription, "categoryDescription", 255),
          recipientOrPayer: optionalText(body.recipientOrPayer, "recipientOrPayer", 255),
          phone: optionalText(body.phone, "phone", 20),
          amount,
          notes: optionalText(body.notes, "notes", 1000),
          status: "COMPLETED",
          createdBy: userId,
        },
      });
      if (body.recipientOrPayer && typeof body.recipientOrPayer === "string") {
        const name = body.recipientOrPayer.trim();
        if (name && name.length <= 150) {
          await prisma.cashVoucherRecipient.upsert({
            where: { businessId_name: { businessId, name } },
            create: { businessId, name, phone: optionalText(body.phone, "phone", 20) },
            update: {},
          });
        }
      }
      return present(voucher);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new HttpError(409, "Mã phiếu hoặc danh mục đã tồn tại trong cửa hàng.");
      }
      throw error;
    }
  }

  async listMeta(businessId: string) {
    const [categories, recipients] = await Promise.all([
      prisma.cashVoucherCategory.findMany({
        where: { businessId },
        orderBy: [{ direction: "asc" }, { name: "asc" }],
      }),
      prisma.cashVoucherRecipient.findMany({ where: { businessId }, orderBy: { name: "asc" } }),
    ]);
    const merge = (direction: Direction) => {
      const result = [...defaultCategories[direction]];
      for (const row of categories.filter((item) => item.direction === direction)) {
        if (result.some((item) => item.name.toLowerCase() === row.name.toLowerCase())) continue;
        result.push({ code: row.code, name: row.name, description: row.description ?? "" });
      }
      return result;
    };
    return {
      categories: { IN: merge("IN"), OUT: merge("OUT") },
      recipients: recipients.map((item) => ({ name: item.name, phone: item.phone ?? "" })),
    };
  }

  async addCategory(businessId: string, value: unknown) {
    const body = object(value);
    const direction = parseDirection(body.direction);
    const name = requiredText(body.name, "name", 100);
    try {
      const created = await prisma.cashVoucherCategory.create({
        data: {
          businessId,
          direction,
          name,
          code: body.code === undefined || body.code === ""
            ? `CUSTOM-${Date.now()}`
            : requiredText(body.code, "code", 100),
          description: optionalText(body.description, "description", 255),
          isSystem: false,
        },
      });
      return { code: created.code, name: created.name, description: created.description ?? "" };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new HttpError(409, "Loại phiếu này đã tồn tại.");
      }
      throw error;
    }
  }

  async addRecipient(businessId: string, value: unknown) {
    const body = object(value);
    const name = requiredText(body.name, "name", 150);
    try {
      const created = await prisma.cashVoucherRecipient.create({
        data: {
          businessId,
          name,
          phone: optionalText(body.phone, "phone", 20),
        },
      });
      return { name: created.name, phone: created.phone ?? "" };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new HttpError(409, "Người này đã có trong danh sách.");
      }
      throw error;
    }
  }
}

export const cashbookService = new CashbookService();
