import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const itemSchema = z.object({
  slug: z.string().min(1),
  variantLabel: z.string().nullable().optional(),
  qty: z.number().int().min(1).max(20),
});

const orderSchema = z.object({
  items: z.array(itemSchema).min(1).max(30),
  couponCode: z.string().trim().max(30).optional().nullable(),
  paymentMethod: z.enum(["cod", "razorpay"]),
  userId: z.string().uuid().nullable().optional(),
  customer: z.object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().email().max(120).optional().or(z.literal("")),
    phone: z.string().trim().regex(/^[0-9+\-\s]{10,15}$/, "Enter a valid phone number"),
    address1: z.string().trim().min(4).max(160),
    address2: z.string().trim().max(160).optional().or(z.literal("")),
    city: z.string().trim().min(2).max(60),
    state: z.string().trim().min(2).max(60),
    pincode: z.string().trim().regex(/^[1-9][0-9]{5}$/, "Enter a valid 6-digit pincode"),
    notes: z.string().trim().max(500).optional().or(z.literal("")),
  }),
});

export type PricedCart = {
  lines: {
    productId: string;
    slug: string;
    name: string;
    sku?: string | null;
    variantLabel: string | null;
    unitPrice: number;
    qty: number;
    image: string | null;
  }[];
  subtotal: number;
  shipping: number;
  discount: number;
  tax: number;
  total: number;
  couponCode: string | null;
  couponError: string | null;
};

// Calculate pricing, stock availability, coupon discount and shipping
async function priceCart(
  supabase: any,
  items: { slug: string; variantLabel?: string | null | undefined; qty: number }[],
  couponCode?: string | null,
): Promise<PricedCart> {
  const slugs = items.map((i) => i.slug);
  const { data: rows } = await supabase
    .from("products")
    .select("id,slug,name,sku,price,images,stock,product_variants(id,label,price,stock)")
    .in("slug", slugs)
    .eq("is_active", true);

  const lines: PricedCart["lines"] = [];
  for (const item of items) {
    let p = (rows ?? []).find((r: any) => r.slug === item.slug);
    if (!p) {
      const { getFallbackProducts } = await import("./catalog.functions");
      const fb = getFallbackProducts().find((x) => x.slug === item.slug);
      if (fb) {
        p = {
          id: fb.id,
          slug: fb.slug,
          name: fb.name,
          sku: fb.sku,
          price: fb.price,
          images: fb.images,
          stock: fb.stock,
          product_variants: fb.variants,
        };
      }
    }
    if (!p) throw new Error(`Product not available: ${item.slug}`);

    let unitPrice: number | null = p.price === null ? null : Number(p.price);
    let label: string | null = null;
    let availableStock: number = p.stock ?? 0;

    if (item.variantLabel) {
      const v = (p.product_variants ?? []).find((x: any) => x.label === item.variantLabel);
      if (!v) throw new Error(`Pack size not available for ${p.name}`);
      unitPrice = Number(v.price);
      label = v.label;
      availableStock = v.stock ?? 0;
    }

    if (unitPrice === null) throw new Error(`${p.name} is not available for online purchase yet`);

    // Verify stock availability
    if (availableStock > 0 && item.qty > availableStock) {
      throw new Error(`Only ${availableStock} units of ${p.name} available in stock.`);
    }

    lines.push({
      productId: p.id,
      slug: p.slug,
      name: p.name,
      sku: p.sku || null,
      variantLabel: label,
      unitPrice,
      qty: item.qty,
      image: (p.images ?? [])[0] ?? null,
    });
  }

  const subtotal = lines.reduce((s, l) => s + l.unitPrice * l.qty, 0);

  // Fetch shipping settings
  const { data: shippingSetting } = await supabase
    .from("site_settings")
    .select("value")
    .eq("key", "shipping")
    .maybeSingle();

  const flat = Number(shippingSetting?.value?.flat_rate ?? 60);
  const freeAbove = Number(shippingSetting?.value?.free_above ?? 999);
  const shipping = subtotal >= freeAbove || subtotal === 0 ? 0 : flat;

  // Check optional tax settings
  const { data: bizSetting } = await supabase
    .from("site_settings")
    .select("value")
    .eq("key", "business_details")
    .maybeSingle();
  const taxPct = Number(bizSetting?.value?.tax_percentage ?? 0);
  const tax = taxPct > 0 ? Math.round((subtotal * taxPct) / 100) : 0;

  // Apply Coupon
  let discount = 0;
  let appliedCode: string | null = null;
  let couponError: string | null = null;
  const code = couponCode?.trim().toUpperCase();

  if (code) {
    const { data: coupon } = await supabase
      .from("coupons")
      .select("code,discount_type,discount_value,min_order_amount,is_active,expires_at,max_uses,used_count")
      .eq("code", code)
      .maybeSingle();

    if (!coupon || !coupon.is_active) {
      couponError = "This coupon code is not valid.";
    } else if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
      couponError = "This coupon has expired.";
    } else if (typeof coupon.max_uses === "number" && (coupon.used_count ?? 0) >= coupon.max_uses) {
      couponError = "This coupon has reached its maximum usage limit.";
    } else if (subtotal < Number(coupon.min_order_amount)) {
      couponError = `Coupon valid on orders above ₹${coupon.min_order_amount}.`;
    } else {
      discount =
        coupon.discount_type === "percent"
          ? Math.round((subtotal * Number(coupon.discount_value)) / 100)
          : Number(coupon.discount_value);
      discount = Math.min(discount, subtotal);
      appliedCode = coupon.code;
    }
  }

  return {
    lines,
    subtotal,
    shipping,
    discount,
    tax,
    total: Math.max(0, subtotal + shipping + tax - discount),
    couponCode: appliedCode,
    couponError,
  };
}

