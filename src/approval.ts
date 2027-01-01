import type { ApprovalMode } from "./config.ts";
import type { Risk } from "./r/risk.ts";
import type { Assessment, ToolKind } from "./tools/types.ts";

const RANK: Record<Risk, number> = { safe: 0, caution: 1, danger: 2 };

export interface ApprovalAnswer {
  allow: boolean;
  /** Allow this kind of action, up to this risk, for the rest of the session. */
  always?: boolean;
  /** What the user typed instead of yes or no; passed to the model. */
  feedback?: string;
}

/**
 * Decides whether an action runs straight away or needs the user's say-so.
 *   ask:  reading and risk-free R run freely; everything else is confirmed.
 *   auto: only actions classed as dangerous are confirmed.
 *   full: nothing is confirmed.
 */
export class ApprovalPolicy {
  mode: ApprovalMode;
  #granted = new Map<ToolKind, Risk>();

  constructor(mode: ApprovalMode) {
    this.mode = mode;
  }

  needsApproval(assessment: Assessment): boolean {
    if (this.mode === "full") return false;
    if (assessment.kind === "read") return false;
    const granted = this.#granted.get(assessment.kind);
    if (granted !== undefined && RANK[assessment.risk] <= RANK[granted]) return false;
    if (this.mode === "auto") return assessment.risk === "danger";
    return !(assessment.kind === "r" && assessment.risk === "safe");
  }

  /** Records an "always allow" answer for this kind of action at this risk or lower. */
  grant(assessment: Assessment): void {
    const current = this.#granted.get(assessment.kind);
    if (current === undefined || RANK[assessment.risk] > RANK[current]) this.#granted.set(assessment.kind, assessment.risk);
  }
}
