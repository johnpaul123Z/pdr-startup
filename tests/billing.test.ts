import { describe, expect, it } from "vitest";
import { DISCOUNT_PERCENT, LIST_PRICE_CENTS, SALE_PRICE_CENTS, isSubscribed } from "@/lib/billing-plan";

describe("shop subscription price", () => {
  it("charges $20, which is 80% off the $100 list price", () => {
    expect(LIST_PRICE_CENTS).toBe(10_000);
    expect(DISCOUNT_PERCENT).toBe(80);
    expect(SALE_PRICE_CENTS).toBe(2_000);
    expect(Math.round(LIST_PRICE_CENTS * (100 - DISCOUNT_PERCENT) / 100)).toBe(SALE_PRICE_CENTS);
  });

  it("treats only active and trialing subscriptions as paid", () => {
    expect(isSubscribed("active")).toBe(true);
    expect(isSubscribed("trialing")).toBe(true);
    expect(isSubscribed("past_due")).toBe(false);
    expect(isSubscribed("canceled")).toBe(false);
    expect(isSubscribed("none")).toBe(false);
    expect(isSubscribed(null)).toBe(false);
  });
});
