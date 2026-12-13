import { Prisma } from "@prisma/client";
import { HttpError } from "../../shared/http/http-error";

export function requiredText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw new HttpError(400, `Invalid ${name} (1-${max} characters).`);
  return value.trim();
}

export function purchaseDateOf(time: Date) {
  return new Date(time.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function optionalText(value: unknown, name: string, max: number) {
  return value === undefined || value === null || value === "" ? null : requiredText(value, name, max);
}

export function actualTime(value: unknown, name: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw new HttpError(400, `${name} must be an ISO timestamp with timezone.`);
  const time = new Date(value);
  // Validate the calendar date too (Date otherwise normalizes e.g. February 30).
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(time.getTime()) || !Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== value.slice(0, 10) || time.getTime() > Date.now()) throw new HttpError(400, `${name} must be a valid time that is not in the future.`);
  return time;
}

export async function orderEvent(tx: Prisma.TransactionClient, history: unknown, userId: string, action: string, detail: Record<string, string | null>) {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { fullName: true } });
  const events = Array.isArray(history) ? history : [];
  return [...events, { action, userId, userName: user?.fullName ?? userId, at: new Date().toISOString(), ...detail }] as Prisma.InputJsonArray;
}
