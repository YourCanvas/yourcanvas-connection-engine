import { REASONS, type Coded, type Reason } from "@yourcanvas/protocol/codes";

export const closedReason = (code: string): Reason => ((REASONS as readonly string[]).includes(code) ? (code as Reason) : "error");

export class Refusal extends Error {
  status: number;
  coded?: Coded;
  constructor(status: number, message: string, coded?: Coded) {
    super(message);
    this.status = status;
    this.coded = coded;
  }
}

export const refusalBody = (refusal: Refusal) => refusal.coded ?? { error: refusal.message };