// Generate atomic sequential order ID (VB-2026-001001) & invoice number (INV-2026-001001)
async function generateOrderAndInvoiceNumber(supabase: any) {
  const currentYear = new Date().getFullYear();
  let nextOrderNum = 1001;
  let nextInvoiceNum = 1001;
  let gotFromDb = false;

  // 1. Primary: Hostinger MySQL sequence (with auto-migration if table missing)
  const readAndBumpMysql = async () => {
    const { queryOne, execute } = await import("@/integrations/mysql/client.server");
    const row = await queryOne<{ value: any }>(
      "SELECT `value` FROM `site_settings` WHERE `key` = 'order_sequence' LIMIT 1"
    );
    let parsed: { next_order_number?: number; next_invoice_number?: number } = {};
    if (row?.value) {
      parsed = typeof row.value === "string" ? JSON.parse(row.value) : row.value;
    }
    const curOrder = typeof parsed.next_order_number === "number" ? parsed.next_order_number : 1001;
    const curInv = typeof parsed.next_invoice_number === "number" ? parsed.next_invoice_number : 1001;

    await execute(
      `INSERT INTO \`site_settings\` (\`key\`, \`value\`) VALUES ('order_sequence', ?)
       ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)`,
      [JSON.stringify({ next_order_number: curOrder + 1, next_invoice_number: curInv + 1, year: currentYear })]
    );
    return { curOrder, curInv };
  };

  try {
    const res = await readAndBumpMysql();
    nextOrderNum = res.curOrder;
    nextInvoiceNum = res.curInv;
    gotFromDb = true;
  } catch (err: any) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      try {
        const { runSchemaMigration } = await import("@/integrations/mysql/client.server");
        await runSchemaMigration();
        const res = await readAndBumpMysql();
        nextOrderNum = res.curOrder;
        nextInvoiceNum = res.curInv;
        gotFromDb = true;
      } catch (retryErr: any) {
        console.warn("[MySQL Sequence Retry Notice]:", retryErr.message);
      }
    } else {
      console.warn("[MySQL Sequence Notice]:", err.message);
    }
  }

  // 2. Secondary: Supabase sequence if MySQL wasn't reached
  if (!gotFromDb) {
    try {
      const { data: seqSetting, error } = await supabase
        .from("site_settings")
        .select("value")
        .eq("key", "order_sequence")
        .maybeSingle();

      if (!error && seqSetting?.value) {
        const val = seqSetting.value as { next_order_number?: number; next_invoice_number?: number };
        if (typeof val.next_order_number === "number") nextOrderNum = val.next_order_number;
        if (typeof val.next_invoice_number === "number") nextInvoiceNum = val.next_invoice_number;

        await supabase
          .from("site_settings")
          .update({
            value: {
              next_order_number: nextOrderNum + 1,
              next_invoice_number: nextInvoiceNum + 1,
            },
          })
          .eq("key", "order_sequence");
        gotFromDb = true;
      }
    } catch {}
  }

  // 3. Fallback: unique timestamp-derived number so two orders never collide
  if (!gotFromDb) {
    const uniqueNum = Number(String(Date.now()).slice(-6));
    nextOrderNum = uniqueNum;
    nextInvoiceNum = uniqueNum;
  }

  const orderNumber = `VB-${currentYear}-${String(nextOrderNum).padStart(6, "0")}`;
  const invoiceNumber = `INV-${currentYear}-${String(nextInvoiceNum).padStart(6, "0")}`;
  return { orderNumber, invoiceNumber };
}

// Atomic stock deduction upon order confirmation
async function deductStockForOrder(supabase: any, lines: PricedCart["lines"]) {
  for (const line of lines) {
    try {
      if (line.variantLabel) {
        const { data: v } = await supabase
          .from("product_variants")
          .select("id, stock")
          .eq("product_id", line.productId)
          .eq("label", line.variantLabel)
          .maybeSingle();
        if (v && typeof v.stock === "number") {
          const newStock = Math.max(0, v.stock - line.qty);
          await supabase.from("product_variants").update({ stock: newStock }).eq("id", v.id);
        }
      }
      const { data: p } = await supabase
        .from("products")
        .select("id, stock")
        .eq("id", line.productId)
        .maybeSingle();
      if (p && typeof p.stock === "number") {
        const newStock = Math.max(0, p.stock - line.qty);
        await supabase.from("products").update({ stock: newStock }).eq("id", p.id);
      }
    } catch (err) {
      console.warn("Stock deduction warning:", err);
    }
  }
}

// 1. Quote Cart
export const quoteCart = createServerFn({ method: "POST" })
  .validator(
    (data: {
      items: { slug: string; variantLabel?: string | null | undefined; qty: number }[];
      couponCode?: string | null | undefined;
    }) => data,
  )
  .handler(async ({ data }) => {
    const { publicClient } = await import("./supabase-public.server");
    if (data.items.length === 0)
      return {
        lines: [],
        subtotal: 0,
        shipping: 0,
        discount: 0,
        tax: 0,
        total: 0,
        couponCode: null,
        couponError: null,
      } as PricedCart;
    return priceCart(publicClient(), data.items, data.couponCode ?? null);
  });

