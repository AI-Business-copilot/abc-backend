import { HttpError } from "../../../shared/http/http-error";
import { vietnamToday } from "../../../shared/dates/date-range";
import { dataIntents } from "./intents/data";
import { forecastIntents } from "./intents/forecast";
import { helpIntents } from "./intents/help";
import { inventoryIntents } from "./intents/inventory";
import { lotIntents } from "./intents/lots";
import { purchasingIntents } from "./intents/purchasing";
import { salesIntents } from "./intents/sales";
import { variantName } from "./intents/shared";
import { MORE_QUESTIONS } from "./more-questions";
import { fillQuestion, resolveSlots } from "./slots";
import { GROUPS, PERIOD_OPTIONS, type Answer, type FollowUp, type Intent, type Raw } from "./types";

const ALL: Intent[] = [...salesIntents, ...inventoryIntents, ...lotIntents, ...purchasingIntents, ...forecastIntents, ...dataIntents, ...helpIntents];
export const INTENTS: Intent[] = ALL.map((intent) => ({ ...intent, questions: [...intent.questions, ...(MORE_QUESTIONS[intent.id] ?? [])] }));
const BY_ID = new Map(INTENTS.map((intent) => [intent.id, intent]));

export const intentById = (id: unknown) => (typeof id === "string" ? BY_ID.get(id) : undefined);
export const canRun = (intent: Intent, permissions: string[]) => intent.permissions.every((code) => permissions.includes(code));
export const allowedIntents = (permissions: string[]) => INTENTS.filter((intent) => canRun(intent, permissions));

/** What the screen needs to offer the questions this person may ask: grouped, with the inputs each question takes. */
export function publicCatalog(permissions: string[]) {
  const intents = allowedIntents(permissions);
  return {
    groups: GROUPS.filter((group) => intents.some((intent) => intent.group === group.id)),
    intents: intents.map((intent) => ({ id: intent.id, group: intent.group, title: intent.title, questions: intent.questions, slots: intent.slots })),
  };
}

const FOLLOW_PERIODS = ["today", "last_7_days", "last_30_days", "this_month", "last_month"];

function followUps(intent: Intent, raw: Raw, current: string | undefined): FollowUp[] {
  const result: FollowUp[] = [];
  const { from: _from, to: _to, ...rest } = raw;
  if (intent.slots.some((slot) => slot.key === "period")) {
    for (const preset of FOLLOW_PERIODS.filter((value) => value !== current).slice(0, 4)) {
      result.push({ label: `Xem ${PERIOD_OPTIONS.find((option) => option.value === preset)!.label.toLocaleLowerCase("vi")}`, intent: intent.id, slots: { ...rest, period: preset } });
    }
  }
  return result;
}

/** Runs one question: checks the permission and the chosen values, computes the answer on the server and adds the shared parts. */
export async function ask(businessId: string, permissions: string[], intentId: unknown, raw: Raw, question?: unknown) {
  const intent = intentById(intentId);
  if (!intent) throw new HttpError(400, "Câu hỏi không được hỗ trợ.");
  if (!canRun(intent, permissions)) throw new HttpError(403, "Bạn không có quyền xem thông tin của câu hỏi này.");
  if (question !== undefined && (typeof question !== "string" || !question.trim() || question.trim().length > 500)) throw new HttpError(400, "Câu hỏi không hợp lệ hoặc quá dài.");
  const today = vietnamToday();
  const slots = resolveSlots(intent, raw, today);
  const name = slots.item ? (await variantName(businessId, slots.item)).label : undefined;
  const draft = await intent.run({ businessId, today, finance: permissions.includes("finance.read") }, slots);
  const answer: Answer = {
    version: 2, intent: intent.id, title: intent.title, ...draft,
    basis: { sources: draft.basis.sources, period: draft.basis.period, asOf: new Date().toISOString(), notes: draft.basis.notes ?? [] },
    followUps: [...(draft.followUps ?? []), ...followUps(intent, raw, slots.period?.preset)],
  };
  return { answer, question: typeof question === "string" ? question.trim() : fillQuestion(intent.questions[0], intent, slots, name), requiredPermissions: intent.permissions };
}
