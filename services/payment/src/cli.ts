import { MoneyError, toMinorUnits } from "@uber-clone/contracts";
import { createPool, loadDbConfig } from "@uber-clone/db";
import { z } from "zod";

import { PaymentFailure, createPaymentService } from "./application/payments.ts";
import { loadStripeConfig } from "./config.ts";
import { createStripeProvider } from "./infrastructure/stripe-provider.ts";

/*
 * Operator commands for the payment review queue (run inside the payment
 * container: `node src/cli.ts <command>`). Refunds are only requested here:
 * the service's worker executes them with a stable key, like every other
 * provider call. Output carries internal ids and states, never provider
 * secrets.
 *
 *   review                                     payments needing an operator
 *   reconcile <paymentId>                      read the canonical Stripe state now
 *   refund <paymentId> <amount> <CUR> <reason> e.g. refund <id> 5.00 USD "late pickup"
 *   ack <paymentId>                            clear the review flag after handling it
 */

const USAGE = "usage: review | reconcile <paymentId> | refund <paymentId> <amount> <currency> <reason> | ack <paymentId>";
const env = process.env;
const [command, ...args] = process.argv.slice(2);

function paymentIdArg(value: string | undefined): string {
  if (!z.uuid().safeParse(value).success) throw new Error("paymentId must be a UUID");
  return value!;
}

const stripe = loadStripeConfig(env);
const pool = createPool(loadDbConfig(env, { applicationName: "payment-operator", poolMax: 2 }));
const log = {
  info: (details: object, message: string) => console.error(JSON.stringify({ level: "info", message, ...details })),
  warn: (details: object, message: string) => console.error(JSON.stringify({ level: "warn", message, ...details })),
  error: (details: object, message: string) => console.error(JSON.stringify({ level: "error", message, ...details })),
};
const payments = createPaymentService({
  pool,
  provider: stripe.secretKey ? createStripeProvider({ secretKey: stripe.secretKey, webhookSecret: null, timeoutMs: stripe.timeoutMs }) : null,
  log,
});

try {
  switch (command) {
    case "review":
      console.log(JSON.stringify(await payments.listReview(), null, 2));
      break;
    case "reconcile": {
      const payment = await payments.syncPayment(paymentIdArg(args[0]));
      console.log(JSON.stringify(payment ? { paymentId: payment.id, state: payment.state, reviewReason: payment.reviewReason } : null));
      break;
    }
    case "refund": {
      const [paymentId, amount, currency, ...reason] = args;
      const text = reason.join(" ").trim();
      if (!amount || !currency || text.length === 0 || text.length > 200) throw new Error(USAGE);
      const refund = await payments.requestRefund({
        paymentId: paymentIdArg(paymentId),
        amountMinor: toMinorUnits(amount, currency.toUpperCase()),
        currency: currency.toUpperCase(),
        reason: text,
        requestedBy: (env.OPERATOR_NAME ?? "operator").slice(0, 100),
      });
      console.log(JSON.stringify({ refundId: refund.id, amountMinor: refund.amountMinor, currency: refund.currency, state: refund.state }));
      break;
    }
    case "ack": {
      const payment = await payments.acknowledgeReview(paymentIdArg(args[0]));
      console.log(JSON.stringify({ paymentId: payment.id, state: payment.state }));
      break;
    }
    default:
      throw new Error(USAGE);
  }
} catch (error) {
  const code = error instanceof PaymentFailure || error instanceof MoneyError ? error.code : (error as Error).message;
  console.error(code);
  process.exitCode = 1;
} finally {
  await pool.end();
}
