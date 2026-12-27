/**
 * /api/santa.js — Santa & New Year Exclusive packages
 *
 * GET  ?action=packages   → ensure + return the 2 exclusive products
 *                           (type="exclusive", daily_income=0, payout once at maturity)
 * POST ?action=claim      → claim a MATURE exclusive package:
 *                           credits total_return ONCE, marks completed.
 *                           Regular (daily) products are NOT touched here.
 */
const { createClient } = require("@supabase/supabase-js");
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const PACKAGES = [
  {
    _key: "sleigh",
    name: "Santa Sleigh Package",
    description: "🎅 Santa & New Year Exclusive — ₦10,000 package. Earn ₦8,000 once at maturity after 3 days (not daily).",
    type: "exclusive",
    vip_level: 0,
    price: 10000,
    daily_income: 0,
    duration_days: 3,
    total_return: 8000,
    sort_order: 101,
    status: "active",
  },
  {
    _key: "star",
    name: "New Year Star Package",
    description: "🎆 Santa & New Year Exclusive — ₦25,000 package. Earn ₦10,000 once at maturity after 4 days (not daily).",
    type: "exclusive",
    vip_level: 0,
    price: 25000,
    daily_income: 0,
    duration_days: 4,
    total_return: 10000,
    sort_order: 102,
    status: "active",
  },
];

function withKey(row) {
  if (!row) return row;
  const byName = PACKAGES.find((p) => p.name === row.name);
  const byPrice = PACKAGES.find((p) => Number(p.price) === Number(row.price));
  const match = byName || byPrice;
  return { ...row, _key: match ? match._key : null };
}

async function ensurePackages() {
  const { data: existing } = await supabase
    .from("products")
    .select("*")
    .eq("type", "exclusive")
    .order("sort_order");

  const rows = existing || [];
  const result = [];

  for (const pkg of PACKAGES) {
    const found = rows.find((r) => r.name === pkg.name) || rows.find((r) => Number(r.price) === pkg.price);
    if (found) {
      // Keep terms in sync with the festive offer if they ever drift.
      const needsFix =
        Number(found.total_return) !== pkg.total_return ||
        Number(found.duration_days) !== pkg.duration_days ||
        Number(found.daily_income) !== 0;
      if (needsFix) {
        const { data: updated, error } = await supabase
          .from("products")
          .update({
            total_return: pkg.total_return,
            duration_days: pkg.duration_days,
            daily_income: 0,
            description: pkg.description,
            updated_at: new Date().toISOString(),
          })
          .eq("id", found.id)
          .select("*")
          .single();
        if (!error && updated) {
          result.push(withKey(updated));
          continue;
        }
      }
      result.push(withKey(found));
    } else {
      const { data: inserted, error } = await supabase
        .from("products")
        .insert({
          name: pkg.name,
          description: pkg.description,
          type: pkg.type,
          vip_level: pkg.vip_level,
          price: pkg.price,
          daily_income: pkg.daily_income,
          duration_days: pkg.duration_days,
          total_return: pkg.total_return,
          sort_order: pkg.sort_order,
          status: pkg.status,
        })
        .select("*")
        .single();
      if (error) throw error;
      result.push(withKey(inserted));
    }
  }
  return result.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
}

function daysSince(iso) {
  const start = new Date(String(iso).slice(0, 10) + "T00:00:00Z").getTime();
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.max(0, Math.floor((today - start) / 86400000));
}

module.exports = async function (req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  const action = req.query.action;

  try {
    if (req.method === "GET" && action === "packages") {
      const packages = await ensurePackages();
      return res.json({ ok: true, packages });
    }

    if (req.method === "POST" && action === "claim") {
      const user_id = req.body?.user_id;
      if (!user_id) return res.status(400).json({ ok: false, error: "user_id required" });

      await ensurePackages();

      // Mature, still-active exclusive holdings only.
      const { data: rows } = await supabase
        .from("user_products")
        .select("*,products!inner(name,type)")
        .eq("user_id", user_id)
        .eq("status", "active")
        .eq("products.type", "exclusive");

      const mature = (rows || []).filter((r) => daysSince(r.created_at) >= Number(r.duration_days));
      if (!mature.length) return res.json({ ok: false, error: "No matured Santa package to claim yet" });

      let total = 0;
      const claimed = [];
      for (const r of mature) {
        const payout = Number(r.total_return || 0);
        if (!(payout > 0)) continue;
        // Atomic guard: only the row still 'active' flips to completed.
        const { data: updated, error } = await supabase
          .from("user_products")
          .update({
            status: "completed",
            days_collected: r.duration_days,
            total_earned: payout,
            last_claim_date: new Date().toISOString().slice(0, 10),
          })
          .eq("id", r.id)
          .eq("status", "active")
          .select("id");
        if (error || !updated || !updated.length) continue; // already claimed elsewhere
        total += payout;
        claimed.push(r.id);
      }

      if (!claimed.length) return res.json({ ok: false, error: "Nothing to claim" });

      const { data: w } = await supabase.from("wallets").select("balance,total_profit").eq("user_id", user_id).single();
      await supabase.from("wallets").update({
        balance: Number(w?.balance || 0) + total,
        total_profit: Number(w?.total_profit || 0) + total,
        updated_at: new Date().toISOString(),
      }).eq("user_id", user_id);

      await supabase.from("wallet_transactions").insert({
        user_id,
        type: "daily_income",
        amount: total,
        description: "Santa & New Year exclusive maturity payout (" + claimed.length + " package" + (claimed.length !== 1 ? "s" : "") + ")",
      });

      return res.json({ ok: true, amount: total, packages: claimed.length });
    }
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || "Server error" });
  }

  return res.status(400).json({ ok: false, error: "Unknown action" });
};
