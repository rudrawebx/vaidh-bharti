import https from "node:https";

export function cleanRazorpayEnv(v?: string): string {
  return (v || "").replace(/[\s\u200B-\u200D\u2028\u2029\uFEFF]/g, "").trim();
}

export function getRazorpayCredentials(): { keyId: string; keySecret: string } | null {
  const keyId = cleanRazorpayEnv(process.env["RAZORPAY_KEY_ID"]);
  const keySecret = cleanRazorpayEnv(process.env["RAZORPAY_KEY_SECRET"]);
  if (!keyId || !keySecret) return null;
  return { keyId, keySecret };
}

export async function createRazorpayOrder(params: {
  amountInPaise: number;
  receipt: string;
  notes?: Record<string, string>;
}): Promise<{ id: string; amount: number; keyId: string }> {
  const creds = getRazorpayCredentials();
  if (!creds) {
    throw new Error("Online payment is not configured yet. Please choose cash on delivery.");
  }

  const payload = JSON.stringify({
    amount: params.amountInPaise,
    currency: "INR",
    receipt: params.receipt,
    ...(params.notes ? { notes: params.notes } : {}),
  });

  const authHeader = `Basic ${Buffer.from(`${creds.keyId}:${creds.keySecret}`, "utf8").toString("base64")}`;

  const result = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.razorpay.com",
        port: 443,
        path: "/v1/orders",
        method: "POST",
        family: 4, // Force IPv4 to avoid shared hosting IPv6 WAF blocks
        timeout: 15000,
        headers: {
          Authorization: authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Razorpay-Node/2.9.6",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({ statusCode: res.statusCode ?? 0, body: data });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("Razorpay API request timed out"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });

  if (result.statusCode < 200 || result.statusCode >= 300) {
    let errDetail = "";
    let errCode = "";
    try {
      const parsed = JSON.parse(result.body) as { error?: { description?: string; code?: string; reason?: string } };
      errDetail = parsed?.error?.description || "";
      errCode = parsed?.error?.code || parsed?.error?.reason || "";
    } catch {
      errDetail = result.body.slice(0, 140).replace(/<[^>]+>/g, " ").trim();
    }
    console.error("[Razorpay Order Init Failed]", result.statusCode, errCode, errDetail);
    throw new Error(
      errDetail
        ? `Payment gateway error (${result.statusCode}${errCode ? ` ${errCode}` : ""}): ${errDetail}`
        : `Payment gateway could not initialize payment (HTTP ${result.statusCode}). Please try again.`
    );
  }

  const rp = JSON.parse(result.body) as { id: string; amount: number };
  return { id: rp.id, amount: rp.amount, keyId: creds.keyId };
}

export async function fetchRazorpayPayment(
  paymentId: string
): Promise<{ id: string; status: string; amount: number; order_id?: string | null } | null> {
  const creds = getRazorpayCredentials();
  if (!creds) return null;

  const authHeader = `Basic ${Buffer.from(`${creds.keyId}:${creds.keySecret}`, "utf8").toString("base64")}`;

  try {
    const result = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = https.request(
        {
          hostname: "api.razorpay.com",
          port: 443,
          path: `/v1/payments/${encodeURIComponent(paymentId)}`,
          method: "GET",
          family: 4,
          timeout: 12000,
          headers: {
            Authorization: authHeader,
            Accept: "application/json",
            "User-Agent": "Razorpay-Node/2.9.6",
          },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body: data }));
        }
      );
      req.on("timeout", () => req.destroy(new Error("Razorpay payment fetch timed out")));
      req.on("error", reject);
      req.end();
    });

    if (result.statusCode >= 200 && result.statusCode < 300) {
      return JSON.parse(result.body) as { id: string; status: string; amount: number; order_id?: string | null };
    }
    return null;
  } catch {
    return null;
  }
}
