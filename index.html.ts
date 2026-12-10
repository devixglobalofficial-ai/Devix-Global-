// Supabase Edge Function: mt5
// Routes (POST): /connect-mt5  /execute-trade  /account-info  /close-position  /modify-position  /modify-order  /cancel-order  /disconnect-mt5
// Secrets needed (Supabase > Edge Functions > Secrets):  METAAPI_TOKEN
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
// In the function settings turn "Verify JWT" OFF. This code verifies the user token itself.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const PROV = "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";
const TOKEN = Deno.env.get("METAAPI_TOKEN") ?? "";
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const BASE = ["XAUUSD", "BTCUSD", "EURUSD"];
const MIN_LOT = 0.01, MAX_LOT = 10;

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "content-type": "application/json" } });
const fail = (error: string, s = 400) => json({ error }, s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ma(url: string, init: RequestInit = {}) {
  const r = await fetch(url, {
    ...init,
    headers: { "auth-token": TOKEN, "content-type": "application/json", accept: "application/json", ...(init.headers || {}) },
  });
  let j: any = null;
  try { j = await r.json(); } catch (_) { /* empty body */ }
  return { r, j };
}
const clientBase = (region?: string | null) => `https://mt-client-api-v1.${region || "new-york"}.agiliumtrade.ai`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Method not allowed", 405);
  if (!TOKEN) return fail("Server is not configured (METAAPI_TOKEN missing).", 500);

  // 1. verify the Supabase session of the caller
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return fail("Please log in again.", 401);
  const { data: ud, error: ue } = await admin.auth.getUser(jwt);
  const user = ud?.user;
  if (ue || !user) return fail("Session expired. Please log in again.", 401);

  const route = new URL(req.url).pathname.split("/").filter(Boolean).pop() || "";
  let b: any = {};
  try { b = await req.json(); } catch (_) { b = {}; }

  const { data: row } = await admin.from("user_accounts").select("*").eq("uid", user.id).maybeSingle();

  /* ---------------- connect ---------------- */
  if (route === "connect-mt5") {
    if (row) return fail("An MT5 account is already connected. Disconnect it first.", 409);
    const type = b.type === "real" ? "real" : "demo";
    const login = String(b.login ?? "").trim();
    const password = String(b.password ?? "");
    const server = String(b.server ?? "").trim();
    const suffix = String(b.suffix ?? "").trim();
    if (!/^\d{4,12}$/.test(login)) return fail("MT5 login must be 4 to 12 digits.");
    if (password.length < 1 || password.length > 100) return fail("Enter your MT5 password.");
    if (!/^[\w .\-\[\]()]{2,80}$/.test(server)) return fail("Enter the broker server exactly as shown in MT5.");
    if (!/^[A-Za-z0-9._#-]{0,8}$/.test(suffix)) return fail("Symbol suffix can be up to 8 letters, digits or . _ # -");

    const tid = crypto.randomUUID().replaceAll("-", "");
    let created: any = null;
    for (let i = 0; i < 6; i++) {
      const { r, j } = await ma(`${PROV}/users/current/accounts`, {
        method: "POST",
        headers: { "transaction-id": tid },
        body: JSON.stringify({
          name: `devix-${user.id.slice(0, 8)}-${type}`,
          login, password, server, platform: "mt5", magic: 0, type: "cloud-g2",
        }),
      });
      if (r.status === 202) {
        await wait(Math.min(8, Math.max(1, Number(r.headers.get("retry-after")) || 3)) * 1000);
        continue;
      }
      if (r.status === 200 || r.status === 201) { created = j; break; }
      if (r.status === 401 || r.status === 403) return fail("MetaApi rejected the server token. Contact support.", 500);
      let msg = String(j?.message || "These MT5 details were not accepted. Check login, password and server.");
      if (password) msg = msg.split(password).join("***");
      return fail(msg, 400);
    }
    if (!created?.id) return fail("Broker detection is taking too long. Try again in a minute.", 504);
    const id: string = created.id;

    if (created.state !== "DEPLOYED") await ma(`${PROV}/users/current/accounts/${id}/deploy`, { method: "POST" });
    const { j: acc } = await ma(`${PROV}/users/current/accounts/${id}`);
    const region = acc?.region || null;

    const { error: ie } = await admin.from("user_accounts").insert({
      uid: user.id, metaapi_account_id: id, region, account_type: type, server,
      login_mask: "***" + login.slice(-3), symbol_suffix: suffix, status: "connecting",
    });
    if (ie) {
      await ma(`${PROV}/users/current/accounts/${id}`, { method: "DELETE" }); // do not leave a paid orphan account
      return fail("Could not save the connection. Try again.", 500);
    }
    return json({ ok: true, status: "connecting" });
  }

  if (!row) return json(route === "account-info" ? { linked: false } : { error: "Connect an MT5 account first." }, route === "account-info" ? 200 : 400);
  const id: string = row.metaapi_account_id;
  const C = `${clientBase(row.region)}/users/current/accounts/${id}`;

  /* ---------------- account info ---------------- */
  if (route === "account-info") {
    let status: string = row.status;
    let region: string | null = row.region;
    if (status !== "connected") {
      const { r, j } = await ma(`${PROV}/users/current/accounts/${id}`);
      if (r.ok && j) {
        region = j.region || region;
        status = j.state === "DEPLOYED" ? (j.connectionStatus === "CONNECTED" ? "connected" : "connecting") : "undeployed";
        if (status !== row.status || region !== row.region)
          await admin.from("user_accounts").update({ status, region, updated_at: new Date().toISOString() }).eq("uid", user.id);
      }
    }
    const out: any = { linked: true, status, type: row.account_type, server: row.server, mask: row.login_mask, suffix: row.symbol_suffix };
    if (status === "connected") {
      const base = `${clientBase(region)}/users/current/accounts/${id}`;
      try {
        const [a, p, o] = await Promise.all([ma(`${base}/account-information`), ma(`${base}/positions`), ma(`${base}/orders`)]);
        if (a.r.ok && a.j) {
          const { balance, equity, margin, freeMargin, marginLevel, currency, leverage, broker, name } = a.j;
          out.info = { balance, equity, margin, freeMargin, marginLevel, currency, leverage, broker, name };
        }
        if (p.r.ok && Array.isArray(p.j)) {
          out.positions = p.j.map((x: any) => ({
            id: x.id, type: x.type, symbol: x.symbol, volume: x.volume, openPrice: x.openPrice,
            currentPrice: x.currentPrice, profit: x.profit, stopLoss: x.stopLoss, takeProfit: x.takeProfit, time: x.time,
          }));
        }
        if (o.r.ok && Array.isArray(o.j)) {
          out.orders = o.j.map((x: any) => ({
            id: x.id, type: x.type, symbol: x.symbol, volume: x.currentVolume ?? x.volume, openPrice: x.openPrice,
            stopLoss: x.stopLoss, takeProfit: x.takeProfit, time: x.time,
          }));
        }
        if (!a.r.ok && !p.r.ok) {
          out.status = "connecting";
          await admin.from("user_accounts").update({ status: "connecting" }).eq("uid", user.id);
        }
      } catch (_) { out.status = "connecting"; }
    }
    return json(out);
  }

  /* ---------------- execute trade ---------------- */
  if (route === "execute-trade") {
    if (row.status !== "connected") return fail("MT5 account is not connected yet. Wait for status Connected.", 409);
    const side = b.side === "sell" ? "sell" : b.side === "buy" ? "buy" : "";
    const sym = String(b.symbol ?? "").toUpperCase();
    const volume = Math.round(Number(b.volume) * 100) / 100;
    const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
    const sl = num(b.sl), tp = num(b.tp);
    if (!side) return fail("Side must be buy or sell.");
    if (!BASE.includes(sym)) return fail("This symbol is not enabled.");
    if (!(volume >= MIN_LOT && volume <= MAX_LOT)) return fail(`Volume must be between ${MIN_LOT} and ${MAX_LOT} lots.`);
    if ((sl !== undefined && !(sl > 0)) || (tp !== undefined && !(tp > 0))) return fail("Stop loss and take profit must be positive prices.");
    const clientId = /^[A-Za-z0-9_-]{1,32}$/.test(String(b.clientId ?? "")) ? String(b.clientId) : undefined;
    const kind = b.kind === "limit" ? "limit" : b.kind === "stop" ? "stop" : "market";
    const price = num(b.price);
    if (kind !== "market" && !(price !== undefined && price > 0)) return fail("Enter a valid pending order price.");

    const order: any = {
      actionType: kind === "market"
        ? (side === "buy" ? "ORDER_TYPE_BUY" : "ORDER_TYPE_SELL")
        : `ORDER_TYPE_${side.toUpperCase()}_${kind.toUpperCase()}`,
      symbol: sym + (row.symbol_suffix || ""), volume,
    };
    if (kind !== "market") order.openPrice = price;
    if (sl !== undefined) order.stopLoss = sl;
    if (tp !== undefined) order.takeProfit = tp;
    if (clientId) order.clientId = clientId;

    const { r, j } = await ma(`${C}/trade`, { method: "POST", body: JSON.stringify(order) });
    const done = r.ok && (j?.numericCode === 10009 || j?.numericCode === 10008);
    await admin.from("mt5_trades").insert({
      uid: user.id, action: kind === "market" ? "open" : "pending_" + kind, symbol: order.symbol, side, volume, sl: sl ?? null, tp: tp ?? null,
      order_id: j?.orderId ?? null, code: j?.stringCode ?? String(r.status), message: String(j?.message ?? "").slice(0, 300),
    });
    if (!done) return fail(String(j?.message || "The broker rejected the order."), 400);
    return json({ ok: true, orderId: j.orderId, positionId: j.positionId ?? null, message: j.message });
  }

  /* ---------------- close position ---------------- */
  if (route === "close-position") {
    const pid = String(b.positionId ?? "");
    if (!/^\d{1,20}$/.test(pid)) return fail("Invalid position.");
    const { r, j } = await ma(`${C}/trade`, { method: "POST", body: JSON.stringify({ actionType: "POSITION_CLOSE_ID", positionId: pid }) });
    const done = r.ok && (j?.numericCode === 10009 || j?.numericCode === 10008);
    await admin.from("mt5_trades").insert({
      uid: user.id, action: "close", symbol: null, side: null, order_id: pid,
      code: j?.stringCode ?? String(r.status), message: String(j?.message ?? "").slice(0, 300),
    });
    if (!done) return fail(String(j?.message || "The broker rejected the close request."), 400);
    return json({ ok: true });
  }

  /* ---------------- modify / cancel (positions and pending orders) ---------------- */
  const send = async (order: any, action: string, okMsg: string) => {
    const { r, j } = await ma(`${C}/trade`, { method: "POST", body: JSON.stringify(order) });
    const done = r.ok && (j?.numericCode === 10009 || j?.numericCode === 10008);
    await admin.from("mt5_trades").insert({
      uid: user.id, action, order_id: String(order.positionId ?? order.orderId ?? ""),
      code: j?.stringCode ?? String(r.status), message: String(j?.message ?? "").slice(0, 300),
    });
    if (!done) return fail(String(j?.message || "The broker rejected the request."), 400);
    return json({ ok: true, message: okMsg });
  };
  // level: undefined = leave as is, empty or 0 = remove, positive number = set, anything else = invalid
  const lvl = (v: unknown) => (v === undefined ? undefined : v === null || v === "" || Number(v) === 0 ? 0 : Number(v));
  const bad = (v: number | undefined) => v !== undefined && !(v >= 0);

  if (route === "modify-position") {
    const pid = String(b.positionId ?? "");
    if (!/^\d{1,20}$/.test(pid)) return fail("Invalid position.");
    const sl = lvl(b.sl), tp = lvl(b.tp);
    if (bad(sl) || bad(tp)) return fail("Stop loss and take profit must be positive prices.");
    if (sl === undefined && tp === undefined) return fail("Nothing to change.");
    const o: any = { actionType: "POSITION_MODIFY", positionId: pid };
    if (sl !== undefined) o.stopLoss = sl;
    if (tp !== undefined) o.takeProfit = tp;
    return await send(o, "modify_position", "Position updated.");
  }
  if (route === "modify-order") {
    const oid = String(b.orderId ?? "");
    if (!/^\d{1,20}$/.test(oid)) return fail("Invalid order.");
    const sl = lvl(b.sl), tp = lvl(b.tp), price = Number(b.price);
    if (bad(sl) || bad(tp)) return fail("Stop loss and take profit must be positive prices.");
    if (!(price > 0)) return fail("Enter a valid order price.");
    const o: any = { actionType: "ORDER_MODIFY", orderId: oid, openPrice: price };
    if (sl !== undefined) o.stopLoss = sl;
    if (tp !== undefined) o.takeProfit = tp;
    return await send(o, "modify_order", "Order updated.");
  }
  if (route === "cancel-order") {
    const oid = String(b.orderId ?? "");
    if (!/^\d{1,20}$/.test(oid)) return fail("Invalid order.");
    return await send({ actionType: "ORDER_CANCEL", orderId: oid }, "cancel_order", "Order cancelled.");
  }

  /* ---------------- disconnect ---------------- */
  if (route === "disconnect-mt5") {
    await ma(`${PROV}/users/current/accounts/${id}/undeploy`, { method: "POST" });
    const { r } = await ma(`${PROV}/users/current/accounts/${id}`, { method: "DELETE" });
    if (!r.ok && r.status !== 404) return fail("Could not disconnect right now. Try again.", 502);
    await admin.from("user_accounts").delete().eq("uid", user.id);
    return json({ ok: true });
  }

  return fail("Unknown route.", 404);
});
