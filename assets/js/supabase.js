/* assets/js/supabase.js
   ⚠️  PUT YOUR REAL SUPABASE CREDENTIALS BELOW
   Supabase Dashboard → Settings → API */

(function () {

  // ── EDIT THESE TWO LINES ──────────────────────────────────────────────────
  var SUPABASE_URL  = "https://pidabyudcwwcpmfnujmd.supabase.co";     // https://xxxx.supabase.co
  var SUPABASE_ANON = "sb_publishable_0Y_hR6lou5Vi26PItFhYrQ_rtF9nGIK"; // eyJhbGci...
  // ──────────────────────────────────────────────────────────────────────────

  var url  = SUPABASE_URL;
  var anon = SUPABASE_ANON;

  if (!url || url === "YOUR_SUPABASE_URL") {
    console.error("❌ VITEL: Supabase not configured. Open assets/js/supabase.js and add your credentials.");
    return;
  }

  if (typeof window.supabase === "undefined") {
    console.error("❌ VITEL: @supabase/supabase-js not loaded yet.");
    return;
  }

  window.sb = window.supabase.createClient(url, anon, {
    auth: {
      autoRefreshToken:    true,
      persistSession:      true,
      detectSessionInUrl:  true,
    }
  });

  console.log("✅ Vitel: Supabase ready");
})();
