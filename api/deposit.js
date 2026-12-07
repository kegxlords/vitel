/**
 * /api/deposit.js — deposit actions
 * GET  ?action=method                         → active deposit method
 * GET  ?action=status&ref=...                 → status for the signed-in user
 * POST ?action=initiate-manual                → manual transfer
 * POST ?action=initiate-paystack              → Paystack order
 * POST ?action=initiate-mgm                   → MGM Pay redirect deposit
 */
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { callMgmRelay, gatewayData, statusCode, amountMatches, formatAmount, callbackUrl, appBaseUrl } = require("./mgm");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const DEFAULT_MANUAL_ACCOUNT = Object.freeze({
  bank_name:"Smartcash PSB",
  account_number:"1098584634",
  account_name:"Lenient Enuensowu",
});

function genRef(prefix, uid) {
  return `${prefix}-${uid.replace(/-/g,"").slice(0,6).toUpperCase()}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}
function genMgmRef(uid) {
  return `MGM${uid.replace(/-/g,"").slice(0,6).toUpperCase()}${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}
async function signedInUser(req) {
  const m = String(req.headers?.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const { data, error } = await supabase.auth.getUser(m[1]);
  return error ? null : data?.user || null;
}
async function activeMethod() {
  const { data } = await supabase.from("site_settings").select("value").eq("key","deposit_method").maybeSingle();
  return data?.value || "manual";
}
async function manualAccountDetails() {
  const keys = ["manual_bank_name","manual_account_number","manual_account_name"];
  const { data,error } = await supabase.from("site_settings").select("key,value").in("key",keys);
  if(error) throw error;
  const values = Object.fromEntries((data||[]).map(row=>[row.key,row.value]));
  return {
    bank_name:String(values.manual_bank_name || DEFAULT_MANUAL_ACCOUNT.bank_name),
    account_number:String(values.manual_account_number || DEFAULT_MANUAL_ACCOUNT.account_number),
    account_name:String(values.manual_account_name || DEFAULT_MANUAL_ACCOUNT.account_name),
  };
}
function responseStatus(data) {
  const code = statusCode(data);
  return { code, label:data?.status || data?.status_detail || null };
}
function safeCheckoutUrl(data) {
  const value = data?.redirect_url || data?.redirectUrl || data?.payment_url || data?.url || null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
function providerFailure(data) {
  const state = String(data?.state || "").trim().toLowerCase();
  if (!['fail','failed','error'].includes(state)) return null;
  const message = String(data?.errorMsg || data?.msg || "");
  const code = String(data?.errorCode || "");
  const ipBlocked = /ILLEGAL_IP|IP.{0,24}(NOT.?ALLOW|WHITELIST|BLACKLIST)/i.test(message);
  return {
    code,
    status:ipBlocked ? "gateway_rejected_ip_not_allowed" : "gateway_rejected",
    message:ipBlocked
      ? "MGM Pay rejected the request because the cPanel server's outbound IP is not authorized. Do not create another deposit until Vitel confirms the IP allowlist is fixed."
      : `MGM Pay rejected this deposit request${code ? ` (code ${code})` : ""}. Do not create another deposit until Vitel support checks this order.`,
  };
}
function providerFailurePayload(data, source) {
  const payload = { source };
  for (const key of ["state", "errorCode", "errorMsg", "msg"]) {
    const value = data?.[key];
    if (value !== undefined && value !== null && value !== "") {
      payload[key] = String(value).slice(0, 500);
    }
  }
  return payload;
}

module.exports = async function(req, res) {
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  const { action } = req.query;

  if (req.method === "GET" && action === "method") {
    try {
      const [method,account] = await Promise.all([activeMethod(),manualAccountDetails()]);
      return res.json({ ok:true, method, ...account });
    } catch(e) {
      return res.status(500).json({ ok:false, error:"Unable to load deposit settings" });
    }
  }

  if (req.method === "GET" && action === "status") {
    const user = await signedInUser(req);
    if (!user) return res.status(401).json({ ok:false, error:"Authentication required" });
    const ref = String(req.query.ref || "");
    if (!ref) return res.status(400).json({ ok:false, error:"ref required" });
    const { data:dep, error } = await supabase.from("deposits")
      .select("id,user_id,reference,amount,status,method,provider,paid_at,provider_status,provider_status_code,provider_checked_at")
      .eq("reference",ref).eq("user_id",user.id).maybeSingle();
    if (error) return res.status(500).json({ ok:false, error:error.message });
    if (!dep) return res.status(404).json({ ok:false, error:"not found" });

    if (dep.provider === "mgm" && dep.status === "pending") {
      const checked = dep.provider_checked_at ? Date.parse(dep.provider_checked_at) : 0;
      if (Date.now() - checked > 12000) {
        const stamp = new Date().toISOString();
        await supabase.from("deposits").update({ provider_checked_at:stamp }).eq("id",dep.id).eq("status","pending");
        const query = await callMgmRelay("query_deposit", { order_id:dep.reference });
        const providerData = gatewayData(query);
        if (query.ok && providerData && typeof providerData === "object") {
          const { code, label } = responseStatus(providerData);
          const failure = providerFailure(providerData);
          const order = providerData.order_id || providerData.orderId;
          const correctEvent = order === dep.reference && amountMatches(providerData.amount,dep.amount) && String(providerData.currency || "").toUpperCase() === "NGN";
          if (failure) {
            const { error:failureError } = await supabase.from("deposits").update({
              status:"rejected",
              provider_status:failure.status,
              provider_payload:providerFailurePayload(providerData,"mgm_query"),
              provider_checked_at:new Date().toISOString(),
            }).eq("id",dep.id).eq("status","pending");
            if (failureError) console.error("[mgm] failed-order status update failed", failureError.message);
          } else if (correctEvent) {
            let eventAccepted = true;
            if (code !== null) {
              const { data:eventResult, error:rpcError } = await supabase.rpc("process_mgm_deposit_event", {
                p_reference:dep.reference,
                p_payment_id:providerData.payment_id || providerData.paymentId || null,
                p_amount:Number(providerData.amount),
                p_currency:"NGN",
                p_status_code:code,
                p_payload:{ ...providerData, source:"mgm_query" },
              });
              eventAccepted = !rpcError && !!eventResult?.ok;
              if (!eventAccepted) console.error("[mgm] deposit event RPC failed", rpcError?.message || eventResult?.error);
            }
            const checkoutUrl = safeCheckoutUrl(providerData);
            if (eventAccepted && checkoutUrl && (code === null || [1,2,3].includes(code))) {
              const update = {
                provider_redirect_url:checkoutUrl,
                provider_payment_id:providerData.payment_id || providerData.paymentId || null,
                provider_payload:{ ...providerData, source:"mgm_query" },
                provider_checked_at:new Date().toISOString(),
              };
              if (code !== null) {
                update.provider_status = providerData.status || providerData.status_detail || null;
                update.provider_status_code = code;
              }
              const { error:urlError } = await supabase.from("deposits").update(update).eq("id",dep.id).eq("provider","mgm");
              if (urlError) console.error("[mgm] checkout URL persistence failed", urlError.message);
            }
          } else {
            console.warn("[mgm] ignored deposit query with missing/mismatched order, amount, currency, or status", label);
          }
        }
      }
    }

    const { data:latest } = await supabase.from("deposits")
      .select("status,amount,paid_at,provider_status,provider_status_code,provider_redirect_url")
      .eq("id",dep.id).maybeSingle();
    return res.json({ ok:true, ...latest });
  }

  if (req.method !== "POST") return res.status(405).json({ ok:false, error:"Method not allowed" });
  const user = await signedInUser(req);
  if (!user) return res.status(401).json({ ok:false, error:"Authentication required" });
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount < 500) return res.status(400).json({ ok:false, error:"Minimum deposit is ₦500" });
  const method = await activeMethod();
  const expectedMethod = action === "initiate-manual" ? "manual" : action === "initiate-paystack" ? "paystack" : action === "initiate-mgm" ? "mgm" : null;
  if (!expectedMethod) return res.status(400).json({ ok:false, error:"Unknown action: " + action });
  if (method !== expectedMethod) return res.status(409).json({ ok:false, error:"This deposit method is not currently active" });
  const senderName = String(req.body?.sender_name || "").replace(/[\u0000-\u001F\u007F]/g," ").replace(/\s+/g," ").trim();
  if (action === "initiate-manual" && (senderName.length < 2 || senderName.length > 100)) {
    return res.status(400).json({ ok:false, error:"Enter the sender name shown on the bank transfer (2–100 characters)" });
  }

  const { data:profile } = await supabase.from("profiles").select("full_name,email").eq("id",user.id).maybeSingle();

  if (action === "initiate-manual") {
    let account;
    try { account=await manualAccountDetails(); }
    catch(e) { return res.status(500).json({ ok:false, error:"Unable to load deposit account details" }); }
    const reference = genRef("MAN", user.id);
    const { data:dep, error } = await supabase.from("deposits").insert({
      user_id:user.id, amount, reference, sender_name:senderName, narration:null, status:"pending", method:"manual", provider:"manual",
      created_at:new Date().toISOString(),
    }).select("id").single();
    if (error) return res.status(500).json({ ok:false, error:error.message });
    try {
      const { notifyDeposit } = require("./telegram");
      await notifyDeposit({ id:dep.id, amount, sender_name:senderName, user_name:profile?.full_name || "Unknown", user_email:profile?.email || "" });
    } catch (e) { console.warn("[deposit] Telegram notify failed:", e.message); }
    return res.json({ ok:true, reference, sender_name:senderName, amount, ...account });
  }

  if (action === "initiate-paystack") {
    const reference = genRef("PS", user.id);
    const { error } = await supabase.from("deposits").insert({
      user_id:user.id, amount, reference, status:"pending", method:"paystack", provider:"paystack", created_at:new Date().toISOString(),
    });
    if (error) return res.status(500).json({ ok:false, error:error.message });
    return res.json({ ok:true, reference, amount, public_key:process.env.PAYSTACK_PUBLIC_KEY });
  }

  const reference = genMgmRef(user.id);
  const { data:dep, error:insertError } = await supabase.from("deposits").insert({
    user_id:user.id, amount, reference, status:"pending", method:"mgm", provider:"mgm", created_at:new Date().toISOString(),
  }).select("id").single();
  if (insertError) return res.status(500).json({ ok:false, error:insertError.message });

  let relayReply;
  try {
    relayReply = await callMgmRelay("create_deposit", {
      order_id:reference,
      amount:formatAmount(amount),
      notification_url:callbackUrl("deposit"),
      success_redirect_url:`${appBaseUrl()}/recharge.html?ref=${encodeURIComponent(reference)}`,
      payer_name:profile?.full_name || "",
      payer_email:profile?.email || user.email || "",
    });
  } catch (e) { relayReply = { ok:false, ambiguous:true, error:e.message }; }
  const providerData = gatewayData(relayReply);
  if (relayReply?.ok && providerData && typeof providerData === "object") {
    const failure = providerFailure(providerData);
    if (failure) {
      const { error:failureError } = await supabase.from("deposits").update({
        status:"rejected",
        provider_status:failure.status,
        provider_payload:providerFailurePayload(providerData,"mgm_create"),
        provider_checked_at:new Date().toISOString(),
      }).eq("id",dep.id).eq("status","pending");
      if (failureError) console.error("[mgm] rejected-order status update failed", failureError.message);
      return res.json({ ok:true, failed:true, reference, amount, error:failure.message });
    }
    const safeRedirect = safeCheckoutUrl(providerData);
    await supabase.from("deposits").update({
      provider_payment_id:providerData.payment_id || providerData.paymentId || null,
      provider_redirect_url:safeRedirect,
      provider_status:providerData.status || null,
      provider_status_code:statusCode(providerData),
      provider_payload:providerData,
    }).eq("id",dep.id);
    if (safeRedirect) return res.json({ ok:true, reference, amount, redirect_url:safeRedirect });
  }
  // Keep the order pending. A transport timeout is ambiguous: the browser can
  // poll and the server will query the same order_id instead of creating another.
  console.error("[mgm] deposit creation pending reconciliation", relayReply?.error || "missing_redirect_url");
  const pendingMessage = relayReply?.ambiguous
    ? "Connection to MGM Pay timed out. We are checking this same order; do not create another deposit."
    : !relayReply?.ok
      ? "MGM checkout could not be confirmed: " + (relayReply?.error || "relay request failed") + ". Keep this reference and ask support to check the relay before trying again."
      : "MGM Pay accepted the order but has not returned a checkout link yet. We are checking this same order; do not create another deposit.";
  return res.json({ ok:true, pending:true, reference, amount, error:pendingMessage });
};
