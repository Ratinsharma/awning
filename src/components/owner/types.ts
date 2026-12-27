import type { Toast } from "@/components/bits";
import type { Action, ShopSnapshot } from "@/lib/shop.server";

/** What every owner tab gets from the shop route. */
export type OwnerCtx = {
  snapshot: ShopSnapshot;
  apply: (next: ShopSnapshot) => void;
  /** Run a server action, apply its snapshot, surface its summary plainly. */
  run: (task: () => Promise<Action>) => Promise<Action | null>;
  /** Show a 10-second toast, optionally with an undo action. */
  toast: (message: string, onUndo?: () => void) => void;
  /** Local-only pause (no backend pause exists yet — labelled in the UI). */
  paused: boolean;
  setPaused: (paused: boolean) => void;
};

export type { Toast };
