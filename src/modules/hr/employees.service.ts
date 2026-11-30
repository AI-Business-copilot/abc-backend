import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { date, id, isoDate, optionalText, text } from "./hr.input";

const normalize = (value: string) =>
  value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").trim();

const aliases = {
  fullName: ["ten", "ho ten", "hoten", "ten nhan vien", "name", "fullname"],
  phone: ["sdt", "so dien thoai", "dien thoai", "phone", "mobile"],
  email: ["email", "dia chi email", "mail"],
};

type EmployeeRow = {
  id: string;
  code: string;
  fullName: string;
  phone: string | null;
  email: string | null;
  status: string;
  userId: string | null;
  createdAt: Date;
};

function present(row: EmployeeRow) {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

async function nextCode(businessId: string) {
  const rows = await prisma.employee.findMany({
    where: { businessId, code: { startsWith: "NV" } },
    select: { code: true },
  });
  const max = rows.reduce((acc, row) => {
    const value = Number(row.code.replace(/^NV/, ""));
    return Number.isInteger(value) && value > acc ? value : acc;
  }, 0);
  return `NV${String(max + 1).padStart(3, "0")}`;
}

/** Đọc cột theo tiêu đề tiếng Việt hoặc tiếng Anh, chấp nhận cả dạng viết liền. */
function cell(row: ExcelJS.Row, column: number | undefined): string {
  if (!column) return "";
  const value = row.getCell(column).value;
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join("").trim();
    if ("text" in value) return String(value.text).trim();
    return "";
  }
  return String(value).trim();
}

export class EmployeesService {
  async list(businessId: string, query: Record<string, unknown>) {
    const search = query.search === undefined ? "" : text(query.search, "search", 100).trim();
    const status = query.status === undefined || query.status === "" ? "ALL" : text(query.status, "status", 20);
    if (status !== "ALL" && status !== "ACTIVE" && status !== "INACTIVE") {
      throw new HttpError(400, "Trang thai nhan vien khong hop le.");
    }
    const rows = await prisma.employee.findMany({
      where: {
        businessId,
        ...(status === "ALL" ? {} : { status }),
        ...(search ? {
          OR: [
            { fullName: { contains: search, mode: "insensitive" } },
            { code: { contains: search, mode: "insensitive" } },
            { email: { contains: search, mode: "insensitive" } },
            { phone: { contains: search } },
          ],
        } : {}),
      },
      orderBy: [{ code: "asc" }],
      take: 1000,
    });
    return { employees: rows.map(present) };
  }