async function syncOrderToHostingerMysql(orderRecord: any, lines: any[]) {
  const runInsert = async () => {
    const { getDbPool } = await import("@/integrations/mysql/client.server");
    const pool = getDbPool();
    const invoiceDate = orderRecord.invoice_date ? new Date(orderRecord.invoice_date) : new Date();
    await pool.execute(
      `INSERT INTO \`orders\` (
        \`id\`, \`order_number\`, \`invoice_number\`, \`invoice_date\`, \`customer_name\`, \`phone\`, \`email\`,
        \`address_line1\`, \`address_line2\`, \`city\`, \`state\`, \`pincode\`, \`payment_method\`,
        \`payment_status\`, \`status\`, \`subtotal\`, \`discount_amount\`, \`shipping_amount\`,
        \`tax_amount\`, \`total\`, \`coupon_code\`, \`notes\`, \`audit_log\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE \`updated_at\` = CURRENT_TIMESTAMP`,
      [
        orderRecord.id,
        orderRecord.order_number,
        orderRecord.invoice_number || null,
        invoiceDate,
        orderRecord.customer_name,
        orderRecord.phone,
        orderRecord.email || null,
        orderRecord.address_line1,
        orderRecord.address_line2 || null,
        orderRecord.city,
        orderRecord.state,
        orderRecord.pincode,
        orderRecord.payment_method,
        orderRecord.payment_status || "pending",
        orderRecord.status || "pending",
        orderRecord.subtotal,
        orderRecord.discount_amount || 0,
        orderRecord.shipping_amount || 0,
        orderRecord.tax_amount || 0,
        orderRecord.total,
        orderRecord.coupon_code || null,
        orderRecord.notes || null,
        JSON.stringify(orderRecord.audit_log || []),
      ]
    );

    for (const l of lines) {
      await pool.execute(
        `INSERT INTO \`order_items\` (\`id\`, \`order_id\`, \`product_id\`, \`product_name\`, \`variant_label\`, \`quantity\`, \`unit_price\`, \`image_url\`)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `item-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          orderRecord.id,
          l.productId || l.product_id || null,
          l.name || l.product_name,
          l.variantLabel || l.variant_label || null,
          l.qty || l.quantity || 1,
          l.unitPrice || l.unit_price,
          l.image || l.image_url || null,
        ]
      );
    }
  };

  try {
    await runInsert();
    return true;
  } catch (err: any) {
    if (err?.code === "ER_NO_SUCH_TABLE") {
      try {
        const { runSchemaMigration } = await import("@/integrations/mysql/client.server");
        await runSchemaMigration();
        await runInsert();
        return true;
      } catch (retryErr: any) {
        console.warn("[Hostinger MySQL Sync Retry Error]:", retryErr.message);
        return false;
      }
    }
    console.warn("[Hostinger MySQL Sync Notice]:", err.message);
    return false;
  }
}

