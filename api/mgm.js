const BANKS = Object.freeze({
  "20009":"Opay",
  "20012":"ASO Savings and Loans",
  "20013":"Access Bank",
  "20026":"Ecobank Nigeria",
  "20036":"Fidelity Bank",
  "20039":"First Bank of Nigeria",
  "20040":"First City Monument Bank",
  "20043":"Globus Bank",
  "20045":"Guaranty Trust Bank",
  "20047":"Heritage Bank",
  "20051":"Jaiz Bank",
  "20053":"Keystone Bank",
  "20055":"Kuda Bank",
  "20063":"One Finance",
  "20065":"PalmPay",
  "20066":"Parkway - ReadyCash",
  "20068":"Polaris Bank",
  "20069":"Providus Bank",
  "20073":"Stanbic IBTC Bank",
  "20074":"Standard Chartered Bank",
  "20075":"Sterling Bank",
  "20076":"TAJ Bank",
  "20079":"Titan Bank",
  "20080":"Union Bank of Nigeria",
  "20081":"United Bank For Africa",
  "20082":"Unity Bank",
  "20083":"VFD Microfinance Bank",
  "20086":"Zenith Bank",
  "20087":"Moniepoint Microfinance Bank",
});

function appBaseUrl() {
  const raw = process.env.PUBLIC_APP_URL || process.env.APP_BASE_URL || "";
  return raw.replace(/\/+$/, "");
}
function callbackUrl(flow) {
  const base = appBaseUrl();
  if (!/^https:\/\//i.test(base)) throw new Error("PUBLIC_APP_URL must be a public HTTPS URL");
  if (!['deposit','payout'].includes(flow)) throw new Error("Invalid MGM callback flow");
  return `${base}/api/webhooks?provider=mgm&flow=${flow}`;
}
async function callMgmRelay(op, params = {}) {
  const url = process.env.MGM_RELAY_URL;
  const token = process.env.MGM_RELAY_TOKEN;
  if (!url || !token) return { ok:false, error:"MGM cPanel relay is not configured" };
  if (op === "health") {
    const base = appBaseUrl();
    if (!/^https:\/\//i.test(base)) return { ok:false, error:"PUBLIC_APP_URL must be set to your public HTTPS Vitel URL" };
    params = { app_base_url:base, ...params };
  }
  let parsed;
  try { parsed = new URL(url); } catch { return { ok:false, error:"MGM_RELAY_URL is invalid" }; }
  if (parsed.protocol !== "https:") return { ok:false, error:"MGM_RELAY_URL must use HTTPS" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, {
      method:"POST",
      headers:{ "Content-Type":"application/json", "Authorization":`Bearer ${token}` },
      body:JSON.stringify({ op, ...params }),
      signal:controller.signal,
    });
    let body;
    try { body = await response.json(); } catch { body = null; }
    if (!response.ok || !body?.ok) {
      return { ok:false, http_status:response.status, error:body?.error || `Relay returned HTTP ${response.status}`, ambiguous:!!body?.ambiguous, body };
    }
    return body;
  } catch (error) {
    return { ok:false, ambiguous:true, error:error.name === "AbortError" ? "Relay request timed out" : "Relay is unreachable" };
  } finally {
    clearTimeout(timer);
  }
}
function gatewayData(reply) {
  const data = reply?.data;
  return data?.data && typeof data.data === "object" ? data.data : data;
}
function statusCode(data) {
  const value = data?.status_code ?? data?.statusCode ?? data?.code;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function amountMatches(a, b) {
  const x = Number(a), y = Number(b);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) < 0.005;
}
function formatAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid amount");
  return n.toFixed(2);
}
function orderId(prefix, id) {
  return `${prefix}${String(id).replace(/-/g, "").toUpperCase()}`.slice(0, 64);
}

module.exports = { BANKS, appBaseUrl, callbackUrl, callMgmRelay, gatewayData, statusCode, amountMatches, formatAmount, orderId };
