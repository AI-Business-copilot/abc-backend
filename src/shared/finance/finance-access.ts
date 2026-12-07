/**
 * F10: quyen doc so lieu tai chinh (gia von, loi nhuan) chi danh cho Owner.
 *
 * `finance.read` la quyen doc (xem bao cao, gia von hien thi). No khac voi
 * quyen ghi: nhan vien duoc cap `products.manage` van tao/sua SKU binh thuong,
 * nhung khong duoc dat gia von.
 */

/** True when the requester may read cost/profit figures. */
export function canReadFinance(locals: Record<string, unknown>): boolean {
  const codes = locals.permissionCodes as string[] | undefined;
  return Array.isArray(codes) && codes.includes("finance.read");
}

/**
 * Bo cac truong tai chinh khi nguoi goi khong co `finance.read`.
 * Giu nguyen hinh dang cua du lieu (khong gan undefined) de response van hop le.
 */
export function withoutFinance<T extends Record<string, unknown>>(
  row: T,
  keys: string[],
  finance: boolean,
): T {
  if (finance) return row;
  const copy: Record<string, unknown> = { ...row };
  for (const key of keys) delete copy[key];
  return copy as T;
}

/**
 * Bo cac truong tai chinh nam trong mot object JSON (vi du `metrics` cua canh bao AI).
 * Khong sua doi doi tuong goc.
 */
export function withoutFinanceMetrics<T>(metrics: T, keys: string[], finance: boolean): T {
  if (finance || !metrics || typeof metrics !== "object" || Array.isArray(metrics)) return metrics;
  const copy: Record<string, unknown> = { ...(metrics as Record<string, unknown>) };
  for (const key of keys) delete copy[key];
  return copy as T;
}