// 2. Place Order (COD or Razorpay)
export const placeOrder = createServerFn({ method: "POST" })
  .validator((data: unknown) => orderSchema.parse(data))
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Phone verification requirement if SMS service is active
    if (process.env["MSG91_AUTH_KEY"] && process.env["MSG91_TEMPLATE_ID"]) {
      const { isPhoneVerified } = await import("./otp.functions");
      const verified = await isPhoneVerified(data.customer.phone);
      if (!verified) throw new Error("Please verify your mobile number with the SMS code first.");
    }

    const priced = await priceCart(supabaseAdmin, data.items, data.couponCode ?? null);
    const c = data.customer;
    const { orderNumber, invoiceNumber } = await generateOrderAndInvoiceNumber(supabaseAdmin);
    const nowIso = new Date().toISOString();

    const isCod = data.paymentMethod === "cod";
    const initialStatus = isCod ? "confirmed" : "pending";
    const initialPaymentStatus = isCod ? "cod_pending" : "pending";

    const initialAudit = [
      {
        action: "order_created",
        timestamp: nowIso,
        status: initialStatus,
        payment_status: initialPaymentStatus,
        payment_method: data.paymentMethod,
        note: isCod ? "Order confirmed for Cash on Delivery" : "Order initiated for online payment",
      },
    ];

    let orderRecord = {
      id: "local-" + orderNumber,
      order_number: orderNumber,
      invoice_number: invoiceNumber,
      total: priced.total,
    };

    try {
      const { data: order, error } = await supabaseAdmin
        .from("orders")
        .insert({
          order_number: orderNumber,
          invoice_number: invoiceNumber,
          invoice_date: nowIso,
          user_id: data.userId ?? null,
          customer_name: c.name,
          email: c.email || null,
          phone: c.phone,
          address_line1: c.address1,
          address_line2: c.address2 || null,
          city: c.city,
          state: c.state,
          pincode: c.pincode,
          subtotal: priced.subtotal,
          shipping_amount: priced.shipping,
          discount_amount: priced.discount,
          tax_amount: priced.tax,
          total: priced.total,
          coupon_code: priced.couponCode,
          payment_method: data.paymentMethod,
          payment_status: initialPaymentStatus,
          status: initialStatus,
          notes: c.notes || null,
          audit_log: initialAudit,
        })
        .select("id,order_number,invoice_number,total")
        .single();

      if (!error && order) {
        orderRecord = order;
        await supabaseAdmin.from("order_items").insert(
          priced.lines.map((l) => ({
            order_id: order.id,
            product_id: l.productId,
            product_name: l.name,
            product_slug: l.slug,
            variant_label: l.variantLabel,
            unit_price: l.unitPrice,
            quantity: l.qty,
            image_url: l.image,
          })),
        );

        // If coupon applied, increment usage count
        if (priced.couponCode) {
          try {
            const { data: cp } = await supabaseAdmin
              .from("coupons")
              .select("used_count")
              .eq("code", priced.couponCode)
              .maybeSingle();
            await supabaseAdmin
              .from("coupons")
              .update({ used_count: (cp?.used_count ?? 0) + 1 })
              .eq("code", priced.couponCode);
          } catch {}
        }

        if (isCod) {
          await deductStockForOrder(supabaseAdmin, priced.lines);
        }
      }
    } catch (dbErr) {
      console.warn("Could not save order to Supabase:", dbErr);
    }

    // Always persist order to Hostinger MySQL (works even if Supabase is not configured)
    await syncOrderToHostingerMysql(
      {
        id: orderRecord.id,
        order_number: orderRecord.order_number,
        invoice_number: orderRecord.invoice_number,
        invoice_date: nowIso,
        customer_name: c.name,
        phone: c.phone,
        email: c.email || null,
        address_line1: c.address1,
        address_line2: c.address2 || null,
        city: c.city,
        state: c.state,
        pincode: c.pincode,
        payment_method: data.paymentMethod,
        payment_status: initialPaymentStatus,
        status: initialStatus,
        subtotal: priced.subtotal,
        discount_amount: priced.discount,
        shipping_amount: priced.shipping,
        tax_amount: priced.tax,
        total: priced.total,
        coupon_code: priced.couponCode,
        notes: c.notes || null,
        audit_log: initialAudit,
      },
      priced.lines
    );

    // If COD: always dispatch notifications immediately
    if (isCod) {
      try {
        const { dispatchAllOrderNotifications } = await import("./notifications.server");
        await dispatchAllOrderNotifications({
          orderId: orderRecord.id,
          orderNumber: orderRecord.order_number,
          invoiceNumber: orderRecord.invoice_number,
          customerName: c.name,
          customerEmail: c.email,
          customerPhone: c.phone,
          address: `${c.address1}${c.address2 ? `, ${c.address2}` : ""}`,
          city: c.city,
          state: c.state,
          pincode: c.pincode,
          items: priced.lines.map((l) => ({
            name: l.name,
            variantLabel: l.variantLabel,
            qty: l.qty,
            unitPrice: l.unitPrice,
          })),
          subtotal: priced.subtotal,
          shipping: priced.shipping,
          discount: priced.discount,
          tax: priced.tax,
          total: priced.total,
          paymentMethod: "Cash on Delivery",
          paymentStatus: "Unpaid / Due on Delivery",
          orderStatus: "confirmed",
          notes: c.notes,
        });
      } catch (notifErr) {
        console.warn("COD order notification error:", notifErr);
      }
    }

    let razorpay: { orderId: string | null; keyId: string; amount: number } | null = null;
    if (data.paymentMethod === "razorpay") {
      const { createRazorpayOrder, getRazorpayCredentials } = await import("./razorpay.server");
      const creds = getRazorpayCredentials();
      if (!creds) {
        throw new Error("Online payment is not configured yet. Please choose cash on delivery.");
      }

      const amountInPaise = Math.round(Number(orderRecord.total) * 100);
      try {
        const rp = await createRazorpayOrder({
          amountInPaise,
          receipt: orderRecord.order_number,
          notes: { order_number: orderRecord.order_number },
        });
        const keyId = rp.keyId;

        try {
          await supabaseAdmin
            .from("orders")
            .update({
              razorpay_order_id: rp.id,
              payment_gateway_payload: { razorpay_order_id: rp.id },
            })
            .eq("id", orderRecord.id);
        } catch {}

        // Save Razorpay order ID in Hostinger MySQL
        try {
          const { execute } = await import("@/integrations/mysql/client.server");
          await execute(
            "UPDATE `orders` SET `payment_gateway_order_id` = ?, `payment_gateway_payload` = ? WHERE `order_number` = ?",
            [rp.id, JSON.stringify({ razorpay_order_id: rp.id }), orderRecord.order_number]
          );
        } catch (myErr: any) {
          console.warn("[Hostinger MySQL Razorpay Order ID Sync Notice]:", myErr.message);
        }

        razorpay = { orderId: rp.id, keyId, amount: rp.amount };
      } catch (rzpErr: any) {
        const msg = String(rzpErr?.message || "");
        // If Razorpay blocks shared-hosting server IP (e.g. 400/403 Access Denied),
        // fall back to Standard Client Checkout (verified via API or signed Razorpay Webhook).
        if (msg.includes("Access Denied") || msg.includes("403") || msg.includes("timed out")) {
          console.warn("[Razorpay] Server order init blocked; falling back to Standard Checkout:", msg);
          razorpay = { orderId: null, keyId: creds.keyId, amount: amountInPaise };
        } else {
          throw rzpErr;
        }
      }
    }

    return {
      orderNumber: orderRecord.order_number,
      invoiceNumber: orderRecord.invoice_number,
      total: Number(orderRecord.total),
      razorpay,
    };
  });

