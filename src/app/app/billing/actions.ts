"use server";

import { redirect } from "next/navigation";
import { clientIp, requireSession } from "@/lib/auth";
import { startBillingPortal, startSubscriptionCheckout } from "@/lib/billing";
import { isSubscribed } from "@/lib/billing-plan";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { audit } from "@/lib/log";

function go(path: string, kind: "ok" | "err", msg: string): never {
  const sep = path.includes("?") ? "&" : "?";
  redirect(`${path}${sep}${kind}=${encodeURIComponent(msg)}`);
}

export async function startCheckoutAction() {
  const { shop, email, userId } = await requireSession();
  if (!env.stripeConfigured) go("/app/billing", "err", "Stripe is not configured on this server yet.");
  if (isSubscribed(shop.subscription_status)) go("/app/billing", "ok", "This shop already has an active subscription.");
  let url: string;
  try {
    url = await startSubscriptionCheckout(await getDb(), shop, email);
  } catch (e) {
    go("/app/billing", "err", e instanceof Error ? e.message : "Could not start checkout.");
  }
  await audit({ shopId: shop.id, userId, action: "billing.checkout_started", ip: await clientIp() });
  redirect(url);
}

export async function openBillingPortalAction() {
  const { shop, userId } = await requireSession();
  if (!env.stripeConfigured) go("/app/billing", "err", "Stripe is not configured on this server yet.");
  let url: string;
  try {
    url = await startBillingPortal(shop);
  } catch (e) {
    go("/app/billing", "err", e instanceof Error ? e.message : "Could not open the billing portal.");
  }
  await audit({ shopId: shop.id, userId, action: "billing.portal_opened", ip: await clientIp() });
  redirect(url);
}
