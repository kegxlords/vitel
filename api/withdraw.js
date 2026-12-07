/**
 * /api/withdraw.js
 * GET  ?action=lock-status|limits|method → public withdrawal settings
 * GET  ?user_id=...                         → signed-in user's history
 * POST                                      → create a reserved withdrawal request
 */
const { createClient } = require("@supabase/supabase-js");
const { BANKS } = require("./mgm");
const { TIME_ZONE, normalizeHours, isWithinWithdrawalHours, closedMessage } = require("../lib/withdrawal-hours");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

async function signedInUser(req) {
  const m = String(req.headers?.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const { data, error } = await supabase.auth.getUser(m[1]);
  return error ? null : data?.user || null;
}
async function settings(keys) {
  const { data } = await supabase.from("site_settings").select("key,value").in("key",keys);
  return Object.fromEntries((data || []).map(x => [x.key, x.value]));
}

module.exports = async function(req, res) {
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();

  if (req.method === "GET" && req.query.action === "lock-status") {
    const s = await settings(["withdrawals_locked"]);
    return res.json({ ok:true, locked:s.withdrawals_locked === "true" });
  }
  if (req.method === "GET" && req.query.action === "limits") {
    const s = await settings(["min_withdraw","max_withdraw","withdrawal_fee_rate","withdrawal_start_time","withdrawal_end_time"]);
    const hours = normalizeHours(s);
    return res.json({ ok:true, min:Number(s.min_withdraw || 300), max:Number(s.max_withdraw || 0), fee_rate:Number(s.withdrawal_fee_rate || 0), start_time:hours.start, end_time:hours.end, timezone:TIME_ZONE });
  }
  if (req.method === "GET" && req.query.action === "method") {
    const s = await settings(["withdrawal_method"]);
    return res.json({ ok:true, method:s.withdrawal_method || "manual" });
  }

  if (req.method === "GET") {
    const user = await signedInUser(req);
    if (!user) return res.status(401).json({ ok:false, error:"Authentication required" });
    if (req.query.user_id && req.query.user_id !== user.id) return res.status(403).json({ ok:false, error:"Forbidden" });
    const { data,error } = await supabase.from("withdrawals").select("*").eq("user_id",user.id).order("created_at",{ascending:false}).limit(50);
    if (error) return res.status(500).json({ ok:false, error:error.message });
    return res.json({ ok:true, withdrawals:data || [] });
  }
  if (req.method !== "POST") return res.status(405).json({ ok:false, error:"Method not allowed" });

  const user = await signedInUser(req);
  if (!user) return res.status(401).json({ ok:false, error:"Authentication required" });
  const s = await settings(["withdrawals_locked","min_withdraw","max_withdraw","withdrawal_method","withdrawal_start_time","withdrawal_end_time"]);
  if (s.withdrawals_locked === "true") return res.json({ ok:false, error:"Withdrawals are temporarily paused. Please check back later." });
  const hours = normalizeHours(s);
  if (!isWithinWithdrawalHours(hours)) return res.json({ ok:false, error:closedMessage(hours) });

  const amount = Number(req.body?.amount);
  const accountNumber = String(req.body?.account_number || "").replace(/\s/g,"");
  const accountName = String(req.body?.account_name || "").trim();
  const method = s.withdrawal_method || "manual";
  const minW = Number(s.min_withdraw || 300);
  const maxW = Number(s.max_withdraw || 0);
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok:false, error:"Enter a valid withdrawal amount" });
  if (Number(amount.toFixed(2)) !== amount) return res.status(400).json({ ok:false, error:"Withdrawal amounts can have at most two decimal places" });
  if (amount < minW) return res.json({ ok:false, error:`Minimum withdrawal is ₦${minW.toLocaleString()}` });
  if (maxW > 0 && amount > maxW) return res.json({ ok:false, error:`Maximum withdrawal is ₦${maxW.toLocaleString()}` });
  if (!/^\d{10}$/.test(accountNumber) || !accountName) return res.status(400).json({ ok:false, error:"Enter a valid 10-digit bank account and account name" });

  let bankCode = null;
  let bankName = String(req.body?.bank_name || "").trim();
  if (method === "mgm") {
    bankCode = String(req.body?.bank_code || "");
    if (!BANKS[bankCode]) return res.status(400).json({ ok:false, error:"Select a supported Nigerian bank" });
    bankName = BANKS[bankCode];
  } else if (method !== "manual") {
    return res.status(503).json({ ok:false, error:"Withdrawal provider setting is invalid; contact support" });
  }
  if (!bankName) return res.status(400).json({ ok:false, error:"Bank name is required" });

  const { data:purchases, error:purchaseError } = await supabase.from("user_products")
    .select("id").eq("user_id",user.id).limit(1);
  if (purchaseError) return res.status(500).json({ ok:false, error:"Unable to verify package purchase" });
  if (!purchases?.length) return res.status(403).json({ ok:false, error:"Purchase at least one package before requesting a withdrawal" });

  const { data:reservation, error } = await supabase.rpc("create_withdrawal_request", {
    p_user_id:user.id,
    p_amount:amount,
    p_bank_name:bankName,
    p_account_number:accountNumber,
    p_account_name:accountName,
    p_provider:method,
    p_bank_code:bankCode,
  });
  if (error) return res.status(500).json({ ok:false, error:error.message });
  if (!reservation?.ok) {
    const messages = { insufficient_balance:"Insufficient balance", wallet_not_found:"Wallet not found", valid_mgm_bank_code_required:"Select a supported Nigerian bank", package_purchase_required:"Purchase at least one package before requesting a withdrawal" };
    return res.status(400).json({ ok:false, error:messages[reservation?.error] || "Unable to create withdrawal request" });
  }

  const { data:profile } = await supabase.from("profiles").select("full_name,email").eq("id",user.id).maybeSingle();
  try {
    const { notifyWithdrawal } = require("./telegram");
    await notifyWithdrawal({
      id:reservation.withdrawal_id, amount, bank_name:bankName, bank_code:bankCode,
      account_number:accountNumber, account_name:accountName, provider:method,
      fee_rate:Number(reservation.fee_rate ?? 0), fee_amount:Number(reservation.fee_amount ?? 0), net_amount:Number(reservation.net_amount ?? amount),
      user_name:profile?.full_name || "Unknown", user_email:profile?.email || "",
    });
  } catch (e) { console.warn("[withdraw] Telegram notify failed:", e.message); }

  return res.json({
    ok:true, withdrawal_id:reservation.withdrawal_id, provider:method,
    amount:Number(reservation.amount ?? amount), fee_rate:Number(reservation.fee_rate ?? 0),
    fee_amount:Number(reservation.fee_amount ?? 0), net_amount:Number(reservation.net_amount ?? amount),
  });
};