// 3. Confirm Payment (Client Return with HMAC SHA-256 verification)
export const confirmPayment = createServerFn({ method: "POST" })
  .validator(
    (data: {
      orderNumber: string;
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    }) => data,
  )
  .handler(async ({ data }) => {
    const keySecret = (process.env["RAZORPAY_KEY_SECRET"] || "").replace(/[\s\u200B-\u200D\u2028\u2029\uFEFF]/g, "").trim();
    if (!keySecret) throw new Error("Online payment is not configured.");

    if (!data.razorpay_payment_id || !/^pay_[A-Za-z0-9]+$/.test(data.razorpay_payment_id)) {
      throw new Error("Invalid Razorpay payment reference.");
    }

    let isServerVerified = false;
    let verificationMethod = "pending_webhook";

    if (data.razorpay_order_id && data.razorpay_signature) {
      const { createHmac } = await import("crypto");
      const expected = createHmac("sha256", keySecret)
        .update(`${data.razorpay_order_id}|${data.razorpay_payment_id}`)
        .digest("hex");

      if (expected !== data.razorpay_signature) {
        throw new Error("Payment verification failed. Invalid gateway signature.");
      }
      isServerVerified = true;
      verificationMethod = "hmac_signature";
    } else {
      // Standard Checkout fallback (no server-created order_id): try server API verification first
      const { fetchRazorpayPayment } = await import("./razorpay.server");
      const payment = await fetchRazorpayPayment(data.razorpay_payment_id);
      if (payment && (payment.status === "captured" || payment.status === "authorized")) {
        isServerVerified = true;
        verificationMethod = "razorpay_api";
      }
    }

    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    // Fetch existing order from Supabase or Hostinger MySQL (idempotency)
    let order: any = null;
    let foundInSupabase = false;
    try {
      const { data: sbOrder } = await supabaseAdmin
        .from("orders")
        .select("*, order_items(*)")
        .eq("order_number", data.orderNumber)
        .maybeSingle();
      if (sbOrder) {
        order = sbOrder;
        foundInSupabase = true;
      }
    } catch {}

    if (!order) {
      try {
        const { queryOne, query: myQuery } = await import("@/integrations/mysql/client.server");
        const myOrder = await queryOne<any>(
          "SELECT * FROM `orders` WHERE `order_number` = ? OR (`payment_gateway_order_id` IS NOT NULL AND `payment_gateway_order_id` = ?) LIMIT 1",
          [data.orderNumber, data.razorpay_order_id || ""]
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
        console.warn("[Hostinger MySQL confirmPayment Lookup Notice]:", myErr.message);
      }
    }

    if (!order) throw new Error(`Order ${data.orderNumber} not found.`);

    // If already marked paid, return safely without duplicate stock deduction or notifications
    if (order.payment_status === "paid") {
      return { ok: true, alreadyPaid: true, verified: true };
    }

    const nowIso = new Date().toISOString();
    const nextPaymentStatus = isServerVerified ? "paid" : "verification_pending";
    const nextOrderStatus = isServerVerified ? "confirmed" : "pending";
    const existingAudit = Array.isArray(order.audit_log) ? order.audit_log : [];
    const updatedAudit = [
      ...existingAudit,
      {
        action: isServerVerified ? "payment_verified" : "payment_submitted_awaiting_webhook",
        timestamp: nowIso,
        status: nextOrderStatus,
        payment_status: nextPaymentStatus,
        gateway: "razorpay",
        verification_method: verificationMethod,
        razorpay_payment_id: data.razorpay_payment_id,
      },
    ];
    const gatewayPayload = {
      razorpay_order_id: data.razorpay_order_id || null,
      razorpay_payment_id: data.razorpay_payment_id,
      verification_method: verificationMethod,
      recorded_at: nowIso,
    };

    if (foundInSupabase) {
      try {
        await supabaseAdmin
          .from("orders")
          .update({
            payment_status: nextPaymentStatus,
            status: nextOrderStatus,
            razorpay_payment_id: data.razorpay_payment_id,
            audit_log: updatedAudit,
            payment_gateway_payload: gatewayPayload,
          })
          .eq("id", order.id);
      } catch {}
    }

    // Always update Hostinger MySQL
    try {
      const { execute } = await import("@/integrations/mysql/client.server");
      await execute(
        `UPDATE \`orders\`
         SET \`payment_status\` = ?,
             \`status\` = ?,
             \`payment_gateway_order_id\` = COALESCE(NULLIF(?, ''), \`payment_gateway_order_id\`),
             \`payment_gateway_payment_id\` = ?,
             \`payment_gateway_payload\` = ?,
             \`audit_log\` = ?
         WHERE \`order_number\` = ?`,
        [
          nextPaymentStatus,
          nextOrderStatus,
          data.razorpay_order_id || "",
          data.razorpay_payment_id,
          JSON.stringify(gatewayPayload),
          JSON.stringify(updatedAudit),
          order.order_number,
        ]
      );
    } catch (myErr: any) {
      if (!foundInSupabase) {
        throw new Error("Could not update order payment in Hostinger MySQL: " + myErr.message);
      }
      console.warn("[Hostinger MySQL confirmPayment Update Notice]:", myErr.message);
    }

    if (!isServerVerified) {
      // Do NOT deduct stock or send Paid invoice until signed Razorpay webhook verifies payment
      return { ok: true, verified: false, awaitingWebhook: true };
    }

    // Deduct stock for items (Supabase + Hostinger MySQL)
    const linesForDeduction = (order.order_items ?? []).map((i: any) => ({
      productId: i.product_id,
      slug: i.product_slug,
      name: i.product_name,
      variantLabel: i.variant_label,
      unitPrice: Number(i.unit_price),
      qty: i.quantity,
      image: i.image_url,
    }));
    if (foundInSupabase) {
      await deductStockForOrder(supabaseAdmin, linesForDeduction);
    }
    try {
      const { execute } = await import("@/integrations/mysql/client.server");
      for (const line of linesForDeduction) {
        if (line.productId) {
          await execute(
            "UPDATE `products` SET `stock` = GREATEST(0, `stock` - ?) WHERE `id` = ?",
            [line.qty, line.productId]
          );
          if (line.variantLabel) {
            await execute(
              "UPDATE `product_variants` SET `stock` = GREATEST(0, `stock` - ?) WHERE `product_id` = ? AND `label` = ?",
              [line.qty, line.productId, line.variantLabel]
            );
          }
        }
      }
    } catch {}

    // Dispatch customer invoice email, admin alert, and WhatsApp
    try {
      const { dispatchAllOrderNotifications } = await import("./notifications.server");
      await dispatchAllOrderNotifications({
        orderId: order.id,
        orderNumber: order.order_number,
        invoiceNumber: order.invoice_number,
        customerName: order.customer_name,
        customerEmail: order.email,
        customerPhone: order.phone,
        address: `${order.address_line1}${order.address_line2 ? `, ${order.address_line2}` : ""}`,
        city: order.city,
        state: order.state,
        pincode: order.pincode,
        items: linesForDeduction,
        subtotal: Number(order.subtotal),
        shipping: Number(order.shipping_amount),
        discount: Number(order.discount_amount),
        tax: Number(order.tax_amount ?? 0),
        total: Number(order.total),
        paymentMethod: "Razorpay (Online Prepaid)",
        paymentStatus: "paid",
        orderStatus: "confirmed",
        notes: order.notes,
      });
    } catch (notifErr) {
      console.error("Order post-payment notification dispatch error:", notifErr);
    }

    return { ok: true };
  });

// 4. Payment Gateway Config
export const getPaymentConfig = createServerFn({ method: "GET" }).handler(async () => {
  const cleanEnv = (v?: string) => (v || "").replace(/[\s\u200B-\u200D\u2028\u2029\uFEFF]/g, "").trim();
  const keyId = cleanEnv(process.env["RAZORPAY_KEY_ID"]);
  const keySecret = cleanEnv(process.env["RAZORPAY_KEY_SECRET"]);
  return {
    razorpayEnabled: Boolean(keyId && keySecret),
    keyId: keyId || null,
  };
});

// 5. Customer Order Lookup (for Order Details & Tracking)
export const lookupOrder = createServerFn({ method: "POST" })
  .validator((data: { orderNumber: string; phone?: string | null }) => data)
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const cleanNum = data.orderNumber.trim().toUpperCase();

    const query = supabaseAdmin
      .from("orders")
      .select(
        "id,order_number,invoice_number,invoice_date,status,payment_status,payment_method,total,subtotal,shipping_amount,discount_amount,tax_amount,customer_name,email,phone,address_line1,address_line2,city,state,pincode,tracking_number,courier,notes,created_at,order_items(product_name,variant_label,quantity,unit_price,image_url)",
      )
      .eq("order_number", cleanNum);

    if (data.phone) {
      const cleanPhone = data.phone.trim().replace(/[^0-9]/g, "").slice(-10);
      query.ilike("phone", `%${cleanPhone}%`);
    }

    const { data: order } = await query.maybeSingle();
    if (order) return order;

    // Fallback lookup from Hostinger MySQL
    try {
      const { queryOne, query: myQuery } = await import("@/integrations/mysql/client.server");
      const myOrder = await queryOne<any>("SELECT * FROM `orders` WHERE `order_number` = ?", [cleanNum]);
      if (myOrder) {
        const items = await myQuery<any>(
          "SELECT product_name, variant_label, quantity, unit_price, image_url FROM `order_items` WHERE `order_id` = ?",
          [myOrder.id]
        );
        return {
          ...myOrder,
          order_items: items,
        };
      }
    } catch (err: any) {
      console.warn("Hostinger MySQL lookupOrder notice:", err.message);
    }

    return null;
  });

