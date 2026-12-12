export const RESERVED_BUSINESS_ROLE_PERMISSION_CODES = new Set([
  "business.roles.manage",
  "business.update",
  "employees.manage",
  "invitations.manage",
  "business.memberships.manage",
  "business.audit.read",
  "attendance.manage",
  "payroll.manage",
  "payroll.read",
  "inventory.audit.approve_item",
  "inventory.audit.create",
  "inventory.audit.apply",
  "inventory.audit.approve",
  "inventory.scrap.approve",
  "inventory.scrap.assign",
  // F10: gia von va loi nhuan chi danh cho Owner. Khong cap duoc cho vai tro nhan vien.
  "finance.read",
]);

export function isAssignableBusinessPermission(permission: { code: string; scope: string }) {
  return (
    permission.scope === "BUSINESS" &&
    !RESERVED_BUSINESS_ROLE_PERMISSION_CODES.has(permission.code)
  );
}
