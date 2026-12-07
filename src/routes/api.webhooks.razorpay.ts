import { createFileRoute } from "@tanstack/react-router";
import crypto from "node:crypto";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { dispatchAllOrderNotifications } from "@/lib/notifications.server";
import { site } from "@/lib/site";

export const Route = createFileRoute("/api/webhooks/razorpay")({
  server: {
    handlers: {
      GET: () => {
        return new Response(
          JSON.stringify({ status: "online", endpoint: "/api/webhooks/razorpay", message: "Razorpay Webhook listener active" }),
          { headers: { "Content-Type": "application/json" } }
        );
      },
      POST: async ({ request }) => {
        try {
          const rawBody = await request.text();
          const signature = request.headers.get("x-razorpay-signature") || "";
          const webhookSecret = (process.env["RAZORPAY_WEBHOOK_SECRET"] || process.env["RAZORPAY_KEY_SECRET"] || "")
            .replace(/[\s\u200B-\u200D\u2028\u2029\uFEFF]/g, "")
            .trim();

          // Verify signature if secret is configured
          if (webhookSecret) {
            const expectedSignature = crypto
              .createHmac("sha256", webhookSecret)
              .update(rawBody)
              .digest("hex");

            if (expectedSignature !== signature) {
              console.error("[Razorpay Webhook] Invalid signature mismatch.");
              return new Response(JSON.stringify({ error: "Invalid signature" }), {
                status: 400,
                headers: { "Content-Type": "application/json" },
              });
            }
          } else if (process.env["NODE_ENV"] === "production") {
            console.warn("[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET not set in production!");
          }

          let payload: any;
          try {
            payload = JSON.parse(rawBody);
          } catch (e) {
            return new Response(JSON.stringify({ error: "Invalid JSON" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }

          const event = payload.event;
          const paymentEntity = payload.payload?.payment?.entity;
          const orderEntity = payload.payload?.order?.entity;

          const rzpOrderId = paymentEntity?.order_id || orderEntity?.id;
          const rzpPaymentId = paymentEntity?.id;
          const orderReceipt = orderEntity?.receipt || paymentEntity?.notes?.order_number;
          const bookingReference = paymentEntity?.notes?.booking_reference || (orderReceipt?.startsWith("VBC-") ? orderReceipt : null);

          console.log(`[Razorpay Webhook] Received event: ${event} for order: ${rzpOrderId || orderReceipt || bookingReference}`);

          // Handle Consultation Booking Payments (VBC-...)
          if (bookingReference) {
            if (event === "payment.captured" || event === "order.paid") {
              try {
                await supabaseAdmin
                  .from("bookings")
                  .update({ payment_status: "paid", status: "confirmed", razorpay_payment_id: rzpPaymentId || null })
                  .eq("reference", bookingReference);
              } catch {}
              try {
                const { execute } = await import("@/integrations/mysql/client.server");
                await execute(
                  "UPDATE `bookings` SET `payment_status` = 'paid', `status` = 'confirmed' WHERE `reference` = ?",
                  [bookingReference]
                );
              } catch (myErr: any) {
                console.warn("[Razorpay Webhook] Booking MySQL update notice:", myErr.message);
              }
              return new Response(JSON.stringify({ received: true, booking: bookingReference, status: "confirmed" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (event === "payment.failed") {
              try {
                await supabaseAdmin
                  .from("bookings")
                  .update({ payment_status: "failed" })
                  .eq("reference", bookingReference);
              } catch {}
              try {
                const { execute } = await import("@/integrations/mysql/client.server");
                await execute("UPDATE `bookings` SET `payment_status` = 'failed' WHERE `reference` = ?", [bookingReference]);
              } catch {}
              return new Response(JSON.stringify({ received: true, booking: bookingReference, status: "failed" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
          }

          // Find corresponding order in Supabase or Hostinger MySQL
          if (!rzpOrderId && !orderReceipt && !rzpPaymentId) {
            return new Response(JSON.stringify({ received: true, ignored: "Missing order identifier" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          let order: any = null;
          let foundInSupabase = false;
          try {
            let query = supabaseAdmin.from("orders").select("*, order_items(*)");
            if (rzpOrderId) {
              query = query.eq("razorpay_order_id", rzpOrderId);
            } else if (orderReceipt) {
              query = query.eq("order_number", orderReceipt);
            } else if (rzpPaymentId) {
              query = query.eq("razorpay_payment_id", rzpPaymentId);
            }
            const { data: sbOrder } = await query.maybeSingle();
            if (sbOrder) {
              order = sbOrder;
              foundInSupabase = true;
            }
          } catch {}

          if (!order) {
            try {
              const { queryOne, query: myQuery } = await import("@/integrations/mysql/client.server");
              const myOrder = await queryOne<any>(
                `SELECT * FROM \`orders\`
                 WHERE (? <> '' AND \`payment_gateway_order_id\` = ?)
                    OR (? <> '' AND \`order_number\` = ?)
                    OR (? <> '' AND \`payment_gateway_payment_id\` = ?)
                 LIMIT 1`,
                [
                  rzpOrderId || "",
                  rzpOrderId || "",
                  orderReceipt || "",
                  orderReceipt || "",
                  rzpPaymentId || "",
                  rzpPaymentId || "",
                ]
              );
              if (myOrder) {
                const items = await myQuery<any>("SELECT * FROM `order_items` WHERE `order_id` = ?", [myOrder.id]);
                order = {
                  ...myOrder,
                  audit_log: typeof myOrder.audit_log === "string" ? JSON.parse(myOrder.audit_log) : myOrder.audit_log,
                  order_items: items,
                };
              }
            } catch (myErr: any) {
              console.warn("[Razorpay Webhook] MySQL lookup notice:", myErr.message);
            }
          }

          if (!order) {
            console.warn(`[Razorpay Webhook] Order not found for identifier: ${rzpOrderId || orderReceipt}`);
            return new Response(JSON.stringify({ received: true, note: "Order not found" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          const nowIso = new Date().toISOString();
          const existingAudit = Array.isArray(order.audit_log) ? order.audit_log : [];

          // Handle successful capture or order paid
          if (event === "payment.captured" || event === "order.paid") {
            // Check idempotency: If already marked paid, avoid duplicate notification/stock deductions
            if (order.payment_status === "paid") {
              console.log(`[Razorpay Webhook] Order ${order.order_number} is already marked paid. Skipping.`);
              return new Response(JSON.stringify({ received: true, already_processed: true }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }

            const updatedAudit = [
              ...existingAudit,
              {
                timestamp: nowIso,
                action: "razorpay_webhook_payment_captured",
                actor: "razorpay_webhook",
                payment_id: rzpPaymentId,
                amount: paymentEntity?.amount ? paymentEntity.amount / 100 : order.total,
                status: "confirmed",
              },
            ];

            const nextStatus = order.status === "pending" || order.status === "awaiting_payment" ? "confirmed" : order.status;

            // Update order status and gateway payload in Supabase (if present)
            if (foundInSupabase) {
              try {
                await supabaseAdmin
                  .from("orders")
                  .update({
                    payment_status: "paid",
                    status: nextStatus,
                    razorpay_payment_id: rzpPaymentId || null,
                    payment_gateway_payload: paymentEntity || orderEntity,
                    audit_log: updatedAudit,
                  })
                  .eq("id", order.id);
              } catch {}
            }

            // Always update Hostinger MySQL
            try {
              const { execute } = await import("@/integrations/mysql/client.server");
              await execute(
                `UPDATE \`orders\`
                 SET \`payment_status\` = 'paid',
                     \`status\` = ?,
                     \`payment_gateway_order_id\` = COALESCE(?, \`payment_gateway_order_id\`),
                     \`payment_gateway_payment_id\` = ?,
                     \`payment_gateway_payload\` = ?,
                     \`audit_log\` = ?
                 WHERE \`order_number\` = ?`,
                [
                  nextStatus,
                  rzpOrderId || null,
                  rzpPaymentId || null,
                  JSON.stringify(paymentEntity || orderEntity || {}),
                  JSON.stringify(updatedAudit),
                  order.order_number,
                ]
              );
            } catch (myErr: any) {
              console.warn("[Razorpay Webhook] MySQL update notice:", myErr.message);
            }

            // Deduct stock for items (Supabase + MySQL)
            if (Array.isArray(order.order_items)) {
              for (const item of order.order_items) {
                if (item.product_id) {
                  if (foundInSupabase) {
                    try {
                      const { data: prod } = await supabaseAdmin
                        .from("products")
                        .select("stock")
                        .eq("id", item.product_id)
                        .single();
                      if (prod) {
                        await supabaseAdmin
                          .from("products")
                          .update({ stock: Math.max(0, (prod.stock ?? 0) - item.quantity) })
                          .eq("id", item.product_id);
                      }
                    } catch (stockErr) {
                      console.error("[Razorpay Webhook] Stock deduction error:", stockErr);
                    }
                  }
                  try {
                    const { execute } = await import("@/integrations/mysql/client.server");
                    await execute(
                      "UPDATE `products` SET `stock` = GREATEST(0, `stock` - ?) WHERE `id` = ?",
                      [item.quantity, item.product_id]
                    );
                  } catch {}
                }
              }
            }

            // Trigger customer and admin notifications
            try {
              await dispatchAllOrderNotifications({
                orderId: order.id,
                orderNumber: order.order_number,
                invoiceNumber: order.invoice_number || `INV-${order.order_number.replace(/^VB-/, "")}`,
                customerName: order.customer_name,
                customerEmail: order.email,
                customerPhone: order.phone,
                address: `${order.address_line1}${order.address_line2 ? `, ${order.address_line2}` : ""}`,
                city: order.city,
                state: order.state,
                pincode: order.pincode,
                items: (order.order_items || []).map((it: any) => ({
                  name: it.product_name,
                  variantLabel: it.variant_label,
                  qty: it.quantity,
                  unitPrice: Number(it.unit_price),
                })),
                subtotal: Number(order.subtotal),
                shipping: Number(order.shipping_amount),
                discount: Number(order.discount_amount),
                tax: Number(order.tax_amount || 0),
                total: Number(order.total),
                paymentMethod: "Razorpay (Online Prepaid)",
                paymentStatus: "paid",
                orderStatus: nextStatus,
                notes: order.notes,
              });
            } catch (notifErr) {
              console.error("[Razorpay Webhook] Notification dispatch error:", notifErr);
            }

            return new Response(JSON.stringify({ received: true, status: "confirmed" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          // Handle payment failure
          if (event === "payment.failed") {
            const updatedAudit = [
              ...existingAudit,
              {
                timestamp: nowIso,
                action: "razorpay_webhook_payment_failed",
                actor: "razorpay_webhook",
                payment_id: rzpPaymentId,
                reason: paymentEntity?.error_description || "Payment failed",
              },
            ];

            if (foundInSupabase) {
              try {
                await supabaseAdmin
                  .from("orders")
                  .update({
                    payment_status: "failed",
                    audit_log: updatedAudit,
                  })
                  .eq("id", order.id);
              } catch {}
            }

            try {
              const { execute } = await import("@/integrations/mysql/client.server");
              await execute(
                "UPDATE `orders` SET `payment_status` = 'failed', `audit_log` = ? WHERE `order_number` = ?",
                [JSON.stringify(updatedAudit), order.order_number]
              );
            } catch {}

            return new Response(JSON.stringify({ received: true, status: "failed" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }

          return new Response(JSON.stringify({ received: true, status: "unhandled_event" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        } catch (err: any) {
          console.error("[Razorpay Webhook] Server error:", err);
          return new Response(JSON.stringify({ error: err.message || "Internal error" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
      },
    },
  },
});