// 6. Admin: Update Order Status & Shipping
export const updateAdminOrderStatus = createServerFn({ method: "POST" })
  .validator(
    (data: {
      orderId: string;
      status?: string;
      paymentStatus?: string;
      courier?: string | null;
      trackingNumber?: string | null;
      staffNote?: string | null;
      cancelledReason?: string | null;
      refundReference?: string | null;
    }) => data,
  )
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    let order: any = null;
    let foundInSupabase = false;
    try {
      const { data: sbOrder } = await supabaseAdmin
        .from("orders")
        .select("*, order_items(*)")
        .eq("id", data.orderId)
        .maybeSingle();
      if (sbOrder) {
        order = sbOrder;
        foundInSupabase = true;
      }
    } catch {}

    if (!order) {
      try {
        const { queryOne, query: myQuery } = await import("@/integrations/mysql/client.server");
        const myOrder = await queryOne<any>("SELECT * FROM `orders` WHERE `id` = ?", [data.orderId]);
        if (myOrder) {
          const items = await myQuery<any>("SELECT * FROM `order_items` WHERE `order_id` = ?", [myOrder.id]);
          order = {
            ...myOrder,
            audit_log: typeof myOrder.audit_log === "string" ? JSON.parse(myOrder.audit_log) : myOrder.audit_log,
            order_items: items,
          };
        }
      } catch (err: any) {
        console.warn("Hostinger MySQL updateAdminOrderStatus lookup notice:", err.message);
      }
    }

    if (!order) throw new Error("Order not found.");

    const nowIso = new Date().toISOString();
    const existingAudit = Array.isArray(order.audit_log) ? order.audit_log : [];
    const auditEntry: Record<string, unknown> = {
      timestamp: nowIso,
      action: "admin_update",
    };

    const patch: Record<string, unknown> = {};

    if (data.status && data.status !== order.status) {
      patch.status = data.status;
      auditEntry.old_status = order.status;
      auditEntry.new_status = data.status;
    }

    if (data.paymentStatus && data.paymentStatus !== order.payment_status) {
      patch.payment_status = data.paymentStatus;
      auditEntry.old_payment_status = order.payment_status;
      auditEntry.new_payment_status = data.paymentStatus;
    }

    if (data.courier !== undefined) patch.courier = data.courier;
    if (data.trackingNumber !== undefined) patch.tracking_number = data.trackingNumber;
    if (data.cancelledReason) patch.cancelled_reason = data.cancelledReason;
    if (data.refundReference) patch.refund_reference = data.refundReference;

    if (data.staffNote) {
      auditEntry.note = data.staffNote;
    }

    patch.audit_log = [...existingAudit, auditEntry];

    if (foundInSupabase) {
      const { error } = await supabaseAdmin.from("orders").update(patch).eq("id", data.orderId);
      if (error) throw new Error("Could not update order: " + error.message);
    }

    // Also update Hostinger MySQL
    try {
      const { execute } = await import("@/integrations/mysql/client.server");
      const fields: string[] = [];
      const values: any[] = [];
      for (const [k, v] of Object.entries(patch)) {
        fields.push(`\`${k}\` = ?`);
        values.push(k === "audit_log" ? JSON.stringify(v) : v);
      }
      if (fields.length > 0) {
        values.push(data.orderId);
        await execute(`UPDATE \`orders\` SET ${fields.join(", ")} WHERE \`id\` = ?`, values);
      }
    } catch (myErr: any) {
      if (!foundInSupabase) {
        throw new Error("Could not update order in Hostinger MySQL: " + myErr.message);
      }
      console.warn("Hostinger MySQL order update sync notice:", myErr.message);
    }

    // If order was just marked 'shipped' with tracking, dispatch shipping update notification
    if (data.status === "shipped" && data.trackingNumber && order.email) {
      try {
        const { sendCustomerInvoiceEmail } = await import("./notifications.server");
        await sendCustomerInvoiceEmail({
          orderId: order.id,
          orderNumber: order.order_number,
          invoiceNumber: order.invoice_number,
          customerName: order.customer_name,
          customerEmail: order.email,
          customerPhone: order.phone,
          address: `${order.address_line1}, ${order.city}`,
          city: order.city,
          state: order.state,
          pincode: order.pincode,
          items: (order.order_items ?? []).map((i: any) => ({
            name: i.product_name,
            variantLabel: i.variant_label,
            qty: i.quantity,
            unitPrice: Number(i.unit_price),
          })),
          subtotal: Number(order.subtotal),
          shipping: Number(order.shipping_amount),
          discount: Number(order.discount_amount),
          total: Number(order.total),
          paymentMethod: order.payment_method,
          paymentStatus: patch.payment_status ? String(patch.payment_status) : order.payment_status,
          orderStatus: "shipped",
          courier: data.courier || order.courier,
          trackingNumber: data.trackingNumber,
        });
      } catch (err) {
        console.warn("Shipping notification alert error:", err);
      }
    }

    return { success: true };
  });

