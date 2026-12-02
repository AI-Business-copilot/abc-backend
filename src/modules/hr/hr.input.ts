import { Prisma } from "@prisma/client";

import { HttpError } from "../../shared/http/http-error";

/** Gia tri van ban bat buoc, da cat khoang trang va gioi han do dai. */
export function text(value: unknown, name: string, max = 150): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${name} khong duoc de trong.`);
  }
  const result = value.trim();
  if (result.length > max) throw new HttpError(400, `${name} toi da ${max} ky tu.`);
  return result;
}

export function optionalText(value: unknown, name: string, max = 150): string | null {
  if (value === undefined || value === null || value === "") return null;
  return text(value, name, max);
}

/** Ngày từ form luôn là yyyy-mm-dd; đưa về UTC để không đổi ngày theo timezone máy chủ. */
export function date(value: unknown, name: string, required = true): Date | null {
  if (value === undefined || value === null || value === "") {
    if (required) throw new HttpError(400, `${name} khong duoc de trong.`);
    return null;
  }
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HttpError(400, `${name} phai co dinh dang yyyy-mm-dd.`);
  }
  const result = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(result.getTime()) || result.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${name} khong hop le.`);
  }
  return result;
}

export function time(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new HttpError(400, `${name} phai co dinh dang HH:mm.`);
  }
  return value;
}

export function decimal(value: unknown, name: string, min = 0, max = 1_000_000_000): Prisma.Decimal {
  const raw = typeof value === "number" || typeof value === "string" ? String(value).trim().replace(/,/g, "") : "";
  if (!raw || !/^\d+(\.\d{1,2})?$/.test(raw)) {
    throw new HttpError(400, `${name} phai la so thap phan hop le.`);
  }
  const amount = new Prisma.Decimal(raw);
  if (amount.lt(min) || amount.gt(max)) {
    throw new HttpError(400, `${name} phai nam trong khoang ${min} den ${max}.`);
  }
  return amount;
}

export function integer(value: unknown, name: string, min: number, max: number): number {
  const result = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new HttpError(400, `${name} phai la so nguyen tu ${min} den ${max}.`);
  }
  return result;
}

export function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new HttpError(400, `${name} khong hop le.`);
  }
  return value as T;
}

export function boolean(value: unknown, name: string, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new HttpError(400, `${name} phai la true hoac false.`);
}

export function id(value: unknown, name: string): string {
  const result = text(value, name, 40);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result)) {
    throw new HttpError(400, `${name} khong hop le.`);
  }
  return result;
}

export function stringArray(value: unknown, name: string): string[] {
  const raw = typeof value === "string" ? safeParse(value, name) : value;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HttpError(400, `${name} phai la danh sach ma.`);
  }
  return [...new Set(raw.map((item) => String(item).trim()))];
}

export function numberArray(value: unknown, name: string, min: number, max: number): number[] {
  const raw = typeof value === "string" ? safeParse(value, name) : value;
  if (!Array.isArray(raw) || raw.some((item) => !Number.isInteger(item) || item < min || item > max)) {
    throw new HttpError(400, `${name} phai la danh sach so tu ${min} den ${max}.`);
  }
  return [...new Set(raw as number[])].sort((a, b) => a - b);
}

export function jsonArray(value: unknown, name: string): unknown[] {
  const raw = typeof value === "string" ? safeParse(value, name) : value;
  if (!Array.isArray(raw)) throw new HttpError(400, `${name} phai la danh sach.`);
  return raw;
}

function safeParse(value: string, name: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new HttpError(400, `${name} khong phai JSON hop le.`);
  }
}

export function money(value: Prisma.Decimal | number | string): string {
  return value instanceof Prisma.Decimal ? value.toFixed(2) : Number(value).toFixed(2);
}

export function isoDate(value: Date | null | undefined): string | null {
  return value ? value.toISOString().slice(0, 10) : null;
}
