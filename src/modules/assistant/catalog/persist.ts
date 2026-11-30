import { Prisma } from "@prisma/client";

import { HttpError } from "../../../shared/http/http-error";
import { prisma } from "../../../shared/infrastructure/database/prisma.client";
import type { Answer } from "./types";

/** Stores the owner's question and the answer as two messages; the answer keeps the permissions it needed so it stays hidden from anyone who loses them. */
export async function saveExchange(owner: { businessId: string; userId: string }, conversationId: string, permissions: string[], question: string, answer: Answer, requiredPermissions: string[]) {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.assistantConversation.updateMany({ where: { ...owner, id: conversationId }, data: { updatedAt: new Date() } });
    if (!updated.count) throw new HttpError(404, "Không tìm thấy cuộc trò chuyện.");
    const prior = await tx.assistantMessage.findMany({ where: { conversationId }, select: { requiredPermissions: true } });
    if (prior.some((message) => message.requiredPermissions.some((code) => !permissions.includes(code)))) {
      throw new HttpError(403, "Bạn không còn đủ quyền để xem cuộc trò chuyện này.");
    }
    const last = await tx.assistantMessage.findFirst({ where: { conversationId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { createdAt: true } });
    const createdAt = new Date(Math.max(Date.now(), (last?.createdAt.getTime() ?? 0) + 1));
    const user = await tx.assistantMessage.create({ data: { conversationId, role: "user", content: question, requiredPermissions, createdAt } });
    const assistant = await tx.assistantMessage.create({
      data: { conversationId, role: "assistant", content: answer.headline, evidence: answer as unknown as Prisma.InputJsonValue, requiredPermissions, createdAt: new Date(createdAt.getTime() + 1) },
    });
    return [user, assistant];
  });
}