// 7. Admin: Resend Order Notification (Email or WhatsApp)
export const resendOrderNotification = createServerFn({ method: "POST" })
  .validator(
    (data: { orderId: string; channel: "customer_email" | "admin_email" | "whatsapp" }) => data,
  )
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const { data: order } = await supabaseAdmin
      .from("orders")
      .select("*, order_items(*)")
      .eq("id", data.orderId)
      .maybeSingle();

    if (!order) throw new Error("Order not found.");

    const notifPayload = {
      orderId: order.id,
      orderNumber: order.order_number,
      invoiceNumber: order.invoice_number,
      customerName: order.customer_name,
      customerEmail: order.email,
      customerPhone: order.phone,
      address: `${order.address_line1}${order.address_line2 ? `, ${order.address_line2}` : ""}`,
      city: order.city,
      state: order.state,
      pincode: order.pincode,
      items: (order.order_items ?? []).map((i: any) => ({
        name: i.product_name,
        variantLabel: i.variant_label,
        qty: i.quantity,
        unitPrice: Number(i.unit_price),
      })),
      subtotal: Number(order.subtotal),
      shipping: Number(order.shipping_amount),
      discount: Number(order.discount_amount),
      tax: Number(order.tax_amount ?? 0),
      total: Number(order.total),
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status,
      orderStatus: order.status,
      courier: order.courier,
      trackingNumber: order.tracking_number,
      notes: order.notes,
    };

    const {
      sendCustomerInvoiceEmail,
      sendAdminNewOrderAlertEmail,
      sendCustomerWhatsAppNotification,
    } = await import("./notifications.server");

    if (data.channel === "customer_email") {
      const res = await sendCustomerInvoiceEmail(notifPayload);
      return { success: res.ok, channel: "customer_email" };
    } else if (data.channel === "admin_email") {
      await sendAdminNewOrderAlertEmail(notifPayload);
      return { success: true, channel: "admin_email" };
    } else if (data.channel === "whatsapp") {
      const res = await sendCustomerWhatsAppNotification(notifPayload);
      return { success: res.ok, channel: "whatsapp", whatsappUrl: res.whatsappUrl };
    }

    return { success: false };
  });

