/* assets/js/auth.js — shared helpers, exposes window.VitelAuth */
(function () {
  var IMPERSONATION_KEY = "vitel_impersonation_v1";
  var bannerEl = null;

  function readImpersonation() {
    try {
      var raw = window.sessionStorage.getItem(IMPERSONATION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function clearImpersonation() {
    try { window.sessionStorage.removeItem(IMPERSONATION_KEY); } catch (e) {}
  }

  function setBannerMessage(message) {
    if (!bannerEl) return;
    var label = bannerEl.querySelector("[data-impersonation-label]");
    if (label) label.textContent = message;
    window.requestAnimationFrame(updateBannerOffset);
  }

  function updateBannerOffset() {
    if (!bannerEl) return;
    var height = Math.max(48, Math.ceil(bannerEl.getBoundingClientRect().height));
    document.documentElement.style.setProperty("--vitel-impersonation-banner-height", height + "px");
  }

  function installImpersonationBanner() {
    var state = readImpersonation();
    if (!state || !document.body || document.getElementById("vitelImpersonationBanner")) return;

    document.body.classList.add("vitel-impersonating");
    var style = document.createElement("style");
    style.textContent = "body.vitel-impersonating .topbar,body.vitel-impersonating .admin-top,body.vitel-impersonating [style*='position:sticky']:not(#vitelImpersonationBanner){top:var(--vitel-impersonation-banner-height,48px)!important}";
    document.head.appendChild(style);

    bannerEl = document.createElement("div");
    bannerEl.id = "vitelImpersonationBanner";
    bannerEl.setAttribute("role", "region");
    bannerEl.setAttribute("aria-label", "Impersonation controls");
    bannerEl.style.cssText = "position:sticky;top:0;z-index:10000;box-sizing:border-box;min-height:48px;padding:7px 12px;background:#7f1d1d;color:#fff;border-bottom:1px solid rgba(255,255,255,.2);display:flex;align-items:center;justify-content:space-between;gap:10px;font:600 12px 'DM Sans',sans-serif";

    var label = document.createElement("div");
    label.dataset.impersonationLabel = "true";
    label.textContent = "IMPERSONATING · " + (state.targetLabel || "User account");
    label.style.cssText = "min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";

    var controls = document.createElement("div");
    controls.style.cssText = "display:flex;align-items:center;gap:7px;flex-shrink:0";

    var exitButton = document.createElement("button");
    exitButton.type = "button";
    exitButton.textContent = "Exit impersonation";
    exitButton.style.cssText = "border:0;border-radius:7px;padding:8px 10px;background:#fff;color:#7f1d1d;font:700 12px 'DM Sans',sans-serif;cursor:pointer;white-space:nowrap";
    exitButton.addEventListener("click", function () { window.VitelAuth.stopImpersonation(); });

    var signOutButton = document.createElement("button");
    signOutButton.type = "button";
    signOutButton.textContent = "Sign out";
    signOutButton.hidden = true;
    signOutButton.style.cssText = "border:1px solid rgba(255,255,255,.65);border-radius:7px;padding:8px 10px;background:transparent;color:#fff;font:600 12px 'DM Sans',sans-serif;cursor:pointer;white-space:nowrap";
    signOutButton.addEventListener("click", function () { window.VitelAuth.stopImpersonation({ signOut: true }); });

    controls.appendChild(exitButton);
    controls.appendChild(signOutButton);
    bannerEl.appendChild(label);
    bannerEl.appendChild(controls);
    document.body.insertBefore(bannerEl, document.body.firstChild);
    window.addEventListener("resize", updateBannerOffset);
    window.requestAnimationFrame(updateBannerOffset);
  }

  window.VitelAuth = {
    requireAuth: async function () {
      if (!window.sb) { location.href = "/index.html"; return null; }
      try {
        var { data: { session } } = await window.sb.auth.getSession();
        if (!session) { location.href = "/index.html"; return null; }
        return session;
      } catch(e) { location.href = "/index.html"; return null; }
    },

    requireAdmin: async function () {
      var session = await this.requireAuth();
      if (!session) return null;
      try {
        var { data } = await window.sb.from("profiles")
          .select("is_admin").eq("id", session.user.id).single();
        if (!data?.is_admin) { location.href = "/dashboard.html"; return null; }
        return session;
      } catch(e) { location.href = "/dashboard.html"; return null; }
    },

    startImpersonation: async function (tokenHash, targetLabel, targetUserId) {
      if (!window.sb || !tokenHash) throw new Error("Could not start the user session");
      if (readImpersonation()) throw new Error("An impersonation session is already active. Exit it first.");

      var sessionResult = await window.sb.auth.getSession();
      var adminSession = sessionResult.data?.session;
      if (sessionResult.error || !adminSession?.access_token || !adminSession?.refresh_token) {
        throw new Error("Your admin session expired. Sign in again and retry.");
      }

      var state = {
        targetLabel: String(targetLabel || "User account").slice(0, 120),
        adminUserId: adminSession.user?.id || null,
        adminAccessToken: adminSession.access_token,
        adminRefreshToken: adminSession.refresh_token,
      };
      try {
        window.sessionStorage.setItem(IMPERSONATION_KEY, JSON.stringify(state));
      } catch (e) {
        throw new Error("This browser cannot save the admin session for return. Allow session storage and retry.");
      }

      try {
        var verified = await window.sb.auth.verifyOtp({ type: "magiclink", token_hash: tokenHash });
        if (verified.error) throw verified.error;
        var targetSession = verified.data?.session;
        if (!targetSession?.user || (targetUserId && targetSession.user.id !== targetUserId)) {
          throw new Error("Supabase signed in a different account than the selected user");
        }
        return targetSession;
      } catch (e) {
        var restoredAdmin = false;
        try {
          var restoreResult = await window.sb.auth.setSession({
            access_token: state.adminAccessToken,
            refresh_token: state.adminRefreshToken,
          });
          restoredAdmin = !restoreResult.error && restoreResult.data?.session?.user?.id === state.adminUserId;
        } catch (_) {}
        if (restoredAdmin) clearImpersonation();
        else installImpersonationBanner();
        throw new Error(e.message || "Could not switch to the selected account");
      }
    },

    stopImpersonation: async function (options) {
      var state = readImpersonation();
      if (!state) return;
      options = options || {};

      var exitButton = bannerEl?.querySelector("button");
      var signOutButton = bannerEl?.querySelectorAll("button")[1];
      if (options.signOut) {
        try { await window.sb?.auth.signOut(); } catch (e) {}
        clearImpersonation();
        location.replace("/index.html");
        return;
      }

      if (exitButton) { exitButton.disabled = true; exitButton.textContent = "Restoring…"; }
      try {
        if (!window.sb || !state.adminAccessToken || !state.adminRefreshToken) {
          throw new Error("Saved admin session is unavailable");
        }
        var restored = await window.sb.auth.setSession({
          access_token: state.adminAccessToken,
          refresh_token: state.adminRefreshToken,
        });
        if (restored.error || !restored.data?.session) {
          throw restored.error || new Error("Saved admin session could not be restored");
        }
        if (state.adminUserId && restored.data.session.user.id !== state.adminUserId) {
          throw new Error("The restored account does not match the original admin");
        }

        var profile = await window.sb.from("profiles")
          .select("is_admin").eq("id", restored.data.session.user.id).maybeSingle();
        if (profile.error) throw profile.error;
        if (!profile.data?.is_admin) {
          clearImpersonation();
          try { await window.sb.auth.signOut(); } catch (e) {}
          location.replace("/index.html");
          return;
        }

        clearImpersonation();
        location.replace("/admin/dashboard.html");
      } catch (e) {
        setBannerMessage("Could not restore the admin session. Retry or sign out.");
        if (exitButton) {
          exitButton.disabled = false;
          exitButton.textContent = "Retry exit";
        }
        if (signOutButton) signOutButton.hidden = false;
        console.error("Could not end impersonation:", e);
      }
    },

    loadProfile: async function (userId) {
      if (!window.sb) return null;
      try {
        var { data: p } = await window.sb.from("profiles").select("*").eq("id", userId).single();
        if (!p) return null;
        document.querySelectorAll("[data-auth]").forEach(function (el) {
          var key = el.dataset.auth;
          if (p[key] !== undefined && p[key] !== null) el.textContent = p[key];
        });
        document.querySelectorAll("[data-vip]").forEach(function (el) {
          el.className = el.className.replace(/\bvip-\d\b/g, "");
          el.classList.add("vip-" + (p.vip_level || 0));
          el.textContent = p.vip_level > 0 ? "VIP " + p.vip_level : "Member";
        });
        return p;
      } catch(e) { console.warn("loadProfile error:", e); return null; }
    },

    logout: async function () {
      clearImpersonation();
      if (window.sb) { try { await window.sb.auth.signOut(); } catch(e){} }
      location.href = "/index.html";
    },

    money: function (v) {
      return "₦" + Number(v || 0).toLocaleString("en-NG", {
        minimumFractionDigits: 2, maximumFractionDigits: 2
      });
    },

    toast: function (msg, duration) {
      var el = document.getElementById("toast");
      if (!el) {
        el = document.createElement("div");
        el.id = "toast";
        el.style.cssText = "position:fixed;bottom:90px;left:50%;transform:translateX(-50%);background:#1E293B;color:#fff;padding:11px 20px;border-radius:30px;font-size:13px;font-weight:600;z-index:9999;opacity:0;transition:opacity .25s;pointer-events:none;white-space:nowrap;font-family:DM Sans,sans-serif";
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.style.opacity = "1";
      clearTimeout(el._t);
      el._t = setTimeout(function () { el.style.opacity = "0"; }, duration || 2500);
    },

    timeAgo: function (dateStr) {
      var diff = Date.now() - new Date(dateStr).getTime();
      var m = Math.floor(diff / 60000);
      if (m < 1) return "just now";
      if (m < 60) return m + "m ago";
      var h = Math.floor(m / 60);
      if (h < 24) return h + "h ago";
      return Math.floor(h / 24) + "d ago";
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", installImpersonationBanner, { once: true });
  } else {
    installImpersonationBanner();
  }
})();