  async create(businessId: string, body: Record<string, unknown>) {
    const fullName = text(body.fullName, "Ten nhan vien", 150);
    const phone = optionalText(body.phone, "So dien thoai", 20);
    const email = optionalText(body.email, "Email", 320);
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, "Email khong hop le.");
    if (phone && !/^[0-9+\s().-]{8,20}$/.test(phone)) throw new HttpError(400, "So dien thoai khong hop le.");
    const code = body.code ? text(body.code, "Ma nhan vien", 30) : await nextCode(businessId);
    const duplicate = await prisma.employee.findFirst({
      where: { businessId, OR: [{ code }, ...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] },
      select: { code: true, email: true, phone: true },
    });
    if (duplicate) throw new HttpError(409, "Ma, email hoac so dien thoai nay da ton tai.");
    // Lien ket tai khoan da co trong cung doanh nghiep de phuc vu lich su ban hang.
    const membership = email ? await prisma.user.findFirst({
      where: { email, memberships: { some: { businessId, status: "ACTIVE" } } },
      select: { id: true },
    }) : null;
    const row = await prisma.employee.create({
      data: { businessId, code, fullName, phone, email, userId: membership?.id ?? null },
    });
    return { employee: present(row) };
  }

  async update(businessId: string, employeeId: string, body: Record<string, unknown>) {
    id(employeeId, "employeeId");
    const existing = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay nhan vien.");
    const fullName = body.fullName === undefined ? existing.fullName : text(body.fullName, "Ten nhan vien", 150);
    const phone = body.phone === undefined ? existing.phone : optionalText(body.phone, "So dien thoai", 20);
    const email = body.email === undefined ? existing.email : optionalText(body.email, "Email", 320);
    const status = body.status === undefined ? existing.status : text(body.status, "Trang thai", 20);
    if (!["ACTIVE", "INACTIVE"].includes(status)) throw new HttpError(400, "Trang thai khong hop le.");
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new HttpError(400, "Email khong hop le.");
    const duplicate = await prisma.employee.findFirst({
      where: { businessId, id: { not: employeeId }, OR: [...(email ? [{ email }] : []), ...(phone ? [{ phone }] : [])] },
      select: { id: true },
    });
    if (duplicate) throw new HttpError(409, "Email hoac so dien thoai nay da ton tai.");
    const row = await prisma.employee.update({
      where: { id: employeeId },
      data: { fullName, phone, email, status },
    });
    return { employee: present(row) };
  }

  async remove(businessId: string, employeeId: string) {
    id(employeeId, "employeeId");
    const result = await prisma.employee.deleteMany({ where: { id: employeeId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay nhan vien.");
    return { ok: true };
  }

  /** Import danh sach nhan vien tu Excel; bo qua dong trung va tra ve ly do cu the. */
  async import(businessId: string, file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    try {
      if (/\.csv$/i.test(file.originalname)) {
        // Chỉ hỗ trợ .xlsx cho luồng này; giao diện tải mẫu .xlsx.
        throw new Error();
      }
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } catch {
      throw new HttpError(400, "Khong doc duoc file. Hay dung mau Excel .xlsx.");
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount < 2) throw new HttpError(400, "File can co tieu de o dong dau va it nhat mot nhan vien.");
    if (sheet.rowCount > 1001) throw new HttpError(400, "Moi file toi da 1000 nhan vien.");
    const headers = Array.from({ length: Math.max(sheet.columnCount, 3) }, (_, index) => normalize(cell(sheet.getRow(1), index + 1)));
    const columns = {
      fullName: headers.findIndex((header) => aliases.fullName.includes(header)) + 1,
      phone: headers.findIndex((header) => aliases.phone.includes(header)) + 1,
      email: headers.findIndex((header) => aliases.email.includes(header)) + 1,
    };
    if (!columns.fullName || !columns.phone || !columns.email) {
      throw new HttpError(400, "Thieu cot bat buoc: ten nhan vien, so dien thoai hoac email.");
    }
    const existing = await prisma.employee.findMany({
      where: { businessId },
      select: { email: true, phone: true },
    });
    const usedEmails = new Set(existing.map((row) => row.email?.toLowerCase()).filter(Boolean));
    const usedPhones = new Set(existing.map((row) => row.phone).filter(Boolean));
    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();
    const errors: Array<{ row: number; message: string }> = [];
    const accepted: Array<{ row: number; fullName: string; phone: string; email: string }> = [];

    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const fullName = cell(row, columns.fullName);
      const phone = cell(row, columns.phone);
      const email = cell(row, columns.email).toLowerCase();
      if (!fullName && !phone && !email) return;
      let message = "";
      if (!fullName) message = "Thieu ten nhan vien.";
      else if (!phone) message = "Thieu so dien thoai.";
      else if (!email || !/^\S+@\S+\.\S+$/.test(email)) message = "Email khong hop le.";
      else if (!/^[0-9+\s().-]{8,20}$/.test(phone)) message = "So dien thoai khong hop le.";
      else if (usedEmails.has(email) || seenEmails.has(email)) message = "Email da ton tai.";
      else if (usedPhones.has(phone) || seenPhones.has(phone)) message = "So dien thoai da ton tai.";
      if (message) {
        errors.push({ row: index, message });
        return;
      }
      seenEmails.add(email);
      seenPhones.add(phone);
      accepted.push({ row: index, fullName, phone, email });
    });

    if (!accepted.length && !errors.length) throw new HttpError(400, "File khong co nhan vien nao.");

    const memberships = accepted.length ? await prisma.user.findMany({
      where: { email: { in: accepted.map((row) => row.email) }, memberships: { some: { businessId, status: "ACTIVE" } } },
      select: { id: true, email: true },
    }) : [];
    const userByEmail = new Map(memberships.map((row) => [row.email.toLowerCase(), row.id]));
    let next = Number((await nextCode(businessId)).replace(/^NV/, ""));
    const created = await prisma.$transaction(async (tx) => {
      const rows: EmployeeRow[] = [];
      for (const entry of accepted) {
        rows.push(await tx.employee.create({
          data: {
            businessId,
            code: `NV${String(next++).padStart(3, "0")}`,
            fullName: entry.fullName,
            phone: entry.phone,
            email: entry.email,
            userId: userByEmail.get(entry.email) ?? null,
          },
        }));
      }
      return rows;
    });
    return {
      created: created.length,
      skipped: errors.length,
      errors,
      employees: created.map(present),
    };
  }

  async template() {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Nhan vien");
    sheet.addRow(["Ten nhan vien", "So dien thoai", "Email"]);
    sheet.getRow(1).font = { bold: true };
    sheet.addRow(["Nguyen Van A", "0901234567", "nhanvien@example.com"]);
    sheet.columns = [{ width: 28 }, { width: 20 }, { width: 34 }];
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }
}

export const employeesService = new EmployeesService();
