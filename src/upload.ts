import {
  hashText,
  type LocalState,
  type Origin,
  type UploadWork,
} from "./state";
import type { Choice, Plan } from "./transfer";

// Preserve the 0.9.7 signature. It binds approval to the vault, generation,
// direction, network scope, remote tips and the entire reviewed local plan.
export function approval(
  plan: Plan,
  acceptNew: boolean,
  choices?: Map<string, Choice>,
) {
  return hashText(
    JSON.stringify([plan.signature, acceptNew, [...(choices ?? [])]]),
  );
}

export function resumable(s: LocalState) {
  return (
    s.mode === "oneway" &&
    s.manualResume === "upload" &&
    s.ready &&
    !s.old &&
    !s.returning &&
    !s.review &&
    !s.pending &&
    !s.retryJournal &&
    s.inFlight !== "automatic" &&
    (!s.upload || s.upload.origin === "manual") &&
    !!s.attempt
  );
}

// Undefined means "show a fresh preview", never "approve the rest".
// In particular no conflict decision, selected deletion or new addition
// can be inferred from a previous click or the current progress counters.
export function approvalFor(plan: Plan) {
  const s = plan.state;
  if (!resumable(s) || plan.task !== "upload" || s.inFlight || s.pause) return;
  for (const includeNew of [false, true])
    if (s.attempt === approval(plan, includeNew)) return includeNew;
}

export function finishUpload(s: LocalState) {
  s.upload = undefined;
  s.attempt = undefined;
}

// One lifecycle for foreground and manual uploads. Report bytes only
// after digest verification; final file counts belong to the journal.
export class UploadSession {
  private work?: UploadWork;
  constructor(
    private state: LocalState,
    private origin: Origin,
    private update: (checkpoint: boolean) => void,
  ) {}
  // A restored checkpoint belongs to the previous attempt. Only begin()
  // gives this session ownership; a confirmed commit revokes it.
  get progress() {
    return this.work === this.state.upload ? this.work : undefined;
  }
  begin(items: number) {
    this.work = this.state.upload = {
      v: 1,
      origin: this.origin,
      items,
      verified: 0,
      checking: 0,
      blocks: 0,
    };
    this.update(true);
  }
  stored(size: number) {
    if (!this.work) return;
    this.work.checking = size;
    this.update(false);
  }
  verified(size: number) {
    if (!this.work || !size) return;
    this.work.checking = 0;
    this.work.verified += size;
    this.work.blocks++;
    if (this.work.blocks === 1 || this.work.blocks % 16 === 0)
      this.update(true);
  }
  packed() {
    if (this.work) this.update(true);
  }
}
