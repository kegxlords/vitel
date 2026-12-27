/**
 * /api/user.js
 * POST ?action=update-profile   → update profile
 * POST ?action=add-bank-card    → add bank card
 * POST ?action=delete-bank-card → remove bank card
 * POST ?action=collect-income   → collect daily income from products
 * GET  ?action=bank-cards&user_id= → list bank cards
 * GET  ?action=my-products&user_id= → list user products
 * GET  ?action=santa-packages       → ensure + list Santa exclusive products
 * POST ?action=santa-claim          → claim mature Santa package (once at maturity)
 */
const { createClient } = require("@supabase/supabase-js");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);


/* ── Santa & New Year Exclusive packages (daily_income=0, [EXCLUSIVE_SANTA] marker) ──
   ₦10,000 → earn ₦24,000 after 3 days | ₦25,000 → earn ₦40,000 after 4 days.
   Income drops ONCE at maturity via action=santa-claim; daily collect excludes them. */
const SANTA_PACKAGES = [
  { _key:"sleigh", name:"Santa Sleigh Package", description:"🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦24,000 once at maturity after 3 days (not daily). [EXCLUSIVE_SANTA]", type:"newbie", vip_level:0, price:10000, daily_income:0, duration_days:3, total_return:24000, sort_order:101, status:"active" },
  { _key:"star", name:"New Year Star Package", description:"🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦40,000 once at maturity after 4 days (not daily). [EXCLUSIVE_SANTA]", type:"newbie", vip_level:0, price:25000, daily_income:0, duration_days:4, total_return:40000, sort_order:102, status:"active" },
];
function santaWithKey(row){
  if(!row) return row;
  const m = SANTA_PACKAGES.find(x=>x.name===row.name) || SANTA_PACKAGES.find(x=>Number(x.price)===Number(row.price));
  return { ...row, _key: m ? m._key : null };
}
async function ensureSantaPackages(){
  const { data: existing } = await supabase.from("products").select("*").in("name",["Santa Sleigh Package","New Year Star Package"]).order("sort_order");
  const rows = existing || [];
  const result = [];
  for(const pkg of SANTA_PACKAGES){
    const found = rows.find(r=>r.name===pkg.name) || rows.find(r=>Number(r.price)===pkg.price);
    if(found){
      const needsFix = Number(found.total_return)!==pkg.total_return || Number(found.duration_days)!==pkg.duration_days || Number(found.daily_income)!==0 || found.type!==pkg.type;
      if(needsFix){
        const { data: updated, error } = await supabase.from("products")
          .update({ type:pkg.type, total_return:pkg.total_return, duration_days:pkg.duration_days, daily_income:0, description:pkg.description, updated_at:new Date().toISOString() })
          .eq("id",found.id).select("*").single();
        if(!error && updated){ result.push(santaWithKey(updated)); continue; }
      }
      result.push(santaWithKey(found));
    } else {
      const { data: inserted, error } = await supabase.from("products")
        .insert({ name:pkg.name, description:pkg.description, type:pkg.type, vip_level:pkg.vip_level, price:pkg.price, daily_income:pkg.daily_income, duration_days:pkg.duration_days, total_return:pkg.total_return, sort_order:pkg.sort_order, status:pkg.status })
        .select("*").single();
      if(error) throw error;
      result.push(santaWithKey(inserted));
    }
  }
  return result.sort((a,b)=>(a.sort_order||0)-(b.sort_order||0));
}
function santaDaysSince(iso){
  const start = new Date(String(iso).slice(0,10)+"T00:00:00Z").getTime();
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.floor((today-start)/86400000));
}

