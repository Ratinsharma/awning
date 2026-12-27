/**
 * Thin re-export facade. Implementation lives in src/app/* use-case
 * modules + src/infra/db/shop-repo.ts (split from the former 1,625-line
 * god file). Every pre-split export name is preserved; signatures only
 * gained optional trailing shopSlug/input params (default demo shop
 * "linden"), so existing importers keep working unchanged.
 */
export type {
  Action,
  AgentStat,
  GapRow,
  OrderRow,
  ProductRow,
  QuoteBody,
  ResolutionOption,
  ShopSnapshot,
  SignedCart,
  ValidationIssue,
} from "@/app/types";
export { DEFAULT_SHOP_SLUG, resolveShopSlug } from "@/app/types";
export { loadSnapshot } from "@/infra/db/shop-repo";
export { quoteShop } from "@/app/resolve";
export { placeShop } from "@/app/orders-place";
export { captureShop, refundShop, trackShop } from "@/app/orders-money";
export { approveOwner } from "@/app/owner";
export {
  commitReading,
  goLive,
  previewReading,
  readUploadedBoard,
  saveRules,
  updateProduct,
} from "@/app/catalog";
export { addFromGap, type AddFromGapInput } from "@/app/gaps";
export { connectSandbox, disconnectSandbox, restoreSample, simulateAttack } from "@/app/sandbox";
export { askStudio, menuForAgent, orderStatus } from "@/app/studio";
