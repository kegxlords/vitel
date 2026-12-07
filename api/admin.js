/**
 * /api/admin.js — All admin actions
 * GET  ?action=deposits&status=&admin_id=   → list deposits
 * GET  ?action=withdrawals&status=          → list withdrawals
 * GET  ?action=users                        → list users
 * GET  ?action=products                     → list products
 * GET  ?action=messages                     → list sent messages
 * GET  ?action=stats                        → dashboard stats
 * POST ?action=set-method                   → switch deposit method
 * POST ?action=process-deposit              → approve/reject deposit
 * POST ?action=process-withdrawal           → approve/reject withdrawal
 * POST ?action=send-message                 → send message to user(s)
 * POST ?action=update-message               → edit an existing message
 * POST ?action=delete-message               → delete a message
 * POST ?action=save-product                 → create/edit product
 * POST ?action=delete-product               → delete product
 * POST ?action=toggle-product               → lock/unlock product
 * POST ?action=set-admin                    → make user admin
 * POST ?action=ban-user                     → ban/unban a user
 * POST ?action=impersonate-user             → generate a one-time user sign-in link
 */
const { createClient } = require("@supabase/supabase-js");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const { callMgmRelay, gatewayData, statusCode, amountMatches, formatAmount, callbackUrl, orderId } = require("./mgm");
const { TIME_ZONE, normalizeHours, minutesFromTime } = require("../lib/withdrawal-hours");

async function isAdmin(id) {
  if(!id) return false;
  const { data } = await supabase.from("profiles").select("is_admin").eq("id",id).single();
  return !!data?.is_admin;
}

const DEFAULT_MANUAL_ACCOUNT = Object.freeze({
  bank_name:"Smartcash PSB",
  account_number:"1098584634",
  account_name:"Lenient Enuensowu",
});
const MANUAL_ACCOUNT_KEYS = Object.freeze({
  bank_name:"manual_bank_name",
  account_number:"manual_account_number",
  account_name:"manual_account_name",
});

async function getManualAccountSettings() {
  const keys = Object.values(MANUAL_ACCOUNT_KEYS);
  const { data,error } = await supabase.from("site_settings").select("key,value").in("key",keys);
  if(error) throw error;
  const values = Object.fromEntries((data||[]).map(row=>[row.key,row.value]));
  return Object.fromEntries(Object.entries(MANUAL_ACCOUNT_KEYS).map(([field,key])=>[
    field, String(values[key] || DEFAULT_MANUAL_ACCOUNT[field]),
  ]));
}

function withdrawalNetAmount(w) {
  if (w?.net_amount !== null && w?.net_amount !== undefined) {
    const net = Number(w.net_amount);
    if (Number.isFinite(net)) return net;
  }
  return Number(w?.amount) || 0;
}

async function applyMgmWithdrawalEvent(w, expectedOrderId, data) {
  if(!data || typeof data !== "object") return { ok:false, error:"Missing MGM status data" };
  const returnedOrder = data.order_id || data.orderId;
  if(!returnedOrder || returnedOrder !== expectedOrderId) return { ok:false, error:"MGM order ID missing or mismatched" };
  const code = statusCode(data);
  if(code === null) return { ok:false, error:"MGM status code missing" };
  const payoutAmount = withdrawalNetAmount(w);
  if(!amountMatches(data.amount, payoutAmount) || String(data.currency || "").toUpperCase() !== "NGN") {
    return { ok:false, error:"MGM payout result did not match order amount/currency" };
  }
  const terminal = [100,4,5].includes(code);
  const { data:result, error } = await supabase.rpc("process_mgm_withdrawal_event", {
    p_order_id:expectedOrderId,
    p_settlement_id:data.settlement_id || data.settlementId || null,
    p_amount:payoutAmount,
    p_currency:"NGN",
    p_status_code:code,
    p_payload:data,
  });
  if(error) return { ok:false, error:error.message };
  return result || { ok:false, error:"No database result" };
}

async function reconcileMgmWithdrawal(w) {
  const oid = w.provider_order_id;
  if(!oid) return { ok:false, error:"No MGM payout order ID exists" };
  const query = await callMgmRelay("query_payout", { order_id:oid });
  if(!query.ok) return { ok:false, error:query.error || "MGM status query failed", ambiguous:!!query.ambiguous };
  const data = gatewayData(query);
  if(!data || typeof data !== "object") return { ok:false, error:"MGM status response was empty" };
  return applyMgmWithdrawalEvent(w, oid, data);
}

