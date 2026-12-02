import { Router, type NextFunction, type Request, type Response } from "express";

import { requireBusinessScope } from "../../shared/auth/business-scope.middleware";
import { requireSupabaseIdentity } from "../../shared/auth/supabase-auth.middleware";
import { HttpError } from "../../shared/http/http-error";
import { prisma } from "../../shared/infrastructure/database/prisma.client";
import { matchQuestion } from "./catalog/match.service";
import { saveExchange } from "./catalog/persist";
import { allowedIntents, ask, publicCatalog } from "./catalog/registry";

const router = Router();
router.use(requireSupabaseIdentity, requireBusinessScope);

const permissionsOf = (res: Response) => (res.locals.permissionCodes as string[] | undefined) ?? [];

/** Anyone who may ask at least one real question may keep a conversation; people with no relevant permission may not. */
function requireUsableAssistant(_req: Request, res: Response, next: NextFunction) {
  if (!allowedIntents(permissionsOf(res)).some((intent) => intent.permissions.length > 0)) { next(new HttpError(403, "Bạn không có quyền sử dụng trợ lý.")); return; }
  next();
}

function scope(locals: Record<string, unknown>) {
  return { businessId: String(locals.businessId), userId: String(locals.userId) };
}

function conversationId(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(400, "Mã cuộc trò chuyện không hợp lệ.");
  }
  return value;
}

router.get("/openai-consent", async (_req, res) => {
  const business = await prisma.business.findUniqueOrThrow({
    where: { id: String(res.locals.businessId) },
    select: { assistantOpenaiEnabled: true },
  });
  res.json({ enabled: business.assistantOpenaiEnabled });
});

router.put("/openai-consent", async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") throw new HttpError(400, "Lựa chọn đồng ý không hợp lệ.");
  const { businessId, userId } = scope(res.locals);
  const membership = await prisma.businessMembership.findFirst({
    where: { businessId, userId, status: "ACTIVE", role: { code: "OWNER" } },
    select: { id: true },
  });
  if (!membership) throw new HttpError(403, "Chỉ chủ cửa hàng mới được thay đổi lựa chọn này.");
  const business = await prisma.business.update({
    where: { id: businessId }, data: { assistantOpenaiEnabled: req.body.enabled },
    select: { assistantOpenaiEnabled: true },
  });
  res.json({ enabled: business.assistantOpenaiEnabled });
});

router.get("/catalog", (_req, res) => {
  res.json(publicCatalog(permissionsOf(res)));
});

router.get("/lookup/items", async (req, res) => {
  if (!["inventory.read", "analytics.read", "products.read"].some((code) => permissionsOf(res).includes(code))) throw new HttpError(403, "Bạn không có quyền tìm mã hàng.");
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const page = typeof req.query.page === "string" && /^[1-9]\d{0,3}$/.test(req.query.page) ? Number(req.query.page) : 1;
  const businessId = String(res.locals.businessId);
  const rows = await prisma.productVariant.findMany({
    where: { businessId, template: { businessId }, ...(search ? { OR: [{ sku: { contains: search, mode: "insensitive" } }, { template: { name: { contains: search, mode: "insensitive" } } }] } : {}) },
    select: { id: true, sku: true, isActive: true, template: { select: { name: true } } },
    orderBy: [{ isActive: "desc" }, { sku: "asc" }, { id: "asc" }], skip: (page - 1) * 8, take: 9,
  });
  res.json({ items: rows.slice(0, 8).map((row) => ({ id: row.id, sku: row.sku, name: row.template.name, isActive: row.isActive })), page, hasMore: rows.length > 8 });
});

router.post("/match", async (req, res) => {
  res.json(await matchQuestion(String(res.locals.businessId), permissionsOf(res), req.body?.question));
});

router.post("/conversations", requireUsableAssistant, async (_req, res) => {
  const result = await prisma.assistantConversation.create({
    data: scope(res.locals),
    select: { id: true, createdAt: true, updatedAt: true },
  });
  res.status(201).json(result);
});

router.get("/conversations", async (req, res) => {
  const rawPage = req.query.page === undefined ? "1" : req.query.page;
  if (typeof rawPage !== "string" || !/^[1-9]\d{0,4}$/.test(rawPage)) {
    throw new HttpError(400, "Trang không hợp lệ.");
  }
  const page = Number(rawPage);
  const items = await prisma.assistantConversation.findMany({
    where: scope(res.locals),
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * 50,
    take: 51,
    select: { id: true, createdAt: true, updatedAt: true },
  });
  res.json({ items: items.slice(0, 50), page, hasMore: items.length > 50 });
});

router.get("/conversations/:id", requireUsableAssistant, async (req, res) => {
  const conversation = await prisma.assistantConversation.findFirst({
    where: { ...scope(res.locals), id: conversationId(req.params.id) },
    select: {
      id: true, createdAt: true, updatedAt: true,
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, role: true, content: true, evidence: true, createdAt: true, requiredPermissions: true },
      },
    },
  });
  if (!conversation) throw new HttpError(404, "Không tìm thấy cuộc trò chuyện.");
  const permissions = permissionsOf(res);
  if (conversation.messages.some((message) => message.requiredPermissions.some((permission) => !permissions.includes(permission)))) {
    throw new HttpError(403, "Bạn không còn đủ quyền để xem cuộc trò chuyện này.");
  }
  res.json(conversation);
});

router.post("/conversations/:id/ask", async (req, res) => {
  const id = conversationId(req.params.id);
  const owner = scope(res.locals);
  const permissions = permissionsOf(res);
  const slots = req.body?.slots;
  if (slots !== undefined && (slots === null || typeof slots !== "object" || Array.isArray(slots))) throw new HttpError(400, "Lựa chọn không hợp lệ.");
  const result = await ask(owner.businessId, permissions, req.body?.intent, (slots ?? {}) as Record<string, unknown>, req.body?.question);
  const messages = await saveExchange(owner, id, permissions, result.question, result.answer, result.requiredPermissions);
  res.status(201).json({ messages });
});

router.delete("/conversations/:id", async (req, res) => {
  const result = await prisma.assistantConversation.deleteMany({
    where: { ...scope(res.locals), id: conversationId(req.params.id) },
  });
  if (!result.count) throw new HttpError(404, "Không tìm thấy cuộc trò chuyện.");
  res.status(204).end();
});

export default router;
