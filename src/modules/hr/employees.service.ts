import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { date, id, isoDate, oneOf, text } from "./hr.input";

const normalize = (value: string) =>
  value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").trim();

const PHONE_PREFIXES = new Set([
  "032", "033", "034", "035", "036", "037", "038", "039", "086", "096", "097", "098",
  "081", "082", "083", "084", "085", "088", "091", "094",
  "070", "076", "077", "078", "079", "089", "090", "093",
  "052", "056", "058", "092", "059", "099",
]);

/** Ho ten chi chua chu cai va dau cach. */
function personName(value: unknown): string {
  const raw = text(value, "Ten nhan vien", 150).replace(/\s+/g, " ");
  if (!/^[\p{L}]+( [\p{L}]+)*$/u.test(raw)) {
    throw new HttpError(400, "Ho ten chi duoc chua chu cai va dau cach.");
  }
  return raw;
}

/** So dien thoai 10 chu so, bat dau bang dau so hop le. */
function vietnamesePhone(value: unknown): string {
  const digits = text(value, "So dien thoai", 20).replace(/\D/g, "");
  if (!/^\d{10}$/.test(digits) || !PHONE_PREFIXES.has(digits.slice(0, 3))) {
    throw new HttpError(400, "So dien thoai phai co 10 chu so va dau so hop le.");
  }
  return digits;
}

/** Email chuan hoa ve chu thuong de chong trung theo case. */
function emailAddress(value: unknown, required = false): string | null {
  if (!required && (value === undefined || value === null || value === "")) return null;
  const raw = text(value, "Email", 320).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(raw)) throw new HttpError(400, "Email khong hop le.");
  return raw;
}