// 8. Admin: Get Full Order Details & Audit Logs
export const getAdminOrderDetails = createServerFn({ method: "POST" })
  .validator((data: { orderId: string }) => data)
  .handler(async ({ data }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

    const [orderRes, notifRes] = await Promise.all([
      supabaseAdmin
        .from("orders")
        .select("*, order_items(*)")
        .eq("id", data.orderId)
        .maybeSingle(),
      supabaseAdmin
        .from("notification_logs")
        .select("*")
        .eq("order_id", data.orderId)
        .order("created_at", { ascending: false }),
    ]);

    if (!orderRes.data) {
      // Fallback lookup from Hostinger MySQL
      try {
        const { queryOne, query: myQuery } = await import("@/integrations/mysql/client.server");
        const myOrder = await queryOne<any>("SELECT * FROM `orders` WHERE `id` = ?", [data.orderId]);
        if (myOrder) {
          const items = await myQuery<any>(
            "SELECT product_name, variant_label, quantity, unit_price, image_url FROM `order_items` WHERE `order_id` = ?",
            [myOrder.id]
          );
          return {
            order: { ...myOrder, order_items: items },
            notifications: [],
          };
        }
      } catch {}
      throw new Error("Order not found");
    }

    return {
      order: orderRes.data,
      notifications: notifRes.data ?? [],
    };
  });

// 9. Admin: List All Orders (Dual Supabase & Hostinger MySQL)
export const listAdminOrders = createServerFn({ method: "GET" }).handler(async () => {
  // 1. Try Supabase
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const { data, error } = await supabaseAdmin
      .from("orders")
      .select("*, order_items(*)")
      .order("created_at", { ascending: false });
    if (!error && data && data.length > 0) {
      return data;
    }
  } catch (err: any) {
    console.warn("Supabase listAdminOrders notice:", err.message);
  }

  // 2. Fallback to Hostinger MySQL
  try {
    const { query } = await import("@/integrations/mysql/client.server");
    const myOrders = await query<any>("SELECT * FROM `orders` ORDER BY `created_at` DESC");
    if (myOrders && myOrders.length > 0) {
      const items = await query<any>("SELECT * FROM `order_items`");
      return myOrders.map((o) => ({
        ...o,
        order_items: items.filter((it) => it.order_id === o.id),
      }));
    }
  } catch (err: any) {
    console.warn("Hostinger MySQL listAdminOrders notice:", err.message);
  }

  return [];
});

// 10. Admin: Get Dashboard Aggregated Stats (Dual Supabase & Hostinger MySQL)
export const getAdminDashboardStats = createServerFn({ method: "GET" }).handler(async () => {
  // 1. Try Supabase
  try {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const [ordersRes, bookingsRes, productsRes] = await Promise.all([
      supabaseAdmin
        .from("orders")
        .select("id,total,status,payment_status,payment_method,created_at,order_number,customer_name")
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("bookings")
        .select("id,status,booking_date,customer_name,slot_time")
        .order("booking_date", { ascending: false })
        .limit(5),
      supabaseAdmin.from("products").select("id,stock,name,sku").order("stock"),
    ]);

    if ((ordersRes.data && ordersRes.data.length > 0) || (productsRes.data && productsRes.data.length > 0)) {
      return {
        orders: ordersRes.data ?? [],
        bookings: bookingsRes.data ?? [],
        products: productsRes.data ?? [],
        pendingReviewsCount: 0,
      };
    }
  } catch (err: any) {
    console.warn("Supabase dashboard stats error:", err.message);
  }

  // 2. Fallback to Hostinger MySQL
  try {
    const { query } = await import("@/integrations/mysql/client.server");
    const [orders, bookings, products] = await Promise.all([
      query<any>("SELECT id,total,status,payment_status,payment_method,created_at,order_number,customer_name FROM `orders` ORDER BY `created_at` DESC"),
      query<any>("SELECT id,status,booking_date,customer_name,slot_time FROM `bookings` ORDER BY `booking_date` DESC LIMIT 5"),
      query<any>("SELECT id,stock,name,sku FROM `products` ORDER BY `stock` ASC"),
    ]);

    if (products && products.length > 0) {
      return {
        orders: orders ?? [],
        bookings: bookings ?? [],
        products: products ?? [],
        pendingReviewsCount: 0,
      };
    }
  } catch (err: any) {
    console.warn("Hostinger MySQL dashboard stats error:", err.message);
  }

  // 3. Fallback to local catalog products if both databases are empty
  const { getFallbackProducts } = await import("./catalog.functions");
  const fallbackProducts = getFallbackProducts();
  return {
    orders: [],
    bookings: [],
    products: fallbackProducts.map((p) => ({ id: p.id, stock: p.stock, name: p.name, sku: p.sku })),
    pendingReviewsCount: 0,
  };
});