module.exports = async function(req, res) {
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type");
  if(req.method==="OPTIONS") return res.status(200).end();

  const action   = req.query.action;
  if(req.method==="GET" && action==="santa-packages") {
    try { const packages = await ensureSantaPackages(); return res.json({ ok:true, packages }); }
    catch(e) { return res.status(500).json({ ok:false, error:e.message || "Server error" }); }
  }
  const user_id  = req.method==="GET" ? req.query.user_id : req.body?.user_id;
  if(!user_id) return res.status(400).json({ error:"user_id required" });

  if(req.method==="GET") {
    if(action==="bank-cards") {
      const { data,error } = await supabase.from("bank_cards").select("*").eq("user_id",user_id).order("is_default",{ascending:false});
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, cards:data||[] });
    }
    if(action==="my-products") {
      const { data,error } = await supabase.from("user_products").select("*,products(name,description)").eq("user_id",user_id).order("created_at",{ascending:false});
      if(error) return res.status(500).json({ error:error.message });
      return res.json({ ok:true, products:data||[] });
    }
    return res.status(400).json({ error:"Unknown action" });
  }

  if(req.method!=="POST") return res.status(405).json({ error:"Method not allowed" });

  if(action==="update-profile") {
    const { full_name, phone } = req.body;
    const { error } = await supabase.from("profiles").update({ full_name, phone, updated_at:new Date().toISOString() }).eq("id",user_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="add-bank-card") {
    const { bank_name, account_number, account_name, is_default } = req.body;
    if(!bank_name||!account_number||!account_name) return res.status(400).json({ error:"All fields required" });
    if(is_default) {
      await supabase.from("bank_cards").update({ is_default:false }).eq("user_id",user_id);
    }
    const { error } = await supabase.from("bank_cards").insert({ user_id, bank_name, account_number, account_name, is_default:!!is_default });
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="delete-bank-card") {
    const { card_id } = req.body;
    const { error } = await supabase.from("bank_cards").delete().eq("id",card_id).eq("user_id",user_id);
    if(error) return res.status(500).json({ error:error.message });
    return res.json({ ok:true });
  }

  if(action==="collect-income") {
    const today = new Date().toISOString().slice(0,10);
    // Get active products not yet claimed today
    // Exclusive (Santa) packages pay once at maturity via action=santa-claim — never daily here.
    const { data:allProds } = await supabase.from("user_products")
      .select("*,products(name,description)").eq("user_id",user_id).eq("status","active")
    const prods = (allProds||[]).filter(p=>{
      if(p.last_claim_date && p.last_claim_date>=today) return false;
      const nm = (p.products&&p.products.name)||""; const ds = (p.products&&p.products.description)||"";
      return nm!=="Santa Sleigh Package" && nm!=="New Year Star Package" && !ds.includes("[EXCLUSIVE_SANTA]");
    });


    if(!prods||!prods.length) return res.json({ ok:false, error:"Nothing to collect today" });

    let total = 0;
    for(const p of prods) {
      const newDays = (p.days_collected||0) + 1;
      const earned  = (p.total_earned||0) + p.daily_income;
      const done    = newDays >= p.duration_days;
      await supabase.from("user_products").update({
        days_collected: newDays,
        total_earned:   earned,
        last_claim_date: today,
        status: done ? "completed" : "active",
      }).eq("id",p.id);
      total += p.daily_income;
    }

    // Credit wallet
    const { data:w } = await supabase.from("wallets").select("balance,total_profit").eq("user_id",user_id).single();
    await supabase.from("wallets").update({
      balance:       (w?.balance||0) + total,
      total_profit:  (w?.total_profit||0) + total,
      updated_at:    new Date().toISOString(),
    }).eq("user_id",user_id);
    await supabase.from("wallet_transactions").insert({ user_id, type:"daily_income", amount:total, description:"Daily income from "+prods.length+" product(s)" });

    return res.json({ ok:true, amount:total, products:prods.length });
  }

  if(action==="santa-claim") {
    try {
      await ensureSantaPackages();
      const { data: rows } = await supabase.from("user_products")
        .select("*,products!inner(name,description)")
        .eq("user_id",user_id).eq("status","active")
        .in("products.name",["Santa Sleigh Package","New Year Star Package"]);
      const mature = (rows||[]).filter(r=>santaDaysSince(r.created_at) >= Number(r.duration_days));
      if(!mature.length) return res.json({ ok:false, error:"No matured Santa package to claim yet" });
      let total = 0; const claimed = [];
      for(const r of mature){
        const payout = Number(r.total_return||0);
        if(!(payout>0)) continue;
        const { data: updated, error } = await supabase.from("user_products")
          .update({ status:"completed", days_collected:r.duration_days, total_earned:payout, last_claim_date:new Date().toISOString().slice(0,10) })
          .eq("id",r.id).eq("status","active").select("id");
        if(error || !updated || !updated.length) continue;
        total += payout; claimed.push(r.id);
      }
      if(!claimed.length) return res.json({ ok:false, error:"Nothing to claim" });
      const { data:w } = await supabase.from("wallets").select("balance,total_profit").eq("user_id",user_id).single();
      await supabase.from("wallets").update({
        balance: Number(w?.balance||0)+total,
        total_profit: Number(w?.total_profit||0)+total,
        updated_at: new Date().toISOString(),
      }).eq("user_id",user_id);
      await supabase.from("wallet_transactions").insert({
        user_id, type:"daily_income", amount:total,
        description:"Santa & New Year exclusive maturity payout ("+claimed.length+" package"+(claimed.length!==1?"s":"")+")",
      });
      return res.json({ ok:true, amount:total, packages:claimed.length });
    } catch(e) { return res.status(500).json({ ok:false, error:e.message || "Server error" }); }
  }

  return res.status(400).json({ error:"Unknown action" });
};
    
