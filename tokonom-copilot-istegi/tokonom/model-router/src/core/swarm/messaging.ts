/**
 * V9 WP24: model-to-model messaging bus with typed protocol messages, correlation, replies and
 * duplicate/loop detection. No artificial message cap.
 */
import { createHash } from "node:crypto";
import { MESSAGE_TYPES, type MessageType, type SwarmMessage } from "./types.ts";

export interface SendMessageInput {
  from: string;
  to: string; // agent id or "*" for broadcast
  type: MessageType;
  taskId?: string | null;
  rootTaskId?: string | null;
  correlationId?: string | null;
  payload?: Record<string, unknown>;
}

export class MessageBus {
  private messages: SwarmMessage[] = [];
  private seq = 0;
  private corrSeq = 0;
  private signatureCounts = new Map<string, number>();
  private agentSeq = new Map<string, number>();
  private maxIdentical: number;
  private clock: () => number;
  duplicateDrops = 0;

  constructor(opts: { maxIdentical?: number; clock?: () => number } = {}) {
    this.maxIdentical = Math.max(2, opts.maxIdentical ?? 8);
    this.clock = opts.clock ?? (() => Date.now());
  }

  private nextMessageId(from: string): string {
    const n = (this.agentSeq.get(from) ?? 0) + 1;
    this.agentSeq.set(from, n);
    return `${from}#m${n}`;
  }

  send(input: SendMessageInput): SwarmMessage {
    if (!MESSAGE_TYPES.includes(input.type)) throw new Error(`unknown message type: ${input.type}`);
    const payload = input.payload ?? {};
    const sig = createHash("sha1").update(`${input.from}|${input.to}|${input.type}|${input.correlationId ?? ""}|${input.taskId ?? ""}|${JSON.stringify(payload)}`).digest("hex");
    const seen = (this.signatureCounts.get(sig) ?? 0) + 1;
    this.signatureCounts.set(sig, seen);
    const duplicate = seen > this.maxIdentical;
    if (duplicate) this.duplicateDrops += 1;
    const msg: SwarmMessage = {
      id: this.nextMessageId(input.from), seq: ++this.seq, from: input.from, to: input.to, type: input.type,
      taskId: input.taskId ?? null, rootTaskId: input.rootTaskId ?? null, correlationId: input.correlationId ?? null,
      payload, createdAt: this.clock(), ...(duplicate ? { duplicate: true } : {}),
    };
    this.messages.push(msg);
    return msg;
  }

  ask(input: { from: string; to: string; taskId?: string | null; rootTaskId?: string | null; question: string; payload?: Record<string, unknown> }): SwarmMessage {
    const correlationId = `corr-${++this.corrSeq}`;
    return this.send({ from: input.from, to: input.to, type: "QUESTION", taskId: input.taskId ?? null, rootTaskId: input.rootTaskId ?? null, correlationId, payload: { question: input.question, ...(input.payload ?? {}) } });
  }

  answer(question: SwarmMessage, payload: Record<string, unknown>): SwarmMessage {
    if (question.type !== "QUESTION") throw new Error("answer() expects a QUESTION message");
    return this.send({ from: question.to === "*" ? question.from : question.to, to: question.from, type: "ANSWER", taskId: question.taskId, rootTaskId: question.rootTaskId, correlationId: question.correlationId, payload });
  }

  customReply(question: SwarmMessage, type: "ANSWER" | "CLARIFICATION" | "CHALLENGE" | "REVIEW_RESULT" | "VERIFICATION_RESULT" | "COUNTEREXAMPLE" | "SECURITY_FINDING" | "ESCALATION_REQUEST", payload: Record<string, unknown>, from?: string): SwarmMessage {
    const sender = from ?? (question.to === "*" ? question.from : question.to);
    return this.send({ from: sender, to: question.from, type, taskId: question.taskId, rootTaskId: question.rootTaskId, correlationId: question.correlationId, payload });
  }

  inbox(agentId: string, opts: { sinceSeq?: number; types?: MessageType[]; includeDuplicates?: boolean } = {}): SwarmMessage[] {
    return this.messages.filter((m) => (m.to === agentId || m.to === "*") && m.seq > (opts.sinceSeq ?? 0) && (opts.includeDuplicates || !m.duplicate) && (!opts.types?.length || opts.types.includes(m.type)));
  }

  sent(agentId: string): SwarmMessage[] { return this.messages.filter((m) => m.from === agentId); }

  get(id: string): SwarmMessage | undefined { return this.messages.find((m) => m.id === id); }

  byCorrelation(correlationId: string): SwarmMessage[] { return this.messages.filter((m) => m.correlationId === correlationId); }

  unansweredQuestions(): SwarmMessage[] {
    const answered = new Set(this.messages.filter((m) => m.correlationId && m.type !== "QUESTION").map((m) => m.correlationId!));
    return this.messages.filter((m) => m.type === "QUESTION" && m.correlationId && !answered.has(m.correlationId));
  }

  all(): SwarmMessage[] { return [...this.messages]; }

  counts(): Record<string, number> {
    const c: Record<string, number> = {};
    for (const m of this.messages) c[m.type] = (c[m.type] ?? 0) + 1;
    return c;
  }

  snapshot(): { messages: SwarmMessage[]; counts: Record<string, number>; duplicateDrops: number } {
    return { messages: this.all(), counts: this.counts(), duplicateDrops: this.duplicateDrops };
  }
}
