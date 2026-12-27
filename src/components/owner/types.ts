import type { Toast } from "@/components/bits";
import type { Action, ShopSnapshot } from "@/lib/shop.server";

/** What every owner tab gets from the shop route. */
export type OwnerCtx = {
  snapshot: ShopSnapshot;
  apply: (next: ShopSnapshot) => void;
  /** Run a server action, apply its snapshot, surface its summary plainly. */
  run: (task: () => Promise<Action>) => Promise<Action | null>;
  /** Show a toast, optionally with an undo action. */
  toast: (message: string, onUndo?: () => void) => void;
  /** Re-fetch the snapshot (e.g. after saving an owner token). */
  refresh: () => Promise<void>;
  // No pause state: pausing orders has no backend yet, so the UI shows it
  // disabled with the reason instead of pretending (see board.tsx).
  // TODO(backend): add pauseShop server fn, then restore pause state here.
};

export type { Toast };
