/**
 * /api/webhooks/index.js
 * Handles Paystack, iPayNG, and MGM Pay callbacks.
 */
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { callMgmRelay, amountMatches, statusCode } = require("../mgm");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

function rawBody(req) {
  return new Promise((resolve, reject) => {
    if(Buffer.isBuffer(req.body)) return resolve(req.body);
    if(typeof req.body==="string") return resolve(Buffer.from(req.body));
    const c=[]; req.on("data",d=>c.push(d)); req.on("end",()=>resolve(Buffer.concat(c))); req.on("error",reject);
  });
}
function parseBody(body) { try { return JSON.parse(body.toString("utf8")); } catch { return null; } }
function setPlain(res, status, text) { res.statusCode=status; res.setHeader("Content-Type","text/plain; charset=utf-8"); return res.end(text); }

module.exports = async function(req, res) {
  if(req.method==="GET") return res.json({ ok:true, service:"Vitel Webhook" });
  if(req.method!=="POST") return res.status(405).end();
  const body = await rawBody(req);
  if(!body || !body.length) return res.json({ ok:true });
  const p = parseBody(body);

  if(String(req.query.provider || "").toLowerCase() === "mgm") {
    if(!p) return setPlain(res,400,"INVALID");
    const flow = String(req.query.flow || "");
    if(!["deposit","payout"].includes(flow)) return setPlain(res,400,"INVALID");
    const verified = await callMgmRelay("verify_callback", { flow, payload:p });
    if(!verified.ok || verified.verified !== true) {
      console.warn("[mgm] invalid callback signature", verified.error || "not verified");
      return setPlain(res,401,"INVALID");
    }
    const data = p.data && typeof p.data === "object" ? p.data : p;
    const code = statusCode(data);
    const order = String(data.order_id || data.orderId || "");
    const amount = Number(data.amount);
    const currency = String(data.currency || "").toUpperCase();
    if(!order || !Number.isFinite(amount) || currency !== "NGN" || code === null) return setPlain(res,400,"INVALID");

    if(flow === "deposit") {
      const { data:dep, error } = await supabase.from("deposits").select("id,reference,amount,status,provider")
        .eq("reference",order).eq("provider","mgm").maybeSingle();
      if(error) return setPlain(res,500,"RETRY");
      if(!dep || !amountMatches(amount,dep.amount)) return setPlain(res,404,"NOT_FOUND");
      const { data:eventResult, error:rpcError } = await supabase.rpc("process_mgm_deposit_event", {
        p_reference:dep.reference,
        p_payment_id:data.payment_id || data.paymentId || null,
        p_amount:amount,
        p_currency:currency,
        p_status_code:code,
        p_payload:{ ...data, source:"mgm_callback" },
      });
      if(rpcError || !eventResult?.ok) return setPlain(res,500,"RETRY");
      return setPlain(res,200,"SUCCESS");
    }

    const { data:w, error } = await supabase.from("withdrawals").select("*")
      .eq("provider_order_id",order).eq("provider","mgm").maybeSingle();
    if(error) return setPlain(res,500,"RETRY");
    const payoutAmount = Number(w?.net_amount ?? w?.amount);
    if(!w || !amountMatches(amount,payoutAmount)) return setPlain(res,404,"NOT_FOUND");
    const { data:result, error:rpcError } = await supabase.rpc("process_mgm_withdrawal_event", {
      p_order_id:order,
      p_settlement_id:data.settlement_id || data.settlementId || null,
      p_amount:amount,
      p_currency:currency,
      p_status_code:code,
      p_payload:data,
    });
    if(rpcError || !result?.ok) return setPlain(res,500,"RETRY");
    if(result.terminal && result.status === "approved") {
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Completed", content:`Your withdrawal request of ₦${Number(w.amount).toLocaleString()} was completed. Fee: ₦${Number(w.fee_amount||0).toLocaleString()}; payout received: ₦${payoutAmount.toLocaleString()}.` });
    } else if(result.terminal && result.status === "rejected") {
      await supabase.from("messages").insert({ user_id:w.user_id, sender_id:null, title:"Withdrawal Returned", content:`Your withdrawal request of ₦${Number(w.amount).toLocaleString()} failed or was returned. The full amount was refunded to your wallet.` });
    }
    return setPlain(res,200,"SUCCESS");
  }

  const psSig = req.headers["x-paystack-signature"]||"";
  const ipSig = req.headers["signed-data"]||req.headers["signeddata"]||"";

  async function process(reference, amount, payload) {
    const { data,error } = await supabase.rpc("process_deposit",{ p_reference:reference, p_amount:amount, p_payload:payload });
    return { data, error };
  }

  // Paystack
  if(psSig) {
    const hash = crypto.createHmac("sha512", process.env.PAYSTACK_SECRET_KEY||"").update(body).digest("hex");
    if(hash!==psSig) return res.status(401).json({ error:"Invalid signature" });
    if(p?.event!=="charge.success") return res.json({ ok:true, skipped:true });
    const { data,error } = await process(p.data.reference, p.data.amount/100, p);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true, data });
  }

  // iPayNG
  const secret = process.env.IPAYNG_SECRET;
  if(secret && ipSig) {
    const exp = crypto.createHmac("sha512",secret).update(body).digest("hex");
    try { if(!crypto.timingSafeEqual(Buffer.from(exp,"hex"),Buffer.from(ipSig,"hex"))) return res.status(401).json({error:"Invalid signature"}); }
    catch { return res.status(401).json({error:"Invalid signature"}); }
  }
  const ev=p?.event||p?.status;
  if(ev!=="payment.success"&&ev!=="successful") return res.json({ok:true,skipped:true});
  const ref=p?.data?.reference||p?.reference;
  const raw=p?.data?.amount||p?.amount||0;
  const amt=raw>100000?raw/100:raw;
  if(!ref) return res.status(400).json({error:"Missing reference"});
  const { data,error } = await process(ref, amt, p);
  if(error) return res.status(500).json({error:error.message});
  return res.json({ok:true,data});
};
module.exports.config = { api:{ bodyParser:false } };
