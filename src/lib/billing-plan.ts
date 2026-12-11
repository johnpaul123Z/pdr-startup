/** What a shop pays Stormroute. The list price is discounted at checkout. */
export const LIST_PRICE_CENTS = 10_000;
export const DISCOUNT_PERCENT = 80;
export const SALE_PRICE_CENTS = (LIST_PRICE_CENTS * (100 - DISCOUNT_PERCENT)) / 100;

export const PRICE_LOOKUP_KEY = "stormroute_monthly_list";
export const COUPON_ID = "stormroute_launch_80";

export function isSubscribed(status: string | null | undefined) {
  return status === "active" || status === "trialing";
}