const aliases = {
  fullName: ["ten", "ho ten", "hoten", "ten nhan vien", "name", "fullname"],
  phone: ["sdt", "so dien thoai", "dien thoai", "phone", "mobile"],
  email: ["email", "dia chi email", "mail"],
  status: ["trang thai", "trangthai", "status"],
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

/** Doc cot theo tieu de tieng Viet hoac tieng Anh. */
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

  async myProfile(businessId: string, userId: string) {
    const employee = await prisma.employee.findFirst({
      where: { businessId, userId, status: "ACTIVE" },
      select: { id: true, code: true, fullName: true, phone: true, email: true, status: true, createdAt: true },
    });
    if (!employee) {
      throw new HttpError(404, "Tai khoan chua duoc lien ket voi ho so nhan vien dang lam viec.");
    }
    return { employee: { ...employee, createdAt: employee.createdAt.toISOString() } };
  }

  async create(businessId: string, body: Record<string, unknown>) {
    const fullName = personName(body.fullName);
    const phone = vietnamesePhone(body.phone);
    const email = emailAddress(body.email, true) as string;
    const status = body.status === undefined
      ? "ACTIVE"
      : oneOf(body.status, "Trang thai", ["ACTIVE", "INACTIVE"] as const);
    const code = body.code ? text(body.code, "Ma nhan vien", 30) : await nextCode(businessId);
    const duplicate = await prisma.employee.findFirst({
      where: {
        businessId,
        OR: [
          { code },
          { email: { equals: email, mode: "insensitive" } },
          { phone },
        ],
      },
      select: { code: true, email: true, phone: true },
    });
    if (duplicate) throw new HttpError(409, "Ma, email hoac so dien thoai nay da ton tai.");
    const membership = await prisma.user.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        memberships: { some: { businessId, status: "ACTIVE" } },
      },
      select: { id: true },
    });
    const row = await prisma.employee.create({
      data: { businessId, code, fullName, phone, email, status, userId: membership?.id ?? null },
    });
    return { employee: present(row) };
  }

  async update(businessId: string, employeeId: string, body: Record<string, unknown>) {
    id(employeeId, "employeeId");
    const existing = await prisma.employee.findFirst({ where: { id: employeeId, businessId } });
    if (!existing) throw new HttpError(404, "Khong tim thay nhan vien.");
    const fullName = body.fullName === undefined ? existing.fullName : personName(body.fullName);
    const phone = body.phone === undefined ? existing.phone : vietnamesePhone(body.phone);
    const email = body.email === undefined ? existing.email : emailAddress(body.email, true);
    const status = body.status === undefined
      ? existing.status
      : oneOf(body.status, "Trang thai", ["ACTIVE", "INACTIVE"] as const);
    const duplicate = await prisma.employee.findFirst({
      where: {
        businessId,
        id: { not: employeeId },
        OR: [
          ...(email ? [{ email: { equals: email, mode: "insensitive" as const } }] : []),
          ...(phone ? [{ phone }] : []),
        ],
      },
      select: { id: true },
    });
    if (duplicate) throw new HttpError(409, "Email hoac so dien thoai nay da ton tai.");
    const membership = email ? await prisma.user.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        memberships: { some: { businessId, status: "ACTIVE" } },
      },
      select: { id: true },
    }) : null;
    const row = await prisma.employee.update({
      where: { id: employeeId },
      data: { fullName, phone, email, status, userId: membership?.id ?? null },
    });
    return { employee: present(row) };
  }

  /** Dong bo thanh vien dang hoat dong thanh ho so nhan vien; khong tao lai ho so da co. */
  async syncMembers(businessId: string) {
    const memberships = await prisma.businessMembership.findMany({
      where: { businessId, status: "ACTIVE", user: { status: "ACTIVE" } },
      select: { user: { select: { id: true, email: true, fullName: true } } },
      orderBy: { createdAt: "asc" },
    });
    const candidates = memberships
      .map((row) => row.user)
      .filter((user) => /^\S+@\S+\.\S+$/.test(user.email));
    if (!candidates.length) return { created: 0, employees: [] as EmployeeRow[] };

    const existing = await prisma.employee.findMany({
      where: { businessId },
      select: { userId: true, email: true },
    });
    const linkedUsers = new Set(existing.map((row) => row.userId).filter(Boolean));
    const linkedEmails = new Set(existing.map((row) => row.email?.toLowerCase()).filter(Boolean));
    const missing = candidates.filter(
      (user) => !linkedUsers.has(user.id) && !linkedEmails.has(user.email.toLowerCase()),
    );
    if (!missing.length) return { created: 0, employees: [] as EmployeeRow[] };

    let next = Number((await nextCode(businessId)).replace(/^NV/, ""));
    const created = await prisma.$transaction(async (tx) => {
      const rows: EmployeeRow[] = [];
      for (const user of missing) {
        const duplicate = await tx.employee.findFirst({
          where: {
            businessId,
            OR: [{ userId: user.id }, { email: { equals: user.email, mode: "insensitive" } }],
          },
          select: { id: true },
        });
        if (duplicate) continue;
        rows.push(await tx.employee.create({
          data: {
            businessId,
            code: `NV${String(next++).padStart(3, "0")}`,
            fullName: user.fullName.trim().slice(0, 150) || "Thanh vien",
            email: user.email.toLowerCase(),
            userId: user.id,
            status: "ACTIVE",
          },
        }));
      }
      return rows;
    });
    return { created: created.length, employees: created.map(present) };
  }

  async remove(businessId: string, employeeId: string) {
    id(employeeId, "employeeId");
    const result = await prisma.employee.deleteMany({ where: { id: employeeId, businessId } });
    if (!result.count) throw new HttpError(404, "Khong tim thay nhan vien.");
    return { ok: true };
  }

  /** Import danh sach nhan vien tu Excel. */
  async import(businessId: string, file: Express.Multer.File) {
    const workbook = new ExcelJS.Workbook();
    try {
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
      status: headers.findIndex((header) => aliases.status.includes(header)) + 1,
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
    const accepted: Array<{ row: number; fullName: string; phone: string; email: string; status: string }> = [];

    sheet.eachRow((row, index) => {
      if (index === 1) return;
      const rawFullName = cell(row, columns.fullName);
      const rawPhone = cell(row, columns.phone);
      const rawEmail = cell(row, columns.email);
      const rawStatus = columns.status ? cell(row, columns.status) : "";
      if (!rawFullName && !rawPhone && !rawEmail) return;
      let message = "";
      let fullName = "";
      let phone = "";
      let email = "";
      let status = "ACTIVE";
      try {
        fullName = personName(rawFullName);
      } catch {
        message = "Ho ten chi duoc chua chu cai va dau cach.";
      }
      if (!message) {
        try {
          phone = vietnamesePhone(rawPhone);
        } catch {
          message = "So dien thoai phai co 10 chu so va dau so hop le.";
        }
      }
      if (!message) {
        try {
          email = emailAddress(rawEmail, true) as string;
        } catch {
          message = "Email khong hop le.";
        }
      }
      if (!message) {
        const normalizedStatus = normalize(rawStatus);
        status = ["inactive", "ngung lam viec", "dang ngung lam viec", "0"].includes(normalizedStatus)
          ? "INACTIVE"
          : "ACTIVE";
      }
      if (!message && (usedEmails.has(email) || seenEmails.has(email))) message = "Email da ton tai.";
      if (!message && (usedPhones.has(phone) || seenPhones.has(phone))) message = "So dien thoai da ton tai.";
      if (message) {
        errors.push({ row: index, message });
        return;
      }
      seenEmails.add(email);
      seenPhones.add(phone);
      accepted.push({ row: index, fullName, phone, email, status });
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
            status: entry.status,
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
    sheet.addRow(["Ten nhan vien", "So dien thoai", "Email", "Trang thai"]);
    sheet.getRow(1).font = { bold: true };
    sheet.addRow(["Nguyen Van A", "0901234567", "nhanvien@example.com", "Dang lam viec"]);
    sheet.columns = [{ width: 28 }, { width: 20 }, { width: 34 }, { width: 20 }];
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }
}

export { emailAddress, personName, vietnamesePhone };

export const employeesService = new EmployeesService();