module.exports = async function(req, res) {
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, Authorization");
  if(req.method==="OPTIONS") return res.status(200).end();

  const action = req.query.action;
  const authorization = req.headers?.authorization || req.headers?.Authorization || "";
  const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
  if(!tokenMatch) return res.status(401).json({ error:"Authentication required" });

  let user;
  try {
    const { data, error } = await supabase.auth.getUser(tokenMatch[1]);
    if(error || !data?.user) return res.status(401).json({ error:"Invalid or expired session" });
    user = data.user;
  } catch(e) {
    return res.status(401).json({ error:"Invalid or expired session" });
  }

  // Never trust an admin ID supplied by the browser; derive the actor from
  // the signed, verified Supabase access token instead.
  const admin_id = user.id;
  if(!await isAdmin(admin_id)) return res.status(403).json({ error:"Unauthorized" });

  // ── GETs ──────────────────────────────────────────────────────────────────
  if(req.method==="GET") {

    if(action==="deposits") {
      const status = req.query.status||"pending";
      // NOTE: "profiles!user_id" disambiguates the FK hint because deposits has
      // TWO foreign keys to profiles (user_id AND approved_by). Without the
      // hint, PostgREST throws an ambiguous-embed error and the row silently
      // disappears from the result (which looked like "deposit not showing").
      let q = supabase.from("deposits")
        .select("*,profiles!user_id(full_name,email,referral_code)")
        .order("created_at",{ascending:false})
        .limit(100);
      if(status!=="all") q=q.eq("status",status);
      const { data,error } = await q;
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, deposits:data||[] });
    }

    if(action==="withdrawals") {
      const status = req.query.status||"pending";
      // Same fix: withdrawals has user_id AND processed_by → both FK to profiles
      let q = supabase.from("withdrawals")
        .select("*,profiles!user_id(full_name,email)")
        .order("created_at",{ascending:false})
        .limit(100);
      if(status!=="all") q=q.eq("status",status);
      const { data,error } = await q;
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, withdrawals:data||[] });
    }

    if(action==="users") {
      const { data,error } = await supabase.from("profiles").select("*,wallets(balance)").order("created_at",{ascending:false}).limit(200);
      if(error) return res.status(500).json({ error:error.message });
      const { data:authData,error:authError } = await supabase.auth.admin.listUsers({ page:1, perPage:1000 });
      if(authError) return res.status(500).json({ error:authError.message });
      const authUsers = new Map((authData?.users||[]).map(u=>[u.id,u]));
      const users = (data||[]).map(profile=>{
        const authUser = authUsers.get(profile.id);
        const bannedUntil = authUser?.banned_until ? Date.parse(authUser.banned_until) : NaN;
        return { ...profile, is_banned:Number.isFinite(bannedUntil) && bannedUntil > Date.now() };
      });
      return res.json({ ok:true, users });
    }

    if(action==="products") {
      const { data,error } = await supabase.from("products").select("*").order("sort_order");
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, products:data||[] });
    }

    if(action==="messages") {
      // messages has user_id (recipient) AND sender_id, both FK to profiles —
      // alias + hint avoids the same ambiguous-embed problem.
      const { data,error } = await supabase
        .from("messages")
        .select("*, recipient:profiles!user_id(full_name,email)")
        .order("created_at",{ascending:false})
        .limit(100);
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, messages:data||[] });
    }

    if(action==="gift-codes") {
      const { data,error } = await supabase
        .from("gift_codes")
        .select("*")
        .order("created_at",{ascending:false})
        .limit(100);
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, codes:data||[] });
    }

    if(action==="unmatched-alerts") {
      const { data,error } = await supabase
        .from("bank_credit_alerts")
        .select("*")
        .eq("status","unmatched")
        .order("received_at",{ascending:false})
        .limit(50);
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, alerts:data||[] });
    }

    if(action==="stats") {
      const [d,w,u,p] = await Promise.all([
        supabase.from("deposits").select("id",{count:"exact",head:true}).eq("status","pending"),
        supabase.from("withdrawals").select("id",{count:"exact",head:true}).eq("status","pending"),
        supabase.from("profiles").select("id",{count:"exact",head:true}),
        supabase.from("user_products").select("id",{count:"exact",head:true}).eq("status","active"),
      ]);
      return res.json({ ok:true, pending_deposits:d.count||0, pending_withdrawals:w.count||0, total_users:u.count||0, active_products:p.count||0 });
    }

    if(action==="withdrawal-lock-status") {
      const { data } = await supabase.from("site_settings").select("value").eq("key","withdrawals_locked").single();
      return res.json({ ok:true, locked: data?.value === "true" });
    }

    if(action==="withdrawal-limits") {
      const { data } = await supabase.from("site_settings").select("key,value").in("key",["min_withdraw","max_withdraw","withdrawal_start_time","withdrawal_end_time"]);
      const min = Number(data?.find(s=>s.key==="min_withdraw")?.value || 300);
      const max = Number(data?.find(s=>s.key==="max_withdraw")?.value || 0);
      const settings = Object.fromEntries((data||[]).map(s=>[s.key,s.value]));
      const hours = normalizeHours(settings);
      return res.json({ ok:true, min, max, start_time:hours.start, end_time:hours.end, timezone:TIME_ZONE });
    }

    if(action==="manual-account") {
      try {
        return res.json({ ok:true, ...await getManualAccountSettings() });
      } catch(e) {
        return res.status(500).json({ ok:false, error:e.message || "Unable to load deposit account details" });
      }
    }

    if(action==="mgm-health") {
      const health = await callMgmRelay("health");
      return res.status(health.ok ? 200 : 503).json({ ok:health.ok, configured:!!health.configured, deposit_configured:!!health.deposit_configured, payout_configured:!!health.payout_configured, environment:health.environment || null, error:health.error || null });
    }

    return res.status(400).json({ error:"Unknown action" });
  }

  if(req.method!=="POST") return res.status(405).json({ error:"Method not allowed" });

  // ── POSTs ─────────────────────────────────────────────────────────────────
  if(action==="query-mgm-deposit") {
    const { deposit_id } = req.body || {};
    if(!deposit_id) return res.status(400).json({ ok:false, error:"deposit_id required" });
    const { data:dep, error:depError } = await supabase.from("deposits")
      .select("id,reference,amount,status,provider").eq("id",deposit_id).limit(1).maybeSingle();
    if(depError) return res.status(500).json({ ok:false, error:depError.message });
    if(!dep || dep.provider!=="mgm") return res.status(404).json({ ok:false, error:"MGM deposit not found" });
    if(dep.status!=="rejected") return res.status(409).json({ ok:false, error:"Only rejected MGM deposits can be checked here" });

    const relayHealth = await callMgmRelay("health");
    const query = await callMgmRelay("query_deposit", { order_id:dep.reference });
    if(!query?.ok) {
      const detail = query?.body?.data || query?.body || {};
      return res.status(502).json({
        ok:false,
        error:query?.error || "MGM status query failed",
        environment:relayHealth?.environment || null,
        error_code:detail.errorCode || detail.error_code || null,
        message:detail.errorMsg || detail.msg || null,
      });
    }
    const data = gatewayData(query);
    if(!data || typeof data!=="object") return res.status(502).json({ ok:false, error:"MGM returned an empty status response" });
    return res.json({ ok:true, data:{
      reference:dep.reference,
      amount:Number(dep.amount),
      environment:relayHealth?.environment || null,
      state:data.state || null,
      error_code:data.errorCode || data.error_code || null,
      message:data.errorMsg || data.msg || data.status_detail || null,
      status:data.status || null,
      status_code:statusCode(data),
      currency:data.currency || null,
      order_id:data.order_id || data.orderId || null,
      has_checkout_url:!!(data.redirect_url || data.redirectUrl || data.payment_url || data.url),
    }});
  }

  if(action==="set-method") {
    const { method } = req.body;
    if(!["manual","paystack","ipayng","mgm"].includes(method)) return res.status(400).json({ error:"Invalid method" });
    if(method==="mgm") {
      const health = await callMgmRelay("health");
      if(!health.ok || !health.deposit_configured) return res.status(503).json({ error:"Configure the HTTPS cPanel MGM relay and collection credentials before enabling MGM deposits" });
    }
    const { error } = await supabase.from("site_settings").upsert({ key:"deposit_method", value:method, updated_at:new Date().toISOString() });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true, method });
  }

  if(action==="set-withdrawal-method") {
    const { method } = req.body;
    if(!["manual","mgm"].includes(method)) return res.status(400).json({ error:"Invalid withdrawal method" });
    if(method==="mgm") {
      const health = await callMgmRelay("health");
      if(!health.ok || !health.payout_configured) return res.status(503).json({ error:"Configure the HTTPS cPanel MGM relay and payout credentials before enabling MGM withdrawals" });
    }
    const { error } = await supabase.from("site_settings").upsert({ key:"withdrawal_method", value:method, updated_at:new Date().toISOString() });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true, method });
  }

  if(action==="set-manual-account") {
    const body = req.body || {};
    const bank_name = String(body.bank_name || "").trim();
    const account_number = String(body.account_number || "").replace(/\s/g,"");
    const account_name = String(body.account_name || "").trim();
    if(!bank_name || bank_name.length > 80) return res.status(400).json({ ok:false, error:"Enter a bank name (maximum 80 characters)" });
    if(!/^\d{8,20}$/.test(account_number)) return res.status(400).json({ ok:false, error:"Account number must contain 8–20 digits" });
    if(!account_name || account_name.length > 100) return res.status(400).json({ ok:false, error:"Enter an account name (maximum 100 characters)" });

    const now = new Date().toISOString();
    const { error } = await supabase.from("site_settings").upsert([
      { key:MANUAL_ACCOUNT_KEYS.bank_name, value:bank_name, updated_at:now },
      { key:MANUAL_ACCOUNT_KEYS.account_number, value:account_number, updated_at:now },
      { key:MANUAL_ACCOUNT_KEYS.account_name, value:account_name, updated_at:now },
    ]);
    if(error) return res.status(500).json({ ok:false, error:error.message });
    console.info("[admin] manual deposit account details updated", { actor_id:admin_id });
    return res.json({ ok:true, bank_name, account_number, account_name });
  }

  if(action==="set-withdrawal-lock") {
    const { locked } = req.body;
    const { error } = await supabase.from("site_settings")
      .upsert({ key:"withdrawals_locked", value: locked ? "true" : "false", updated_at:new Date().toISOString() });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true, locked: !!locked });
  }

  if(action==="set-withdrawal-limits") {
    const { min, max } = req.body;
    const minNum = Number(min);
    const maxNum = Number(max);
    if(isNaN(minNum) || minNum < 0) return res.status(400).json({ error:"Invalid minimum amount" });
    if(isNaN(maxNum) || maxNum < 0) return res.status(400).json({ error:"Invalid maximum amount" });
    if(maxNum > 0 && maxNum < minNum) return res.status(400).json({ error:"Maximum must be greater than minimum (or 0 for no maximum)" });

    await supabase.from("site_settings").upsert([
      { key:"min_withdraw", value:String(minNum), updated_at:new Date().toISOString() },
      { key:"max_withdraw", value:String(maxNum), updated_at:new Date().toISOString() },
    ]);
    return res.json({ ok:true, min:minNum, max:maxNum });
  }

  if(action==="set-withdrawal-hours") {
    const { start_time, end_time } = req.body || {};
    const startMinutes = minutesFromTime(start_time);
    const endMinutes = minutesFromTime(end_time);
    if(startMinutes === null || endMinutes === null) {
      return res.status(400).json({ ok:false, error:"Enter valid start and end times" });
    }
    if(startMinutes >= endMinutes) {
      return res.status(400).json({ ok:false, error:"The closing time must be later than the opening time on the same day" });
    }
    const now = new Date().toISOString();
    const { error } = await supabase.from("site_settings").upsert([
      { key:"withdrawal_start_time", value:start_time, updated_at:now },
      { key:"withdrawal_end_time", value:end_time, updated_at:now },
    ]);
    if(error) return res.status(500).json({ ok:false, error:error.message });
    return res.json({ ok:true, start_time, end_time, timezone:TIME_ZONE });
  }

  if(action==="adjust-wallet") {
    const { target_user_id, amount, type, reason } = req.body;
    if(!target_user_id || !amount || !["credit","debit"].includes(type)) {
      return res.status(400).json({ error:"target_user_id, amount, and type (credit|debit) required" });
    }
    const num = Number(amount);
    if(isNaN(num) || num <= 0) return res.status(400).json({ error:"Invalid amount" });

    const { data:wallet } = await supabase.from("wallets").select("balance").eq("user_id",target_user_id).single();
    if(!wallet) return res.status(404).json({ error:"Wallet not found for this user" });

    const delta = type==="credit" ? num : -num;
    const newBalance = Number(wallet.balance) + delta;
    if(newBalance < 0) {
      return res.status(400).json({ error:"This would make the balance negative (₦"+newBalance.toLocaleString()+"). Reduce the debit amount." });
    }

    await supabase.from("wallets").update({ balance:newBalance, updated_at:new Date().toISOString() }).eq("user_id",target_user_id);

    await supabase.from("wallet_transactions").insert({
      user_id: target_user_id,
      type: type==="credit" ? "admin_credit" : "admin_debit",
      amount: type==="credit" ? num : -num,
      description: "Admin adjustment" + (reason ? ": "+reason : "") ,
    });

    // Let the user see why their balance changed
    await supabase.from("messages").insert({
      user_id: target_user_id, sender_id: null,
      title: type==="credit" ? "Wallet Credited" : "Wallet Adjusted",
      content: `Your wallet was ${type==="credit"?"credited":"debited"} ₦${num.toLocaleString()} by an admin.` + (reason ? ` Reason: ${reason}` : ""),
    });

    return res.json({ ok:true, new_balance:newBalance });
  }

  if(action==="process-deposit") {
    const { deposit_id, act } = req.body;
    if(!deposit_id||!["approve","reject"].includes(act)) return res.status(400).json({ error:"deposit_id and act required" });
    const { data:dep } = await supabase.from("deposits").select("*").eq("id",deposit_id).single();
    if(!dep) return res.status(404).json({ error:"Not found" });
    if(act==="approve" && dep.provider==="mgm") return res.status(409).json({ error:"MGM deposits are credited only after a verified successful gateway callback" });
    if(dep.status==="completed") return res.json({ ok:true, note:"already_completed" });
    if(dep.status==="rejected") return res.json({ ok:true, note:"already_rejected" });
    if(act==="reject") {
      await supabase.from("deposits").update({ status:"rejected", approved_by:admin_id, approved_at:new Date().toISOString(), updated_at:new Date().toISOString() }).eq("id",deposit_id);
      return res.json({ ok:true, action:"rejected" });
    }
    await supabase.from("deposits").update({ approved_by:admin_id, approved_at:new Date().toISOString(), updated_at:new Date().toISOString() }).eq("id",deposit_id);
    const { data,error } = await supabase.rpc("process_deposit",{ p_reference:dep.reference, p_amount:dep.amount, p_payload:{ source:"admin_approval", admin_id } });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true, action:"approved", data });
  }

  if(action==="process-withdrawal") {
    const { withdrawal_id, act, note } = req.body;
    if(!withdrawal_id||!["approve","reject"].includes(act)) return res.status(400).json({ error:"withdrawal_id and act required" });
    const { data:w } = await supabase.from("withdrawals").select("*").eq("id",withdrawal_id).maybeSingle();
    if(!w) return res.status(404).json({ error:"Not found" });
    if(w.status!=="pending") return res.json({ ok:true, note:"already_processed" });
    if(act==="reject") {
      const { data:result, error } = await supabase.rpc("process_manual_withdrawal", {
        p_withdrawal_id:withdrawal_id, p_action:"reject", p_admin_id:admin_id, p_note:note || null,
      });
      if(error) return res.status(500).json({ ok:false, error:error.message });
      if(!result?.ok) return res.status(409).json({ ok:false, error:result?.error || "Unable to reject withdrawal" });
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Rejected", content:`Your withdrawal of ₦${Number(w.amount).toLocaleString()} was rejected and the funds have been returned to your wallet.` });
      return res.json({ ok:true, action:"reject", data:result });
    }

    if(w.provider !== "mgm") {
      const { data:result, error } = await supabase.rpc("process_manual_withdrawal", {
        p_withdrawal_id:withdrawal_id, p_action:"approve", p_admin_id:admin_id, p_note:note || null,
      });
      if(error) return res.status(500).json({ ok:false, error:error.message });
      if(!result?.ok) return res.status(409).json({ ok:false, error:result?.error || "Unable to approve withdrawal" });
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Approved", content:`Your withdrawal request of ₦${Number(w.amount).toLocaleString()} was approved. Fee: ₦${Number(w.fee_amount||0).toLocaleString()}; net payout: ₦${withdrawalNetAmount(w).toLocaleString()} to ${w.bank_name} (${w.account_number}).` });
      return res.json({ ok:true, action:"approve", data:result });
    }

    const health = await callMgmRelay("health");
    if(!health.ok || !health.payout_configured) return res.status(503).json({ ok:false, error:"MGM cPanel relay or payout credentials are unavailable; payout was not submitted" });
    let oid = w.provider_order_id || orderId("VITELW", w.id);
    const now = new Date().toISOString();
    const { data:claimed, error:claimError } = await supabase.from("withdrawals").update({
      status:"processing", provider_order_id:oid, payout_submitted_at:now,
      processed_by:admin_id, note:note || "Admin-approved; submitted to MGM Pay",
    }).eq("id",withdrawal_id).eq("status","pending").eq("provider","mgm").select("id").maybeSingle();
    if(claimError) return res.status(500).json({ ok:false, error:claimError.message });
    if(!claimed) return res.status(409).json({ ok:false, error:"Withdrawal is no longer pending" });

    let relayReply;
    try {
      relayReply = await callMgmRelay("create_payout", {
        order_id:oid,
        amount:formatAmount(withdrawalNetAmount(w)),
        notification_url:callbackUrl("payout"),
        payee:{ name:w.account_name, account:w.account_number, account_type:"BANK", bank_code:w.bank_code },
      });
    } catch(e) { relayReply = { ok:false, ambiguous:true, error:e.message }; }
    const data = gatewayData(relayReply);
    if(!relayReply?.ok || !data || typeof data !== "object") {
      console.error("[mgm] payout submission needs reconciliation", relayReply?.error || "empty response");
      return res.status(202).json({ ok:true, status:"processing", ambiguous:!!relayReply?.ambiguous, message:"Payout submission is being reconciled. Do not submit it again." });
    }
    await supabase.from("withdrawals").update({
      provider_settlement_id:data.settlement_id || data.settlementId || null,
      provider_status_code:statusCode(data), provider_status:data.status || data.status_detail || null,
      provider_payload:data, updated_at:new Date().toISOString(),
    }).eq("id",withdrawal_id).eq("status","processing");
    let applied = null;
    if(statusCode(data) !== null) {
      applied = await applyMgmWithdrawalEvent(w, oid, data);
      if(!applied.ok) console.warn("[mgm] create response not applied; query/callback will reconcile:", applied.error);
    }
    if(applied?.terminal && applied.status === "approved") {
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Completed", content:`Your withdrawal request of ₦${Number(w.amount).toLocaleString()} was completed. Fee: ₦${Number(w.fee_amount||0).toLocaleString()}; payout received: ₦${withdrawalNetAmount(w).toLocaleString()}.` });
    } else if(applied?.terminal && applied.status === "rejected") {
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Returned", content:`Your withdrawal of ₦${Number(w.amount).toLocaleString()} failed or was returned. The funds have been refunded to your wallet.` });
    } else {
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Sent for Processing", content:`Your admin-approved withdrawal request of ₦${Number(w.amount).toLocaleString()} was submitted. Fee: ₦${Number(w.fee_amount||0).toLocaleString()}; net payout: ₦${withdrawalNetAmount(w).toLocaleString()}. The final status will update here.` });
    }
    return res.json({ ok:true, action:"submitted", status:"processing", order_id:oid });
  }

  if(action==="reconcile-withdrawal") {
    const { withdrawal_id } = req.body;
    if(!withdrawal_id) return res.status(400).json({ ok:false, error:"withdrawal_id required" });
    const { data:w, error } = await supabase.from("withdrawals").select("*").eq("id",withdrawal_id).maybeSingle();
    if(error) return res.status(500).json({ ok:false, error:error.message });
    if(!w || w.provider !== "mgm") return res.status(404).json({ ok:false, error:"MGM withdrawal not found" });
    if(w.status !== "processing") return res.status(409).json({ ok:false, error:`Withdrawal is ${w.status}, not processing` });
    const result = await reconcileMgmWithdrawal(w);
    if(!result.ok) return res.status(502).json({ ok:false, error:result.error || "Reconciliation failed", ambiguous:!!result.ambiguous });
    if(result.terminal && result.status === "approved") await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Completed", content:`Your withdrawal request of ₦${Number(w.amount).toLocaleString()} was completed. Fee: ₦${Number(w.fee_amount||0).toLocaleString()}; payout received: ₦${withdrawalNetAmount(w).toLocaleString()}.` });
    if(result.terminal && result.status === "rejected") await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Returned", content:`Your withdrawal of ₦${Number(w.amount).toLocaleString()} failed or was returned. The funds have been refunded to your wallet.` });
    return res.json({ ok:true, data:result });
  }

  if(action==="send-message") {
    const { user_id, title, content } = req.body;
    if(!title||!content) return res.status(400).json({ error:"title and content required" });
    const { error } = await supabase.from("messages").insert({ user_id:user_id||null, sender_id:admin_id, title, content });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="update-message") {
    const { message_id, title, content } = req.body;
    if(!message_id||!title||!content) return res.status(400).json({ error:"message_id, title and content required" });
    const { error } = await supabase.from("messages").update({ title, content }).eq("id",message_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="delete-message") {
    const { message_id } = req.body;
    if(!message_id) return res.status(400).json({ error:"message_id required" });
    const { error } = await supabase.from("messages").delete().eq("id",message_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="save-product") {
    const { id, name, description, type, vip_level, price, daily_income, duration_days, total_return, sort_order } = req.body;
    const payload = { name, description, type, vip_level:Number(vip_level||0), price:Number(price), daily_income:Number(daily_income), duration_days:Number(duration_days), total_return:Number(total_return), sort_order:Number(sort_order||0), updated_at:new Date().toISOString() };
    let error;
    if(id) { ({ error } = await supabase.from("products").update(payload).eq("id",id)); }
    else { ({ error } = await supabase.from("products").insert(payload)); }
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="delete-product") {
    const { product_id } = req.body;
    const { error } = await supabase.from("products").delete().eq("id",product_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="toggle-product") {
    const { product_id, status } = req.body;
    const { error } = await supabase.from("products").update({ status, updated_at:new Date().toISOString() }).eq("id",product_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="set-admin") {
    const { target_user_id, is_admin } = req.body;
    if(!target_user_id) return res.status(400).json({ error:"target_user_id required" });
    const lookupColumn = String(target_user_id).includes("@") ? "email" : "id";
    const { data:target, error:lookupError } = await supabase.from("profiles").select("id").eq(lookupColumn,target_user_id).single();
    if(lookupError || !target) return res.status(404).json({ error:"User not found" });
    const { error } = await supabase.from("profiles").update({ is_admin:!!is_admin }).eq("id",target.id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="ban-user") {
    const { target_user_id, banned } = req.body || {};
    if(!target_user_id || typeof banned !== "boolean") return res.status(400).json({ ok:false, error:"target_user_id and a boolean banned value are required" });
    if(target_user_id === admin_id) return res.status(403).json({ ok:false, error:"You cannot ban your own admin account" });

    const { data:target,error:lookupError } = await supabase.from("profiles").select("id,is_admin").eq("id",target_user_id).maybeSingle();
    if(lookupError) return res.status(500).json({ ok:false, error:lookupError.message });
    if(!target) return res.status(404).json({ ok:false, error:"User not found" });
    if(target.is_admin) return res.status(403).json({ ok:false, error:"Admin accounts cannot be banned here" });

    // Supabase Auth blocks future sign-ins and token refreshes for the user.
    // A very long duration acts as an indefinite ban; "none" removes it.
    const { data,error } = await supabase.auth.admin.updateUserById(target_user_id, {
      ban_duration:banned ? "876000h" : "none",
    });
    if(error) return res.status(500).json({ ok:false, error:error.message });
    console.info("[admin] user ban state changed", { actor_id:admin_id, target_user_id, banned });
    return res.json({ ok:true, banned, banned_until:data?.user?.banned_until || null });
  }

  if(action==="impersonate-user") {
    const { target_user_id } = req.body || {};
    if(!target_user_id) return res.status(400).json({ ok:false, error:"target_user_id required" });
    if(target_user_id === admin_id) return res.status(403).json({ ok:false, error:"You cannot impersonate your own admin account" });

    const { data:target,error:lookupError } = await supabase.from("profiles").select("id,is_admin").eq("id",target_user_id).maybeSingle();
    if(lookupError) return res.status(500).json({ ok:false, error:lookupError.message });
    if(!target) return res.status(404).json({ ok:false, error:"User not found" });
    if(target.is_admin) return res.status(403).json({ ok:false, error:"Admin accounts cannot be impersonated here" });

    const { data:authData,error:authError } = await supabase.auth.admin.getUserById(target_user_id);
    if(authError) return res.status(500).json({ ok:false, error:authError.message });
    const email = authData?.user?.email;
    if(!email) return res.status(400).json({ ok:false, error:"This user does not have an email address for a sign-in link" });
    const bannedUntil = authData?.user?.banned_until ? Date.parse(authData.user.banned_until) : NaN;
    if(Number.isFinite(bannedUntil) && bannedUntil > Date.now()) return res.status(409).json({ ok:false, error:"Unban this user before generating an impersonation link" });

    const { data:linkData,error:linkError } = await supabase.auth.admin.generateLink({ type:"magiclink", email });
    if(linkError) return res.status(500).json({ ok:false, error:linkError.message });
    const actionLink = linkData?.properties?.action_link;
    if(!actionLink) return res.status(500).json({ ok:false, error:"Supabase did not return a sign-in link" });

    console.info("[admin] one-time impersonation link generated", { actor_id:admin_id, target_user_id });
    return res.json({ ok:true, action_link:actionLink });
  }

  if(action==="create-gift-code") {
    const { code, amount, max_uses, expires_at } = req.body;
    if(!code || !amount) return res.status(400).json({ error:"code and amount required" });
    const cleanCode = String(code).trim().toUpperCase();
    if(!cleanCode) return res.status(400).json({ error:"Invalid code" });
    const { error } = await supabase.from("gift_codes").insert({
      code: cleanCode,
      amount: Number(amount),
      max_uses: Number(max_uses||1),
      uses: 0,
      status: "active",
      expires_at: expires_at || null,
    });
    if(error) {
      if(error.code === "23505") return res.status(400).json({ error:"This code already exists. Choose a different one." });
      return res.status(500).json({ error:error.message });
    }
    return res.json({ ok:true, code:cleanCode });
  }

  if(action==="toggle-gift-code") {
    const { code_id, status } = req.body;
    if(!code_id) return res.status(400).json({ error:"code_id required" });
    const { error } = await supabase.from("gift_codes").update({ status }).eq("id",code_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="delete-gift-code") {
    const { code_id } = req.body;
    if(!code_id) return res.status(400).json({ error:"code_id required" });
    const { error } = await supabase.from("gift_codes").delete().eq("id",code_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="manual-match-alert") {
    const { alert_id, deposit_reference } = req.body;
    if(!alert_id || !deposit_reference) return res.status(400).json({ error:"alert_id and deposit_reference required" });

    const { data:alert } = await supabase.from("bank_credit_alerts").select("*").eq("id",alert_id).single();
    if(!alert) return res.status(404).json({ error:"Alert not found" });

    const { data:dep } = await supabase.from("deposits").select("*").eq("reference",deposit_reference.trim()).single();
    if(!dep) return res.status(404).json({ error:"Deposit not found — check the reference" });
    if(dep.status==="completed") return res.json({ ok:true, note:"already_completed" });

    await supabase.from("bank_credit_alerts").update({ status:"matched", matched_deposit_id:dep.id }).eq("id",alert_id);

    const { data,error } = await supabase.rpc("process_deposit", {
      p_reference: dep.reference,
      p_amount:    alert.amount,
      p_payload:   { source:"admin_manual_alert_match", alert_id },
    });
    if(error) return res.status(500).json({ error:error.message });
    if(!data?.ok) return res.json({ ok:true, note:data?.error });
    return res.json({ ok:true, data });
  }

  return res.status(400).json({ error:"Unknown action: "+action });
};
