const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' https://www.gstatic.com https://apis.google.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self' https: wss:; frame-src https://*.firebaseapp.com https://accounts.google.com https://oauth.telegram.org; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; upgrade-insecure-requests",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Cross-Origin-Opener-Policy": "same-origin-allow-popups"
};
const ALLOWED_ORIGINS = new Set([
  "https://so2-help-hub.scbadazv.workers.dev",
  "https://ghostplay.ru",
  "https://www.ghostplay.ru"
]);
function corsHeaders(request) {
  const origin = request?.headers?.get("Origin") || "https://ghostplay.ru";
  return {
    ...SECURITY_HEADERS,
    "Vary": "Origin",
    ...(ALLOWED_ORIGINS.has(origin) ? {"Access-Control-Allow-Origin": origin} : {}),
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization",
    "Access-Control-Max-Age": "600"
  };
}
function response(data, status = 200, request = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function error(message, status = 400) {
  return response({ ok: false, error: message }, status);
}

async function body(request) {
  try {
    const declared = Number(request.headers.get("Content-Length") || 0);
    if (declared > 8 * 1024 * 1024) return {};
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 8 * 1024 * 1024) return {};
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}


const TELEGRAM_CLIENT_ID = "9039349500";
const TELEGRAM_ISSUER = "https://oauth.telegram.org";
const TELEGRAM_REDIRECT_PATH = "/auth/telegram/callback";
const TELEGRAM_SESSION_COOKIE = "gp_telegram_session";

async function ensureTelegramTables(db) {
  await run(db, "CREATE TABLE IF NOT EXISTS telegram_auth_states (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, nonce TEXT NOT NULL, mode TEXT NOT NULL, referral_code TEXT NOT NULL DEFAULT '', expires_at INTEGER NOT NULL)");
  await run(db, "CREATE TABLE IF NOT EXISTS auth_sessions (token_hash TEXT PRIMARY KEY, uid TEXT NOT NULL, provider TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_auth_sessions_uid ON auth_sessions(uid)");
}
async function ensureTelegramLinkTables(db) {
  await run(db, "CREATE TABLE IF NOT EXISTS telegram_link_codes (code_hash TEXT PRIMARY KEY, uid TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_telegram_link_codes_expiry ON telegram_link_codes(expires_at)");
  await run(db, "CREATE TABLE IF NOT EXISTS telegram_user_links (uid TEXT PRIMARY KEY, chat_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL DEFAULT '', linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  try { await run(db, "ALTER TABLE telegram_user_links ADD COLUMN telegram_id TEXT"); } catch (_) {}
  await run(db, "UPDATE telegram_user_links SET telegram_id = chat_id WHERE telegram_id IS NULL OR telegram_id = ''");
  await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_user_links_telegram_id ON telegram_user_links(telegram_id)");
}
async function telegramWebhookSecret(token) { return sha256Base64Url(String(token || "") + "|ghostplay-webhook-v1"); }
async function telegramCall(token, method, payload) {
  const result = await fetch("https://api.telegram.org/bot" + token + "/" + method, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload || {})});
  const data = await result.json().catch(() => ({}));
  if (!result.ok || !data.ok) throw new Error(data.description || "Telegram Bot API: " + result.status);
  return data.result;
}
async function sendTelegramMessage(env, chatId, text) {
  if (!env?.TELEGRAM_BOT_TOKEN || !chatId) return false;
  try { await telegramCall(env.TELEGRAM_BOT_TOKEN,"sendMessage",{chat_id:String(chatId),text:String(text||"").slice(0,3900),disable_web_page_preview:true}); return true; }
  catch(e) { console.error("Telegram sendMessage:",e); return false; }
}
async function ensureUserNotificationPrefs(db){await run(db,"CREATE TABLE IF NOT EXISTS user_notification_prefs(uid TEXT PRIMARY KEY,direct_messages INTEGER NOT NULL DEFAULT 1,applications INTEGER NOT NULL DEFAULT 1,statuses INTEGER NOT NULL DEFAULT 1,system_alerts INTEGER NOT NULL DEFAULT 1,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")}
async function notifyUser(db, env, uid, title, message, kind="system_alerts") {
  const label=String(title||"").toLowerCase();if(label.includes("сообщ")||label.includes("написал"))kind="direct_messages";else if(label.includes("заяв")||label.includes("одобрен")||label.includes("отклон")||label.includes("регистрац"))kind="applications";else if(label.includes("статус")||label.includes("измен"))kind="statuses";
  await ensureNotificationsTable(db);
  await run(db,"INSERT INTO notifications(uid,title,body,kind) VALUES(?,?,?,?)",uid,title,message,kind);
  if(env?.TELEGRAM_BOT_TOKEN){
    await ensureUserNotificationPrefs(db);
    await ensureTelegramLinkTables(db);
    const prefs=await one(db,"SELECT * FROM user_notification_prefs WHERE uid=?",uid);
    const enabled=prefs?Number(prefs[kind]??1)!==0:true;
    const link=enabled?await one(db,"SELECT chat_id FROM telegram_user_links WHERE uid=?",uid).catch(()=>null):null;
    if(link?.chat_id)await sendTelegramMessage(env,link.chat_id,"🔔 GhostPlay\\n"+title+(message?"\\n\\n"+message:"")).catch(()=>null);
  }
}



async function notifyGhostPlayAdmins(db, env, title, message) {
  const admins = adminUidList(env);
  if (!admins.length) return;
  await ensureNotificationsTable(db);
  for (const adminUid of admins) {
    await run(db,"INSERT INTO notifications(uid,title,body,kind) VALUES(?,?,?,'applications')",adminUid,title,message||"");
  }
  if (!env?.TELEGRAM_BOT_TOKEN) return;
  await ensureTelegramLinkTables(db);
  const sent = new Set();
  for (const adminUid of admins) {
    const link = await one(db, "SELECT chat_id FROM telegram_user_links WHERE uid = ?", adminUid).catch(() => null);
    const chatId = String(link?.chat_id || "");
    if (!chatId || sent.has(chatId)) continue;
    sent.add(chatId);
    await sendTelegramMessage(env, chatId, "🔔 GhostPlay\n" + title + (message ? "\n\n" + message : ""));
  }
}

async function notifyAllTelegram(db, env, title, message) {
  if (!env?.TELEGRAM_BOT_TOKEN) return;
  const links = await all(db, "SELECT DISTINCT chat_id FROM telegram_user_links WHERE chat_id IS NOT NULL AND chat_id != ''");
  const text = title + (message ? "\n\n" + message : "");
  for (const link of links) {
    if (link?.chat_id) await sendTelegramMessage(env, link.chat_id, text).catch(()=>null);
  }
}
function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function randomToken(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return base64Url(bytes);
}
async function sha256Base64Url(value) {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}
function readCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index >= 0 && part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return "";
}
function redirectTo(url, cookie = "") {
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Location", url);
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}
async function verifyTelegramIdToken(idToken, expectedNonce) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("Telegram не вернул корректный ID-токен.");
  const decode = value => JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4)));
  const header = decode(parts[0]), claims = decode(parts[1]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("Неподдерживаемая подпись Telegram.");
  const jwksResponse = await fetch(TELEGRAM_ISSUER + "/.well-known/jwks.json");
  if (!jwksResponse.ok) throw new Error("Не удалось получить ключи проверки Telegram.");
  const jwks = await jwksResponse.json();
  const jwk = (jwks.keys || []).find(key => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) throw new Error("Ключ подписи Telegram не найден.");
  const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(atob(parts[2].replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - parts[2].length % 4) % 4)), c => c.charCodeAt(0));
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, signature, new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!valid) throw new Error("Подпись Telegram недействительна.");
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== TELEGRAM_ISSUER || claims.aud !== TELEGRAM_CLIENT_ID || !claims.sub || !claims.exp || claims.exp <= now || (claims.nbf && claims.nbf > now)) throw new Error("Срок или параметры Telegram-токена не прошли проверку.");
  if (claims.nonce !== expectedNonce) throw new Error("Проверка безопасности Telegram не пройдена (nonce).");
  return claims;
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match ? match[1].trim() : "";
  const sessionToken = readCookie(request, TELEGRAM_SESSION_COOKIE);
  if (!token && sessionToken && env.DB) {
    try {
      await ensureTelegramTables(env.DB);
      const tokenHash = await sha256Base64Url(sessionToken);
      const session = await one(env.DB, "SELECT uid, expires_at FROM auth_sessions WHERE token_hash = ? AND provider = 'telegram'", tokenHash);
      if (session && Number(session.expires_at) > Math.floor(Date.now() / 1000)) {
        const user = await one(env.DB, "SELECT uid, email, username, photo_url FROM users WHERE uid = ?", session.uid);
        if (user) return { identity: { uid: user.uid, email: user.email || "", name: user.username || "", photo: user.photo_url || "" }, provider: "telegram", firebaseProviders: [] };
      }
    } catch (e) { console.error("Telegram session:", e); }
  }
  if (!token) return { error: "Не найден действующий сеанс. Войди в GhostPlay снова." };

  const firebaseApiKey = env.FIREBASE_AUTH_API_KEY || env.FIREBASE_API_KEY;
  if (!firebaseApiKey) {
    return { error: "Firebase: добавь секрет FIREBASE_AUTH_API_KEY в Cloudflare." };
  }

  let result, data;

  try {
    result = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseApiKey}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: token })
      }
    );

    data = await result.json();
  } catch {
    return { error: "Firebase: не удалось связаться с сервером проверки токена." };
  }

  if (!result.ok) {
    const apiError = data?.error || {};
    const code = apiError.message || "UNKNOWN_ERROR";
    const reasons = [
      ...(Array.isArray(apiError.errors) ? apiError.errors.map(item => item?.reason).filter(Boolean) : []),
      ...(Array.isArray(apiError.details) ? apiError.details.map(item => item?.reason || item?.["@type"]).filter(Boolean) : [])
    ];
    const diagnostic = [
      `HTTP ${result.status}`,
      apiError.status || "",
      ...reasons
    ].filter(Boolean).join("; ");

    const messages = {
      INVALID_ID_TOKEN: "Firebase отклонил токен. Проверь передачу токена с сайта.",
      ID_TOKEN_EXPIRED: "Токен истёк. Выйди из аккаунта и войди снова.",
      USER_DISABLED: "Этот аккаунт Firebase отключён.",
      API_KEY_INVALID: "Неверный FIREBASE_API_KEY в Cloudflare.",
      PROJECT_NOT_FOUND: "Firebase не нашёл проект. Проверь настройки проекта."
    };

    console.error("Firebase accounts:lookup rejected", JSON.stringify({
      httpStatus: result.status,
      status: apiError.status || "",
      message: code,
      reasons
    }));

    return {
      error: messages[code] || `Firebase отклонил авторизацию: ${code} [${diagnostic || "нет дополнительных сведений"}]`
    };
  }

  const firebaseUser = data?.users?.[0];

  if (!firebaseUser?.localId) {
    return { error: "Firebase не вернул UID пользователя." };
  }

  return {
    identity: {
      uid: firebaseUser.localId,
      email: firebaseUser.email || "",
      name: firebaseUser.displayName || "",
      photo: firebaseUser.photoUrl || ""
    },
    provider: "firebase",
    firebaseProviders: Array.isArray(firebaseUser.providerUserInfo)
      ? firebaseUser.providerUserInfo.map(item => String(item.providerId || ""))
      : []
  };
}

function adminUidList(env) {
  return String(env?.ADMIN_UIDS || "")
    .split(/[,;\s]+/)
    .map(value => value.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function isAdmin(uid, env) {
  return adminUidList(env).includes(String(uid || "").trim());
}

async function ensureUserBanColumns(db) {
  await run(db, "CREATE TABLE IF NOT EXISTS app_migrations (migration_key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  const done = await one(db, "SELECT migration_key FROM app_migrations WHERE migration_key = ?", "user_ban_columns_v1");
  if (done) return;
  try { await run(db, "ALTER TABLE users ADD COLUMN is_banned INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
  try { await run(db, "ALTER TABLE users ADD COLUMN ban_reason TEXT"); } catch (_) {}
  await run(db, "INSERT OR IGNORE INTO app_migrations(migration_key) VALUES(?)", "user_ban_columns_v1");
}

async function ensureUser(db, identity) {
  await run(db,"CREATE TABLE IF NOT EXISTS app_migrations (migration_key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await ensureUserBanColumns(db);
  const profilePassMigration=await one(db,"SELECT migration_key FROM app_migrations WHERE migration_key='profile_pass_nickname_fields_v1'");
  if(!profilePassMigration){
    const cols=[["nickname_updated_at","TEXT"],["my_games","TEXT NOT NULL DEFAULT '[]'"],["premium_pass","INTEGER NOT NULL DEFAULT 0"],["pass_tier","INTEGER NOT NULL DEFAULT 0"],["pass_expires_at","TEXT"],["pass_xp","INTEGER NOT NULL DEFAULT 0"],["pass_level","INTEGER NOT NULL DEFAULT 1"],["battlepass_xp","INTEGER NOT NULL DEFAULT 0"],["battlepass_level","INTEGER NOT NULL DEFAULT 1"]];
    for(const [name,type] of cols){try{await run(db,"ALTER TABLE users ADD COLUMN "+name+" "+type)}catch(_){}}
    await run(db,"INSERT OR IGNORE INTO app_migrations(migration_key) VALUES('profile_pass_nickname_fields_v1')");
  }
  const username =
    identity.name ||
    identity.email.split("@")[0] ||
    "Игрок";

  await db.prepare(`
    INSERT INTO users (uid, email, username, photo_url, elo, last_seen)
    SELECT ?, ?, ?, ?, 500, CURRENT_TIMESTAMP
    WHERE NOT EXISTS (
      SELECT 1 FROM users
      WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) AND uid <> ?
    )
    ON CONFLICT(uid) DO UPDATE SET
      elo = COALESCE(users.elo, 500),
      email = excluded.email,
      photo_url = CASE
        WHEN users.photo_url IS NULL OR users.photo_url = ''
        THEN excluded.photo_url
        ELSE users.photo_url
      END,
      last_seen = CURRENT_TIMESTAMP
  `).bind(identity.uid,identity.email,username,identity.photo,username,identity.uid).run();

  return db.prepare(
    "SELECT * FROM users WHERE uid = ?"
  ).bind(identity.uid).first();
}

async function ensureInitialEloMigration(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS app_migrations (
    migration_key TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  const done = await one(db, "SELECT migration_key FROM app_migrations WHERE migration_key = ?", "initial_elo_500");
  if (done) return;
  await run(db, "UPDATE users SET elo = 500");
  await run(db, "INSERT OR IGNORE INTO app_migrations(migration_key) VALUES(?)", "initial_elo_500");
}

async function ensureGlobalClanMembershipGuards(db) {
  // D1 serializes writes; these BEFORE INSERT triggers make the cross-game
  // one-clan rule atomic even when two create/join/approval requests race.
  await run(db,`CREATE TABLE IF NOT EXISTS brawl_clans(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,tag TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,image_url TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  await run(db,`CREATE TABLE IF NOT EXISTS brawl_clan_members(clan_id INTEGER NOT NULL,uid TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(clan_id,uid),UNIQUE(uid),FOREIGN KEY(clan_id) REFERENCES brawl_clans(id) ON DELETE CASCADE)`);
  await run(db,`CREATE TRIGGER IF NOT EXISTS trg_clan_members_global_uid
    BEFORE INSERT ON clan_members
    WHEN EXISTS(SELECT 1 FROM clan_members WHERE uid=NEW.uid)
      OR EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=NEW.uid)
    BEGIN SELECT RAISE(ABORT,'player_already_in_a_clan'); END`);
  await run(db,`CREATE TRIGGER IF NOT EXISTS trg_brawl_clan_members_global_uid
    BEFORE INSERT ON brawl_clan_members
    WHEN EXISTS(SELECT 1 FROM clan_members WHERE uid=NEW.uid)
      OR EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=NEW.uid)
    BEGIN SELECT RAISE(ABORT,'player_already_in_a_clan'); END`);
}

async function requireUser(request, env) {
  const result = await authenticate(request, env);

  if (result.error) {
    return { response: error(result.error, 401) };
  }

  const identity = result.identity;
  await ensureInitialEloMigration(env.DB);
  const existingUser = await one(env.DB, "SELECT uid FROM users WHERE uid = ?", identity.uid);
  if (!existingUser) {
    const requestedName = String(identity.name || identity.email.split("@")[0] || "Игрок").trim();
    const duplicate = await one(env.DB, "SELECT uid FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 1", requestedName);
    if (duplicate) return { response: error("Этот ник уже занят. Выбери другой ник при регистрации.", 409) };
  }
  const user = await ensureUser(env.DB, identity);

  if (!user) {
    return { response: error("Этот ник уже занят. Выбери другой ник при регистрации.", 409) };
  }

  if (user.is_banned) {
    const reason = String(user.ban_reason || "").trim() || "Причина не указана администрацией";
    return {
      response: error("Аккаунт заблокирован. Причина: " + reason, 403)
    };
  }

  return {
    identity,
    user,
    provider: result.provider || "firebase",
    firebaseProviders: result.firebaseProviders || []
  };
}

async function requireAdmin(request, env) {
  const auth = await requireUser(request, env);

  // Любой запрос к админскому API без действительной авторизации и серверного
  // UID из ADMIN_UIDS получает 403. Клиентские роли и localStorage не учитываются.
  if (auth.response) return { response: error("Недостаточно прав", 403) };

  if (!isAdmin(auth.identity.uid, env)) {
    return { response: error("Недостаточно прав", 403) };
  }

  return auth;
}

async function all(db, sql, ...values) {
  const result = await db.prepare(sql).bind(...values).all();
  return result.results || [];
}

async function one(db, sql, ...values) {
  return db.prepare(sql).bind(...values).first();
}

async function run(db, sql, ...values) {
  try {
    return await db.prepare(sql).bind(...values).run();
  } catch (e) {
    console.error("GhostPlay D1 error:", String(e?.message || e), "SQL:", String(sql).replace(/\\s+/g, " ").slice(0, 400));
    throw e;
  }
}

async function ensureTournamentGameColumn(db) {
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN game TEXT NOT NULL DEFAULT 'standoff2'"); }
  catch (e) { /* column already exists */ }
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN cover_data TEXT NOT NULL DEFAULT ''"); }
  catch (e) { /* column already exists */ }
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN mode TEXT NOT NULL DEFAULT '1v1'"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN max_players INTEGER NOT NULL DEFAULT 0"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN rules TEXT"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN winner1 TEXT"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN winner2 TEXT"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN winner3 TEXT"); } catch (e) {}
  try { await run(db, "ALTER TABLE tournaments ADD COLUMN winners_photo TEXT"); } catch (e) {}
  for (const [name, definition] of Object.entries({
    sponsor_name: "TEXT NOT NULL DEFAULT ''", sponsor_url: "TEXT NOT NULL DEFAULT ''",
    prize_rub_1: "INTEGER NOT NULL DEFAULT 0", prize_rub_2: "INTEGER NOT NULL DEFAULT 0", prize_rub_3: "INTEGER NOT NULL DEFAULT 0",
    prize_gold_1: "INTEGER NOT NULL DEFAULT 0", prize_gold_2: "INTEGER NOT NULL DEFAULT 0", prize_gold_3: "INTEGER NOT NULL DEFAULT 0",
    prize_gems_1: "INTEGER NOT NULL DEFAULT 0", prize_gems_2: "INTEGER NOT NULL DEFAULT 0", prize_gems_3: "INTEGER NOT NULL DEFAULT 0",
    prize_coins_1: "INTEGER NOT NULL DEFAULT 0", prize_coins_2: "INTEGER NOT NULL DEFAULT 0", prize_coins_3: "INTEGER NOT NULL DEFAULT 0",
    prize_participation: "INTEGER NOT NULL DEFAULT 0"
  })) { try { await run(db, "ALTER TABLE tournaments ADD COLUMN " + name + " " + definition); } catch (e) {} }
}


function validateRankedProof(value) {
  const match=String(value||"").match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if(!match) return false;
  try {
    const bytes=Uint8Array.from(atob(match[2]),c=>c.charCodeAt(0));
    if(!bytes.length||bytes.length>1.3*1024*1024) return false;
    const type=match[1];
    if(type==="jpeg") return bytes.length>=3&&bytes[0]===0xFF&&bytes[1]===0xD8&&bytes[2]===0xFF;
    if(type==="png") return bytes.length>=8&&bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4E&&bytes[3]===0x47&&bytes[4]===0x0D&&bytes[5]===0x0A&&bytes[6]===0x1A&&bytes[7]===0x0A;
    return bytes.length>=12&&String.fromCharCode(...bytes.slice(0,4))==="RIFF"&&String.fromCharCode(...bytes.slice(8,12))==="WEBP";
  } catch (_) { return false; }
}

async function ensureUserBlocks(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS user_blocks (
    uid TEXT NOT NULL,
    blocked_uid TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(uid,blocked_uid)
  )`);
  await run(db, "CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked_uid ON user_blocks(blocked_uid)");
}


async function ensureShopTables(db) {
 await run(db,`CREATE TABLE IF NOT EXISTS gp_shop_products(id INTEGER PRIMARY KEY AUTOINCREMENT,game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','metro_royale')),title TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',price_rub INTEGER NOT NULL CHECK(price_rub>0),stock INTEGER NOT NULL DEFAULT 0 CHECK(stock>=0),servers TEXT NOT NULL DEFAULT '',image_data TEXT NOT NULL DEFAULT '',funpay_url TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
 try { await run(db,"ALTER TABLE gp_shop_products ADD COLUMN funpay_url TEXT NOT NULL DEFAULT ''"); } catch (_) {}
 await run(db,"CREATE INDEX IF NOT EXISTS idx_gp_shop_products_game_active ON gp_shop_products(game,active)");
 // Drop the former checkout, uploaded receipts/avatars and order queue, including stored personal data.
 await run(db,"DROP TABLE IF EXISTS gp_shop_orders");
 await run(db,"DROP TABLE IF EXISTS gp_shop_settings");
}
function shopImageValid(value,required=true){const s=String(value||"");if(!s)return !required;if(s.length>760000)return false;return /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(s)}
function shopServers(value){return String(value||"").split(",").map(x=>x.trim()).filter(Boolean).slice(0,30)}
async function ensureNotificationsTable(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TEXT
  )`);
  await run(db, "CREATE INDEX IF NOT EXISTS idx_notifications_uid_id ON notifications(uid,id)");
  try { await run(db, "ALTER TABLE notifications ADD COLUMN kind TEXT NOT NULL DEFAULT ''"); } catch (_) {}
  try { await run(db, "ALTER TABLE notifications ADD COLUMN sender_uid TEXT"); } catch (_) {}
}
async function ensureMediaSubmissionTitle(db) {
  try { await run(db, "ALTER TABLE media_submissions ADD COLUMN title TEXT NOT NULL DEFAULT ''"); } catch (_) {}
}

async function ensureGroupChatTable(db) {
  // D1 schema used by the original chat table has an outdated CHECK for room names.
  // Copy the history with its original IDs into a compatible table.
  await run(db, `CREATE TABLE IF NOT EXISTS group_chat_messages_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    room TEXT NOT NULL,
    uid TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await run(db, `INSERT OR IGNORE INTO group_chat_messages_v2 (id,room,uid,content,created_at)
    SELECT id,room,uid,content,created_at FROM group_chat_messages`);
}

async function enforceIpRateLimit(db, request, scope, limit, windowSeconds) {
  const ip = String(request.headers.get("CF-Connecting-IP") || "unknown").slice(0, 64);
  const key = await sha256Base64Url(scope + ":" + ip);
  await run(db, "CREATE TABLE IF NOT EXISTS api_rate_events (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_api_rate_events_scope_ip_time ON api_rate_events(scope,ip_hash,created_at)");
  await run(db, "INSERT INTO api_rate_events(scope,ip_hash) VALUES(?,?)", scope, key);
  const recent = await one(db, "SELECT COUNT(*) AS count FROM api_rate_events WHERE scope=? AND ip_hash=? AND created_at >= datetime('now', '-' || ? || ' seconds')", scope, key, Math.max(1, Number(windowSeconds) || 60));
  if (Number(recent?.count || 0) > limit) return "Слишком много запросов. Подожди немного и попробуй снова.";
  await run(db, "DELETE FROM api_rate_events WHERE created_at < datetime('now','-1 day')");
  return "";
}

async function enforceChatRateLimit(db, uid, chatType, content) {
  await run(db, "CREATE TABLE IF NOT EXISTS chat_send_events (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, chat_type TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_chat_send_events_uid_time ON chat_send_events(uid,created_at)");
  const normalized = String(content || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 2000);
  const contentHash = await sha256Base64Url(normalized);
  const duplicate = await one(db, "SELECT id FROM chat_send_events WHERE uid=? AND content_hash=? AND created_at>=datetime('now','-10 seconds') LIMIT 1", uid, contentHash);
  if (duplicate) return "Не отправляй одинаковые сообщения подряд. Подожди несколько секунд.";
  const inserted = await run(db, "INSERT INTO chat_send_events(uid,chat_type,content_hash) VALUES(?,?,?)", uid, chatType, contentHash);
  const eventId = Number(inserted.meta?.last_row_id || 0);
  await run(db, "DELETE FROM chat_send_events WHERE uid=? AND created_at<datetime('now','-1 day')", uid);
  return "";
}
async function ensureChatExtras(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS chat_message_meta (
    chat_type TEXT NOT NULL, message_id INTEGER NOT NULL,
    reply_to_id INTEGER, reply_to_username TEXT, reply_to_content TEXT,
    PRIMARY KEY(chat_type,message_id)
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS chat_message_reactions (
    chat_type TEXT NOT NULL, message_id INTEGER NOT NULL, uid TEXT NOT NULL,
    reaction TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(chat_type,message_id,uid)
  )`);
}
async function decorateChatMessages(db, chatType, messages, currentUid) {
  if (!messages.length) return messages;
  await ensureChatExtras(db);
  const ids=messages.map(m=>Number(m.id)).filter(Boolean);
  if (!ids.length) return messages;
  const marks=ids.map(()=>"?").join(",");
  const meta=await all(db,`SELECT message_id,reply_to_id,reply_to_username,reply_to_content FROM chat_message_meta WHERE chat_type=? AND message_id IN (${marks})`,chatType,...ids);
  const reactions=await all(db,`SELECT message_id,reaction,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM chat_message_reactions WHERE chat_type=? AND message_id IN (${marks}) GROUP BY message_id,reaction ORDER BY reaction`,currentUid,chatType,...ids);
  const metaMap=new Map(meta.map(x=>[Number(x.message_id),x]));
  const reactionMap=new Map();
  for(const r of reactions){const id=Number(r.message_id);if(!reactionMap.has(id))reactionMap.set(id,[]);reactionMap.get(id).push({reaction:r.reaction,count:Number(r.count),mine:!!r.mine});}
  return messages.map(m=>({...m,reply:metaMap.has(Number(m.id))?{id:metaMap.get(Number(m.id)).reply_to_id,username:metaMap.get(Number(m.id)).reply_to_username,content:metaMap.get(Number(m.id)).reply_to_content}:null,reactions:reactionMap.get(Number(m.id))||[]}));
}
async function saveChatReply(db, chatType, messageId, replyTo) {
  if (!replyTo) return;
  await ensureChatExtras(db);
  await run(db,"INSERT OR REPLACE INTO chat_message_meta(chat_type,message_id,reply_to_id,reply_to_username,reply_to_content) VALUES(?,?,?,?,?)",chatType,messageId,replyTo.id,replyTo.username,replyTo.content);
}

function publicUser(user) {
  return {
    uid: user.uid,
    username: user.username,
    display_name: user.username,
    email: user.email,
    photo_url: user.photo_url,
    bio: user.bio || "",
    telegram_url: user.telegram_url || "",
    social_links: user.social_links || "[]",
    my_games: user.my_games || "[]",
    nickname_updated_at: user.nickname_updated_at || null,
    premium_pass: !!(user.premium_pass || user.is_premium),
    pass_tier: Number(user.pass_tier || 0),
    pass_expires_at: user.pass_expires_at || null,
    pass_xp: Number(user.pass_xp || user.battlepass_xp || 0),
    pass_level: Number(user.pass_level || user.battlepass_level || 1),
    elo: user.elo,
    wins: user.wins,
    losses: user.losses,
    games_played: user.games_played,
    coins: user.coins,
    premium: !!user.is_premium,
    is_premium: !!user.is_premium
  };
}

async function stats(db) {
  const registered = await one(
    db,
    "SELECT COUNT(*) AS count FROM users"
  );

  const online = await one(db, `
    SELECT COUNT(*) AS count FROM users
    WHERE last_seen >= datetime('now', '-90 seconds')
    AND is_banned = 0
  `);

  const matches = await one(db, "SELECT (SELECT COUNT(*) FROM matches) + (SELECT COUNT(*) FROM brawl_matches) AS count");
  const clans = await one(db, "SELECT (SELECT COUNT(*) FROM clans) + (SELECT COUNT(*) FROM brawl_clans) AS count");
  await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  const withdrawn = await one(db, "SELECT COALESCE(SUM(amount), 0) / 20.0 AS total FROM wallet_withdrawals WHERE status IN ('approved','completed','paid','success')");

  return {
    registered: registered?.count || 0,
    users: registered?.count || 0,
    online: online?.count || 0,
    matches: matches?.count || 0,
    clans: clans?.count || 0,
    withdrawnTotal: withdrawn?.total || 0
  };
}

async function addCoins(db, uid, amount, description, type = "credit", env = null) {
  amount = Math.floor(Number(amount));

  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error("Некорректная сумма");
  }

  await db.batch([
    db.prepare(
      "UPDATE users SET coins = coins + ? WHERE uid = ?"
    ).bind(amount, uid),

    db.prepare(`
      INSERT INTO transactions (uid, amount, type, description)
      VALUES (?, ?, ?, ?)
    `).bind(uid, amount, type, description)
  ]);
  await notifyUser(db,env,uid,"Начислены GC-коины","На баланс поступило "+amount+" GC-коинов. "+String(description||"").trim());
}

async function ensureNewsEngagement(db) {
  await run(db, "CREATE TABLE IF NOT EXISTS news_likes (id INTEGER PRIMARY KEY AUTOINCREMENT, news_id INTEGER NOT NULL, uid TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(news_id, uid))");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_news_likes_news ON news_likes(news_id)");
  await run(db, "CREATE TABLE IF NOT EXISTS news_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, news_id INTEGER NOT NULL, uid TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_news_comments_news ON news_comments(news_id, id)");
  await run(db, "CREATE TABLE IF NOT EXISTS news_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT, news_id INTEGER NOT NULL, uid TEXT NOT NULL, reaction TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(news_id, uid))");
  // Repair any legacy duplicate rows before enforcing one reaction per user/post.
  await run(db, "DELETE FROM news_reactions WHERE id NOT IN (SELECT MAX(id) FROM news_reactions GROUP BY news_id, uid)");
  await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_news_reactions_one_per_user_post ON news_reactions(news_id, uid)");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_news_reactions_news ON news_reactions(news_id)");
  await run(db, "CREATE TABLE IF NOT EXISTS news_comment_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT, comment_id INTEGER NOT NULL, uid TEXT NOT NULL, emoji TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(comment_id, uid))");
  await run(db, "CREATE INDEX IF NOT EXISTS idx_news_comment_reactions_comment ON news_comment_reactions(comment_id)");
}

async function ensureMediaPartnerCodes(db, partnerUid) {
  // Idempotently top up each active partner to exactly ten codes.
  // The conditional INSERTs run in one D1 batch, so concurrent retries
  // cannot over-issue codes when the batch transaction is serialized.
  await run(db,`CREATE TABLE IF NOT EXISTS media_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    partner_uid TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    used INTEGER NOT NULL DEFAULT 0,
    used_by TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    used_at TEXT
  )`);
  await run(db,"CREATE INDEX IF NOT EXISTS idx_media_codes_partner ON media_codes(partner_uid)");
  const statements=[];
  for(let i=0;i<10;i++){
    const code="GPM-"+crypto.randomUUID().replace(/-/g,"").slice(0,12).toUpperCase();
    statements.push(db.prepare(`INSERT INTO media_codes(partner_uid,code)
      SELECT ?,? WHERE (SELECT COUNT(*) FROM media_codes WHERE partner_uid=?) < 10`)
      .bind(partnerUid,code,partnerUid));
  }
  await db.batch(statements);
}

async function ensurePlatformV2Tables(db) {
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_lft(id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL UNIQUE,game TEXT NOT NULL,goal TEXT NOT NULL,rank TEXT NOT NULL DEFAULT '',mic INTEGER NOT NULL DEFAULT 0,contact TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_lft_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,profile_id INTEGER NOT NULL,reporter_uid TEXT NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(profile_id,reporter_uid))");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_media(id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,platform TEXT NOT NULL,url TEXT NOT NULL UNIQUE,comment TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',reward INTEGER NOT NULL DEFAULT 0,reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_bp_tasks(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,description TEXT NOT NULL,game TEXT NOT NULL DEFAULT 'all',reward INTEGER NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_by TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  {const cols=new Set((await all(db,"PRAGMA table_info(gp2_bp_tasks)")).map(x=>x.name));if(!cols.has("track"))await run(db,"ALTER TABLE gp2_bp_tasks ADD COLUMN track TEXT NOT NULL DEFAULT 'free'");if(!cols.has("action_url"))await run(db,"ALTER TABLE gp2_bp_tasks ADD COLUMN action_url TEXT NOT NULL DEFAULT ''");}
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_bp_submissions(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id INTEGER NOT NULL,uid TEXT NOT NULL,proof TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,UNIQUE(task_id,uid))");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournaments(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,game TEXT NOT NULL,mode TEXT NOT NULL,prize TEXT NOT NULL DEFAULT '',rules TEXT NOT NULL DEFAULT '',slots INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_by TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN starts_at TEXT NOT NULL DEFAULT ''")}catch(e){}
  try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN partner_prize TEXT NOT NULL DEFAULT ''")}catch(e){}
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,proof TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,UNIQUE(tournament_id,uid))");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_lft_queue(uid TEXT PRIMARY KEY,game TEXT NOT NULL,goal TEXT NOT NULL,nickname TEXT NOT NULL,game_id TEXT NOT NULL DEFAULT '',rank TEXT NOT NULL DEFAULT '',mic INTEGER NOT NULL DEFAULT 0,contact TEXT NOT NULL,teammates_count INTEGER NOT NULL DEFAULT 3,status TEXT NOT NULL DEFAULT 'waiting',lobby_id TEXT,claim_token TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db,"CREATE INDEX IF NOT EXISTS idx_gp2_lft_queue_match ON gp2_lft_queue(game,status,created_at)");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_lft_lobbies(id TEXT PRIMARY KEY,game TEXT NOT NULL,goal TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db,"CREATE TABLE IF NOT EXISTS gp2_lft_lobby_members(id INTEGER PRIMARY KEY AUTOINCREMENT,lobby_id TEXT NOT NULL,uid TEXT NOT NULL,nickname TEXT NOT NULL,game_id TEXT NOT NULL DEFAULT '',rank TEXT NOT NULL DEFAULT '',mic INTEGER NOT NULL DEFAULT 0,contact TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(lobby_id,uid))");

}

async function tryMatchLftQueue(db, game) {
  const leader=await one(db,"SELECT * FROM gp2_lft_queue WHERE game=? AND status='waiting' ORDER BY created_at ASC,uid ASC LIMIT 1",game);
  if(!leader)return;
  const need=Math.max(1,Math.min(50,Number(leader.teammates_count)||1));
  const others=await all(db,"SELECT * FROM gp2_lft_queue WHERE game=? AND goal=? AND status='waiting' AND uid<>? ORDER BY created_at ASC,uid ASC LIMIT 50",game,leader.goal,leader.uid);
  const group=[leader,...others].slice(0,need+1);
  if(group.length<need+1)return;
  const uids=group.map(x=>x.uid),marks=uids.map(()=>"?").join(",");
  const claimToken=crypto.randomUUID();
  const claim=await run(db,"UPDATE gp2_lft_queue SET status='matching',claim_token=?,updated_at=CURRENT_TIMESTAMP WHERE status='waiting' AND uid IN ("+marks+")",claimToken,...uids);
  if(Number(claim.meta?.changes||0)!==group.length){
    await run(db,"UPDATE gp2_lft_queue SET status='waiting',claim_token=NULL WHERE status='matching' AND claim_token=?",claimToken);
    return;
  }
  const lobbyId=crypto.randomUUID();
  try{
    const statements=[db.prepare("INSERT INTO gp2_lft_lobbies(id,game,goal) VALUES(?,?,?)").bind(lobbyId,leader.game,leader.goal)];
    for(const member of group)statements.push(db.prepare("INSERT INTO gp2_lft_lobby_members(lobby_id,uid,nickname,game_id,rank,mic,contact) VALUES(?,?,?,?,?,?,?)").bind(lobbyId,member.uid,member.nickname,member.game_id,member.rank,member.mic,member.contact));
    statements.push(db.prepare("UPDATE gp2_lft_queue SET status='matched',lobby_id=?,claim_token=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='matching' AND claim_token=?").bind(lobbyId,claimToken));
    await db.batch(statements);
  }catch(e){
    await run(db,"UPDATE gp2_lft_queue SET status='waiting',claim_token=NULL,updated_at=CURRENT_TIMESTAMP WHERE status='matching' AND claim_token=?",claimToken);
    throw e;
  }
}

async function handle(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(request)
    });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  // Serve Firebase Web SDK through GhostPlay origin for networks where
  // direct access to Google's gstatic CDN is unreliable.
  if (path.startsWith("/__firebase__/")) {
    if (method !== "GET" && method !== "HEAD") return error("Метод не поддерживается", 405);
    const assetPath = path.slice("/__firebase__/".length);
    if (!/^firebasejs\/11\.0\.2\/[A-Za-z0-9._/-]+\.js$/.test(assetPath)) {
      return error("Firebase SDK файл не найден", 404);
    }
    // Cache Firebase modules at the Cloudflare edge. Once a region has fetched
    // a module successfully, visitors there no longer depend on a live gstatic
    // request for every page load.
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(new URL(path, url.origin).toString(), { method: "GET" });
    if (cache && method === "GET") {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return cached;
      } catch (cacheError) {
        console.warn("Firebase SDK edge-cache read failed:", cacheError);
      }
    }
    let upstream,lastFetchError=null;
    for(let attempt=1;attempt<=2;attempt++){
      try{
        upstream=await fetch("https://www.gstatic.com/"+assetPath,{
          headers:{"Accept":"application/javascript, text/javascript, */*"},
          signal:AbortSignal.timeout(8000),
          cf:{cacheTtl:604800,cacheEverything:true}
        });
        if(upstream.ok)break;
        lastFetchError=new Error("gstatic returned "+upstream.status);
      }catch(fetchError){
        lastFetchError=fetchError;
        console.warn("Firebase SDK upstream attempt "+attempt+" failed:",fetchError);
      }
      if(attempt<2)await new Promise(resolve=>setTimeout(resolve,300));
    }
    if(!upstream?.ok){
      console.error("Firebase SDK upstream fetch failed:",lastFetchError);
      return new Response("Firebase SDK временно недоступен. Повтори загрузку страницы.",{
        status:502,
        headers:{...SECURITY_HEADERS,"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store","Retry-After":"3"}
      });
    }
    if (!upstream.ok) {
      return new Response("Firebase SDK временно недоступен. Повтори загрузку страницы.", {
        status: 502,
        headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "5" }
      });
    }
    let source = await upstream.text();
    source = source.replaceAll(
      "https://www.gstatic.com/firebasejs/11.0.2/",
      "/__firebase__/firebasejs/11.0.2/"
    );
    const sdkResponse = new Response(method === "HEAD" ? null : source, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=604800, s-maxage=604800, stale-while-revalidate=86400",
        "Access-Control-Allow-Origin": "*"
      }
    });
    if (cache && method === "GET") {
      try { await cache.put(cacheKey, sdkResponse.clone()); }
      catch (cacheError) { console.warn("Firebase SDK edge-cache write failed:", cacheError); }
    }
    return sdkResponse;
  }

  if (path === "/auth/telegram/start" && method === "GET") {
    if (!env.TELEGRAM_CLIENT_SECRET) return error("Telegram Client Secret не настроен в Cloudflare.", 503);
    await ensureTelegramTables(env.DB);
    const mode = url.searchParams.get("mode") === "register" ? "register" : "login";
    const referral = String(url.searchParams.get("ref") || "").replace(/[^A-Z0-9]/gi, "").slice(0, 32);
    const state = randomToken(32), nonce = randomToken(24), verifier = randomToken(48);
    const challenge = await sha256Base64Url(verifier);
    await run(env.DB, "DELETE FROM telegram_auth_states WHERE expires_at < ?", Math.floor(Date.now() / 1000));
    await run(env.DB, "INSERT INTO telegram_auth_states(state,verifier,nonce,mode,referral_code,expires_at) VALUES(?,?,?,?,?,?)", state, verifier, nonce, mode, referral, Math.floor(Date.now() / 1000) + 600);
    const callback = url.origin + TELEGRAM_REDIRECT_PATH;
    const authUrl = new URL(TELEGRAM_ISSUER + "/auth");
    authUrl.searchParams.set("client_id", TELEGRAM_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", callback);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid profile");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    return redirectTo(authUrl.toString());
  }

  if (path === TELEGRAM_REDIRECT_PATH && method === "GET") {
    const failUrl = new URL("/", url.origin);
    try {
      if (url.searchParams.get("error")) throw new Error("Вход через Telegram отменён или не выполнен.");
      const code = url.searchParams.get("code") || "", state = url.searchParams.get("state") || "";
      if (!code || !state) throw new Error("Telegram не вернул код авторизации.");
      await ensureTelegramTables(env.DB);
      const saved = await one(env.DB, "SELECT * FROM telegram_auth_states WHERE state = ? AND expires_at > ?", state, Math.floor(Date.now() / 1000));
      await run(env.DB, "DELETE FROM telegram_auth_states WHERE state = ?", state);
      if (!saved) throw new Error("Ссылка авторизации устарела. Попробуй ещё раз.");
      if (!env.TELEGRAM_CLIENT_SECRET) throw new Error("На сервере не настроен Telegram Client Secret.");
      const callback = url.origin + TELEGRAM_REDIRECT_PATH;
      const tokenResponse = await fetch(TELEGRAM_ISSUER + "/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Authorization": "Basic " + btoa(TELEGRAM_CLIENT_ID + ":" + env.TELEGRAM_CLIENT_SECRET) },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callback, client_id: TELEGRAM_CLIENT_ID, code_verifier: saved.verifier })
      });
      const tokenData = await tokenResponse.json();
      if (!tokenResponse.ok || !tokenData.id_token) throw new Error("Telegram не подтвердил авторизацию. Проверь Client Secret и Redirect URI.");
      const claims = await verifyTelegramIdToken(tokenData.id_token, saved.nonce);
      const telegramSub = String(claims.sub);
      // Telegram OIDC "sub" is not the Bot API user ID. The numeric "id"
      // claim (requested by the profile scope) is the same ID as message.from.id.
      const telegramId = String(claims.id || "");
      if (!/^[0-9]+$/.test(telegramId)) throw new Error("Telegram не вернул числовой ID профиля. Повтори вход через Telegram.");
      // Match the Bot API ID saved when the user linked Telegram to their Google profile.
      await ensureTelegramLinkTables(env.DB);
      await ensureUserBanColumns(env.DB);
      const linkedAccount = await one(env.DB, "SELECT uid FROM telegram_user_links WHERE telegram_id = ? OR chat_id = ? LIMIT 1", telegramId, telegramId).catch(() => null);
      const identity = {
        uid: linkedAccount?.uid || ("telegram:" + telegramSub), email: "",
        name: String(claims.name || claims.preferred_username || ("Игрок " + telegramSub.slice(-5))).trim().slice(0, 80),
        photo: String(claims.picture || "").slice(0, 1000)
      };
      const existing = await one(env.DB, "SELECT uid FROM users WHERE uid = ?", identity.uid);
      // Telegram is a single sign-in/sign-up flow: reuse an existing account or create it on first authorization.
      if (!existing) {
        const duplicate = await one(env.DB, "SELECT uid FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) LIMIT 1", identity.name);
        if (duplicate) throw new Error("Ник из Telegram уже занят. Измени имя пользователя в Telegram и повтори регистрацию.");
        await ensureInitialEloMigration(env.DB);
        await ensureUser(env.DB, identity);
      }
      const user = await one(env.DB, "SELECT is_banned, ban_reason FROM users WHERE uid = ?", identity.uid);
      if (user?.is_banned) throw new Error("Аккаунт заблокирован. Причина: " + (String(user.ban_reason || "").trim() || "Причина не указана администрацией"));
      const sessionToken = randomToken(48), tokenHash = await sha256Base64Url(sessionToken);
      const expiresAt = Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30;
      await run(env.DB, "INSERT INTO auth_sessions(token_hash,uid,provider,expires_at) VALUES(?,?,'telegram',?)", tokenHash, identity.uid, expiresAt);
      const cookie = TELEGRAM_SESSION_COOKIE + "=" + encodeURIComponent(sessionToken) + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + (60 * 60 * 24 * 30);
      if (saved.referral_code) failUrl.searchParams.set("ref", saved.referral_code);
      return redirectTo(failUrl.toString(), cookie);
    } catch (e) {
      failUrl.searchParams.set("telegram_error", String(e?.message || "Не удалось войти через Telegram").slice(0, 240));
      return redirectTo(failUrl.toString());
    }
  }

  if (path === "/api/telegram/webhook" && method === "POST") {
    if(!env.TELEGRAM_BOT_TOKEN)return error("Telegram Bot Token не настроен.",503);
    if(request.headers.get("X-Telegram-Bot-Api-Secret-Token")!==await telegramWebhookSecret(env.TELEGRAM_BOT_TOKEN))return error("Webhook signature invalid",403);
    await ensureTelegramLinkTables(env.DB);
    const update=await body(request),message=update?.message,chatId=message?.chat?.id,telegramId=message?.from?.id,command=String(message?.text||"").trim();
    if(chatId&&command.startsWith("/start")){
      const match=command.match(/^\/start(?:@\w+)?\s+link_([A-Za-z0-9_-]{20,50})$/);
      if(!match)await sendTelegramMessage(env,chatId,"Привет! Чтобы привязать Telegram к своему аккаунту, открой GhostPlay → Профиль → Настройки → Аккаунт и вход → Привязать Telegram.");
      else{
        const code=match[1],hash=await sha256Base64Url(code),now=Math.floor(Date.now()/1000);
        const saved=await one(env.DB,"SELECT uid FROM telegram_link_codes WHERE code_hash=? AND expires_at>?",hash,now);
        if(!saved)await sendTelegramMessage(env,chatId,"Ссылка привязки устарела или уже использована. Создай новую в настройках GhostPlay.");
        else{
          const occupied=await one(env.DB,"SELECT uid FROM telegram_user_links WHERE (telegram_id=? OR chat_id=?) AND uid<>?",String(telegramId||chatId),String(chatId),saved.uid);
          if(occupied)await sendTelegramMessage(env,chatId,"Этот Telegram уже привязан к другому аккаунту GhostPlay. Сначала отвяжи его от того аккаунта.");
          else{
            await run(env.DB,"DELETE FROM telegram_link_codes WHERE code_hash=?",hash);
            await run(env.DB,"INSERT INTO telegram_user_links(uid,chat_id,username,telegram_id,linked_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET chat_id=excluded.chat_id,telegram_id=excluded.telegram_id,username=excluded.username,linked_at=CURRENT_TIMESTAMP",saved.uid,String(chatId),String(message.from?.username||""),String(telegramId||chatId));
            await sendTelegramMessage(env,chatId,"✅ Telegram успешно привязан к твоему аккаунту GhostPlay! Теперь уведомления сайта будут приходить сюда.");
          }
        }
      }
    }
    return response({ok:true});
  }

  // Temporary safe diagnostic: compare the Worker secret with the public Firebase Web config key.
  // Never returns either key; only reports equality and the outcome of an invalid-token probe.
  if (path === "/api/diagnostics/firebase-key" && method === "GET") {
    const webConfigKey = "AIzaSyAFX7IGzwx215uD2OcBM_5Or0V2jb4TCTo";
    const dedicatedSecretPresent = Boolean(env.FIREBASE_AUTH_API_KEY);
    const fallbackSecretPresent = Boolean(env.FIREBASE_API_KEY);
    const selectedKeySource = dedicatedSecretPresent ? "FIREBASE_AUTH_API_KEY" : fallbackSecretPresent ? "FIREBASE_API_KEY" : "missing";
    const firebaseApiKey = env.FIREBASE_AUTH_API_KEY || env.FIREBASE_API_KEY;
    if (!firebaseApiKey) return response({ ok: false, code: "MISSING_FIREBASE_AUTH_API_KEY", dedicatedSecretPresent, fallbackSecretPresent, selectedKeySource }, 503);
    const probeKey = async key => {
      try {
        const probe = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ idToken: "ghostplay-diagnostic-invalid-token" })
          }
        );
        const payload = await probe.json().catch(() => ({}));
        const code = payload?.error?.message || "UNKNOWN_ERROR";
        const details = Array.isArray(payload?.error?.details)
          ? payload.error.details.map(item => ({
              type: item?.["@type"] || "",
              reason: item?.reason || "",
              domain: item?.domain || "",
              metadata: item?.metadata && typeof item.metadata === "object"
                ? Object.fromEntries(Object.entries(item.metadata).filter(([name]) =>
                    ["service", "consumer", "methodName", "apiName", "resource"].includes(name)
                  ))
                : {}
            }))
          : [];
        return { httpStatus: probe.status, code, accepted: probe.status === 400 && code === "INVALID_ID_TOKEN", googleDetails: details };
      } catch {
        return { httpStatus: 0, code: "IDENTITY_TOOLKIT_UNREACHABLE", accepted: false, googleDetails: [] };
      }
    };
    const workerKey = await probeKey(firebaseApiKey);
    const webKey = await probeKey(webConfigKey);
    const matchesWebConfig = firebaseApiKey === webConfigKey;
    console.info("Firebase API key comparison", JSON.stringify({
      workerKeyMatchesWebConfig: matchesWebConfig,
      workerKey: { httpStatus: workerKey.httpStatus, code: workerKey.code, accepted: workerKey.accepted },
      webConfigKey: { httpStatus: webKey.httpStatus, code: webKey.code, accepted: webKey.accepted }
    }));
    return response({
      ok: workerKey.accepted,
      workerKeyMatchesWebConfig: matchesWebConfig,
      dedicatedSecretPresent,
      fallbackSecretPresent,
      selectedKeySource,
      workerKey,
      webConfigKey: webKey,
      diagnosis: workerKey.accepted
        ? "Worker key accepted by Identity Toolkit."
        : webKey.accepted
          ? "The Firebase Web config key works, but the Worker secret is different or restricted."
          : "Both keys are rejected; inspect the Firebase Web key's project/API restrictions and project service configuration."
    }, 200);
  }

  if (path === "/api/auth/session" && method === "GET") {
    const checked = await authenticate(request, env);
    if (checked.error) return response({ ok: true, authenticated: false });
    await ensureUserBanColumns(env.DB);
    const user = await one(env.DB, "SELECT uid, username, photo_url, is_banned, ban_reason FROM users WHERE uid = ?", checked.identity.uid);
    if (user?.is_banned) return error("Аккаунт заблокирован. Причина: " + (String(user.ban_reason || "").trim() || "Причина не указана администрацией"), 403);
    return response({ ok: true, authenticated: !!user, user: user ? { uid: user.uid, username: user.username, photo_url: user.photo_url, provider: checked.provider || "firebase" } : null });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const sessionToken = readCookie(request, TELEGRAM_SESSION_COOKIE);
    if (sessionToken) {
      await ensureTelegramTables(env.DB);
      await run(env.DB, "DELETE FROM auth_sessions WHERE token_hash = ?", await sha256Base64Url(sessionToken));
    }
    const result = response({ ok: true });
    result.headers.append("Set-Cookie", TELEGRAM_SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
    return result;
  }


  // Сначала отдаём статические страницы сайта: для загрузки HTML/CSS/JS
  // не требуется доступ к D1. Проверка базы нужна только API-маршрутам.
  if (!path.startsWith("/api/")) {
    if (!env.ASSETS) {
      return error("ASSETS binding не настроен", 500);
    }

    const assetResponse = await env.ASSETS.fetch(request);
    const assetHeaders = new Headers(assetResponse.headers);
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) assetHeaders.set(key, value);
    // Keep the application shell fresh on mobile Safari after deployments.
    if ((assetHeaders.get("Content-Type") || "").includes("text/html")) {
      assetHeaders.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
      assetHeaders.set("CDN-Cache-Control", "no-store");
      assetHeaders.set("Cloudflare-CDN-Cache-Control", "no-store");
      assetHeaders.set("Pragma", "no-cache");
      assetHeaders.set("Expires", "0");
      // A per-response nonce allows the app's required inline Firebase/bootstrap
      // scripts without enabling script-src 'unsafe-inline'.
      const nonceBytes = new Uint8Array(18);
      crypto.getRandomValues(nonceBytes);
      const nonce = btoa(String.fromCharCode(...nonceBytes));
      assetHeaders.set("Content-Security-Policy", assetHeaders.get("Content-Security-Policy").replace("script-src 'self'", "script-src 'self' 'nonce-" + nonce + "'"));
      const nonceResponse = new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers: assetHeaders
      });
      return new HTMLRewriter()
        .on("script", { element(element) { element.setAttribute("nonce", nonce); } })
        .transform(nonceResponse);
    }
    return new Response(assetResponse.body, {
      status: assetResponse.status,
      statusText: assetResponse.statusText,
      headers: assetHeaders
    });
  }

  if (!env.DB) {
    return error("D1 binding DB не настроен", 500);
  }

  if (path === "/api/health" && method === "GET") {
    return response({
      ok: true,
      service: "GhostPlay",
      firebaseConfigured: !!env.FIREBASE_API_KEY,
      telegramConfigured: !!env.TELEGRAM_BOT_TOKEN,
      telegramBotConfigured: !!env.TELEGRAM_BOT_TOKEN,
      telegramLoginConfigured: !!env.TELEGRAM_CLIENT_SECRET,
      databaseConfigured: !!env.DB,
      projectConfigured: !!env.FIREBASE_PROJECT_ID
    });
  }

  if (path === "/api/stats" && method === "GET") {
    return response({
      ok: true,
      ...(await stats(env.DB))
    });
  }

  // Публичные списки сообщества: только ник, аватар и рейтинг.
  if (path === "/api/community/users" && method === "GET") {
    const online = await all(env.DB, `
      SELECT uid, username, photo_url
      FROM users
      WHERE is_banned = 0
        AND last_seen >= datetime('now', '-90 seconds')
      ORDER BY last_seen DESC
      LIMIT 100
    `);
    const registered = await all(env.DB, `
      SELECT uid, username, photo_url
      FROM users
      WHERE is_banned = 0
      ORDER BY rowid DESC
      LIMIT 100
    `);
    return response({ok:true,online,registered});
  }

  // Публичная форма поддержки доступна до входа/регистрации.
  if (path === "/api/support" && method === "POST") {
    const data = await body(request);
    if (String(data.website || "").trim()) return response({ok:true});
    const ipLimit = await enforceIpRateLimit(env.DB, request, "support", 5, 600);
    if (ipLimit) return error(ipLimit, 429);
    const topic = String(data.topic || "Ошибка на сайте").trim().slice(0,100);
    const message = String(data.message || "").trim().slice(0,2000);
    const contact = String(data.contact || "").trim().slice(0,120);
    const sender = String(data.name || "").trim().slice(0,80) || "Гость";
    if (message.length < 10) return error("Опиши проблему подробнее (минимум 10 символов).");
    await run(env.DB, "CREATE TABLE IF NOT EXISTS support_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const recent = await one(env.DB, "SELECT COUNT(*) AS count FROM support_requests WHERE created_at >= datetime('now','-10 minutes') AND contact = ?", contact || "—");
    if (recent && Number(recent.count) >= 3) return error("Слишком много обращений. Попробуй позже.", 429);
    await run(env.DB, "INSERT INTO support_requests(name,contact,topic,message) VALUES(?,?,?,?)", sender, contact, topic, message);
    return response({ok:true});
  }


  if(path.startsWith("/api/admin/shop/")){
    const a=await requireAdmin(request,env);if(a.response)return a.response;if(method!=="GET"&&method!=="HEAD"){const origin=request.headers.get("Origin")||"";if(!ALLOWED_ORIGINS.has(origin))return error("Запрос отклонён: недоверенный источник.",403)}const db=env.DB;await ensureShopTables(db);
    if(path==="/api/admin/shop/products"&&method==="GET")return response({ok:true,products:await all(db,"SELECT * FROM gp_shop_products ORDER BY id DESC")});
    if(path==="/api/admin/shop/products"&&method==="POST"){
      const d=await body(request),id=Math.floor(Number(d.id||0)),game=String(d.game||""),title=String(d.title||"").trim().slice(0,100),category=String(d.category||"").trim().slice(0,60),description=String(d.description||"").trim().slice(0,500),price=Math.floor(Number(d.price_rub)),stock=Number(d.stock)>0?1:0,servers=shopServers(d.servers).join(", ").slice(0,500),img=String(d.image_data||""),funpay=String(d.funpay_url||"").trim().slice(0,500),active=d.active===false||d.active===0?0:1;
      if(!["standoff2","oxide","metro_royale"].includes(game))return error("Магазин недоступен для этой игры");
      if(title.length<2||!category||!Number.isInteger(price)||price<1||price>10000000)return error("Проверь название, категорию и цену");
      if(game==="oxide"&&!servers)return error("Для Oxide укажи доступные серверы");
      let parsed;try{parsed=new URL(funpay)}catch(_){return error("Укажи корректную ссылку на лот FunPay")}
      if(parsed.protocol!=="https:"||!(parsed.hostname==="funpay.com"||parsed.hostname.endsWith(".funpay.com")))return error("Ссылка должна вести на HTTPS-страницу funpay.com");
      if(img&&!shopImageValid(img,false))return error("Изображение товара не прошло проверку или слишком большое");
      if(id){if(!await one(db,"SELECT id FROM gp_shop_products WHERE id=?",id))return error("Товар не найден",404);await run(db,"UPDATE gp_shop_products SET game=?,title=?,category=?,description=?,price_rub=?,stock=?,servers=?,funpay_url=?,image_data=CASE WHEN ?='' THEN image_data ELSE ? END,active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",game,title,category,description,price,stock,servers,funpay,img,img,active,id)}
      else{if(!shopImageValid(img,true))return error("Добавь изображение товара");await run(db,"INSERT INTO gp_shop_products(game,title,category,description,price_rub,stock,servers,image_data,funpay_url,active) VALUES(?,?,?,?,?,?,?,?,?,?)",game,title,category,description,price,stock,servers,img,funpay,active)}
      return response({ok:true});
    }
    if(path==="/api/admin/shop/products/delete"&&method==="POST"){const d=await body(request),id=Math.floor(Number(d.id));if(!id)return error("Некорректный товар");await run(db,"DELETE FROM gp_shop_products WHERE id=?",id);return response({ok:true})}
    return error("Маршрут витрины не найден",404);
  }
// GhostPlay platform v2 admin API. Every route is authorized independently on the server.
  if (path.startsWith("/api/v2/admin/")) {
    const adminAuth = await requireAdmin(request, env);
    if (adminAuth.response) return adminAuth.response;
    const db = env.DB, adminUid = adminAuth.identity.uid;
    await ensurePlatformV2Tables(db);
    await run(db,"CREATE TABLE IF NOT EXISTS gp2_admin_audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,admin_uid TEXT NOT NULL,action TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    if(method==="POST")await run(db,"INSERT INTO gp2_admin_audit_log(admin_uid,action) VALUES(?,?)",adminUid,path);
    if(path==="/api/v2/admin/audit"&&method==="GET"){const items=await all(db,"SELECT a.id,a.action,a.created_at,u.username AS admin_name FROM gp2_admin_audit_log a LEFT JOIN users u ON u.uid=a.admin_uid ORDER BY a.id DESC LIMIT 200");return response({ok:true,items})}
    if(path==="/api/v2/admin/overview"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL,proof TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      const [users,online,active24h,tournaments,openTournaments,finishedTournaments,clans,clanMembers,pendingEntries,pendingReports,pendingTasks,totalGc]=await Promise.all([
        one(db,"SELECT COUNT(*) AS n FROM users WHERE is_banned=0"),
        one(db,"SELECT COUNT(*) AS n FROM users WHERE is_banned=0 AND last_seen>=datetime('now','-5 minutes')"),
        one(db,"SELECT COUNT(*) AS n FROM users WHERE is_banned=0 AND last_seen>=datetime('now','-1 day')"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_tournaments"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_tournaments WHERE status='open'"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_tournaments WHERE status='finished'"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_clans"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_clan_members"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_entries WHERE status='pending'"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_reports WHERE status='pending'"),
        one(db,"SELECT COUNT(*) AS n FROM gp2_bp_submissions WHERE status='pending'"),
        one(db,"SELECT COALESCE(SUM(coins),0) AS n FROM users")
      ]);
      return response({ok:true,stats:{users:Number(users?.n||0),online:Number(online?.n||0),active24h:Number(active24h?.n||0),tournaments:Number(tournaments?.n||0),openTournaments:Number(openTournaments?.n||0),finishedTournaments:Number(finishedTournaments?.n||0),clans:Number(clans?.n||0),clanMembers:Number(clanMembers?.n||0),pendingEntries:Number(pendingEntries?.n||0),pendingReports:Number(pendingReports?.n||0),pendingTasks:Number(pendingTasks?.n||0),totalGc:Number(totalGc?.n||0)}});
    }
    if(path==="/api/v2/admin/user-reports"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS gp_user_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,reporter_uid TEXT NOT NULL,target_uid TEXT NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',admin_note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT)");
      const items=await all(db,"SELECT r.*,a.username AS reporter_name,t.username AS target_name FROM gp_user_reports r LEFT JOIN users a ON a.uid=r.reporter_uid LEFT JOIN users t ON t.uid=r.target_uid ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END,r.id DESC LIMIT 300");
      return response({ok:true,items});
    }
    if(path==="/api/v2/admin/user-reports/review"&&method==="POST"){
      const d=await body(request),id=Number(d.id),decision=String(d.decision||""),note=String(d.admin_note||"").trim().slice(0,500);
      if(!Number.isInteger(id)||id<1||!["resolved","dismissed"].includes(decision))return error("Некорректное решение");
      const report=await one(db,"SELECT * FROM gp_user_reports WHERE id=? AND status='pending'",id);if(!report)return error("Жалоба уже обработана",404);
      const changed=await run(db,"UPDATE gp_user_reports SET status=?,admin_note=?,reviewed_at=CURRENT_TIMESTAMP,reviewed_by=? WHERE id=? AND status='pending'",decision,note,adminUid,id);if(!changed.meta?.changes)return error("Жалоба уже обработана",409);
      await notifyUser(db,env,report.reporter_uid,decision==="resolved"?"Жалоба рассмотрена":"Жалоба закрыта",decision==="resolved"?"Администрация рассмотрела твою жалобу.":"Администрация закрыла жалобу без дальнейших действий.");
      return response({ok:true,status:decision});
    }
    if (path === "/api/v2/admin/queue" && method === "GET") {
      const media = await all(db, "SELECT s.id,s.uid,u.username,'media' AS kind,s.platform,s.url,s.comment,s.created_at FROM gp2_media s LEFT JOIN users u ON u.uid=s.uid WHERE s.status='pending' ORDER BY s.id DESC LIMIT 100");
      const tasks = await all(db, "SELECT s.id,s.uid,u.username,'battlepass' AS kind,t.title,s.proof,s.created_at FROM gp2_bp_submissions s JOIN gp2_bp_tasks t ON t.id=s.task_id LEFT JOIN users u ON u.uid=s.uid WHERE s.status='pending' ORDER BY s.id DESC LIMIT 100");
      const proofs = await all(db, "SELECT e.id,e.uid,u.username,'tournament' AS kind,t.title,e.proof,e.created_at FROM gp2_tournament_entries e JOIN gp2_tournaments t ON t.id=e.tournament_id LEFT JOIN users u ON u.uid=e.uid WHERE e.status='pending' ORDER BY e.id DESC LIMIT 100");
      const withdrawals = await all(db, "SELECT w.id,w.uid,u.username,'withdrawal' AS kind,CAST(w.amount AS TEXT) AS title,w.details AS proof,w.created_at FROM wallet_withdrawals w LEFT JOIN users u ON u.uid=w.uid WHERE w.status='pending' ORDER BY w.id DESC LIMIT 100");
      const reports = await all(db, "SELECT r.id,p.uid,u.username,'lft' AS kind,p.contact AS title,r.reason AS proof,r.created_at FROM gp2_lft_reports r JOIN gp2_lft p ON p.id=r.profile_id LEFT JOIN users u ON u.uid=p.uid WHERE r.status='pending' ORDER BY r.id DESC LIMIT 100");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_match_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,game TEXT NOT NULL,opponent TEXT NOT NULL,score TEXT NOT NULL,proof_ss TEXT NOT NULL,proof_ms TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      const matchReports=await all(db,"SELECT r.id,r.uid,u.username,'match' AS kind,r.game AS title,r.opponent,r.score,r.proof_ss AS proof,r.proof_ms,r.created_at FROM gp2_match_reports r LEFT JOIN users u ON u.uid=r.uid WHERE r.status='pending' ORDER BY r.id DESC LIMIT 100");
      return response({ok:true,items:[...media,...tasks,...proofs,...withdrawals,...reports,...matchReports].sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)))});
    }
    if (path === "/api/v2/admin/tasks" && method === "GET") {
      const tasks=await all(db,"SELECT * FROM gp2_bp_tasks ORDER BY active DESC,id DESC LIMIT 200");
      return response({ok:true,tasks});
    }
    if (path === "/api/v2/admin/tasks/update" && method === "POST") {
      const d=await body(request),id=Number(d.id),title=String(d.title||"").trim().slice(0,100),description=String(d.description||"").trim().slice(0,1000),actionUrl=String(d.action_url||"").trim().slice(0,1000),game=String(d.game||"all"),reward=Math.floor(Number(d.reward));
      if(!Number.isInteger(id)||id<1||title.length<3||description.length<5)return error("Проверь данные задания");
      let parsedAction;try{parsedAction=new URL(actionUrl)}catch{return error("Укажи ссылку для выполнения задания");}
      if(parsedAction.protocol!=="https:")return error("Ссылка на задание должна начинаться с https://");
      if(!["all","standoff2","oxide","brawlstars","metro_royale"].includes(game)||!Number.isInteger(reward)||reward<1||reward>500)return error("Проверь игру и награду");
      const r=await run(db,"UPDATE gp2_bp_tasks SET title=?,description=?,action_url=?,game=?,reward=? WHERE id=?",title,description,actionUrl,game,reward,id);
      if(!r.meta?.changes)return error("Задание не найдено");
      return response({ok:true});
    }
    if (path === "/api/v2/admin/tasks/delete" && method === "POST") {
      const d=await body(request),id=Number(d.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректное задание");
      const task=await one(db,"SELECT id FROM gp2_bp_tasks WHERE id=?",id);
      if(!task)return error("Задание не найдено",404);
      await db.batch([
        db.prepare("DELETE FROM gp2_bp_submissions WHERE task_id=?").bind(id),
        db.prepare("DELETE FROM gp2_bp_tasks WHERE id=?").bind(id)
      ]);
      return response({ok:true,deleted:true});
    }
    if (path === "/api/v2/admin/tasks/deactivate" && method === "POST") {
      const d=await body(request),id=Number(d.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректное задание");
      const r=await run(db,"UPDATE gp2_bp_tasks SET active=0 WHERE id=? AND active=1",id);
      if(!r.meta?.changes)return error("Задание уже отключено или не найдено");
      return response({ok:true});
    }
    if (path === "/api/v2/admin/tasks" && method === "POST") {
      const d=await body(request),title=String(d.title||"").trim().slice(0,100),description=String(d.description||"").trim().slice(0,1000),actionUrl=String(d.action_url||"").trim().slice(0,1000),game=String(d.game||"all"),reward=Math.floor(Number(d.reward)),track=d.track==="premium"?"premium":"free";
      if(title.length<3||description.length<5)return error("Укажи название и описание задания");
      let parsedAction;try{parsedAction=new URL(actionUrl)}catch{return error("Укажи ссылку для выполнения задания");}
      if(parsedAction.protocol!=="https:")return error("Ссылка на задание должна начинаться с https://");
      if(!["all","standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Неизвестная игра");
      if(!Number.isInteger(reward)||reward<1||reward>500)return error("Награда должна быть от 1 до 500 GC");
      const r=await run(db,"INSERT INTO gp2_bp_tasks(title,description,action_url,game,reward,active,created_by,track) VALUES(?,?,?,?,?,1,?,?)",title,description,actionUrl,game,reward,adminUid,track);
      return response({ok:true,id:r.meta?.last_row_id});
    }
    if(path==="/api/v2/admin/tournaments/edit"&&method==="POST"){
      const d=await body(request),id=Number(d.id),title=String(d.title||"").trim().slice(0,100),coverData=String(d.cover_data||"");
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      if(title.length<3)return error("Название турнира слишком короткое");
      if(coverData&&(coverData.length>1500000||!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(coverData)))return error("Обложка должна быть JPG, PNG или WebP и не превышать 1,5 МБ после сжатия");
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN cover_data TEXT NOT NULL DEFAULT ''")}catch(e){}
      const exists=await one(db,"SELECT id FROM gp2_tournaments WHERE id=?",id);if(!exists)return error("Турнир не найден",404);
      await run(db,"UPDATE gp2_tournaments SET title=?,cover_data=? WHERE id=?",title,coverData,id);
      return response({ok:true,id,title});
    }
    if (path === "/api/v2/admin/tournaments" && method === "GET") {
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN winners_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      const rows=await all(db,"SELECT t.*,(SELECT COUNT(*) FROM gp2_tournament_entries e WHERE e.tournament_id=t.id AND e.status IN ('approved','pending')) AS players FROM gp2_tournaments t ORDER BY t.id DESC LIMIT 200");
      const items=await Promise.all(rows.map(async t=>{let ids=[];try{ids=JSON.parse(t.winners_json||"[]")}catch(e){}const winners=ids.length?await all(db,"SELECT uid,username FROM users WHERE uid IN ("+ids.map(()=>"?").join(",")+")",...ids):[];const ordered=ids.map(uid=>winners.find(x=>x.uid===uid)).filter(Boolean);return {...t,winners:ordered,status_label:t.status==="open"?"Регистрация открыта":t.status==="active"?"Идёт турнир":"Завершён"};}));
      return response({ok:true,items});
    }
    if (path === "/api/v2/admin/tournaments/entries" && method === "GET") {
      const id=Number(url.searchParams.get("id"));if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const exists=await one(db,"SELECT id FROM gp2_tournaments WHERE id=?",id);if(!exists)return error("Турнир не найден",404);
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN roster_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN clan_id INTEGER")}catch(e){}
      const items=await all(db,"SELECT e.uid,e.status,e.proof,e.created_at,e.roster_json,COALESCE(c.name,u.username) AS username FROM gp2_tournament_entries e JOIN users u ON u.uid=e.uid LEFT JOIN gp2_clans c ON c.id=e.clan_id WHERE e.tournament_id=? AND e.status IN ('approved','pending') ORDER BY e.id ASC",id);
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL,proof TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      const reports=await all(db,"SELECT r.*,u.username FROM gp2_tournament_reports r JOIN users u ON u.uid=r.uid WHERE r.tournament_id=? ORDER BY r.id DESC LIMIT 300",id);
      return response({ok:true,items:items.map(e=>{let roster=[];try{roster=JSON.parse(e.roster_json||"[]")}catch(err){}return {...e,roster};}),reports});
    }
    if(path==="/api/v2/admin/tournaments/bracket"&&method==="POST"){
      const d=await body(request),id=Number(d.id);if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");
      const tournament=await one(db,"SELECT id,title,status FROM gp2_tournaments WHERE id=?",id);if(!tournament)return error("Турнир не найден",404);if(tournament.status!=="open")return error("Сетка уже создана или турнир закрыт",409);
      const existing=await one(db,"SELECT id FROM gp2_tournament_matches WHERE tournament_id=? LIMIT 1",id);if(existing)return error("Сетка этого турнира уже создана",409);
      const entries=await all(db,"SELECT uid FROM gp2_tournament_entries WHERE tournament_id=? AND status='approved' ORDER BY id ASC",id);if(entries.length<2)return error("Для сетки нужны минимум два одобренных участника");
      let matchNo=1;for(let i=0;i<entries.length;i+=2){const a=entries[i]?.uid,b=entries[i+1]?.uid||null;if(!a)continue;await run(db,"INSERT INTO gp2_tournament_matches(tournament_id,round_no,match_no,uid_a,uid_b,status,winner_uid) VALUES(?,1,?,?,?, ?,?)",id,matchNo++,a,b,b?"waiting":"completed",b?null:a)}
      await run(db,"UPDATE gp2_tournaments SET status='active' WHERE id=?",id);
      for(const entry of entries)await notifyUser(db,env,entry.uid,"Сетка турнира готова","Открой турнир GhostPlay, чтобы увидеть соперника и договориться о времени матча.");
      return response({ok:true,matches:Math.ceil(entries.length/2),participants:entries.length});
    }
    if(path==="/api/v2/admin/tournaments/report-review"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL,proof TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      const d=await body(request),id=Number(d.id),decision=String(d.decision||""),reason=String(d.reason||"").trim().slice(0,500);
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const report=await one(db,"SELECT * FROM gp2_tournament_reports WHERE id=? AND status='pending'",id);if(!report)return error("Отчёт уже проверен",409);
      const r=await run(db,"UPDATE gp2_tournament_reports SET status=?,reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'",decision,reason,id);if(!r.meta?.changes)return error("Отчёт уже проверен",409);
      const title=decision==="approved"?"Счёт матча подтверждён":"Счёт матча отклонён";
      const message=decision==="approved"?"Администрация подтвердила твой результат («"+report.score+"»). Ты проходишь дальше.":"Результат («"+report.score+"») не подтверждён."+(reason?" Причина: "+reason:"");
      await notifyUser(db,env,report.uid,title,message);
      if(decision==="approved"){
        await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");
        const match=await one(db,"SELECT * FROM gp2_tournament_matches WHERE tournament_id=? AND status='waiting' AND (uid_a=? OR uid_b=?) ORDER BY round_no DESC,match_no LIMIT 1",report.tournament_id,report.uid,report.uid);
        if(match){
          await run(db,"UPDATE gp2_tournament_matches SET status='completed',winner_uid=?,score=? WHERE id=? AND status='waiting'",report.uid,report.score,match.id);
          const left=await one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_matches WHERE tournament_id=? AND round_no=? AND status='waiting'",match.tournament_id,match.round_no);
          if(Number(left?.n||0)===0){
            const winners=await all(db,"SELECT winner_uid FROM gp2_tournament_matches WHERE tournament_id=? AND round_no=? AND winner_uid IS NOT NULL ORDER BY match_no",match.tournament_id,match.round_no);
            const ids=winners.map(x=>String(x.winner_uid)).filter(Boolean);
            if(ids.length===1){
              await run(db,"UPDATE gp2_tournaments SET status='finished',winners_json=? WHERE id=?",JSON.stringify(ids),match.tournament_id);
              const champion=await one(db,"SELECT clan_id FROM gp2_tournament_entries WHERE tournament_id=? AND uid=? AND status='approved'",match.tournament_id,ids[0]);
              const clanId=Number(champion?.clan_id||0);if(clanId){await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_progress(clan_id INTEGER PRIMARY KEY,xp INTEGER NOT NULL DEFAULT 0,tournament_wins INTEGER NOT NULL DEFAULT 0,podiums INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_tournament_awards(tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,rank INTEGER NOT NULL,xp INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,clan_id))");const award=await run(db,"INSERT OR IGNORE INTO gp2_clan_tournament_awards(tournament_id,clan_id,rank,xp) VALUES(?,?,1,200)",match.tournament_id,clanId);if(award.meta?.changes)await run(db,"INSERT INTO gp2_clan_progress(clan_id,xp,tournament_wins,podiums) VALUES(?,200,1,1) ON CONFLICT(clan_id) DO UPDATE SET xp=xp+200,tournament_wins=tournament_wins+1,podiums=podiums+1,updated_at=CURRENT_TIMESTAMP",clanId)}
              await notifyUser(db,env,ids[0],"Ты стал чемпионом турнира!","Администратор подтвердил решающий матч. Поздравляем с победой!");
            }else if(ids.length>1){
              const nextRound=match.round_no+1;let no=1;
              for(let i=0;i<ids.length;i+=2){const a=ids[i],b=ids[i+1]||null;await run(db,"INSERT OR IGNORE INTO gp2_tournament_matches(tournament_id,round_no,match_no,uid_a,uid_b,status,winner_uid) VALUES(?,?,?,?,?,?,?)",match.tournament_id,nextRound,no++,a,b,b?"waiting":"completed",b?null:a)}
              for(const id of ids)await notifyUser(db,env,id,"Ты прошёл в следующий раунд!","Твой следующий соперник уже определён. Открой турнир, чтобы договориться о времени.");
            }
          }
        }
      }
      return response({ok:true,status:decision});
    }
    if (path === "/api/v2/admin/tournaments/results" && method === "POST") {
      const d=await body(request),id=Number(d.id),winners=Array.isArray(d.winners)?d.winners.map(x=>String(x)).filter(Boolean):[];
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      if(!winners.length||winners.length>3||new Set(winners).size!==winners.length)return error("Выбери от одного до трёх разных победителей");
      const tournament=await one(db,"SELECT id,status FROM gp2_tournaments WHERE id=?",id);if(!tournament)return error("Турнир не найден",404);if(tournament.status==="finished")return error("Результаты этого турнира уже сохранены",409);
      const valid=await all(db,"SELECT uid FROM gp2_tournament_entries WHERE tournament_id=? AND status='approved' AND uid IN ("+winners.map(()=>"?").join(",")+")",id,...winners);
      if(valid.length!==winners.length)return error("Победителями можно назначить только одобренных участников");
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN winners_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      await run(db,"UPDATE gp2_tournaments SET winners_json=?,status='finished' WHERE id=?",JSON.stringify(winners),id);
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_progress(clan_id INTEGER PRIMARY KEY,xp INTEGER NOT NULL DEFAULT 0,tournament_wins INTEGER NOT NULL DEFAULT 0,podiums INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_tournament_awards(tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,rank INTEGER NOT NULL,xp INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,clan_id))");
      const awardXp=[200,100,50];
      for(let index=0;index<winners.length;index++){
        const entry=await one(db,"SELECT clan_id FROM gp2_tournament_entries WHERE tournament_id=? AND uid=? AND status='approved'",id,winners[index]);
        const clanId=Number(entry?.clan_id||0);if(!clanId)continue;
        const rank=index+1,xp=awardXp[index]||0;
        const inserted=await run(db,"INSERT OR IGNORE INTO gp2_clan_tournament_awards(tournament_id,clan_id,rank,xp) VALUES(?,?,?,?)",id,clanId,rank,xp);
        if(inserted.meta?.changes)await run(db,"INSERT INTO gp2_clan_progress(clan_id,xp,tournament_wins,podiums) VALUES(?,?,?,1) ON CONFLICT(clan_id) DO UPDATE SET xp=xp+excluded.xp,tournament_wins=tournament_wins+excluded.tournament_wins,podiums=podiums+1,updated_at=CURRENT_TIMESTAMP",clanId,xp,rank===1?1:0);
      }
      return response({ok:true,winners});
    }
    if (path === "/api/v2/admin/tournaments/delete" && method === "POST") {
      const d=await body(request),id=Number(d.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const tournament=await one(db,"SELECT id,title FROM gp2_tournaments WHERE id=?",id);
      if(!tournament)return error("Турнир не найден",404);
      await db.batch([
        db.prepare("DELETE FROM gp2_tournament_entries WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM gp2_tournaments WHERE id=?").bind(id)
      ]);
      return response({ok:true,deleted:true,title:tournament.title});
    }
    if (path === "/api/v2/admin/tournaments" && method === "POST") {
      const d=await body(request),title=String(d.title||"").trim().slice(0,100),game=String(d.game||""),mode=String(d.mode||"1x1"),prize=String(d.prize||"").trim().slice(0,100),prizeRub=Math.floor(Number(d.prize_rub||0)),rules=String(d.rules||"").trim().slice(0,4000),slots=Math.floor(Number(d.slots||16)),coverData=String(d.cover_data||"");let sponsors=[];try{sponsors=String(d.sponsors||"").split(String.fromCharCode(10)).map(x=>x.trim()).filter(Boolean).map((url,index)=>({name:"Спонсор "+(index+1),url:url.slice(0,500)}))}catch(e){return error("Проверь ссылки спонсоров")}if(sponsors.length>10||sponsors.some(s=>{try{const u=new URL(s.url);return u.protocol!=="https:"||!u.hostname}catch(e){return true}}))return error("Укажи корректные HTTPS-ссылки на спонсоров (каждая с новой строки)");
      if(title.length<3)return error("Название турнира слишком короткое");
      if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Неизвестная игра");
      if(!["1x1","2x2","5x5"].includes(mode))return error("Неизвестный формат");
      if(!Number.isInteger(slots)||slots<2||slots>256)return error("Количество слотов должно быть от 2 до 256");
      if(!Number.isInteger(prizeRub)||prizeRub<0||prizeRub>10000000)return error("Денежный приз должен быть от 0 до 10 000 000 ₽");
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN prize_rub INTEGER NOT NULL DEFAULT 0")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN cover_data TEXT NOT NULL DEFAULT ''")}catch(e){} try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN sponsors_json TEXT NOT NULL DEFAULT '[]'")}catch(e){} if(coverData&&(coverData.length>1500000||!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(coverData)))return error("Обложка должна быть JPG, PNG или WebP и не превышать 1,5 МБ после сжатия"); const r=await run(db,"INSERT INTO gp2_tournaments(title,game,mode,prize,prize_rub,rules,slots,cover_data,sponsors_json,status,created_by) VALUES(?,?,?,?,?,?,?,?,?, 'open', ?)",title,game,mode,prize,prizeRub,rules,slots,coverData,JSON.stringify(sponsors),adminUid);
      return response({ok:true,id:r.meta?.last_row_id});
    }
    if (path === "/api/v2/admin/review" && method === "POST") {
      const d=await body(request),kind=String(d.kind||""),id=Number(d.id),decision=String(d.decision||""),reason=String(d.reason||"").trim().slice(0,500),reward=Math.floor(Number(d.reward||0));
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      if(kind==="media"){
        if(decision==="approved"&&(!Number.isInteger(reward)||reward<0||reward>500))return error("Награда: от 0 до 500 GC");
        const item=await one(db,"SELECT * FROM gp2_media WHERE id=? AND status='pending'",id);if(!item)return error("Заявка уже обработана",409);
        const b=await db.batch([
          db.prepare("UPDATE gp2_media SET status=?,reward=?,reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(decision,decision==="approved"?reward:0,reason,id),
          db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND ?='approved' AND changes()>0").bind(reward,item.uid,decision),
          db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit','Награда за публикацию GhostPlay' WHERE changes()>0 AND ?='approved' AND ?>0").bind(item.uid,reward,decision,reward)
        ]);
        if(!b[0]?.meta?.changes)return error("Заявка уже обработана",409);
        await notifyUser(db,env,item.uid,decision==="approved"?"Видео одобрено":"Видео отклонено",decision==="approved"?"Начислено "+reward+" GC.":"Причина: "+(reason||"Не соответствует требованиям"));
        return response({ok:true});
      }
      if(kind==="battlepass"){
        const item=await one(db,"SELECT s.*,t.title,t.reward FROM gp2_bp_submissions s JOIN gp2_bp_tasks t ON t.id=s.task_id WHERE s.id=? AND s.status='pending'",id);if(!item)return error("Заявка уже обработана",409);
        const b=await db.batch([
          db.prepare("UPDATE gp2_bp_submissions SET status=?,reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(decision,reason,id),
          db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND ?='approved' AND changes()>0").bind(item.reward,item.uid,decision),
          db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit',? WHERE changes()>0 AND ?='approved'").bind(item.uid,item.reward,"Награда Battle Pass: "+item.title,decision)
        ]);
        if(!b[0]?.meta?.changes)return error("Заявка уже обработана",409);
        await notifyUser(db,env,item.uid,decision==="approved"?"Задание Battle Pass принято":"Задание Battle Pass отклонено",decision==="approved"?"Начислено "+item.reward+" GC.":"Причина: "+(reason||"Проверь требования задания"));
        return response({ok:true,reward:decision==="approved"?item.reward:0});
      }
      if(kind==="tournament"){
        const item=await one(db,"SELECT * FROM gp2_tournament_entries WHERE id=? AND status='pending'",id);if(!item)return error("Регистрация уже обработана",409);
        const r=await run(db,"UPDATE gp2_tournament_entries SET status=?,reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'",decision,reason,id);
        if(!r.meta?.changes)return error("Регистрация уже обработана",409);
        await notifyUser(db,env,item.uid,decision==="approved"?"Регистрация подтверждена":"Регистрация отклонена",decision==="approved"?"Ты допущен к турниру.":"Причина: "+(reason||"Проверь требования турнира"));
        return response({ok:true});
      }
      if(kind==="match"){
        const item=await one(db,"SELECT * FROM gp2_match_reports WHERE id=? AND status='pending'",id);if(!item)return error("Отчёт уже проверен",409);
        const changed=await run(db,"UPDATE gp2_match_reports SET status=?,reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'",decision,reason,id);if(!changed.meta?.changes)return error("Отчёт уже проверен",409);
        const names={standoff2:"Standoff 2",oxide:"Oxide: Survival Island",brawlstars:"Brawl Stars",metro_royale:"PUBG Mobile: Metro Royale"};
        await notifyUser(db,env,item.uid,decision==="approved"?"Отчёт о матче подтверждён":"Отчёт о матче отклонён",decision==="approved"?"Твой результат "+item.score+" против "+item.opponent+" ("+(names[item.game]||item.game)+") подтверждён администрацией.":"Отчёт о матче отклонён."+(reason?" Причина: "+reason:" Проверь скриншоты и данные матча."));
        return response({ok:true});
      }
      if(kind==="lft"){
        const report=await one(db,"SELECT profile_id FROM gp2_lft_reports WHERE id=? AND status='pending'",id);if(!report)return error("Жалоба уже обработана",409);
        await db.batch([db.prepare("UPDATE gp2_lft_reports SET status=? WHERE id=? AND status='pending'").bind(decision,id),db.prepare("UPDATE gp2_lft SET active=0 WHERE id=? AND ?='approved'").bind(report.profile_id,decision)]);
        return response({ok:true});
      }
      if(kind==="withdrawal"){
        const item=await one(db,"SELECT * FROM wallet_withdrawals WHERE id=? AND status='pending'",id);if(!item)return error("Заявка уже обработана",409);
        const b=await db.batch([
          db.prepare("UPDATE wallet_withdrawals SET status=? WHERE id=? AND status='pending'").bind(decision==="approved"?"approved":"rejected",id),
          db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND ?='rejected' AND changes()>0").bind(item.amount,item.uid,decision),
          db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit','Возврат по отклонённой заявке на вывод' WHERE changes()>0 AND ?='rejected'").bind(item.uid,item.amount,decision)
        ]);
        if(!b[0]?.meta?.changes)return error("Заявка уже обработана",409);
        await notifyUser(db,env,item.uid,decision==="approved"?"Вывод одобрен":"Вывод отклонён",decision==="approved"?"Заявка №"+id+" одобрена.":"GC возвращены на баланс. "+reason);
        return response({ok:true});
      }
      return error("Неизвестный тип заявки");
    }
    return error("Административный маршрут не найден",404);
  }

  // Проверка регистрации отделена от входа: этот маршрут не создаёт профиль.
  if (path === "/api/auth/status" && method === "GET") {
    const checked = await authenticate(request, env);
    if (checked.error) return error(checked.error, 401);
    await ensureUserBanColumns(env.DB);
    const registered = await one(env.DB, "SELECT uid, is_banned, ban_reason FROM users WHERE uid = ?", checked.identity.uid);
    if (registered?.is_banned) return error("Аккаунт заблокирован. Причина: " + (String(registered.ban_reason || "").trim() || "Причина не указана администрацией"), 403);
    return response({ ok: true, registered: !!registered, provider: checked.provider || "firebase" });
  }

  const adminApiRequest = path === "/api/admin" || path.startsWith("/api/admin/") || path === "/api/v2/admin" || path.startsWith("/api/v2/admin/");
  const auth = adminApiRequest ? await requireAdmin(request, env) : await requireUser(request, env);

  if (auth.response) return auth.response;

  if(path==="/api/community/search"&&method==="GET"){const q=String(url.searchParams.get("q")||"").trim().slice(0,40);if(q.length<2)return response({ok:true,users:[]});const like="%"+q+"%";const users=await all(env.DB,"SELECT uid,username,photo_url FROM users WHERE is_banned=0 AND username LIKE ? COLLATE NOCASE ORDER BY username COLLATE NOCASE LIMIT 30",like);return response({ok:true,users})}

  // CSRF-защита: браузерные изменения данных разрешены только с доверенных Origin.
  // Это особенно важно для Telegram-сессий, которые авторизуются HttpOnly-cookie.
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const origin = request.headers.get("Origin") || "";
    if (!ALLOWED_ORIGINS.has(origin)) {
      return error("Запрос отклонён: недоверенный источник.", 403);
    }
  }

  const db = env.DB;
  const uid = auth.identity.uid;
  const user = auth.user;
  // Protect all administrative APIs with the verified server-side admin allowlist.
  if ((path.startsWith("/api/admin/") || path.startsWith("/api/v2/admin/")) && !isAdmin(uid, env)) {
    return error("Недостаточно прав", 403);
  }
  if(path==="/api/ideas"&&method==="POST"){
    const data=await body(request),title=String(data.title||"").trim().slice(0,100),description=String(data.description||"").trim().slice(0,1500);
    if(title.length<4)return error("Название идеи должно содержать не менее 4 символов.");
    if(description.length<10)return error("Добавь немного подробностей (минимум 10 символов).");
    const limit=await enforceIpRateLimit(db,request,"ideas",5,3600);if(limit)return error(limit,429);
    await run(db,"CREATE TABLE IF NOT EXISTS idea_suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const recent=await one(db,"SELECT COUNT(*) AS count FROM idea_suggestions WHERE uid=? AND created_at>=datetime('now','-1 day')",uid);
    if(Number(recent?.count||0)>=5)return error("Можно отправить не более 5 идей за сутки.",429);
    await run(db,"INSERT INTO idea_suggestions(uid,title,description) VALUES(?,?,?)",uid,title,description);
    return response({ok:true});
  }

  // GhostPlay platform v2 user API.
  if (path.startsWith("/api/v2/")) {
    await ensurePlatformV2Tables(db);

    if(path==="/api/v2/lft/queue"&&method==="POST"){
      const d=await body(request),game=String(d.game||""),goal=String(d.goal||""),nickname=String(d.nickname||"").trim().slice(0,40),gameId=String(d.game_id||"").trim().slice(0,80),rank=String(d.rank||"").trim().slice(0,60),contact=String(d.contact||"").trim().slice(0,120),mic=d.mic==="1"||d.mic===1||d.mic===true,teammates=Math.floor(Number(d.teammates_count));
      const lftGoals={standoff2:["standoff_competitive","standoff_allies"],brawlstars:["brawl_showdown","brawl_brawlball","brawl_gemgrab","brawl_knockout","brawl_heist","brawl_aeroboy","brawl_brawlball5"],metro_royale:["metro_loot"],oxide:["oxide_raid","oxide_build","oxide_loot_help"]};if(!lftGoals[game]||!lftGoals[game].includes(goal))return error("Выбери доступную цель для этой игры");
      if(nickname.length<2||contact.length<2)return error("Укажи никнейм и контакт или код лобби");
      if(gameId.length<1)return error("Укажите игровой ID, чтобы продолжить");
      if(!Number.isInteger(teammates)||teammates<1||teammates>50)return error("Количество тиммейтов должно быть от 1 до 50");
      await run(db,"INSERT INTO gp2_lft_queue(uid,game,goal,nickname,game_id,rank,mic,contact,teammates_count,status,lobby_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'waiting',NULL,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET game=excluded.game,goal=excluded.goal,nickname=excluded.nickname,game_id=excluded.game_id,rank=excluded.rank,mic=excluded.mic,contact=excluded.contact,teammates_count=excluded.teammates_count,status='waiting',lobby_id=NULL,created_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP",uid,game,goal,nickname,gameId,rank,mic?1:0,contact,teammates);
      await tryMatchLftQueue(db,game);
      return response({ok:true,status:"waiting"});
    }
    if(path==="/api/v2/lft/queue"&&method==="GET"){
      let mine=await one(db,"SELECT * FROM gp2_lft_queue WHERE uid=?",uid);
      if(mine?.status==="waiting"){await tryMatchLftQueue(db,mine.game);mine=await one(db,"SELECT * FROM gp2_lft_queue WHERE uid=?",uid);}
      if(!mine||mine.status==="cancelled")return response({ok:true,status:"idle"});
      if(mine.status==="matched"&&mine.lobby_id){
        const lobby=await one(db,"SELECT * FROM gp2_lft_lobbies WHERE id=? AND status='active'",mine.lobby_id);
        if(!lobby)return response({ok:true,status:"idle"});
        const members=await all(db,"SELECT * FROM gp2_lft_lobby_members WHERE lobby_id=? AND active=1 ORDER BY id ASC",mine.lobby_id);
        return response({ok:true,status:"matched",lobby:{...lobby,goal_label:({standoff_competitive:"Соревновательный",standoff_allies:"Союзники",brawl_showdown:"Столкновение",brawl_brawlball:"Броубол",brawl_gemgrab:"Захват кристаллов",brawl_knockout:"Нокаут",brawl_heist:"Ограбление",brawl_aeroboy:"Аэробой",brawl_brawlball5:"Броубол 5 на 5",metro_loot:"Поднять лут",oxide_raid:"Зарейдить базу",oxide_build:"Построить базу",oxide_loot_help:"Помочь поднять лут"})[lobby.goal]||lobby.goal},members});
      }
      if(mine.status==="waiting"||mine.status==="matching"){
        const found=await one(db,"SELECT COUNT(*) AS n FROM gp2_lft_queue WHERE game=? AND goal=? AND status='waiting' AND uid<>?",mine.game,mine.goal,uid);
        return response({ok:true,status:"waiting",found:Number(found?.n||0),needed:Number(mine.teammates_count),game:mine.game,goal:mine.goal});
      }
      return response({ok:true,status:"idle"});
    }
    if(path==="/api/v2/lft/queue/cancel"&&method==="POST"){
      await run(db,"UPDATE gp2_lft_queue SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE uid=? AND status IN ('waiting','matching')",uid);
      return response({ok:true});
    }
    if(path==="/api/v2/lft/lobby/leave"&&method==="POST"){
      const mine=await one(db,"SELECT lobby_id FROM gp2_lft_queue WHERE uid=? AND status='matched'",uid);
      if(mine?.lobby_id){
        await db.batch([
          db.prepare("UPDATE gp2_lft_lobby_members SET active=0 WHERE lobby_id=? AND uid=?").bind(mine.lobby_id,uid),
          db.prepare("UPDATE gp2_lft_queue SET status='cancelled',lobby_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE uid=?").bind(uid)
        ]);
      }
      return response({ok:true});
    }
    if(path==="/api/v2/lft/report"&&method==="POST"){
      const d=await body(request),id=Number(d.id),reason=String(d.reason||"").trim().slice(0,500);
      if(!Number.isInteger(id)||id<1||reason.length<3)return error("Укажи причину жалобы");
      const target=await one(db,"SELECT uid FROM gp2_lft WHERE id=? AND active=1",id);if(!target||target.uid===uid)return error("Анкета не найдена");
      await run(db,"INSERT INTO gp2_lft_reports(profile_id,reporter_uid,reason) VALUES(?,?,?)",id,uid,reason);
      return response({ok:true});
    }
    if(path==="/api/v2/media"&&(method==="GET"||method==="POST")){
      const approvedPartner=await one(db,"SELECT uid FROM media_partners WHERE uid=? AND active=1",uid);
      if(!approvedPartner)return error("Медиа-кабинет доступен только после одобрения заявки",403);
      if(method==="GET"){
        const items=await all(db,"SELECT * FROM gp2_media WHERE uid=? ORDER BY id DESC LIMIT 100",uid);
        return response({ok:true,items:items.map(x=>({...x,status_label:x.status==="pending"?"На проверке":x.status==="approved"?"Одобрено":"Отклонено"}))});
      }
      if(method==="POST"){
        const d=await body(request),platform=String(d.platform||"").slice(0,40),link=String(d.url||"").trim(),comment=String(d.comment||"").trim().slice(0,500);
        let parsed;try{parsed=new URL(link)}catch{return error("Укажи корректную ссылку на видео");}
        if(!["https:","http:"].includes(parsed.protocol)||!parsed.hostname.includes("."))return error("Укажи корректную ссылку на видео");
        const duplicate=await one(db,"SELECT id FROM gp2_media WHERE url=? LIMIT 1",link);if(duplicate)return error("Эта ссылка уже отправлялась",409);
        const count=await one(db,"SELECT COUNT(*) AS n FROM gp2_media WHERE uid=? AND created_at>=datetime('now','-1 day')",uid);if(Number(count?.n||0)>=5)return error("Лимит — 5 заявок в сутки",429);
        const r=await run(db,"INSERT INTO gp2_media(uid,platform,url,comment) VALUES(?,?,?,?)",uid,platform,link,comment);
        await notifyGhostPlayAdmins(db,env,"Новая видео-заявка","Пользователь "+(user.username||uid)+" отправил видео: "+link);
        return response({ok:true,id:r.meta?.last_row_id});
      }
    }
    if(path==="/api/v2/battlepass"&&method==="GET"){
      const tasks=await all(db,"SELECT * FROM gp2_bp_tasks WHERE active=1 AND (COALESCE(track,'free')='free' OR ?=1) ORDER BY id DESC",user.is_premium?1:0);
      const submissions=await all(db,"SELECT s.*,t.title,t.track FROM gp2_bp_submissions s JOIN gp2_bp_tasks t ON t.id=s.task_id WHERE s.uid=? ORDER BY s.id DESC LIMIT 100",uid);
      return response({ok:true,tasks:tasks.map(t=>({...t,xp_reward:100})),submissions:submissions.map(x=>({...x,status_label:x.status==="pending"?"На проверке":x.status==="approved"?"Одобрено":"Отклонено"})),premium:!!user.is_premium});
    }
    if(path==="/api/v2/battlepass/submit"&&method==="POST"){
      const d=await body(request),taskId=Number(d.task_id),proof=String(d.proof||"").trim();
      if(!proof.startsWith("data:image/jpeg;base64,")||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(proof)||proof.length>1900000)return error("Прикрепи фото JPEG размером до 1,4 МБ");
      const task=await one(db,"SELECT id,track FROM gp2_bp_tasks WHERE id=? AND active=1",taskId);if(!task)return error("Задание недоступно");if(task.track==="premium"&&!user.is_premium)return error("Это задание доступно только в Премиум-ветке",403);
      const existing=await one(db,"SELECT id,status FROM gp2_bp_submissions WHERE task_id=? AND uid=?",taskId,uid);if(existing&&existing.status!=="rejected")return error("Ты уже отправлял это задание");
      let submissionId;
      if(existing){await run(db,"UPDATE gp2_bp_submissions SET proof=?,status='pending',reason='',created_at=CURRENT_TIMESTAMP,reviewed_at=NULL WHERE id=? AND status='rejected'",proof,existing.id);submissionId=existing.id;}
      else {const r=await run(db,"INSERT INTO gp2_bp_submissions(task_id,uid,proof) VALUES(?,?,?)",taskId,uid,proof);submissionId=r.meta?.last_row_id;}
      await notifyGhostPlayAdmins(db,env,"Новое выполнение Battle Pass","Пользователь "+(user.username||uid)+" отправил подтверждение задания №"+taskId);
      return response({ok:true,id:submissionId});
    }
    if(path==="/api/v2/clans"||path.startsWith("/api/v2/clans/")){
      try{await ensureGlobalClanMembershipGuards(db)}catch(e){}
      await run(db,`CREATE TABLE IF NOT EXISTS gp2_clans(id INTEGER PRIMARY KEY AUTOINCREMENT,game TEXT NOT NULL,name TEXT NOT NULL,tag TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,image_url TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(game,tag),UNIQUE(game,name))`);
      await run(db,`CREATE TABLE IF NOT EXISTS gp2_clan_members(clan_id INTEGER NOT NULL,uid TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',game_nickname TEXT NOT NULL DEFAULT '',game_id TEXT NOT NULL DEFAULT '',joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(clan_id,uid),UNIQUE(uid),FOREIGN KEY(clan_id) REFERENCES gp2_clans(id) ON DELETE CASCADE)`);
      try{await run(db,"ALTER TABLE gp2_clan_members ADD COLUMN game_nickname TEXT NOT NULL DEFAULT ''")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_clan_members ADD COLUMN game_id TEXT NOT NULL DEFAULT ''")}catch(e){}
      await run(db,`CREATE TABLE IF NOT EXISTS gp2_clan_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,game_nickname TEXT NOT NULL DEFAULT '',game_id TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))`);
      try{await run(db,"ALTER TABLE gp2_clan_requests ADD COLUMN game_nickname TEXT NOT NULL DEFAULT ''")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_clan_requests ADD COLUMN game_id TEXT NOT NULL DEFAULT ''")}catch(e){}
      await run(db,`CREATE TABLE IF NOT EXISTS gp2_clan_migrations(name TEXT PRIMARY KEY,completed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      if(!await one(db,"SELECT name FROM gp2_clan_migrations WHERE name='legacy_clans_v1'")){
        try{await run(db,`INSERT OR IGNORE INTO gp2_clans(game,name,tag,description,owner_uid,image_url,created_at) SELECT 'standoff2',name,tag,description,owner_uid,image_url,created_at FROM clans`)}catch(e){}
        try{await run(db,`INSERT OR IGNORE INTO gp2_clan_members(clan_id,uid,role,joined_at) SELECT n.id,m.uid,m.role,m.joined_at FROM clan_members m JOIN clans o ON o.id=m.clan_id JOIN gp2_clans n ON n.game='standoff2' AND n.tag=o.tag`)}catch(e){}
        try{await run(db,`INSERT OR IGNORE INTO gp2_clans(game,name,tag,description,owner_uid,image_url,created_at) SELECT 'brawlstars',name,tag,description,owner_uid,image_url,created_at FROM brawl_clans`)}catch(e){}
        try{await run(db,`INSERT OR IGNORE INTO gp2_clan_members(clan_id,uid,role,joined_at) SELECT n.id,m.uid,m.role,m.joined_at FROM brawl_clan_members m JOIN brawl_clans o ON o.id=m.clan_id JOIN gp2_clans n ON n.game='brawlstars' AND n.tag=o.tag`)}catch(e){}
        await run(db,"INSERT OR IGNORE INTO gp2_clan_migrations(name) VALUES('legacy_clans_v1')");
      }
      if(!await one(db,"SELECT name FROM gp2_clan_migrations WHERE name='clear_all_clans_v1'")){
        await run(db,"DELETE FROM gp2_clan_requests");
        await run(db,"DELETE FROM gp2_clan_members");
        await run(db,"DELETE FROM gp2_clans");
        try{await run(db,"DELETE FROM clan_members")}catch(e){}
        try{await run(db,"DELETE FROM clans")}catch(e){}
        try{await run(db,"DELETE FROM brawl_clan_members")}catch(e){}
        try{await run(db,"DELETE FROM brawl_clans")}catch(e){}
        await run(db,"INSERT OR IGNORE INTO gp2_clan_migrations(name) VALUES('clear_all_clans_v1')");
      }
      if(!await one(db,"SELECT name FROM gp2_clan_migrations WHERE name='clan_rules_v2'")){
        await run(db,`CREATE TABLE IF NOT EXISTS gp2_clan_creation_limits(uid TEXT NOT NULL,game TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(uid,game))`);
        await run(db,`CREATE UNIQUE INDEX IF NOT EXISTS gp2_clans_global_name ON gp2_clans(LOWER(TRIM(name)))`);
        await run(db,`CREATE UNIQUE INDEX IF NOT EXISTS gp2_clans_global_tag ON gp2_clans(UPPER(TRIM(tag)))`);
        await run(db,`CREATE TABLE gp2_clan_members_v2(clan_id INTEGER NOT NULL,uid TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',game_nickname TEXT NOT NULL DEFAULT '',game_id TEXT NOT NULL DEFAULT '',joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(clan_id,uid),FOREIGN KEY(clan_id) REFERENCES gp2_clans(id) ON DELETE CASCADE)`);
        await run(db,`INSERT OR IGNORE INTO gp2_clan_members_v2(clan_id,uid,role,game_nickname,game_id,joined_at) SELECT clan_id,uid,role,game_nickname,game_id,joined_at FROM gp2_clan_members`);
        await run(db,"DROP TABLE gp2_clan_members");
        await run(db,"ALTER TABLE gp2_clan_members_v2 RENAME TO gp2_clan_members");
        await run(db,"INSERT OR IGNORE INTO gp2_clan_creation_limits(uid,game) SELECT owner_uid,game FROM gp2_clans");
        await run(db,"INSERT OR IGNORE INTO gp2_clan_migrations(name) VALUES('clan_rules_v2')");
      }
      const sub=path.slice("/api/v2/clans".length);
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_progress(clan_id INTEGER PRIMARY KEY,xp INTEGER NOT NULL DEFAULT 0,tournament_wins INTEGER NOT NULL DEFAULT 0,podiums INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_clan_tournament_awards(tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,rank INTEGER NOT NULL,xp INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,clan_id))");
      if(sub==="/ranking"&&method==="GET"){
        const game=String(url.searchParams.get("game")||"standoff2");if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Выбери игру");
        const items=await all(db,"SELECT c.id,c.name,c.tag,c.image_url,COUNT(DISTINCT m.uid) AS members,COALESCE(p.xp,0) AS xp,COALESCE(p.tournament_wins,0) AS tournament_wins,COALESCE(p.podiums,0) AS podiums,CAST(COALESCE(p.xp,0)/500 AS INTEGER)+1 AS level FROM gp2_clans c LEFT JOIN gp2_clan_members m ON m.clan_id=c.id LEFT JOIN gp2_clan_progress p ON p.clan_id=c.id WHERE c.game=? GROUP BY c.id ORDER BY xp DESC,members DESC,c.id ASC LIMIT 50",game);
        return response({ok:true,items:items.map(c=>({...c,achievements:[...(Number(c.podiums)>0?["Первый пьедестал"]:[]),...(Number(c.tournament_wins)>0?["Чемпионы"]:[]),...(Number(c.podiums)>=5?["Постоянные участники"]:[]),...(Number(c.level)>=5?["Клан 5 уровня"]:[])]}))});
      }
      if(sub==="/detail"&&method==="GET"){const id=Number(url.searchParams.get("id"));if(!Number.isInteger(id)||id<1)return error("Клан не найден",404);const clan=await one(db,"SELECT c.id,c.game,c.name,c.tag,c.description,c.image_url,c.owner_uid,u.username AS owner_name,u.photo_url AS owner_photo FROM gp2_clans c JOIN users u ON u.uid=c.owner_uid WHERE c.id=?",id);if(!clan)return error("Клан не найден",404);const members=await all(db,"SELECT m.uid,u.username,u.photo_url,m.role,m.joined_at FROM gp2_clan_members m JOIN users u ON u.uid=m.uid WHERE m.clan_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END,m.joined_at",id);return response({ok:true,clan,members})}
      if(!sub&&method==="GET"){
        const game=String(url.searchParams.get("game")||"standoff2");if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Выбери игру");
        const clans=await all(db,`SELECT c.id,c.game,c.name,c.tag,c.description,c.image_url,c.owner_uid,c.created_at,COUNT(m.uid) AS members,u.username AS owner_name FROM gp2_clans c LEFT JOIN gp2_clan_members m ON m.clan_id=c.id LEFT JOIN users u ON u.uid=c.owner_uid WHERE c.game=? GROUP BY c.id ORDER BY members DESC,c.id DESC LIMIT 100`,game);
        const mine=await one(db,`SELECT c.*,m.role FROM gp2_clan_members m JOIN gp2_clans c ON c.id=m.clan_id WHERE m.uid=? AND c.game=?`,uid,game);
        const members=mine?await all(db,`SELECT u.uid,u.username,u.photo_url,m.game_nickname,m.game_id,m.role,m.joined_at FROM gp2_clan_members m JOIN users u ON u.uid=m.uid WHERE m.clan_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END,m.joined_at`,mine.id):[];
        const requests=mine&&mine.role==="owner"?await all(db,`SELECT r.id,r.uid,r.game_nickname,r.game_id,r.created_at,u.username,u.photo_url FROM gp2_clan_requests r JOIN users u ON u.uid=r.uid WHERE r.clan_id=? ORDER BY r.id`,mine.id):[];
        return response({ok:true,game,clans,mine:mine||null,members,requests});
      }
      if(sub===""&&method==="POST"){
        const d=await body(request),game=String(d.game||""),name=String(d.name||"").trim().slice(0,32),tag=String(d.tag||"").trim().toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,6),description=String(d.description||"").trim().slice(0,500),gameNickname=String(d.game_nickname||"").trim().slice(0,40),gameId=String(d.game_id||"").trim().slice(0,80);
        if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Выбери игру");if(name.length<3)return error("Название клана должно быть от 3 до 32 символов");if(tag.length<2)return error("Тег должен содержать от 2 до 6 латинских букв или цифр");
        if(await one(db,"SELECT uid FROM gp2_clan_creation_limits WHERE uid=? AND game=?",uid,game))return error("В этой игре ты уже создавал клан. Можно создать по одному клану в каждой другой игре.",409);
        const imageUrl=String(d.image_url||"");if(imageUrl.length>700000)return error("Изображение слишком большое");try{const r=await run(db,"INSERT INTO gp2_clans(game,name,tag,description,owner_uid,image_url) VALUES(?,?,?,?,?,?)",game,name,tag,description,uid,imageUrl||null);await run(db,"INSERT INTO gp2_clan_members(clan_id,uid,role,game_nickname,game_id) VALUES(?,?,'owner','','')",r.meta.last_row_id,uid);await run(db,"INSERT INTO gp2_clan_creation_limits(uid,game) VALUES(?,?)",uid,game);return response({ok:true,id:r.meta.last_row_id})}catch(e){return error(/unique|constraint/i.test(String(e.message))?"Такое название или тег уже используются в другой игре. Придумай уникальные.":"Не удалось создать клан",409)}
      }
      if(sub==="/avatar"&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может менять аватарку клана",403);const d=await body(request),imageUrl=String(d.image_url||"");if(!imageUrl.startsWith("data:image/")||imageUrl.length>700000)return error("Некорректное изображение или слишком большой файл");await run(db,"UPDATE gp2_clans SET image_url=? WHERE id=?",imageUrl,m.clan_id);return response({ok:true})}
      if(sub==="/join"&&method==="POST"){const d=await body(request),clanId=Number(d.clan_id);if(!Number.isInteger(clanId)||clanId<1)return error("Клан не найден",404);const clan=await one(db,"SELECT id,name,game,owner_uid FROM gp2_clans WHERE id=?",clanId);if(!clan)return error("Клан не найден",404);if(await one(db,"SELECT uid FROM gp2_clan_members WHERE uid=? UNION ALL SELECT uid FROM clan_members WHERE uid=? UNION ALL SELECT uid FROM brawl_clan_members WHERE uid=? LIMIT 1",uid,uid,uid))return error("Ты уже состоишь в клане",409);const n=await one(db,"SELECT COUNT(*) AS n FROM gp2_clan_members WHERE clan_id=?",clanId);if(Number(n?.n||0)>=30)return error("В клане уже 30 участников",409);const added=await run(db,"INSERT INTO gp2_clan_requests(clan_id,uid,game_nickname,game_id) VALUES(?,?,'','') ON CONFLICT(clan_id,uid) DO NOTHING",clanId,uid);if(added.meta?.changes)await notifyUser(db,env,clan.owner_uid,"Новая заявка в клан","Игрок "+(user.username||"Пользователь")+" подал заявку в клан «"+clan.name+"» ("+clan.game+").");return response({ok:true})}
      if(sub==="/requests"&&method==="GET"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может смотреть заявки",403);const requests=await all(db,"SELECT r.id,r.uid,r.created_at,u.username,u.photo_url FROM gp2_clan_requests r JOIN users u ON u.uid=r.uid WHERE r.clan_id=? ORDER BY r.id",m.clan_id);return response({ok:true,requests})}
      if((sub==="/requests/approve"||sub==="/requests/reject")&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может обрабатывать заявки",403);const d=await body(request),r=await one(db,"SELECT id,uid FROM gp2_clan_requests WHERE id=? AND clan_id=?",Number(d.request_id),m.clan_id);if(!r)return error("Заявка не найдена",404);const clan=await one(db,"SELECT name FROM gp2_clans WHERE id=?",m.clan_id);const approved=sub.endsWith("approve");if(approved){const n=await one(db,"SELECT COUNT(*) AS n FROM gp2_clan_members WHERE clan_id=?",m.clan_id);if(Number(n?.n||0)>=30)return error("В клане уже 30 участников",409);if(await one(db,"SELECT uid FROM gp2_clan_members WHERE uid=? LIMIT 1",r.uid))return error("Игрок уже состоит в другом клане",409);await run(db,"INSERT INTO gp2_clan_members(clan_id,uid,game_nickname,game_id) SELECT ?,uid,game_nickname,game_id FROM gp2_clan_requests WHERE id=?",m.clan_id,r.id)}await run(db,"DELETE FROM gp2_clan_requests WHERE id=?",r.id);await notifyUser(db,env,r.uid,approved?"Заявка в клан одобрена":"Заявка в клан отклонена",approved?"Тебя приняли в клан «"+(clan?.name||"")+"».":"Лидер клана «"+(clan?.name||"")+"» отклонил твою заявку.");return response({ok:true})}
      if(sub==="/kick"&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может управлять составом",403);const d=await body(request),target=String(d.uid||"");if(!target||target===uid)return error("Нельзя исключить себя");await run(db,"DELETE FROM gp2_clan_members WHERE clan_id=? AND uid=? AND role='member'",m.clan_id,target);return response({ok:true})}
      if(sub==="/transfer"&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может передать лидерство",403);const d=await body(request),target=String(d.uid||"");if(!target||target===uid)return error("Выбери другого участника");const member=await one(db,"SELECT uid FROM gp2_clan_members WHERE clan_id=? AND uid=? AND role='member'",m.clan_id,target);if(!member)return error("Участник не найден в этом клане",404);await run(db,"UPDATE gp2_clan_members SET role='member' WHERE clan_id=? AND uid=?",m.clan_id,uid);await run(db,"UPDATE gp2_clan_members SET role='owner' WHERE clan_id=? AND uid=?",m.clan_id,target);await run(db,"UPDATE gp2_clans SET owner_uid=? WHERE id=?",target,m.clan_id);return response({ok:true})}
      if(sub==="/leave"&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m)return error("Ты не состоишь в клане",404);if(m.role==="owner"){const next=await one(db,"SELECT uid FROM gp2_clan_members WHERE clan_id=? AND uid<>? ORDER BY joined_at,uid LIMIT 1",m.clan_id,uid);if(next){await run(db,"UPDATE gp2_clan_members SET role='owner' WHERE clan_id=? AND uid=?",m.clan_id,next.uid);await run(db,"UPDATE gp2_clans SET owner_uid=? WHERE id=?",next.uid,m.clan_id)}else{await run(db,"DELETE FROM gp2_clan_requests WHERE clan_id=?",m.clan_id);await run(db,"DELETE FROM gp2_clans WHERE id=?",m.clan_id)}}await run(db,"DELETE FROM gp2_clan_members WHERE clan_id=? AND uid=?",m.clan_id,uid);return response({ok:true})}
      if(sub==="/profile"&&method==="POST"){const d=await body(request),gameNickname=String(d.game_nickname||"").trim().slice(0,40),gameId=String(d.game_id||"").trim().slice(0,80);if(!gameNickname||!gameId)return error("Укажи игровой ник и игровой ID");const r=await run(db,"UPDATE gp2_clan_members SET game_nickname=?,game_id=? WHERE uid=?",gameNickname,gameId,uid);if(!Number(r.meta?.changes||0))return error("Сначала вступи в клан");return response({ok:true})}
      if(sub==="/update"&&method==="POST"){const m=await one(db,"SELECT clan_id,role FROM gp2_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может менять описание",403);const d=await body(request);await run(db,"UPDATE gp2_clans SET description=? WHERE id=?",String(d.description||"").trim().slice(0,500),m.clan_id);return response({ok:true})}
      return error("Неизвестный запрос кланов",404);
    }
    if(path==="/api/v2/tournaments/public-matches"&&method==="GET"){
      const id=Number(url.searchParams.get("id"));if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");
      const matches=await all(db,"SELECT m.id,m.round_no,m.match_no,m.uid_a,m.uid_b,m.status,m.winner_uid,m.score,a.username AS player_a,b.username AS player_b FROM gp2_tournament_matches m JOIN users a ON a.uid=m.uid_a LEFT JOIN users b ON b.uid=m.uid_b WHERE m.tournament_id=? ORDER BY m.round_no,m.match_no",id);
      return response({ok:true,matches});
    }
    if(path==="/api/v2/tournaments/matches"&&method==="GET"){
      const id=Number(url.searchParams.get("id"));if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");
      const entry=await one(db,"SELECT uid FROM gp2_tournament_entries WHERE tournament_id=? AND uid=? AND status='approved'",id,uid);if(!entry)return error("Сетка доступна только допущенным участникам турнира",403);
      const matches=await all(db,"SELECT m.*,a.username AS player_a,a.photo_url AS photo_a,b.username AS player_b,b.photo_url AS photo_b FROM gp2_tournament_matches m JOIN users a ON a.uid=m.uid_a LEFT JOIN users b ON b.uid=m.uid_b WHERE m.tournament_id=? ORDER BY m.round_no,m.match_no",id);
      const myMatch=matches.find(m=>m.status==="waiting"&&(m.uid_a===uid||m.uid_b===uid))||null;
      return response({ok:true,matches,myMatch});
    }
    if(path==="/api/v2/tournaments/matches/schedule"&&method==="POST"){
      const d=await body(request),matchId=Number(d.match_id),raw=String(d.scheduled_at||"");if(!Number.isInteger(matchId)||matchId<1)return error("Некорректный матч");
      const stamp=Date.parse(raw);if(!Number.isFinite(stamp)||stamp<Date.now()||stamp>Date.now()+30*86400000)return error("Выбери дату и время в ближайшие 30 дней");
      const match=await one(db,"SELECT * FROM gp2_tournament_matches WHERE id=? AND status='waiting'",matchId);if(!match)return error("Матч не найден или уже завершён",404);
      if(match.uid_a!==uid&&match.uid_b!==uid)return error("Это не твой матч",403);
      if(match.schedule_status==="pending"&&match.proposed_by!==uid)return error("Сначала ответь на предложение соперника",409);
      const opponent=match.uid_a===uid?match.uid_b:match.uid_a;if(!opponent)return error("У этого матча нет соперника");
      await run(db,"UPDATE gp2_tournament_matches SET scheduled_at=?,schedule_status='pending',proposed_by=? WHERE id=?",new Date(stamp).toISOString(),uid,matchId);
      await notifyUser(db,env,opponent,"Предложено время матча","Соперник предложил время. Открой турнир и подтверди или предложи другое.");
      return response({ok:true,scheduled_at:new Date(stamp).toISOString(),status:"pending"});
    }
    if(path==="/api/v2/tournaments/matches/respond"&&method==="POST"){
      const d=await body(request),matchId=Number(d.match_id),action=String(d.action||"");if(!Number.isInteger(matchId)||matchId<1||!["accept","counter","reject"].includes(action))return error("Некорректный ответ");
      const match=await one(db,"SELECT * FROM gp2_tournament_matches WHERE id=? AND status='waiting' AND schedule_status='pending'",matchId);if(!match)return error("Предложение уже недоступно",404);
      if((match.uid_a!==uid&&match.uid_b!==uid)||match.proposed_by===uid)return error("Ответить на предложение может только соперник",403);
      const proposer=match.proposed_by,opponent=proposer;
      if(action==="accept"){await run(db,"UPDATE gp2_tournament_matches SET schedule_status='confirmed' WHERE id=? AND schedule_status='pending'",matchId);await notifyUser(db,env,opponent,"Время матча подтверждено","Соперник подтвердил предложенное время.");return response({ok:true,status:"confirmed",scheduled_at:match.scheduled_at})}
      if(action==="reject"){await run(db,"UPDATE gp2_tournament_matches SET schedule_status='rejected' WHERE id=? AND schedule_status='pending'",matchId);await notifyUser(db,env,opponent,"Время матча отклонено","Соперник не смог принять предложенное время. Предложи другое.");return response({ok:true,status:"rejected"})}
      const stamp=Date.parse(String(d.scheduled_at||""));if(!Number.isFinite(stamp)||stamp<Date.now()||stamp>Date.now()+30*86400000)return error("Выбери другое время в ближайшие 30 дней");
      await run(db,"UPDATE gp2_tournament_matches SET scheduled_at=?,schedule_status='pending',proposed_by=? WHERE id=?",new Date(stamp).toISOString(),uid,matchId);await notifyUser(db,env,opponent,"Предложено другое время матча","Соперник предложил новое время. Подтверди его в турнире.");return response({ok:true,status:"pending",scheduled_at:new Date(stamp).toISOString()});
    }
    if(path==="/api/v2/match-reports"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_match_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,game TEXT NOT NULL,opponent TEXT NOT NULL,score TEXT NOT NULL,proof_ss TEXT NOT NULL,proof_ms TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      try{await run(db,"ALTER TABLE gp2_match_reports ADD COLUMN tournament_id INTEGER")}catch(e){}
      const d=await body(request),tournamentId=Number(d.tournament_id),opponent=String(d.opponent||"").trim().slice(0,80),score=String(d.score||"").trim().slice(0,40),ss=String(d.ss||""),ms=String(d.ms||"");
      if(!Number.isInteger(tournamentId)||tournamentId<1||!opponent||!score)return error("Укажи соперника и результат матча");
      const tournament=await one(db,"SELECT id,title,game,status FROM gp2_tournaments WHERE id=?",tournamentId);
      if(!tournament)return error("Турнир не найден",404);
      if(!["active","finished"].includes(tournament.status))return error("Отчёт можно отправить только после начала турнира",403);
      const entry=await one(db,"SELECT id FROM gp2_tournament_entries WHERE tournament_id=? AND uid=? AND status='approved' ORDER BY id DESC LIMIT 1",tournamentId,uid);
      if(!entry)return error("Отправлять отчёт могут только допущенные участники этого турнира",403);
      const imagePattern=/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
      if(!imagePattern.test(ss)||!imagePattern.test(ms)||ss.length>1900000||ms.length>1900000)return error("Прикрепи два скриншота JPG, PNG или WebP. Каждый — до 1,4 МБ после сжатия");
      const recent=await one(db,"SELECT COUNT(*) AS n FROM gp2_match_reports WHERE uid=? AND created_at>=datetime('now','-10 minutes')",uid);
      if(Number(recent?.n||0)>=5)return error("Можно отправить не более 5 отчётов за 10 минут",429);
      const r=await run(db,"INSERT INTO gp2_match_reports(uid,game,tournament_id,opponent,score,proof_ss,proof_ms) VALUES(?,?,?,?,?,?,?)",uid,tournament.game,tournamentId,opponent,score,ss,ms);
      await notifyGhostPlayAdmins(db,env,"Новый отчёт о матче","Игрок "+(user.username||uid)+" · турнир «"+tournament.title+"» · соперник: "+opponent+" · результат: "+score);
      return response({ok:true,id:r.meta?.last_row_id});
    }
    if(path==="/api/v2/tournaments/report"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL,proof TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT)");
      const d=await body(request),id=Number(d.tournament_id),score=String(d.score||"").trim().slice(0,40),proof=String(d.proof||"");
      if(!Number.isInteger(id)||id<1||!score)return error("Укажи турнир и счёт матча");
      if(!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(proof)||proof.length>1900000)return error("Прикрепи скриншот счёта матча в формате JPG, PNG или WebP");
      const entry=await one(db,"SELECT id FROM gp2_tournament_entries WHERE tournament_id=? AND uid=? AND status='approved' ORDER BY id DESC LIMIT 1",id,uid);
      if(!entry)return error("Отправлять результат могут только допущенные участники турнира",403);
      const tournament=await one(db,"SELECT title,status FROM gp2_tournaments WHERE id=?",id);if(!tournament)return error("Турнир не найден",404);
      const r=await run(db,"INSERT INTO gp2_tournament_reports(tournament_id,uid,score,proof,status) VALUES(?,?,?,?,'pending')",id,uid,score,proof);
      await notifyGhostPlayAdmins(db,env,"Новый счёт матча на проверку","Игрок "+(user.username||uid)+" отправил счёт "+score+" для турнира «"+tournament.title+"»");
      return response({ok:true,id:r.meta?.last_row_id});
    }
    if(path==="/api/v2/tournaments/participants"&&method==="GET"){
      const id=Number(url.searchParams.get("id"));if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN clan_id INTEGER")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN roster_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      const items=await all(db,"SELECT e.uid,COALESCE(c.name,u.username) AS username,u.photo_url,e.status,e.created_at,e.roster_json FROM gp2_tournament_entries e JOIN users u ON u.uid=e.uid LEFT JOIN gp2_clans c ON c.id=e.clan_id WHERE e.tournament_id=? AND e.status IN ('approved','pending') ORDER BY e.status DESC,e.id ASC",id);
      return response({ok:true,items});
    }
    if(path==="/api/v2/tournaments"&&method==="GET"){
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN sponsors_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      const game=String(url.searchParams.get("game")||""),status=String(url.searchParams.get("status")||"");
      const where=["1=1"],args=[];if(["standoff2","oxide","brawlstars","metro_royale"].includes(game)){where.push("t.game=?");args.push(game);}if(["open","active","finished"].includes(status)){where.push("t.status=?");args.push(status);}
      const rows=await all(db,"SELECT t.*,(SELECT COUNT(*) FROM gp2_tournament_entries e WHERE e.tournament_id=t.id AND e.status IN ('approved','pending')) AS players,EXISTS(SELECT 1 FROM gp2_tournament_entries e WHERE e.tournament_id=t.id AND e.uid=?) AS mine,(SELECT e.status FROM gp2_tournament_entries e WHERE e.tournament_id=t.id AND e.uid=? ORDER BY e.id DESC LIMIT 1) AS mine_status FROM gp2_tournaments t WHERE "+where.join(" AND ")+" ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END,t.id DESC LIMIT 100",uid,uid,...args);
      return response({ok:true,items:rows.map(x=>({...x,mine:!!x.mine,status_label:x.status==="open"?"Регистрация открыта":x.status==="active"?"Идёт турнир":"Завершён"}))});
    }
    if(path==="/api/v2/tournaments/register"&&method==="POST"){
      try{await run(db,"ALTER TABLE gp2_tournaments ADD COLUMN sponsors_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN clan_id INTEGER")}catch(e){}
      try{await run(db,"ALTER TABLE gp2_tournament_entries ADD COLUMN roster_json TEXT NOT NULL DEFAULT '[]'")}catch(e){}
      const d=await body(request),id=Number(d.tournament_id),proof=String(d.proof||"").trim(),t=await one(db,"SELECT * FROM gp2_tournaments WHERE id=? AND status='open'",id);
      if(!t)return error("Регистрация закрыта",409);
      let sponsors=[];try{sponsors=JSON.parse(t.sponsors_json||"[]")}catch(e){}
      if(sponsors.length&&(!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(proof)||proof.length>1900000))return error("Для регистрации обязательно прикрепи фото подписки на всех спонсоров (JPG до 1,4 МБ)");
      if(!sponsors.length&&proof&&(!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(proof)||proof.length>1900000))return error("Некорректное фото подтверждения");
      const isFive=String(t.mode||"").replace(/[^0-9]/g,"")==="55";
      let clanId=null,rosterJson="[]";
      if(isFive){
        const selected=Array.isArray(d.member_uids)?d.member_uids.map(x=>String(x)):[];clanId=Number(d.clan_id);
        if(selected.length!==5||new Set(selected).size!==5||!selected.includes(uid))return error("Выбери ровно 5 разных игроков клана, включая себя");
        const clan=await one(db,"SELECT c.id,c.name FROM gp2_clans c JOIN gp2_clan_members m ON m.clan_id=c.id WHERE c.id=? AND c.game=? AND m.uid=? AND m.role='owner'",clanId,t.game,uid);
        if(!clan)return error("На турнир 5×5 может зарегистрировать только лидер своего клана",403);
        const members=await all(db,"SELECT m.uid,m.game_nickname,m.game_id,u.username,u.is_banned FROM gp2_clan_members m JOIN users u ON u.uid=m.uid WHERE m.clan_id=? AND m.uid IN ("+selected.map(()=>"?").join(",")+")",clanId,...selected);
        if(members.length!==5)return error("Все 5 игроков должны состоять в выбранном клане");
        if(members.some(x=>x.is_banned))return error("В составе есть заблокированный аккаунт");if(members.some(x=>!String(x.game_id||"").trim()))return error("У каждого игрока должен быть заполнен игровой ID в клане");
        if(await one(db,"SELECT id FROM gp2_tournament_entries WHERE tournament_id=? AND clan_id=? AND status IN ('pending','approved')",id,clanId))return error("Этот клан уже зарегистрирован на турнир");
        rosterJson=JSON.stringify(members.map(x=>({uid:x.uid,nickname:x.game_nickname||x.username||"Игрок",game_id:x.game_id})));
      }else{
        const existing=await one(db,"SELECT id,status FROM gp2_tournament_entries WHERE tournament_id=? AND uid=?",id,uid);
        if(existing&&existing.status!=="rejected")return error("Ты уже зарегистрирован");
      }
      const count=await one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_entries WHERE tournament_id=? AND status IN ('approved','pending')",id);
      if(Number(count?.n||0)>=Number(t.slots))return error("Свободных мест больше нет",409);
      let entryId;
      if(isFive){const r=await run(db,"INSERT INTO gp2_tournament_entries(tournament_id,uid,proof,status,clan_id,roster_json) VALUES(?,?,?,'pending',?,?)",id,uid,proof,clanId,rosterJson);entryId=r.meta?.last_row_id}
      else{const existing=await one(db,"SELECT id,status FROM gp2_tournament_entries WHERE tournament_id=? AND uid=?",id,uid);if(existing){await run(db,"UPDATE gp2_tournament_entries SET proof=?,status='pending',reason='',created_at=CURRENT_TIMESTAMP,reviewed_at=NULL WHERE id=? AND status='rejected'",proof,existing.id);entryId=existing.id}else{const r=await run(db,"INSERT INTO gp2_tournament_entries(tournament_id,uid,proof,status) VALUES(?,?,?,'pending')",id,uid,proof);entryId=r.meta?.last_row_id}}
      await notifyGhostPlayAdmins(db,env,"Новая регистрация на турнир",isFive?"Клан зарегистрировался на турнир «"+t.title+"»":"Пользователь "+(user.username||uid)+" зарегистрировался на турнир «"+t.title+"»");
      return response({ok:true,id:entryId,team:isFive});
    }
    if(path==="/api/v2/wallet"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,amount INTEGER NOT NULL,method TEXT NOT NULL,details TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const fresh=await one(db,"SELECT coins FROM users WHERE uid=?",uid),transactions=await all(db,"SELECT id,amount,type,description,created_at FROM transactions WHERE uid=? ORDER BY id DESC LIMIT 100",uid),withdrawals=await all(db,"SELECT id,amount,method,status,created_at FROM wallet_withdrawals WHERE uid=? ORDER BY id DESC LIMIT 100",uid);
      return response({ok:true,balance:Number(fresh?.coins||0),transactions,withdrawals});
    }
    if(path==="/api/v2/wallet/withdraw"&&method==="POST"){
      const d=await body(request),amount=Math.floor(Number(d.amount)),methodName=String(d.method||""),details=String(d.details||"").trim();
      if(!Number.isInteger(amount)||amount<500||amount>10000)return error("Вывод доступен от 500 до 10 000 GC");
      if(!["sbp","card"].includes(methodName)||details.length<8||details.length>80)return error("Проверь способ и реквизиты");
      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,amount INTEGER NOT NULL,method TEXT NOT NULL,details TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const batch=await db.batch([
        db.prepare("UPDATE users SET coins=coins-? WHERE uid=? AND coins>=?").bind(amount,uid,amount),
        db.prepare("INSERT INTO wallet_withdrawals(uid,amount,method,details) SELECT ?,?,?,? WHERE changes()>0").bind(uid,amount,methodName,details),
        db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'debit','Заявка на вывод GC-коинов' WHERE changes()>0").bind(uid,-amount)
      ]);
      if(!batch?.[0]?.meta?.changes)return error("Недостаточно GC-коинов на балансе",409);
      await notifyGhostPlayAdmins(db,env,"Новая заявка на вывод","Пользователь "+(user.username||uid)+" запросил "+amount+" GC");
      return response({ok:true});
    }
    return error("Маршрут платформы не найден",404);
  }


  if (path === "/api/ideas" && method === "POST") {
    const ipLimit = await enforceIpRateLimit(db, request, "ideas", 10, 600);
    if (ipLimit) return error(ipLimit, 429);
    await run(db, "CREATE TABLE IF NOT EXISTS idea_suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const data = await body(request);
    const title = String(data.title || "").trim().slice(0, 100);
    const description = String(data.description || "").trim().slice(0, 1500);
    if (title.length < 3) return error("Напиши название идеи (минимум 3 символа).");
    if (description.length < 10) return error("Добавь описание идеи (минимум 10 символов).");
    const recent = await one(db, "SELECT COUNT(*) AS count FROM idea_suggestions WHERE uid=? AND created_at >= datetime('now','-1 day')", uid);
    if (Number(recent?.count || 0) >= 5) return error("Можно отправить не больше 5 идей за сутки.", 429);
    const saved = await run(db, "INSERT INTO idea_suggestions(uid,title,description) VALUES(?,?,?)", uid, title, description);
    return response({ok:true,id:saved.meta?.last_row_id || null});
  }
  if (path.startsWith('/api/clans') || path.startsWith('/api/brawl/clans')) {
    await ensureGlobalClanMembershipGuards(db);
  }

  if(path==="/api/telegram/link/status"&&method==="GET"){
    await ensureTelegramLinkTables(db);
    const linked=await one(db,"SELECT username,linked_at FROM telegram_user_links WHERE uid=?",uid);
    return response({ok:true,linked:!!linked,username:linked?.username||"",linked_at:linked?.linked_at||null});
  }
  if(path==="/api/telegram/link/start"&&method==="POST"){
    if(!env.TELEGRAM_BOT_TOKEN)return error("Добавь TELEGRAM_BOT_TOKEN в Cloudflare Worker → Settings → Variables and Secrets.",503);
    await ensureTelegramLinkTables(db);
    const code=randomToken(24),hash=await sha256Base64Url(code),expires=Math.floor(Date.now()/1000)+600;
    await run(db,"DELETE FROM telegram_link_codes WHERE expires_at<?",Math.floor(Date.now()/1000));
    await run(db,"INSERT INTO telegram_link_codes(code_hash,uid,expires_at) VALUES(?,?,?)",hash,uid,expires);
    const secret=await telegramWebhookSecret(env.TELEGRAM_BOT_TOKEN);
    const wh=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/setWebhook",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:url.origin+"/api/telegram/webhook",secret_token:secret,allowed_updates:["message"]})});
    const whData=await wh.json().catch(()=>({}));
    if(!wh.ok||!whData.ok)return error("Не удалось настроить Telegram webhook: "+(whData.description||wh.status),502);
    return response({ok:true,url:"https://t.me/ghostplay_ru_bot?start=link_"+code,expires_in:600});
  }
  if(path==="/api/telegram/link/unlink"&&method==="POST"){
    await ensureTelegramLinkTables(db);await run(db,"DELETE FROM telegram_user_links WHERE uid=?",uid);await run(db,"DELETE FROM telegram_link_codes WHERE uid=?",uid);
    return response({ok:true});
  }

  // VOICE ROOMS: D1 signalling для WebRTC-комнат до 8 игроков.
  async function ensureVoiceTables() {
    await run(db, `CREATE TABLE IF NOT EXISTS voice_rooms (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_uid TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await run(db, `CREATE TABLE IF NOT EXISTS voice_members (
      room_id TEXT NOT NULL, uid TEXT NOT NULL, username TEXT NOT NULL,
      photo_url TEXT NOT NULL DEFAULT '', last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(room_id,uid)
    )`);
    await run(db, `CREATE TABLE IF NOT EXISTS voice_signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL,
      from_uid TEXT NOT NULL, to_uid TEXT NOT NULL, payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    // Public rooms survive even when nobody is inside; migrate older installations safely.
    try { await run(db, "ALTER TABLE voice_rooms ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0"); } catch (_) {}
    const publicRooms = [
      ["GPGENERAL01", "Общая комната"],
      ["GPSTANDOFF1", "Standoff 2"],
      ["GPBRAWLSTAR1", "Brawl Stars"],
      ["GPTEAMFIND1", "Поиск команды"],
      ["GPCHILLROOM1", "Свободное общение"]
    ];
    for (const [id, name] of publicRooms) {
      await run(db, "INSERT OR IGNORE INTO voice_rooms(id,name,owner_uid,is_public) VALUES(?,?,?,1)", id, name, "system");
      await run(db, "UPDATE voice_rooms SET is_public=1 WHERE id=?", id);
    }
    await run(db, "CREATE INDEX IF NOT EXISTS idx_voice_signals_target ON voice_signals(room_id,to_uid,id)");
    await run(db, "DELETE FROM voice_members WHERE last_seen < datetime('now','-45 seconds')");
    await run(db, "DELETE FROM voice_signals WHERE created_at < datetime('now','-10 minutes')");
    // Keep empty private rooms so their creator can join immediately.
  }

  if (path.startsWith("/api/voice/")) {
    await ensureVoiceTables();
    if (path === "/api/voice/rooms" && method === "GET") {
      const rooms = await all(db, `SELECT r.id,r.name,r.owner_uid,r.created_at,COALESCE(r.is_public,0) AS is_public,
        (SELECT COUNT(*) FROM voice_members m WHERE m.room_id=r.id) AS members
        FROM voice_rooms r
        WHERE COALESCE(r.is_public,0)=1 OR r.owner_uid=?
          OR EXISTS(SELECT 1 FROM voice_members mine WHERE mine.room_id=r.id AND mine.uid=?)
        ORDER BY COALESCE(r.is_public,0) DESC, r.created_at DESC LIMIT 100`,uid,uid);
      return response({ok:true,rooms});
    }
    if (path === "/api/voice/rooms" && method === "POST") {
      const data=await body(request), name=String(data.name||"").trim().slice(0,40);
      if(!name)return error("Введи название комнаты");
      const id=crypto.randomUUID().replace(/-/g,"").slice(0,12).toUpperCase();
      await run(db,"INSERT INTO voice_rooms(id,name,owner_uid,is_public) VALUES(?,?,?,0)",id,name,uid);
      return response({ok:true,id,name});
    }
    if (path === "/api/voice/join" && method === "POST") {
      const data=await body(request), roomId=String(data.room_id||"").trim().toUpperCase();
      const room=await one(db,"SELECT id,name,owner_uid,COALESCE(is_public,0) AS is_public FROM voice_rooms WHERE id=?",roomId);
      if(!room)return error("Голосовая комната не найдена",404);
      const already=await one(db,"SELECT uid FROM voice_members WHERE room_id=? AND uid=?",roomId,uid);
      // Private room IDs are invitation codes: they are never exposed in the public room list.
      // Enforce the eight-person limit in the INSERT itself to prevent concurrent overbooking.
      const joined=await run(db,`INSERT INTO voice_members(room_id,uid,username,photo_url,last_seen)
        SELECT ?,?,?,?,CURRENT_TIMESTAMP
        WHERE (SELECT COUNT(*) FROM voice_members WHERE room_id=?) < 8
           OR EXISTS(SELECT 1 FROM voice_members WHERE room_id=? AND uid=?)
        ON CONFLICT(room_id,uid) DO UPDATE SET username=excluded.username,photo_url=excluded.photo_url,last_seen=CURRENT_TIMESTAMP`,
        roomId,uid,user.username||"Игрок",user.photo_url||"",roomId,roomId,uid);
      if(!joined.meta?.changes)return error("В голосовой комнате уже 8 участников",409);
      const peers=await all(db,"SELECT uid,username,photo_url FROM voice_members WHERE room_id=? AND uid<>? ORDER BY username",roomId,uid);
      if(!already){
        for(const peer of peers) await notifyUser(db,env,peer.uid,"Новый участник в войсе",(user.username||"Игрок")+" подключился к комнате «"+room.name+"».");
      }
      return response({ok:true,room,peers});
    }
    if (path === "/api/voice/leave" && method === "POST") {
      const data=await body(request), roomId=String(data.room_id||"").trim().toUpperCase();
      const leavingRoom=await one(db,"SELECT name FROM voice_rooms WHERE id=?",roomId);
      const remaining=await all(db,"SELECT uid FROM voice_members WHERE room_id=? AND uid<>?",roomId,uid);
      await run(db,"DELETE FROM voice_members WHERE room_id=? AND uid=?",roomId,uid);
      await run(db,"DELETE FROM voice_signals WHERE room_id=? AND (from_uid=? OR to_uid=?)",roomId,uid,uid);
      if(remaining.length){
        for(const peer of remaining) await notifyUser(db,env,peer.uid,"Участник вышел из войса",(user.username||"Игрок")+" покинул комнату «"+(leavingRoom?.name||"войс")+"».");
      }
      // Голосовые комнаты сохраняются после выхода всех участников, как обычные чаты.
      return response({ok:true});
    }
    if (path === "/api/voice/signal" && method === "POST") {
      const data=await body(request), roomId=String(data.room_id||"").trim().toUpperCase();
      const to=String(data.to||""), payload=data.payload;
      if(!payload||!["offer","answer","ice","state"].includes(String(payload.type||"")))return error("Некорректный сигнал");
      const sender=await one(db,"SELECT uid FROM voice_members WHERE room_id=? AND uid=?",roomId,uid);
      const receiver=await one(db,"SELECT uid FROM voice_members WHERE room_id=? AND uid=?",roomId,to);
      if(!sender||!receiver)return error("Участник уже вышел из комнаты");
      const packed=JSON.stringify(payload);
      if(packed.length>12000)return error("Слишком большой сигнал");
      await run(db,"INSERT INTO voice_signals(room_id,from_uid,to_uid,payload) VALUES(?,?,?,?)",roomId,uid,to,packed);
      return response({ok:true});
    }
    if (path === "/api/voice/poll" && method === "GET") {
      const roomId=String(url.searchParams.get("room_id")||"").trim().toUpperCase();
      const member=await one(db,"SELECT uid FROM voice_members WHERE room_id=? AND uid=?",roomId,uid);
      if(!member)return error("Ты не в голосовой комнате",403);
      await run(db,"UPDATE voice_members SET last_seen=CURRENT_TIMESTAMP WHERE room_id=? AND uid=?",roomId,uid);
      const signals=await all(db,"SELECT id,from_uid,payload FROM voice_signals WHERE room_id=? AND to_uid=? ORDER BY id LIMIT 100",roomId,uid);
      if(signals.length)await run(db,"DELETE FROM voice_signals WHERE id IN ("+signals.map(()=>"?").join(",")+")",...signals.map(x=>x.id));
      const members=await all(db,"SELECT uid,username,photo_url FROM voice_members WHERE room_id=? ORDER BY username",roomId);
      return response({ok:true,signals:signals.map(x=>({from:x.from_uid,...JSON.parse(x.payload)})),members});
    }
  }

  if (path === "/api/community/details" && method === "GET") {
    const kind=String(url.searchParams.get("kind")||"online");
    if(kind==="online"){
      const users=await all(db,"SELECT uid,username,photo_url,last_seen,created_at,CASE WHEN last_seen>=datetime('now','-90 seconds') THEN 1 ELSE 0 END AS is_online FROM users WHERE is_banned=0 ORDER BY is_online DESC,last_seen DESC,created_at DESC LIMIT 1000");
      return response({ok:true,kind,items:users});
    }
    if(kind==="registered"){
      const users=await all(db,"SELECT uid,username,photo_url,created_at FROM users WHERE is_banned=0 ORDER BY created_at DESC LIMIT 1000");
      return response({ok:true,kind,items:users});
    }
    if(kind==="withdrawals"){
      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const items=await all(db,"SELECT w.amount,w.created_at,u.uid,u.username,u.photo_url FROM wallet_withdrawals w LEFT JOIN users u ON u.uid=w.uid WHERE w.status IN ('approved','completed','paid','success') ORDER BY w.id DESC LIMIT 100");
      return response({ok:true,kind,items});
    }
    if(kind==="clans"){
      const items=await all(db,"SELECT c.id,c.name,c.created_at,u.username AS owner_username,u.photo_url AS owner_photo_url,(SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id=c.id) AS members FROM clans c LEFT JOIN users u ON u.uid=c.owner_uid ORDER BY c.id DESC LIMIT 100");
      return response({ok:true,kind,items});
    }
    return error("Неизвестный раздел",400);
  }

  if (path === "/api/heartbeat" && method === "POST") {
    await run(
      db,
      "UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE uid = ?",
      uid
    );

    return response({ ok: true });
  }

  if (path === "/api/me" && method === "GET") {
    await run(db,"CREATE TABLE IF NOT EXISTS user_profile_wallpapers(uid TEXT PRIMARY KEY,image_data TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const wallpaper=await one(db,"SELECT image_data FROM user_profile_wallpapers WHERE uid=?",uid);
    return response({
      ok: true,
      user: {...publicUser(user),profile_wallpaper:wallpaper?.image_data||""},
      role: isAdmin(uid, env) ? "admin" : "user",
      isAdmin: isAdmin(uid, env),
      is_admin: isAdmin(uid, env),
      adminConfigPresent: adminUidList(env).length > 0,
      adminUidConfiguredCount: adminUidList(env).length
    });
  }

  // ПРОФИЛЬ

  if ((path === "/api/profile" || path === "/api/profile/settings") && method === "POST") {
    const data = await body(request);

    // Avatar-only upload must not depend on profile form fields or social-link validation.
    if (Object.prototype.hasOwnProperty.call(data, "avatar_data")) {
      const avatar = String(data.avatar_data || "");
      if (avatar.length > 300000) return error("Фото слишком большое. Выбери другое.");
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(avatar)) {
        return error("Не удалось обработать фото. Выбери JPG, PNG или WebP.");
      }
      const saved = await run(db, "UPDATE users SET photo_url = ? WHERE uid = ?", avatar, uid);
      if (!saved.meta?.changes) return error("Не удалось сохранить фотографию профиля. Попробуй войти снова.", 404);
      const verified = await one(db, "SELECT photo_url FROM users WHERE uid = ?", uid);
      if (!verified?.photo_url || verified.photo_url !== avatar) {
        return error("Сервер не смог подтвердить сохранение аватарки. Попробуй ещё раз.", 500);
      }
      return response({ ok: true, photo_url: verified.photo_url });
    }

    const username = String(
      data.username ??
      data.displayName ??
      data.display_name ??
      user.username ??
      ""
    ).trim();

    if (username.length < 2 || username.length > 24) {
      return error("Имя должно содержать от 2 до 24 символов");
    }
    const nicknameChanged=username.toLowerCase()!==String(user.username||"").trim().toLowerCase();
    if(nicknameChanged){
      const current=await one(db,"SELECT nickname_updated_at FROM users WHERE uid=?",uid);
      if(current?.nickname_updated_at){
        const elapsed=Date.now()-new Date(String(current.nickname_updated_at).replace(" ","T")+"Z").getTime();
        const cooldown=7*24*60*60*1000;
        if(Number.isFinite(elapsed)&&elapsed<cooldown){
          const remaining=Math.ceil((cooldown-elapsed)/1000);
          return error("Ник можно изменить через "+Math.floor(remaining/86400)+" дн. "+Math.floor((remaining%86400)/3600)+" ч.",409);
        }
      }
    }
    const duplicateUsername = await one(db, "SELECT uid FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?)) AND uid <> ? LIMIT 1", username, uid);
    if (duplicateUsername) return error("Этот ник уже занят. Выбери другой.");

    let avatar = null;

    if (
      Object.prototype.hasOwnProperty.call(data, "avatar_data")
    ) {
      avatar = String(data.avatar_data || "");

      if (avatar.length > 300000) {
        return error("Фото слишком большое. Выбери другое.");
      }

      if (
        avatar &&
        !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(avatar)
      ) {
        return error("Неподдерживаемый формат изображения");
      }
    }

    const bio = String(data.bio ?? user.bio ?? "").trim().slice(0, 300);
    let myGames=[];try{const raw=data.my_games??user.my_games??"[]";myGames=Array.isArray(raw)?raw:JSON.parse(raw||"[]")}catch(_){};myGames=[...new Set(myGames.map(x=>String(x)).filter(x=>["standoff2","oxide","brawlstars","metro_royale"].includes(x)))].slice(0,4);const myGamesJson=JSON.stringify(myGames);const nicknameStamp=nicknameChanged?new Date().toISOString().replace("T"," ").replace("Z",""):(user.nickname_updated_at||null);
    const telegram = String(data.telegram_url ?? user.telegram_url ?? "").trim().slice(0, 300);
    const validLink = value => !value || /^https:\/\//i.test(value);
    if (!validLink(telegram)) return error("Ссылка Telegram должна начинаться с https://");
    let socialLinks = [];
    try {
      const rawLinks = data.social_links ?? user.social_links ?? "[]";
      socialLinks = typeof rawLinks === "string" ? JSON.parse(rawLinks || "[]") : rawLinks;
      const allowedHosts = {
        TikTok: ["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
        VK: ["vk.com", "www.vk.com", "m.vk.com"],
        YouTube: ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"],
        Telegram: ["t.me", "www.t.me", "telegram.me", "www.telegram.me"],
        Twitch: ["twitch.tv", "www.twitch.tv"]
      };
      if (!Array.isArray(socialLinks) || socialLinks.length > 5) return error("Можно добавить не более 5 ссылок");
      const usedPlatforms = new Set();
      socialLinks = socialLinks.map(link => {
        const title = String(link?.title || "").trim();
        const value = String(link?.url || "").trim().slice(0, 500);
        if (!Object.prototype.hasOwnProperty.call(allowedHosts, title)) throw new Error("Можно добавлять ссылки только на Telegram, VK, TikTok, YouTube и Twitch");
        if (usedPlatforms.has(title)) throw new Error("Можно добавить только одну ссылку на " + title);
        usedPlatforms.add(title);
        let parsed;
        try { parsed = new URL(value); } catch { throw new Error("Введи правильную ссылку для " + title); }
        if (parsed.protocol !== "https:" || !allowedHosts[title].includes(parsed.hostname.toLowerCase())) {
          throw new Error("Это не ссылка на " + title + ". Проверь адрес.");
        }
        return { title, url: value };
      });
    } catch (e) {
      return error(e?.message || "Проверь ссылки профиля");
    }
    const socialLinksJson = JSON.stringify(socialLinks);
    let profileUpdate;
    if (avatar !== null) {
      profileUpdate = await run(db, `UPDATE users SET username = ?, photo_url = ?, bio = ?, telegram_url = ?, social_links = ?, my_games = ?, nickname_updated_at = ?
        WHERE uid = ? AND NOT EXISTS (SELECT 1 FROM users other
          WHERE LOWER(TRIM(other.username)) = LOWER(TRIM(?)) AND other.uid <> ?)`,
        username, avatar || null, bio, telegram, socialLinksJson, myGamesJson, nicknameStamp, uid, username, uid);
    } else {
      profileUpdate = await run(db, `UPDATE users SET username = ?, bio = ?, telegram_url = ?, social_links = ?, my_games = ?, nickname_updated_at = ?
        WHERE uid = ? AND NOT EXISTS (SELECT 1 FROM users other
          WHERE LOWER(TRIM(other.username)) = LOWER(TRIM(?)) AND other.uid <> ?)`,
        username, bio, telegram, socialLinksJson, myGamesJson, nicknameStamp, uid, username, uid);
    }
    if (!profileUpdate.meta?.changes) {
      const current = await one(db, "SELECT uid FROM users WHERE uid = ?", uid);
      if (!current) return error("Профиль не найден", 404);
      return error("Этот ник уже занят. Выбери другой.", 409);
    }

    const updated = await one(
      db,
      "SELECT * FROM users WHERE uid = ?",
      uid
    );

    return response({
      ok: true,
      user: publicUser(updated)
    });
  }

  // КОШЕЛЁК

  if (path === "/api/wallet" && method === "GET") {
    await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const freshUser=await one(db,"SELECT coins FROM users WHERE uid=?",uid);
    const month=await one(db,"SELECT COALESCE(SUM(amount),0) AS used FROM wallet_withdrawals WHERE uid=? AND created_at>=datetime('now','start of month') AND status IN ('pending','approved','completed','paid','success')",uid);

    // Backfill history entries for withdrawals approved before this feature was added.
    const approvedWithdrawals=await all(db,"SELECT id,amount FROM wallet_withdrawals WHERE uid=? AND status='approved' ORDER BY id DESC LIMIT 200",uid);
    for(const withdrawal of approvedWithdrawals){
      const rubles=Number(withdrawal.amount)/20;
      const coins=Number(withdrawal.amount).toLocaleString("ru-RU");
      const legacyDescription="Вывод одобрен: "+rubles+" ₽ ("+coins+" GC-коинов)";
      const historyDescription=legacyDescription+" · заявка №"+withdrawal.id;
      await run(db,`INSERT INTO transactions(uid,amount,type,description)
        SELECT ?,0,'info',? WHERE NOT EXISTS(
          SELECT 1 FROM transactions WHERE uid=? AND type='info' AND (description=? OR description=?)
        )`,uid,historyDescription,uid,legacyDescription,historyDescription);
    }

    const transactions = await all(db, `
      SELECT id, amount, type, description, created_at
      FROM transactions WHERE uid = ? ORDER BY id DESC LIMIT 100
    `, uid);
    const balance=Number(freshUser?.coins||0),used=Number(month?.used||0);
    return response({ok:true,balance,coins:balance,wallet:{balance,coins:balance},monthlyUsed:used,monthlyRemaining:Math.max(0,10000-used),transactions:transactions.map(t=>({...t,kind:t.type,status:"completed",note:t.description}))});
  }

  if (path === "/api/wallet/withdraw" && method === "POST") {
    await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const data=await body(request),amount=Number(data.amount),method=String(data.method||""),details=String(data.details||"").trim();
    if(!Number.isInteger(amount)||amount<500||amount>10000)return error("Вывод доступен от 500 до 10 000 GC-коинов");
    if(!["sbp","card"].includes(method))return error("Выбери способ получения");
    if(details.length<8||details.length>80)return error("Проверь реквизиты для получения");
    if(method==="sbp"&&!/^[+\d()\s-]{10,25}$/.test(details))return error("Укажи правильный номер телефона для СБП");
    if(method==="card"&&!/^[\d\s-]{16,25}$/.test(details))return error("Укажи номер банковской карты РФ");
    const month=await one(db,"SELECT COALESCE(SUM(amount),0) AS used FROM wallet_withdrawals WHERE uid=? AND created_at>=datetime('now','start of month') AND status IN ('pending','approved','completed','paid','success')",uid);
    if(Number(month?.used||0)+amount>10000)return error("Месячный лимит — 10 000 GC-коинов. Остаток: "+Math.max(0,10000-Number(month?.used||0)));
    // Списание, создание заявки и запись истории выполняются одной D1-транзакцией.
    // changes() не позволяет создать заявку, если условное списание не прошло.
    const withdrawalBatch=await db.batch([
      db.prepare(`UPDATE users SET coins=coins-?
        WHERE uid=? AND coins>=?
        AND (SELECT COALESCE(SUM(amount),0) FROM wallet_withdrawals
          WHERE uid=? AND created_at>=datetime('now','start of month')
          AND status IN ('pending','approved','completed','paid','success')) + ? <= 10000`)
        .bind(amount,uid,amount,uid,amount),
      db.prepare(`INSERT INTO wallet_withdrawals(uid,amount,method,details,status)
        SELECT ?,?,?,?,'pending' WHERE changes()>0`).bind(uid,amount,method,details),
      db.prepare(`INSERT INTO transactions(uid,amount,type,description)
        SELECT ?,?,'debit',? WHERE changes()>0`)
        .bind(uid,-amount,"Заявка на вывод "+(amount/20)+" ₽")
    ]);
    if(!withdrawalBatch?.[0]?.meta?.changes){
      const current=await one(db,"SELECT coins FROM users WHERE uid=?",uid);
      const currentMonth=await one(db,"SELECT COALESCE(SUM(amount),0) AS used FROM wallet_withdrawals WHERE uid=? AND created_at>=datetime('now','start of month') AND status IN ('pending','approved','completed','paid','success')",uid);
      if(Number(currentMonth?.used||0)+amount>10000)return error("Месячный лимит — 10 000 GC-коинов. Остаток: "+Math.max(0,10000-Number(currentMonth?.used||0)));
      return error("Недостаточно GC-коинов на балансе");
    }
    await notifyGhostPlayAdmins(db,env,"Новая заявка на вывод GC-коинов","Игрок: "+String(user.username||"Игрок")+"\nСумма: "+amount+" GC-коинов ("+(amount/20)+" ₽)\nЗаявка №"+String(withdrawalBatch?.[1]?.meta?.last_row_id||""));
    return response({ok:true,amount,rubles:amount/20});
  }

  // Баннер главной страницы — публичное чтение настроек.
  if (path === "/api/home-banner" && method === "GET") {
    await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
    const rows = await all(db, "SELECT setting_key, setting_value FROM ghostplay_settings WHERE setting_key IN ('home_banner_image','home_banner_url','home_banner_active')");
    const settings = Object.fromEntries(rows.map(row => [row.setting_key, row.setting_value]));
    return response({ok:true,image_url:settings.home_banner_image||"",link_url:settings.home_banner_url||"",active:settings.home_banner_active==="1"});
  }

  // НОВОСТИ

  if (path === "/api/news" && method === "GET") {
    await ensureNewsEngagement(db);
    const welcomeTitle = "GhostPlay открыт для теста";
    const welcomeContent = "GhostPlay открыт для теста! Уже можно искать соперников и играть 1×1 и 2×2 в Standoff 2 и Brawl Stars. Скоро проведём первый турнир. Нашёл баг? Напиши в поддержку — поможешь нам сделать площадку лучше.";
    // Одноразовая миграция: удаление приветственного поста не создаст его повторно.
    await run(db, "CREATE TABLE IF NOT EXISTS app_migrations (migration_key TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    // Одноразовая миграция v2: гарантируем наличие активной приветственной новости.
    // Сначала активируем уже существующий пост или создаём его, затем фиксируем миграцию.
    await db.batch([
      db.prepare("UPDATE news SET active=1 WHERE title=? AND NOT EXISTS (SELECT 1 FROM app_migrations WHERE migration_key=?)").bind(welcomeTitle, "welcome_news_open_beta_v2"),
      db.prepare("INSERT INTO news (title, content, author, image_url, active) SELECT ?, ?, ?, NULL, 1 WHERE NOT EXISTS (SELECT 1 FROM app_migrations WHERE migration_key=?) AND NOT EXISTS (SELECT 1 FROM news WHERE title=?)").bind(welcomeTitle, welcomeContent, "GhostPlay", "welcome_news_open_beta_v2", welcomeTitle),
      db.prepare("INSERT OR IGNORE INTO app_migrations(migration_key) VALUES(?)").bind("welcome_news_open_beta_v2")
    ]);
    const news = await all(db, `
      SELECT n.id, n.title, n.content, n.content AS body, n.image_url, n.created_at,
        (SELECT COUNT(*) FROM news_comments c WHERE c.news_id=n.id) AS comments_count,
        (SELECT COUNT(*) FROM news_likes l WHERE l.news_id=n.id) AS likes,
        EXISTS(SELECT 1 FROM news_likes l WHERE l.news_id=n.id AND l.uid=?) AS liked
      FROM news n WHERE n.active = 1 ORDER BY n.id DESC LIMIT 50
    `, uid);
    const reactions = await all(db, `
      SELECT r.news_id,r.reaction,COUNT(*) AS count,
        MAX(CASE WHEN r.uid=? THEN 1 ELSE 0 END) AS mine
      FROM news_reactions r JOIN news n ON n.id=r.news_id
      WHERE n.active=1 GROUP BY r.news_id,r.reaction
    `, uid);
    const byNews = {};
    for (const r of reactions) {
      (byNews[r.news_id] ||= {})[r.reaction] = {count:Number(r.count||0),mine:!!r.mine};
    }
    for (const n of news) n.reactions = byNews[n.id] || {};
    return response({ok:true,news});
  }

  if (path === "/api/news/comments" && method === "GET") {
    await ensureNewsEngagement(db);
    const id=Number(url.searchParams.get("id"));
    if(!Number.isInteger(id)||id<1) return error("Некорректная новость");
    if(!await one(db,"SELECT id FROM news WHERE id=? AND active=1",id)) return error("Новость не найдена",404);
    await run(db,"CREATE TABLE IF NOT EXISTS news_comment_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,comment_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(comment_id,uid))");
    const comments=await all(db,`
      SELECT c.id,c.news_id,c.content,c.created_at,u.username
      FROM news_comments c LEFT JOIN users u ON u.uid=c.uid
      WHERE c.news_id=? ORDER BY c.id ASC
    `,id);
    for(const c of comments){const rr=await all(db,"SELECT emoji,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM news_comment_reactions WHERE comment_id=? GROUP BY emoji",uid,c.id);c.reactions=rr.map(x=>({emoji:x.emoji,count:Number(x.count),mine:!!x.mine}));}
    return response({ok:true,comments});
  }

  if (path === "/api/news/like" && method === "POST") {
    await ensureNewsEngagement(db);
    const data=await body(request), id=Number(data.id);
    if(!Number.isInteger(id)||id<1) return error("Некорректная новость");
    if(!await one(db,"SELECT id FROM news WHERE id=? AND active=1",id)) return error("Новость не найдена",404);
    const existing=await one(db,"SELECT id FROM news_likes WHERE news_id=? AND uid=?",id,uid);
    if(existing) await run(db,"DELETE FROM news_likes WHERE news_id=? AND uid=?",id,uid);
    else await run(db,"INSERT OR IGNORE INTO news_likes(news_id,uid) VALUES(?,?)",id,uid);
    const count=await one(db,"SELECT COUNT(*) AS count FROM news_likes WHERE news_id=?",id);
    return response({ok:true,liked:!existing,likes:Number(count?.count||0)});
  }

  if (path === "/api/news/reaction" && method === "POST") {
    await ensureNewsEngagement(db);
    const data=await body(request),id=Number(data.id),reaction=String(data.reaction||"");
    const allowed=["👍","❤️","🔥","😂"];
    if(!Number.isInteger(id)||id<1) return error("Некорректная новость");
    if(!allowed.includes(reaction)) return error("Неизвестная реакция");
    if(!await one(db,"SELECT id FROM news WHERE id=? AND active=1",id)) return error("Новость не найдена",404);
    await db.batch([
      db.prepare("DELETE FROM news_reactions WHERE news_id=? AND uid=? AND reaction=?").bind(id,uid,reaction),
      db.prepare("INSERT INTO news_reactions(news_id,uid,reaction) SELECT ?,?,? WHERE changes()=0 ON CONFLICT(news_id,uid) DO UPDATE SET reaction=excluded.reaction").bind(id,uid,reaction)
    ]);
    const rows=await all(db,"SELECT reaction,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM news_reactions WHERE news_id=? GROUP BY reaction",uid,id);
    const reactions={};
    for(const row of rows) reactions[row.reaction]={count:Number(row.count||0),mine:!!row.mine};
    return response({ok:true,reactions});
  }

  if (path === "/api/news/comments" && method === "POST") {
    await ensureNewsEngagement(db);
    const data=await body(request),id=Number(data.id),content=String(data.content||"").trim().slice(0,1000);
    if(!Number.isInteger(id)||id<1) return error("Некорректная новость");
    if(!content) return error("Напиши комментарий");
    if(!await one(db,"SELECT id FROM news WHERE id=? AND active=1",id)) return error("Новость не найдена",404);
    await run(db,"INSERT INTO news_comments(news_id,uid,content) VALUES(?,?,?)",id,uid,content);
    return response({ok:true});
  }

  // РЕЙТИНГОВЫЕ ОТЧЁТЫ: отдельные рейтинги по игре и режиму.
  if (path.startsWith("/api/ranked/")) {
    await run(db, `CREATE TABLE IF NOT EXISTS ranked_ratings (
      uid TEXT NOT NULL, game TEXT NOT NULL, mode TEXT NOT NULL,
      elo INTEGER NOT NULL DEFAULT 500, wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0, games_played INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(uid,game,mode), FOREIGN KEY(uid) REFERENCES users(uid)
    )`);
    await run(db, `CREATE TABLE IF NOT EXISTS ranked_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, game TEXT NOT NULL, mode TEXT NOT NULL,
      reporter_uid TEXT NOT NULL, team1_json TEXT NOT NULL, team2_json TEXT NOT NULL,
      score1 INTEGER NOT NULL, score2 INTEGER NOT NULL, winner_team INTEGER NOT NULL,
      proof_data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      admin_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT, reviewed_by TEXT
    )`);
    // Безопасная миграция: проверяем схему перед ALTER, чтобы не создавать ожидаемые SQLITE_ERROR на каждом запросе.
    const rankedReportColumns = new Set((await all(db, "PRAGMA table_info(ranked_reports)")).map(column => column.name));
    if (!rankedReportColumns.has("match_id")) await run(db, "ALTER TABLE ranked_reports ADD COLUMN match_id INTEGER");
    if (!rankedReportColumns.has("disputed_by")) await run(db, "ALTER TABLE ranked_reports ADD COLUMN disputed_by TEXT");
    if (!rankedReportColumns.has("disputed_at")) await run(db, "ALTER TABLE ranked_reports ADD COLUMN disputed_at TEXT");
    await run(db, "CREATE TABLE IF NOT EXISTS ranked_match_awards (game TEXT NOT NULL, match_id INTEGER NOT NULL, report_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(game,match_id))");
    try { await run(db, "CREATE UNIQUE INDEX IF NOT EXISTS idx_ranked_active_report_per_player_match ON ranked_reports(game,match_id,reporter_uid) WHERE status IN ('pending','disputed','processing')"); } catch (e) { /* старые дубликаты не должны останавливать рейтинговые API */ }

    // Один отчёт без подтверждения соперника НЕ начисляет Elo автоматически.
    // Оставляем его в очереди администратора; несовпадающие отчёты помечаем спорными.
    const staleReports=await all(db,"SELECT * FROM ranked_reports WHERE status='pending' AND created_at<=datetime('now','-15 minutes') ORDER BY id ASC LIMIT 50");
    for(const report of staleReports){
      if(!report.match_id) continue;
      const others=await all(db,"SELECT * FROM ranked_reports WHERE match_id=? AND game=? AND id<>? AND status IN ('pending','disputed')",report.match_id,report.game,report.id);
      for(const other of others){
        let a1=[],a2=[],b1=[],b2=[];
        try{a1=JSON.parse(report.team1_json||"[]");a2=JSON.parse(report.team2_json||"[]");b1=JSON.parse(other.team1_json||"[]");b2=JSON.parse(other.team2_json||"[]");}catch(e){continue;}
        const sortIds=values=>JSON.stringify([...values].map(String).sort());
        const reversed=sortIds(a1)===sortIds(b2)&&sortIds(a2)===sortIds(b1);
        if(!reversed) continue;
        const scoresAgree=Number(report.score1)===Number(other.score2)&&Number(report.score2)===Number(other.score1);
        if(!scoresAgree){
          const reason="Отчёты участников не совпали. Требуется проверка администратора.";
          await run(db,"UPDATE ranked_reports SET status='disputed',admin_reason=?,disputed_at=COALESCE(disputed_at,CURRENT_TIMESTAMP) WHERE id IN (?,?) AND status='pending'",reason,report.id,other.id);
        }
        break;
      }
    }
    if(path==="/api/ranked/report" && method==="POST"){
      const data=await body(request);
      const game=String(data.game||""), mode=String(data.mode||"");
      if(!["standoff2","brawlstars"].includes(game)||!["1v1","2v2"].includes(mode))return error("Выбери корректную игру и режим");
      const teammateInput=String(data.teammate_uid||"").trim();
      const opponentInput=String(data.opponent_uid||"").trim();
      const opponent2Input=String(data.opponent2_uid||"").trim();
      if(mode==="2v2"&&!teammateInput)return error("Укажи игровой ник напарника");
      if(!opponentInput||(mode==="2v2"&&!opponent2Input))return error("Укажи игровые ники всех соперников");
      const completedMatch=game==="standoff2"
        ? await one(db,"SELECT m.id FROM matches m JOIN match_players p ON p.match_id=m.id WHERE p.uid=? AND m.mode=? AND m.status='completed' ORDER BY m.id DESC LIMIT 1",uid,mode)
        : await one(db,"SELECT m.id FROM brawl_matches m JOIN brawl_match_players p ON p.match_id=m.id WHERE p.uid=? AND m.mode=? AND m.status='completed' ORDER BY m.id DESC LIMIT 1",uid,mode);
      if(!completedMatch)return error("Сначала найди соперника и отметь матч как завершённый. Результат можно отправить только после игры.");
      const resolvePlayer=async value=>value?await one(db,"SELECT uid FROM users WHERE lower(username)=lower(?) AND is_banned=0",value):null;
      const teammateRow=mode==="2v2"?await resolvePlayer(teammateInput):null;
      const opponentRow=await resolvePlayer(opponentInput);
      const opponent2Row=mode==="2v2"?await resolvePlayer(opponent2Input):null;
      if(mode==="2v2"&&!teammateRow)return error("Напарник не найден по нику GhostPlay");
      if(!opponentRow||(mode==="2v2"&&!opponent2Row))return error("Один или несколько соперников не найдены по никам GhostPlay");
      const team1=mode==="1v1"?[uid]:[uid,teammateRow.uid];
      const team2=mode==="1v1"?[opponentRow.uid]:[opponentRow.uid,opponent2Row.uid];
      const allIds=[...team1,...team2];
      if(new Set(allIds).size!==allIds.length)return error("Один игрок не может находиться в двух командах");
      const matchPlayers=game==="standoff2"
        ? await all(db,"SELECT uid,team FROM match_players WHERE match_id=? ORDER BY team,uid",completedMatch.id)
        : await all(db,"SELECT uid,team FROM brawl_match_players WHERE match_id=? ORDER BY team,uid",completedMatch.id);
      const actualTeams=[...new Set(matchPlayers.map(p=>Number(p.team)))].map(team=>matchPlayers.filter(p=>Number(p.team)===team).map(p=>String(p.uid)).sort());
      const sortIds=values=>[...values].map(String).sort();
      const sameIds=(a,b)=>JSON.stringify(sortIds(a))===JSON.stringify(sortIds(b));
      const teamsMatch=actualTeams.length===2&&(
        (sameIds(team1,actualTeams[0])&&sameIds(team2,actualTeams[1]))||
        (sameIds(team1,actualTeams[1])&&sameIds(team2,actualTeams[0]))
      );
      if(matchPlayers.length!==(mode==="1v1"?2:4)||!teamsMatch){
        return error("Указанные игроки не совпадают с составом последнего завершённого матча. Проверь игровые ники и напарников.");
      }
      const score1=Math.floor(Number(data.score1)),score2=Math.floor(Number(data.score2));
      if(!Number.isInteger(score1)||!Number.isInteger(score2)||score1<0||score2<0||score1===score2)return error("Укажи итоговый счёт, победитель не может быть ничьей");
      const proof=String(data.proof_data||"");
      if(proof.length>1800000||!validateRankedProof(proof))return error("Скриншот повреждён или не соответствует формату JPG, PNG или WebP. Максимальный размер — 1,3 МБ.");
      const alreadyAwarded=await one(db,"SELECT match_id FROM ranked_match_awards WHERE game=? AND match_id=?",game,completedMatch.id);
      if(alreadyAwarded)return error("За этот матч Elo уже начислено. Повторная отправка результата заблокирована.",409);
      const existingMatchReport=await one(db,"SELECT id,status FROM ranked_reports WHERE game=? AND match_id=? AND reporter_uid=? AND status IN ('pending','disputed','processing') LIMIT 1",game,completedMatch.id,uid);
      if(existingMatchReport)return error("Ты уже отправлял результат этого матча. Повторная отправка заблокирована.",409);
      const pending=await one(db,"SELECT id FROM ranked_reports WHERE reporter_uid=? AND status='pending' AND game=? AND mode=?",uid,game,mode);
      if(pending)return error("У тебя уже есть результат этого режима на проверке");
      // Анти-фарм: одни и те же соперники не могут приносить Elo чаще одного раза за 24 часа.
      const recentApproved=await all(db,"SELECT team1_json,team2_json FROM ranked_reports WHERE game=? AND mode=? AND status='approved' AND created_at>=datetime('now','-24 hours')",game,mode);
      const repeatedOpponent=recentApproved.some(row=>{
        let previous1=[],previous2=[];
        try{previous1=JSON.parse(row.team1_json||"[]");previous2=JSON.parse(row.team2_json||"[]")}catch(e){}
        return team1.some(playerId=>previous2.includes(playerId))||team2.some(playerId=>previous1.includes(playerId));
      });
      if(repeatedOpponent)return error("С этим соперником уже был рейтинговый матч за последние 24 часа. Повторно получить Elo можно завтра.");
      const result=await run(db,"INSERT INTO ranked_reports(game,mode,reporter_uid,team1_json,team2_json,score1,score2,winner_team,proof_data,match_id) VALUES(?,?,?,?,?,?,?,?,?,?)",game,mode,uid,JSON.stringify(team1),JSON.stringify(team2),score1,score2,score1>score2?1:2,proof,completedMatch.id);
      const reportId=Number(result.meta?.last_row_id||0);
      // Автоподтверждение: игроки с противоположных команд должны отправить одинаковый результат со своей стороны.
      const pendingReports=await all(db,"SELECT * FROM ranked_reports WHERE game=? AND mode=? AND match_id=? AND status='pending' AND id<>? ORDER BY id DESC LIMIT 50",game,mode,completedMatch.id,reportId);
      const sorted=(values)=>[...values].map(String).sort();
      const same=(a,b)=>JSON.stringify(sorted(a))===JSON.stringify(sorted(b));
      const opponentReport=pendingReports.find(r=>{
        let r1=[],r2=[];
        try{r1=JSON.parse(r.team1_json||"[]");r2=JSON.parse(r.team2_json||"[]")}catch(e){return false;}
        return same(team1,r2)&&same(team2,r1)&&Number(r.score1)===score2&&Number(r.score2)===score1&&r.reporter_uid!==uid;
      });
      const conflictingReport=pendingReports.find(r=>{
        let r1=[],r2=[];
        try{r1=JSON.parse(r.team1_json||"[]");r2=JSON.parse(r.team2_json||"[]")}catch(e){return false;}
        return same(team1,r2)&&same(team2,r1)&&
          !(Number(r.score1)===score2&&Number(r.score2)===score1)&&
          r.reporter_uid!==uid;
      });
      if(conflictingReport){
        const reason="Команды отправили разные результаты. Требуется ручная проверка администратора.";
        await run(db,"UPDATE ranked_reports SET status='disputed',admin_reason=?,disputed_at=CURRENT_TIMESTAMP WHERE id IN (?,?) AND status='pending'",reason,reportId,conflictingReport.id);
        return response({ok:true,id:reportId,status:"disputed",manual_review:true,message:"Результаты не совпали. Матч отправлен администратору; Elo не начисляется до решения."});
      }
      if(opponentReport){
        await run(db,"CREATE TABLE IF NOT EXISTS ranked_auto_awards(pair_key TEXT PRIMARY KEY,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
        const pairKey=[reportId,Number(opponentReport.id)].sort((a,b)=>a-b).join(":");
        const ids=[...team1,...team2];
        for(const playerId of ids)await run(db,"INSERT OR IGNORE INTO ranked_ratings(uid,game,mode) VALUES(?,?,?)",playerId,game,mode);
        const ratings=await all(db,"SELECT uid,elo FROM ranked_ratings WHERE game=? AND mode=? AND uid IN ("+ids.map(()=>"?").join(",")+")",game,mode,...ids);
        const avg1=team1.reduce((sum,id)=>sum+Number(ratings.find(x=>x.uid===id)?.elo||500),0)/team1.length;
        const avg2=team2.reduce((sum,id)=>sum+Number(ratings.find(x=>x.uid===id)?.elo||500),0)/team2.length;
        const expected1=1/(1+Math.pow(10,(avg2-avg1)/400)),expected2=1-expected1;
        const actual1=score1>score2?1:0,actual2=1-actual1;
        const delta1=Math.round(32*(actual1-expected1)),delta2=Math.round(32*(actual2-expected2));
        // Claim pair, claim match, update all ratings and close both reports atomically.
        const autoAwardStatements=[
          db.prepare("INSERT OR IGNORE INTO ranked_auto_awards(pair_key) VALUES(?)").bind(pairKey),
          db.prepare(`INSERT OR IGNORE INTO ranked_match_awards(game,match_id,report_id)
            SELECT ?,?,? WHERE changes()>0`).bind(game,completedMatch.id,reportId),
          ...ids.map(playerId=>db.prepare(`INSERT OR IGNORE INTO ranked_ratings(uid,game,mode)
            SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`)
            .bind(playerId,game,mode,game,completedMatch.id,reportId)),
          ...team1.map(playerId=>db.prepare(`UPDATE ranked_ratings SET elo=MAX(0,elo+?),wins=wins+?,losses=losses+?,games_played=games_played+1
            WHERE uid=? AND game=? AND mode=? AND EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`)
            .bind(delta1,actual1,1-actual1,playerId,game,mode,game,completedMatch.id,reportId)),
          ...team2.map(playerId=>db.prepare(`UPDATE ranked_ratings SET elo=MAX(0,elo+?),wins=wins+?,losses=losses+?,games_played=games_played+1
            WHERE uid=? AND game=? AND mode=? AND EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`)
            .bind(delta2,actual2,1-actual2,playerId,game,mode,game,completedMatch.id,reportId)),
          db.prepare(`UPDATE ranked_reports SET status='approved',admin_reason=CASE
            WHEN EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)
            THEN 'Результат автоматически подтверждён совпадающими отчётами обеих команд'
            ELSE 'Elo за этот матч уже был начислен ранее.' END,
            reviewed_at=CURRENT_TIMESTAMP,reviewed_by='system'
            WHERE id IN (?,?) AND status='pending'
              AND EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=?)`)
            .bind(game,completedMatch.id,reportId,reportId,opponentReport.id,game,completedMatch.id)
        ];
        const autoAwardBatch=await db.batch(autoAwardStatements);
        const finalReport=await one(db,"SELECT status FROM ranked_reports WHERE id=?",reportId);
        if(finalReport?.status==="approved"){
          const matchWasAwarded=await one(db,"SELECT report_id FROM ranked_match_awards WHERE game=? AND match_id=?",game,completedMatch.id);
          if(Number(matchWasAwarded?.report_id)===reportId){
            for(const playerId of ids)await notifyUser(db,env,playerId,"Рейтинговый матч подтверждён","Обе команды подтвердили результат. Elo начислен.");
            return response({ok:true,id:reportId,status:"approved",auto_approved:true,message:"Обе команды подтвердили одинаковый счёт. Elo начислен автоматически."});
          }
          return response({ok:true,id:reportId,status:"approved",already_awarded:true,message:"За этот матч Elo уже начислялся. Повторное начисление заблокировано."});
        }
        if(!autoAwardBatch?.[0]?.meta?.changes)return response({ok:true,id:reportId,status:"pending"});
      }
      return response({ok:true,id:reportId,status:"pending"});
    }
    if(path==="/api/ranked/no-show"&&method==="POST"){
      const data=await body(request),game=String(data.game||""),matchId=Number(data.match_id),reason=String(data.reason||"").trim().slice(0,400),proof=String(data.proof_data||"");
      if(!["standoff2","brawlstars"].includes(game)||!Number.isInteger(matchId)||matchId<1)return error("Некорректная игра или матч");
      if(reason.length<5)return error("Укажи причину жалобы на неявку");
      if(!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(proof)||proof.length>1800000)return error("Прикрепи скриншот чата или неявки (JPG, PNG или WebP до 1,3 МБ)");
      const match=game==="standoff2"
        ? await one(db,"SELECT id,mode,status,created_at FROM matches WHERE id=?",matchId)
        : await one(db,"SELECT id,mode,status,created_at FROM brawl_matches WHERE id=?",matchId);
      if(!match||!["waiting","void"].includes(match.status))return error("Жалобу на неявку можно отправить только по матчу, который не состоялся");
      const createdAt=Date.parse(String(match.created_at||"").replace(" ","T")+"Z");
      if(!Number.isFinite(createdAt)||Date.now()-createdAt<600000)return error("Сначала подожди 10 минут после создания матча");
      const players=game==="standoff2"
        ? await all(db,"SELECT uid,team FROM match_players WHERE match_id=? ORDER BY team,uid",matchId)
        : await all(db,"SELECT uid,team FROM brawl_match_players WHERE match_id=? ORDER BY team,uid",matchId);
      if(players.length!==(match.mode==="1v1"?2:4))return error("В матче не хватает участников для проверки");
      const teams=[...new Set(players.map(p=>Number(p.team)))].map(team=>players.filter(p=>Number(p.team)===team).map(p=>String(p.uid)).sort());
      if(teams.length!==2)return error("Не удалось определить команды матча");
      const myTeam=teams.find(team=>team.includes(uid));
      if(!myTeam)return error("Отправить жалобу может только участник матча",403);
      const otherTeam=teams.find(team=>team!==myTeam);
      const existing=await one(db,"SELECT id FROM ranked_reports WHERE match_id=? AND status IN ('pending','disputed','processing','approved') LIMIT 1",matchId);
      if(existing)return error("По этому матчу уже есть результат или жалоба");
      const report=await run(db,"INSERT INTO ranked_reports(game,mode,reporter_uid,team1_json,team2_json,score1,score2,winner_team,proof_data,status,admin_reason,match_id,disputed_by,disputed_at) VALUES(?,?,?,?,?,1,0,1,?,'disputed',?,?,?,CURRENT_TIMESTAMP)",game,match.mode,uid,JSON.stringify(myTeam),JSON.stringify(otherTeam),proof,"Жалоба на неявку: "+reason,matchId,uid);
      return response({ok:true,id:report.meta?.last_row_id,status:"disputed",message:"Жалоба отправлена администратору. Elo не начисляется автоматически."});
    }
    if(path==="/api/ranked/dispute"&&method==="POST"){
      const data=await body(request),id=Number(data.id),reason=String(data.reason||"").trim().slice(0,500);
      if(!Number.isInteger(id)||id<1||reason.length<5)return error("Укажи причину спора (не менее 5 символов)");
      const report=await one(db,"SELECT id,team1_json,team2_json,status FROM ranked_reports WHERE id=?",id);
      if(!report)return error("Результат не найден",404);
      let participants=[];try{participants=[...JSON.parse(report.team1_json||"[]"),...JSON.parse(report.team2_json||"[]")]}catch(e){}
      if(!participants.includes(uid))return error("Оспорить результат может только участник матча",403);
      if(report.status!=="pending")return error("Этот результат уже нельзя оспорить");
      const changed=await run(db,"UPDATE ranked_reports SET status='disputed',admin_reason=?,disputed_by=?,disputed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'",reason,uid,id);
      if(!changed.meta?.changes)return error("Результат уже изменился. Обнови страницу.");
      return response({ok:true,status:"disputed"});
    }
    if(path==="/api/ranked/pending-for-me"&&method==="GET"){
      const game=String(url.searchParams.get("game")||"standoff2"),mode=String(url.searchParams.get("mode")||"1v1");
      if(!["standoff2","brawlstars"].includes(game)||!["1v1","2v2"].includes(mode))return error("Некорректная игра или режим");
      const rows=await all(db,"SELECT id,game,mode,reporter_uid,team1_json,team2_json,score1,score2,status,admin_reason,created_at,disputed_at FROM ranked_reports WHERE game=? AND mode=? AND status IN ('pending','disputed') ORDER BY id DESC LIMIT 50",game,mode);
      const visible=[];
      for(const row of rows){
        let team1=[],team2=[];try{team1=JSON.parse(row.team1_json||"[]");team2=JSON.parse(row.team2_json||"[]")}catch(e){}
        if(!team1.includes(uid)&&!team2.includes(uid))continue;
        const ids=[...team1,...team2],players=await all(db,"SELECT uid,username FROM users WHERE uid IN ("+ids.map(()=>"?").join(",")+")",...ids);
        visible.push({...row,team1:team1.map(id=>players.find(p=>p.uid===id)?.username||"Игрок"),team2:team2.map(id=>players.find(p=>p.uid===id)?.username||"Игрок"),mine:row.reporter_uid===uid});
      }
      return response({ok:true,reports:visible});
    }
    if(path==="/api/ranked/my-reports"&&method==="GET"){
      const game=String(url.searchParams.get("game")||"standoff2"),mode=String(url.searchParams.get("mode")||"1v1");
      if(!["standoff2","brawlstars"].includes(game)||!["1v1","2v2"].includes(mode))return error("Некорректный режим");
      const reports=await all(db,"SELECT id,game,mode,score1,score2,status,admin_reason,created_at FROM ranked_reports WHERE reporter_uid=? AND game=? AND mode=? ORDER BY id DESC LIMIT 20",uid,game,mode);
      return response({ok:true,reports});
    }
    if(path==="/api/ranked/stats"&&method==="GET"){
      const game=String(url.searchParams.get("game")||"standoff2"),mode=String(url.searchParams.get("mode")||"1v1");
      if(!["standoff2","brawlstars"].includes(game)||!["1v1","2v2"].includes(mode))return error("Некорректный рейтинг");
      await run(db,"INSERT OR IGNORE INTO ranked_ratings(uid,game,mode) VALUES(?,?,?)",uid,game,mode);
      const stats=await one(db,"SELECT elo,wins,losses,games_played FROM ranked_ratings WHERE uid=? AND game=? AND mode=?",uid,game,mode);
      return response({ok:true,stats:stats||{elo:500,wins:0,losses:0,games_played:0}});
    }
    if(path==="/api/ranked/leaderboard"&&method==="GET"){
      const game=String(url.searchParams.get("game")||"standoff2"),mode=String(url.searchParams.get("mode")||"1v1");
      if(!["standoff2","brawlstars"].includes(game)||!["1v1","2v2"].includes(mode))return error("Некорректный рейтинг");
      const leaderboard=await all(db,"SELECT u.uid,u.username,u.photo_url,r.elo,r.wins,r.losses,r.games_played FROM ranked_ratings r JOIN users u ON u.uid=r.uid WHERE r.game=? AND r.mode=? AND r.games_played>0 AND u.is_banned=0 ORDER BY r.elo DESC,r.wins DESC,u.username ASC LIMIT 100",game,mode);
      return response({ok:true,leaderboard});
    }
  }

  // РЕЙТИНГ

  if (path === "/api/leaderboard" && method === "GET") {
    const leaders = await all(db, `
      SELECT uid, username, username AS display_name,
        photo_url, elo, wins, losses, games_played, coins
      FROM users
      WHERE is_banned = 0
      ORDER BY elo DESC, wins DESC
      LIMIT 100
    `);

    return response({
      ok: true,
      leaderboard: leaders.map((u, i) => ({
        ...u,
        place: i + 1,
        rank: i + 1
      })),
      users: leaders
    });
  }

  // МАТЧИ
  // Создаём базовые таблицы рейтинговых матчей, если их ещё нет в D1.
  await run(db, `CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL DEFAULT '1v1',
    status TEXT NOT NULL DEFAULT 'waiting',
    winner_uid TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS match_players (
    match_id INTEGER NOT NULL,
    uid TEXT NOT NULL,
    team INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY(match_id,uid)
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS match_queue (
    uid TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT '1v1',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    claim_token TEXT,
    claim_at TEXT
  )`);
  // Older databases may have match_queue without a PRIMARY KEY/UNIQUE constraint on uid.
  // Migrate only once: keep the newest row per user, then add the unique index for ON CONFLICT(uid).
  const matchQueueIndexes = await all(db, "PRAGMA index_list(match_queue)");
  if (!matchQueueIndexes.some(index => index.name === "idx_match_queue_uid_unique")) {
    await run(db, "DELETE FROM match_queue WHERE rowid NOT IN (SELECT MAX(rowid) FROM match_queue GROUP BY uid)");
    await run(db, "CREATE UNIQUE INDEX idx_match_queue_uid_unique ON match_queue(uid)");
  }
  const standoffQueueCols=new Set((await all(db,"PRAGMA table_info(match_queue)")).map(column=>column.name));
  if(!standoffQueueCols.has("last_seen_at"))await run(db,"ALTER TABLE match_queue ADD COLUMN last_seen_at TEXT");
  await run(db,"DELETE FROM match_queue WHERE COALESCE(last_seen_at,created_at) < datetime('now','-90 seconds') AND claim_token IS NULL");
  try { await run(db, "CREATE INDEX IF NOT EXISTS idx_match_queue_mode_created ON match_queue(mode,created_at)"); } catch (_) {}
  try { await run(db, "CREATE INDEX IF NOT EXISTS idx_match_players_uid ON match_players(uid,match_id)"); } catch (_) {}

  if (path === "/api/matches/join" && method === "POST") {
    const data = await body(request);
    const mode = String(data.mode || "1v1");
    if (!["1v1", "2v2"].includes(mode)) return error("Неизвестный режим");
    const active = await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM match_players mp JOIN matches m ON m.id=mp.match_id WHERE mp.uid=? AND m.status='waiting' ORDER BY m.id DESC LIMIT 1",uid);
    if(active) return response({ok:true,status:"matched",mode,match:active});
    const matchQueueColumns=new Set((await all(db,"PRAGMA table_info(match_queue)")).map(column=>column.name));
    if(!matchQueueColumns.has("claim_token"))await run(db,"ALTER TABLE match_queue ADD COLUMN claim_token TEXT");
    if(!matchQueueColumns.has("claim_at"))await run(db,"ALTER TABLE match_queue ADD COLUMN claim_at TEXT");
    await run(db,"UPDATE match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token IS NOT NULL AND (claim_at IS NULL OR claim_at < datetime('now','-2 minutes'))");
    await run(db,"INSERT INTO match_queue(uid,mode,last_seen_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET mode=excluded.mode,created_at=CURRENT_TIMESTAMP,last_seen_at=CURRENT_TIMESTAMP WHERE match_queue.claim_token IS NULL",uid,mode);
    const needed=mode==="1v1"?2:4;
    const queued=await one(db,"SELECT COUNT(*) AS count FROM match_queue WHERE mode=? AND claim_token IS NULL",mode);
    if(Number(queued?.count||0)<needed)return response({ok:true,status:"searching",mode,match:null});
    const claimToken=crypto.randomUUID();
    const chosen=await all(db,"UPDATE match_queue SET claim_token=?,claim_at=CURRENT_TIMESTAMP WHERE uid IN (SELECT uid FROM match_queue WHERE mode=? AND claim_token IS NULL ORDER BY created_at ASC,uid ASC LIMIT ?) AND claim_token IS NULL RETURNING uid",claimToken,mode,needed);
    if(chosen.length>=needed){
      await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
      const created=await run(db,"INSERT INTO matches(mode,status) VALUES(?,'waiting')",mode);
      const matchId=Number(created.meta?.last_row_id||0);
      if(matchId){
        for(let i=0;i<chosen.length;i++) await run(db,"INSERT OR IGNORE INTO match_players(match_id,uid,team) VALUES(?,?,?)",matchId,chosen[i].uid,mode==="1v1"?(i+1):(i<2?1:2));
        await run(db,"DELETE FROM match_queue WHERE claim_token=?",claimToken);
        for(const p of chosen) await notifyUser(db,env,p.uid,"Соперники найдены!","Матч Standoff 2 "+mode+" создан. Открой раздел «Играть», чтобы продолжить.");
      }else{
        await run(db,"UPDATE match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token=?",claimToken);
      }
    }else{
      await run(db,"UPDATE match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token=?",claimToken);
    }
    const match=await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM match_players mp JOIN matches m ON m.id=mp.match_id WHERE mp.uid=? AND m.status IN ('waiting','completed') ORDER BY m.id DESC LIMIT 1",uid);
    return response({ok:true,status:match?"matched":"searching",mode,match:match||null});
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await run(
      db,
      "DELETE FROM match_queue WHERE uid = ?",
      uid
    );

    return response({ ok: true });
  }

  if(path==="/api/matches/cancel"&&method==="POST"){
    const data=await body(request),matchId=Number(data.match_id);
    if(!Number.isInteger(matchId)||matchId<1)return error("Матч не найден");
    const member=await one(db,"SELECT uid FROM match_players WHERE match_id=? AND uid=?",matchId,uid);
    if(!member)return error("Ты не участник этого матча",403);
    const match=await one(db,"SELECT id,mode,status,created_at FROM matches WHERE id=?",matchId);
    if(!match||!["waiting","completed"].includes(match.status))return error("Этот матч уже нельзя отменить");
    await run(db,"CREATE TABLE IF NOT EXISTS ranked_reports (id INTEGER PRIMARY KEY AUTOINCREMENT,game TEXT NOT NULL,mode TEXT NOT NULL,reporter_uid TEXT NOT NULL,team1_json TEXT NOT NULL,team2_json TEXT NOT NULL,score1 INTEGER NOT NULL,score2 INTEGER NOT NULL,winner_team INTEGER NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',admin_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT)");
    const report=await one(db,"SELECT id FROM ranked_reports WHERE game='standoff2' AND mode=? AND reporter_uid IN (SELECT uid FROM match_players WHERE match_id=?) AND created_at>=? LIMIT 1",match.mode,matchId,match.created_at);
    if(report)return error("Результат уже отправлен. Отменить этот матч нельзя");
    await run(db,"UPDATE matches SET status='void' WHERE id=? AND status IN ('waiting','completed')",matchId);
    await run(db,"DELETE FROM ranked_match_finish_confirmations WHERE game='standoff2' AND match_id=?",matchId);
    await run(db,"DELETE FROM ranked_match_finish_state WHERE game='standoff2' AND match_id=?",matchId);
    await run(db,"DELETE FROM match_queue WHERE uid IN (SELECT uid FROM match_players WHERE match_id=?)",matchId);
    return response({ok:true,status:"void"});
  }

  if (path === "/api/matches/history" && method === "GET") {
    const scope=url.searchParams.get("scope")==="all"?"all":"mine";
    const history=scope==="all"
      ? await all(db,"SELECT m.id,m.mode,m.status,m.winner_uid,m.created_at,GROUP_CONCAT(COALESCE(u.username,'Игрок'), ', ') AS player_names FROM matches m LEFT JOIN match_players mp ON mp.match_id=m.id LEFT JOIN users u ON u.uid=mp.uid GROUP BY m.id ORDER BY m.id DESC LIMIT 50")
      : await all(db,"SELECT m.id,m.mode,m.status,m.winner_uid,m.created_at,mp.team,GROUP_CONCAT(COALESCE(u.username,'Игрок'), ', ') AS player_names FROM match_players mine JOIN matches m ON m.id=mine.match_id LEFT JOIN match_players mp ON mp.match_id=m.id LEFT JOIN users u ON u.uid=mp.uid WHERE mine.uid=? GROUP BY m.id ORDER BY m.id DESC LIMIT 50",uid);
    return response({ok:true,matches:history,history});
  }

  if (path === "/api/matches/status" && method === "GET") {
    const mode=String(url.searchParams.get("mode")||"1v1");
    if(!["1v1","2v2"].includes(mode))return error("Неизвестный режим");
    await run(db,"UPDATE match_queue SET last_seen_at=CURRENT_TIMESTAMP WHERE uid=?",uid);
    const searching=await one(db,"SELECT COUNT(*) AS count FROM match_queue WHERE mode=?",mode);
    const mine=await one(db,"SELECT mode FROM match_queue WHERE uid=?",uid);
    const match=await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM match_players mp JOIN matches m ON m.id=mp.match_id WHERE mp.uid=? AND m.status IN ('waiting','completed','void') ORDER BY m.id DESC LIMIT 1",uid);
    await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
    await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
    await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
    let finishState=null;
    if(match){
      finishState=await one(db,"SELECT started_at,CAST(MAX(0,600-(strftime('%s','now')-strftime('%s',started_at))) AS INTEGER) AS seconds_left FROM ranked_match_finish_state WHERE game='standoff2' AND match_id=?",match.id);
      if(match.status==="waiting"&&finishState&&Number(finishState.seconds_left||0)<=0){await run(db,"UPDATE matches SET status='void' WHERE id=? AND status='waiting'",match.id);match.status="void";}
    }
    const finishCounts=match?await one(db,"SELECT (SELECT COUNT(*) FROM match_players WHERE match_id=?) AS total,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='standoff2' AND match_id=?) AS confirmed,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='standoff2' AND match_id=? AND uid=?) AS mine",match.id,match.id,match.id,uid):null;
    const players=match?await all(db,"SELECT mp.uid,mp.team,u.username,u.photo_url,d.game_id FROM match_players mp JOIN users u ON u.uid=mp.uid LEFT JOIN ranked_match_external_details d ON d.game='standoff2' AND d.match_id=mp.match_id AND d.uid=mp.uid WHERE mp.match_id=? ORDER BY mp.team,mp.uid",match.id):[];
    return response({ok:true,searching:Number(searching?.count||0),searching_mode:mine?.mode||null,searching_mine:mine?.mode===mode,match:match?{...match,players,finish_confirmed:Number(finishCounts?.confirmed||0),finish_total:Number(finishCounts?.total||0),finish_confirmed_by_me:Number(finishCounts?.mine||0),finish_seconds_left:finishState?Number(finishState.seconds_left):null}:null});
  }
  if(path==="/api/matches/details"&&method==="POST"){
    await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
    const data=await body(request),matchId=Number(data.match_id),gameId=String(data.game_id||"").trim().slice(0,80);
    if(!Number.isInteger(matchId)||matchId<1||!gameId)return error("Укажи свой игровой ID Standoff 2");
    if(!/^[A-Za-z0-9_-]{3,80}$/.test(gameId))return error("Игровой ID должен содержать от 3 до 80 латинских букв, цифр, дефисов или подчёркиваний");
    const member=await one(db,"SELECT uid FROM match_players WHERE match_id=? AND uid=?",matchId,uid);
    if(!member)return error("Ты не участник этого матча",403);
    await run(db,"INSERT INTO ranked_match_external_details(game,match_id,uid,game_id) VALUES('standoff2',?,?,?) ON CONFLICT(game,match_id,uid) DO UPDATE SET game_id=excluded.game_id,updated_at=CURRENT_TIMESTAMP",matchId,uid,gameId);
    return response({ok:true});
  }
  if(path==="/api/matches/finish"&&method==="POST"){
    const data=await body(request),matchId=Number(data.match_id);
    if(!Number.isInteger(matchId)||matchId<1)return error("Матч не найден");
    const member=await one(db,"SELECT uid FROM match_players WHERE match_id=? AND uid=?",matchId,uid);
    if(!member)return error("Ты не участник этого матча",403);
    const match=await one(db,"SELECT id,status FROM matches WHERE id=?",matchId);
    if(!match||!["waiting","completed"].includes(match.status))return error("Матч уже неактивен");
    if(match.status==="completed")return response({ok:true,status:"completed"});
    await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
    await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
    await run(db,"INSERT OR IGNORE INTO ranked_match_finish_state(game,match_id) VALUES('standoff2',?)",matchId);
    const timer=await one(db,"SELECT started_at,CAST(MAX(0,600-(strftime('%s','now')-strftime('%s',started_at))) AS INTEGER) AS seconds_left FROM ranked_match_finish_state WHERE game='standoff2' AND match_id=?",matchId);
    if(Number(timer?.seconds_left||0)<=0){
      await run(db,"UPDATE matches SET status='void' WHERE id=? AND status='waiting'",matchId);
      return response({ok:true,status:"void",message:"Время подтверждения истекло. Матч не состоялся."});
    }
    await run(db,"INSERT OR IGNORE INTO ranked_match_finish_confirmations(game,match_id,uid) VALUES('standoff2',?,?)",matchId,uid);
    const counts=await one(db,"SELECT (SELECT COUNT(*) FROM match_players WHERE match_id=?) AS total,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='standoff2' AND match_id=?) AS confirmed",matchId,matchId);
    if(Number(counts?.total||0)>0&&Number(counts.confirmed||0)>=Number(counts.total||0)){
      await run(db,"UPDATE matches SET status='completed' WHERE id=? AND status='waiting'",matchId);
      return response({ok:true,status:"completed",confirmed:Number(counts.confirmed),total:Number(counts.total)});
    }
    return response({ok:true,status:"finishing",confirmed:Number(counts?.confirmed||0),total:Number(counts?.total||0),seconds_left:Number(timer.seconds_left)});
  }


  // BRAWL STARS: separate rating, queue and match history.
  if (path.startsWith("/api/brawl/")) {
    await run(db, `CREATE TABLE IF NOT EXISTS brawl_player_stats (
      uid TEXT PRIMARY KEY, elo INTEGER NOT NULL DEFAULT 500,
      wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0,
      games_played INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(uid) REFERENCES users(uid)
    )`);
    await run(db, `CREATE TABLE IF NOT EXISTS brawl_match_queue (
      uid TEXT PRIMARY KEY, mode TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(uid) REFERENCES users(uid)
    )`);
    const brawlQueueSchemaCols=new Set((await all(db,"PRAGMA table_info(brawl_match_queue)")).map(column=>column.name));
    if(!brawlQueueSchemaCols.has("claim_token"))await run(db,"ALTER TABLE brawl_match_queue ADD COLUMN claim_token TEXT");
    if(!brawlQueueSchemaCols.has("claim_at"))await run(db,"ALTER TABLE brawl_match_queue ADD COLUMN claim_at TEXT");
    if(!brawlQueueSchemaCols.has("last_seen_at"))await run(db,"ALTER TABLE brawl_match_queue ADD COLUMN last_seen_at TEXT");
    await run(db,"DELETE FROM brawl_match_queue WHERE COALESCE(last_seen_at,created_at) < datetime('now','-90 seconds') AND claim_token IS NULL");
    await run(db, `CREATE TABLE IF NOT EXISTS brawl_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting', winner_uid TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await run(db, `CREATE TABLE IF NOT EXISTS brawl_match_players (
      match_id INTEGER NOT NULL, uid TEXT NOT NULL, team INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(match_id,uid)
    )`);
    await run(db,"INSERT OR IGNORE INTO brawl_player_stats(uid) VALUES(?)",uid);
    if(path==="/api/brawl/stats"&&method==="GET"){
      const stats=await one(db,"SELECT elo,wins,losses,games_played FROM brawl_player_stats WHERE uid=?",uid);
      return response({ok:true,stats:stats||{elo:500,wins:0,losses:0,games_played:0}});
    }
    if(path==="/api/brawl/leaderboard"&&method==="GET"){
      const leaders=await all(db,`SELECT s.uid,u.username,u.photo_url,s.elo,s.wins,s.losses,s.games_played FROM brawl_player_stats s JOIN users u ON u.uid=s.uid WHERE u.is_banned=0 ORDER BY s.elo DESC,s.wins DESC LIMIT 100`);
      return response({ok:true,leaderboard:leaders.map((p,i)=>({...p,place:i+1,rank:i+1}))});
    }
    if(path==="/api/brawl/matches/join"&&method==="POST"){
      const data=await body(request),mode=String(data.mode||"1v1");
      if(!["1v1","2v2"].includes(mode))return error("Неизвестный режим");
      const active=await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM brawl_match_players p JOIN brawl_matches m ON m.id=p.match_id WHERE p.uid=? AND m.status='waiting' ORDER BY m.id DESC LIMIT 1",uid);
      if(active)return response({ok:true,status:"matched",mode,match:active});
      const brawlQueueColumns=new Set((await all(db,"PRAGMA table_info(brawl_match_queue)")).map(column=>column.name));
      if(!brawlQueueColumns.has("claim_token"))await run(db,"ALTER TABLE brawl_match_queue ADD COLUMN claim_token TEXT");
      if(!brawlQueueColumns.has("claim_at"))await run(db,"ALTER TABLE brawl_match_queue ADD COLUMN claim_at TEXT");
      await run(db,"UPDATE brawl_match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token IS NOT NULL AND (claim_at IS NULL OR claim_at < datetime('now','-2 minutes'))");
      await run(db,"INSERT INTO brawl_match_queue(uid,mode,last_seen_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET mode=excluded.mode,created_at=CURRENT_TIMESTAMP,last_seen_at=CURRENT_TIMESTAMP WHERE brawl_match_queue.claim_token IS NULL",uid,mode);
      const needed=mode==="1v1"?2:4;
      const queued=await one(db,"SELECT COUNT(*) AS count FROM brawl_match_queue WHERE mode=? AND claim_token IS NULL",mode);
      if(Number(queued?.count||0)<needed)return response({ok:true,status:"searching",mode,match:null});
      const claimToken=crypto.randomUUID();
      const chosen=await all(db,"UPDATE brawl_match_queue SET claim_token=?,claim_at=CURRENT_TIMESTAMP WHERE uid IN (SELECT uid FROM brawl_match_queue WHERE mode=? AND claim_token IS NULL ORDER BY created_at ASC,uid ASC LIMIT ?) AND claim_token IS NULL RETURNING uid",claimToken,mode,needed);
      if(chosen.length>=needed){
        await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
          await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
          await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
          const created=await run(db,"INSERT INTO brawl_matches(mode,status) VALUES(?,'waiting')",mode);
        const matchId=Number(created.meta?.last_row_id||0);
        if(matchId){
          for(let i=0;i<chosen.length;i++)await run(db,"INSERT OR IGNORE INTO brawl_match_players(match_id,uid,team) VALUES(?,?,?)",matchId,chosen[i].uid,mode==="1v1"?(i+1):(i<2?1:2));
          await run(db,"INSERT OR IGNORE INTO ranked_match_external_details(game,match_id,uid) VALUES('brawlstars',?,?)",matchId,chosen[0].uid);
          await run(db,"DELETE FROM brawl_match_queue WHERE claim_token=?",claimToken);
          for(const p of chosen) await notifyUser(db,env,p.uid,"Соперники найдены!","Матч Brawl Stars "+mode+" создан. Открой раздел «Играть», чтобы продолжить.");
        }else{
          await run(db,"UPDATE brawl_match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token=?",claimToken);
        }
      }else{
        await run(db,"UPDATE brawl_match_queue SET claim_token=NULL,claim_at=NULL WHERE claim_token=?",claimToken);
      }
      const match=await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM brawl_match_players p JOIN brawl_matches m ON m.id=p.match_id WHERE p.uid=? AND m.status IN ('waiting','completed') ORDER BY m.id DESC LIMIT 1",uid);
      return response({ok:true,status:match?"matched":"searching",mode,match:match||null});
    }
    if(path==="/api/brawl/matches/leave"&&method==="POST"){
      await run(db,"DELETE FROM brawl_match_queue WHERE uid=?",uid);
      return response({ok:true});
    }
    if(path==="/api/brawl/matches/status"&&method==="GET"){
      const mode=String(url.searchParams.get("mode")||"1v1");
      if(!["1v1","2v2"].includes(mode))return error("Неизвестный режим");
      await run(db,"UPDATE brawl_match_queue SET last_seen_at=CURRENT_TIMESTAMP WHERE uid=?",uid);
      const searching=await one(db,"SELECT COUNT(*) AS count FROM brawl_match_queue WHERE mode=?",mode);
      const mine=await one(db,"SELECT mode FROM brawl_match_queue WHERE uid=?",uid);
      const match=await one(db,"SELECT m.id,m.mode,m.status,m.created_at FROM brawl_match_players p JOIN brawl_matches m ON m.id=p.match_id WHERE p.uid=? AND m.status IN ('waiting','completed','void') ORDER BY m.id DESC LIMIT 1",uid);
      await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
      let finishState=null;
      if(match){
        finishState=await one(db,"SELECT started_at,CAST(MAX(0,600-(strftime('%s','now')-strftime('%s',started_at))) AS INTEGER) AS seconds_left FROM ranked_match_finish_state WHERE game='brawlstars' AND match_id=?",match.id);
        if(match.status==="waiting"&&finishState&&Number(finishState.seconds_left||0)<=0){await run(db,"UPDATE brawl_matches SET status='void' WHERE id=? AND status='waiting'",match.id);match.status="void";}
      }
      const finishCounts=match?await one(db,"SELECT (SELECT COUNT(*) FROM brawl_match_players WHERE match_id=?) AS total,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='brawlstars' AND match_id=?) AS confirmed,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='brawlstars' AND match_id=? AND uid=?) AS mine",match.id,match.id,match.id,uid):null;
      const players=match?await all(db,"SELECT p.uid,p.team,u.username,u.photo_url FROM brawl_match_players p JOIN users u ON u.uid=p.uid WHERE p.match_id=? ORDER BY p.team,p.uid",match.id):[];
      const room=match?await one(db,"SELECT uid AS room_owner_uid,room_id FROM ranked_match_external_details WHERE game='brawlstars' AND match_id=? ORDER BY uid LIMIT 1",match.id):null;
      return response({ok:true,searching:Number(searching?.count||0),searching_mode:mine?.mode||null,searching_mine:mine?.mode===mode,match:match?{...match,players,room_owner_uid:room?.room_owner_uid||null,room_id:room?.room_id||null,finish_confirmed:Number(finishCounts?.confirmed||0),finish_total:Number(finishCounts?.total||0),finish_confirmed_by_me:Number(finishCounts?.mine||0),finish_seconds_left:finishState?Number(finishState.seconds_left):null}:null});
    }
    if(path==="/api/brawl/matches/details"&&method==="POST"){
      await run(db,`CREATE TABLE IF NOT EXISTS ranked_match_external_details (game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))`);
      const data=await body(request),matchId=Number(data.match_id),roomId=String(data.room_id||"").trim().slice(0,100);
      if(!Number.isInteger(matchId)||matchId<1||!roomId)return error("Укажи ID комнаты Brawl Stars");
      const owner=await one(db,"SELECT uid FROM ranked_match_external_details WHERE game='brawlstars' AND match_id=? AND uid=?",matchId,uid);
      if(!owner)return error("Только создатель матча может указать ID комнаты",403);
      await run(db,"UPDATE ranked_match_external_details SET room_id=?,updated_at=CURRENT_TIMESTAMP WHERE game='brawlstars' AND match_id=? AND uid=?",roomId,matchId,uid);
      return response({ok:true});
    }
    if(path==="/api/brawl/matches/finish"&&method==="POST"){
      const data=await body(request),matchId=Number(data.match_id);
      if(!Number.isInteger(matchId)||matchId<1)return error("Матч не найден");
      const member=await one(db,"SELECT uid FROM brawl_match_players WHERE match_id=? AND uid=?",matchId,uid);
      if(!member)return error("Ты не участник этого матча",403);
      const match=await one(db,"SELECT id,status FROM brawl_matches WHERE id=?",matchId);
      if(!match||!["waiting","completed"].includes(match.status))return error("Матч уже неактивен");
      if(match.status==="completed")return response({ok:true,status:"completed"});
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
      await run(db,"INSERT OR IGNORE INTO ranked_match_finish_state(game,match_id) VALUES('brawlstars',?)",matchId);
      const timer=await one(db,"SELECT started_at,CAST(MAX(0,600-(strftime('%s','now')-strftime('%s',started_at))) AS INTEGER) AS seconds_left FROM ranked_match_finish_state WHERE game='brawlstars' AND match_id=?",matchId);
      if(Number(timer?.seconds_left||0)<=0){
        await run(db,"UPDATE brawl_matches SET status='void' WHERE id=? AND status='waiting'",matchId);
        return response({ok:true,status:"void",message:"Время подтверждения истекло. Матч не состоялся."});
      }
      await run(db,"INSERT OR IGNORE INTO ranked_match_finish_confirmations(game,match_id,uid) VALUES('brawlstars',?,?)",matchId,uid);
      const counts=await one(db,"SELECT (SELECT COUNT(*) FROM brawl_match_players WHERE match_id=?) AS total,(SELECT COUNT(*) FROM ranked_match_finish_confirmations WHERE game='brawlstars' AND match_id=?) AS confirmed",matchId,matchId);
      if(Number(counts?.total||0)>0&&Number(counts.confirmed||0)>=Number(counts.total||0)){
        await run(db,"UPDATE brawl_matches SET status='completed' WHERE id=? AND status='waiting'",matchId);
        return response({ok:true,status:"completed",confirmed:Number(counts.confirmed),total:Number(counts.total)});
      }
      return response({ok:true,status:"finishing",confirmed:Number(counts?.confirmed||0),total:Number(counts?.total||0),seconds_left:Number(timer.seconds_left)});
    }
    if(path==="/api/brawl/matches/cancel"&&method==="POST"){
      const data=await body(request),matchId=Number(data.match_id);
      if(!Number.isInteger(matchId)||matchId<1)return error("Матч не найден");
      const member=await one(db,"SELECT uid FROM brawl_match_players WHERE match_id=? AND uid=?",matchId,uid);
      if(!member)return error("Ты не участник этого матча",403);
      const match=await one(db,"SELECT id,mode,status,created_at FROM brawl_matches WHERE id=?",matchId);
      if(!match||!["waiting","completed"].includes(match.status))return error("Этот матч уже нельзя отменить");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_reports (id INTEGER PRIMARY KEY AUTOINCREMENT,game TEXT NOT NULL,mode TEXT NOT NULL,reporter_uid TEXT NOT NULL,team1_json TEXT NOT NULL,team2_json TEXT NOT NULL,score1 INTEGER NOT NULL,score2 INTEGER NOT NULL,winner_team INTEGER NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',admin_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT)");
      const report=await one(db,"SELECT id FROM ranked_reports WHERE game='brawlstars' AND mode=? AND reporter_uid IN (SELECT uid FROM brawl_match_players WHERE match_id=?) AND created_at>=? LIMIT 1",match.mode,matchId,match.created_at);
      if(report)return error("Результат уже отправлен. Отменить этот матч нельзя");
      await run(db,"UPDATE brawl_matches SET status='void' WHERE id=? AND status IN ('waiting','completed')",matchId);
      await run(db,"DELETE FROM ranked_match_finish_confirmations WHERE game='brawlstars' AND match_id=?",matchId);
      await run(db,"DELETE FROM ranked_match_finish_state WHERE game='brawlstars' AND match_id=?",matchId);
      await run(db,"DELETE FROM brawl_match_queue WHERE uid IN (SELECT uid FROM brawl_match_players WHERE match_id=?)",matchId);
      return response({ok:true,status:"void"});
    }
    if(path==="/api/brawl/matches/history"&&method==="GET"){
      const scope=url.searchParams.get("scope")==="all"?"all":"mine";
      const matches=scope==="all"
       ? await all(db,"SELECT m.id,m.mode,m.status,m.winner_uid,m.created_at,GROUP_CONCAT(COALESCE(u.username,'Игрок'), ', ') AS player_names FROM brawl_matches m LEFT JOIN brawl_match_players p ON p.match_id=m.id LEFT JOIN users u ON u.uid=p.uid GROUP BY m.id ORDER BY m.id DESC LIMIT 50")
       : await all(db,"SELECT m.id,m.mode,m.status,m.winner_uid,m.created_at,mine.team,GROUP_CONCAT(COALESCE(u.username,'Игрок'), ', ') AS player_names FROM brawl_match_players mine JOIN brawl_matches m ON m.id=mine.match_id LEFT JOIN brawl_match_players p ON p.match_id=m.id LEFT JOIN users u ON u.uid=p.uid WHERE mine.uid=? GROUP BY m.id ORDER BY m.id DESC LIMIT 50",uid);
      return response({ok:true,matches,history:matches});
    }
  }

  // ОТДЕЛЬНЫЕ КЛАНЫ BRAWL STARS
  if(path.startsWith("/api/brawl/clans")){
    await run(db,`CREATE TABLE IF NOT EXISTS brawl_clans(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,tag TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,image_url TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await run(db,`CREATE TABLE IF NOT EXISTS brawl_clan_members(clan_id INTEGER NOT NULL,uid TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'member',joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(clan_id,uid),UNIQUE(uid),FOREIGN KEY(clan_id) REFERENCES brawl_clans(id) ON DELETE CASCADE)`);
    if(path==="/api/brawl/clans"&&method==="GET"){
      const clans=await all(db,`SELECT c.id,c.name,c.tag,c.description,c.owner_uid,c.image_url,c.created_at,COUNT(m.uid) AS members,u.username AS owner_username FROM brawl_clans c LEFT JOIN brawl_clan_members m ON m.clan_id=c.id LEFT JOIN users u ON u.uid=c.owner_uid GROUP BY c.id ORDER BY members DESC,c.id DESC LIMIT 100`);
      const mine=await one(db,`SELECT c.id,c.name,c.tag,c.description,c.owner_uid,c.image_url,c.created_at,m.role FROM brawl_clan_members m JOIN brawl_clans c ON c.id=m.clan_id WHERE m.uid=?`,uid);
      const members=mine?await all(db,`SELECT u.uid,u.username,u.photo_url,m.role,m.joined_at FROM brawl_clan_members m JOIN users u ON u.uid=m.uid WHERE m.clan_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END,m.joined_at`,mine.id):[];
      return response({ok:true,clans,mine:mine||null,members});
    }
    if(path==="/api/brawl/clans"&&method==="POST"){
      const data=await body(request),name=String(data.name||"").trim().slice(0,32),tag=String(data.tag||"").trim().replace(/^\[|\]$/g,"").toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,6),description=String(data.description||"").trim().slice(0,500);
      if(name.length<3)return error("Название клана должно быть от 3 до 32 символов");
      if(tag.length<2)return error("Тег клана должен содержать от 2 до 6 латинских букв или цифр");
      const duplicate=await one(db,"SELECT id FROM brawl_clans WHERE lower(name)=lower(?) OR tag=? UNION ALL SELECT id FROM clans WHERE lower(name)=lower(?) OR tag=? LIMIT 1",name,tag,name,tag);
      if(duplicate)return error("Клан с таким названием или тегом уже существует в Standoff 2 или Brawl Stars");
      // Создание клана и назначение владельца — одна атомарная операция.
      // Условный INSERT не позволяет одному игроку создать два клана параллельно.
      let created;
      try{
        const results=await db.batch([
          db.prepare(`INSERT INTO brawl_clans(name,tag,description,owner_uid)
            SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=?) AND NOT EXISTS(SELECT 1 FROM clan_members WHERE uid=?)`).bind(name,tag,description,uid,uid,uid),
          db.prepare(`INSERT INTO brawl_clan_members(clan_id,uid,role)
            SELECT last_insert_rowid(),?,'owner' WHERE changes()=1`).bind(uid)
        ]);
        created=results?.[0];
        const memberCreated=Number(results?.[1]?.meta?.changes||0);
        if(!Number(created?.meta?.changes||0)||!memberCreated){
          if(await one(db,"SELECT clan_id FROM brawl_clan_members WHERE uid=? UNION ALL SELECT clan_id FROM clan_members WHERE uid=? LIMIT 1",uid,uid))return error("Ты уже состоишь в клане другой игры. Сначала покинь его.",409);
          return error("Не удалось создать клан. Попробуй ещё раз",409);
        }
      }catch(e){
        const message=String(e?.message||"");
        if(message.includes("player_already_in_a_clan"))return error("Ты уже состоишь в клане. Сначала покинь его.",409);
        if(/unique|constraint/i.test(message))return error("Клан с таким названием или тегом уже существует в Standoff 2 или Brawl Stars",409);
        throw e;
      }
      const id=Number(created.meta?.last_row_id||0);
      return response({ok:true,id});
    }
    if(path==="/api/brawl/clans/update"&&method==="POST"){
      const membership=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);
      if(!membership)return error("Ты не состоишь в клане Brawl Stars",403);
      if(membership.role!=="owner")return error("Изменять клан может только лидер",403);
      const data=await body(request),description=String(data.description||"").trim().slice(0,500);
      await run(db,"UPDATE brawl_clans SET description=? WHERE id=?",description,membership.clan_id);
      return response({ok:true});
    }
    if(path==="/api/brawl/clans/join"&&method==="POST"){
      const data=await body(request),clanId=Number(data.clan_id);
      if(!Number.isInteger(clanId)||clanId<1)return error("Клан не найден");
      if(await one(db,"SELECT uid FROM brawl_clan_members WHERE uid=? UNION ALL SELECT uid FROM clan_members WHERE uid=? LIMIT 1",uid,uid))return error("Ты уже состоишь в клане другой игры или этого раздела",409);
      const clan=await one(db,"SELECT id,name,owner_uid FROM brawl_clans WHERE id=?",clanId);if(!clan)return error("Клан не найден",404);
      const count=await one(db,"SELECT COUNT(*) AS n FROM brawl_clan_members WHERE clan_id=?",clanId);if(Number(count?.n||0)>=30)return error("В клане уже 30 участников");
      await run(db,"CREATE TABLE IF NOT EXISTS brawl_clan_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
      const added=await run(db,"INSERT OR IGNORE INTO brawl_clan_requests(clan_id,uid) VALUES(?,?)",clanId,uid);if(added.meta?.changes)await notifyUser(db,env,clan.owner_uid,"Новая заявка в клан","Игрок "+(user.username||"Пользователь")+" подал заявку в клан «"+clan.name+"» (Brawl Stars).");return response({ok:true,requested:true});
    }
    if(path==="/api/brawl/clans/requests"&&method==="GET"){
      const m=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может просматривать заявки",403);
      await run(db,"CREATE TABLE IF NOT EXISTS brawl_clan_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
      const requests=await all(db,"SELECT r.id,r.uid,r.created_at,u.username,u.photo_url FROM brawl_clan_requests r JOIN users u ON u.uid=r.uid WHERE r.clan_id=? ORDER BY r.id",m.clan_id);return response({ok:true,requests});
    }
    if((path==="/api/brawl/clans/requests/approve"||path==="/api/brawl/clans/requests/reject")&&method==="POST"){
      const m=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);if(!m||m.role!=="owner")return error("Только лидер может обрабатывать заявки",403);
      const data=await body(request),req=await one(db,"SELECT id,uid FROM brawl_clan_requests WHERE id=? AND clan_id=?",Number(data.request_id),m.clan_id);if(!req)return error("Заявка не найдена");
      if(path.endsWith("/approve")){
        // Одним INSERT проверяем заявку, права лидера, отсутствие другого клана
        // и лимит 30 участников. UNIQUE(uid) остаётся последней защитой.
        let approved;
        try {
          approved=await run(db,`INSERT INTO brawl_clan_members(clan_id,uid)
            SELECT ?,? WHERE
              EXISTS(SELECT 1 FROM brawl_clan_requests WHERE id=? AND clan_id=? AND uid=?)
              AND EXISTS(SELECT 1 FROM brawl_clan_members WHERE clan_id=? AND uid=? AND role='owner')
              AND (SELECT COUNT(*) FROM brawl_clan_members WHERE clan_id=?) < 30
              AND NOT EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=?)
              AND NOT EXISTS(SELECT 1 FROM clan_members WHERE uid=?)
            ON CONFLICT(uid) DO NOTHING`,
            m.clan_id,req.uid,req.id,m.clan_id,req.uid,m.clan_id,uid,m.clan_id,req.uid,req.uid);
        } catch(e) {
          if(String(e?.message||"").includes("player_already_in_a_clan"))return error("Игрок уже состоит в клане другой игры",409);
          throw e;
        }
        if(!approved.meta?.changes){
          if(await one(db,"SELECT uid FROM brawl_clan_members WHERE uid=? UNION ALL SELECT uid FROM clan_members WHERE uid=? LIMIT 1",req.uid,req.uid))return error("Игрок уже состоит в клане другой игры",409);
          const count=await one(db,"SELECT COUNT(*) AS n FROM brawl_clan_members WHERE clan_id=?",m.clan_id);
          if(Number(count?.n||0)>=30)return error("В клане уже 30 участников",409);
          return error("Заявка уже обработана или больше недоступна",409);
        }
      }
      await run(db,"DELETE FROM brawl_clan_requests WHERE id=? AND clan_id=?",req.id,m.clan_id);return response({ok:true});
    }
    if(path==="/api/brawl/clans/kick"&&method==="POST"){
      const leader=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);
      if(!leader||leader.role!=="owner")return error("Только лидер может исключать участников",403);
      const data=await body(request),targetUid=String(data.uid||"").trim();
      if(!targetUid||targetUid===uid)return error("Нельзя исключить себя");
      const target=await one(db,"SELECT uid,role FROM brawl_clan_members WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
      if(!target)return error("Игрок не состоит в твоём клане",404);
      if(target.role==="owner")return error("Нельзя исключить лидера клана",403);
      await run(db,"DELETE FROM brawl_clan_members WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
      await run(db,"DELETE FROM brawl_clan_requests WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
      return response({ok:true});
    }
    if(path==="/api/brawl/clans/leave"&&method==="POST"){
      const membership=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);
      if(!membership)return error("Ты не состоишь в клане Brawl Stars");
      if(membership.role==="owner"){
        const successor=await one(db,"SELECT uid FROM brawl_clan_members WHERE clan_id=? AND uid<>? ORDER BY joined_at,uid LIMIT 1",membership.clan_id,uid);
        if(successor){
          const transfer=await db.batch([
            db.prepare("UPDATE brawl_clan_members SET role='owner' WHERE clan_id=? AND uid=? AND role='member' AND EXISTS(SELECT 1 FROM brawl_clan_members WHERE clan_id=? AND uid=? AND role='owner')").bind(membership.clan_id,successor.uid,membership.clan_id,uid),
            db.prepare("DELETE FROM brawl_clan_members WHERE clan_id=? AND uid=? AND role='owner' AND EXISTS(SELECT 1 FROM brawl_clan_members WHERE clan_id=? AND uid=? AND role='owner')").bind(membership.clan_id,uid,membership.clan_id,successor.uid)
          ]);
          if(!Number(transfer?.[1]?.meta?.changes||0))return error("Не удалось передать лидерство. Обнови страницу и попробуй снова.",409);
        } else {
          await db.batch([
            db.prepare("DELETE FROM brawl_clan_members WHERE clan_id=?").bind(membership.clan_id),
            db.prepare("DELETE FROM brawl_clans WHERE id=?").bind(membership.clan_id)
          ]);
        }
        return response({ok:true});
      }
      await run(db,"DELETE FROM brawl_clan_members WHERE clan_id=? AND uid=?",membership.clan_id,uid);
      return response({ok:true});
    }
    if(path==="/api/brawl/clans/dissolve"&&method==="POST"){
      const membership=await one(db,"SELECT clan_id,role FROM brawl_clan_members WHERE uid=?",uid);
      if(!membership||membership.role!=="owner")return error("Распустить клан может только лидер",403);
      await db.batch([
        db.prepare("DELETE FROM brawl_clan_members WHERE clan_id=?").bind(membership.clan_id),
        db.prepare("DELETE FROM brawl_clans WHERE id=?").bind(membership.clan_id)
      ]);
      return response({ok:true});
    }
    return error("Неизвестный запрос кланов Brawl Stars",404);
  }

  // КЛАНЫ

  if (path === "/api/clans/leaderboard" && method === "GET") {
    const clans = await all(db, `
      SELECT c.id,c.name,c.tag,c.image_url,c.owner_uid,
        u.username AS owner_username,u.photo_url AS owner_photo_url,
        COUNT(cm.uid) AS members,
        COALESCE(AVG(u2.elo),500) AS avg_elo,
        COALESCE(SUM(u2.wins),0) AS wins,
        COALESCE(SUM(u2.losses),0) AS losses
      FROM clans c
      LEFT JOIN users u ON u.uid=c.owner_uid
      LEFT JOIN clan_members cm ON cm.clan_id=c.id
      LEFT JOIN users u2 ON u2.uid=cm.uid
      GROUP BY c.id
      ORDER BY avg_elo DESC,wins DESC,members DESC
      LIMIT 100
    `);
    return response({ok:true,clans});
  }

  if (path === "/api/clans/public" && method === "GET") {
    const clanID = Number(url.searchParams.get("id"));
    if (!Number.isInteger(clanID) || clanID < 1) return error("Клан не найден", 404);
    const clan = await one(db, "SELECT c.*, (SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id=c.id) AS members FROM clans c WHERE c.id=?", clanID);
    if (!clan) return error("Клан не найден", 404);
    const members = await all(db, "SELECT u.uid,u.username,u.photo_url,u.elo,u.wins,u.losses,cm.role FROM clan_members cm JOIN users u ON u.uid=cm.uid WHERE cm.clan_id=? ORDER BY CASE cm.role WHEN 'owner' THEN 0 ELSE 1 END,u.username", clanID);
    const statistics = await one(db, `SELECT COUNT(*) AS members,COALESCE(SUM(u.wins),0) AS wins,COALESCE(SUM(u.losses),0) AS losses,COALESCE(AVG(u.elo),0) AS avg_elo,(SELECT COUNT(DISTINCT m.id) FROM match_players mp JOIN matches m ON m.id=mp.match_id JOIN clan_members cm2 ON cm2.uid=mp.uid WHERE cm2.clan_id=?) AS matches FROM clan_members cm JOIN users u ON u.uid=cm.uid WHERE cm.clan_id=?`, clanID, clanID);
    const posts = await all(db, "SELECT p.id,p.content,p.created_at,u.uid,u.username,u.photo_url FROM clan_posts p JOIN users u ON u.uid=p.uid WHERE p.clan_id=? ORDER BY p.id DESC LIMIT 50", clanID);
    return response({ok:true,clan,members,statistics,posts});
  }

  if (path === "/api/clans" && method === "GET") {
    const clans = await all(db, `
      SELECT c.*,
        (SELECT COUNT(*) FROM clan_members cm
         WHERE cm.clan_id = c.id) AS members
      FROM clans c
      ORDER BY members DESC
      LIMIT 100
    `);

    return response({ ok: true, clans });
  }
  if (path === "/api/clans" && method === "POST") {
    const data = await body(request);
    const name = "GHOST PLAY";
    const tag = String(data.tag || "").trim().replace(/^\[|\]$/g,"").toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,6);
    const description = String(data.description || "").trim().slice(0,1000);
    if(tag.length<2)return error("Тег клана должен содержать от 2 до 6 латинских букв или цифр");
    await run(db,"CREATE TABLE IF NOT EXISTS brawl_clans(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,tag TEXT NOT NULL UNIQUE,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,image_url TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const duplicate=await one(db,"SELECT id FROM clans WHERE lower(name)=lower(?) OR tag=? UNION ALL SELECT id FROM brawl_clans WHERE lower(name)=lower(?) OR tag=? LIMIT 1",name,tag,name,tag);
    if(duplicate)return error("Клан с таким названием или тегом уже существует в Standoff 2 или Brawl Stars");
    let result;
    try{
      const batch=await db.batch([
        db.prepare(`INSERT INTO clans (name,tag,description,owner_uid)
          SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM clan_members WHERE uid=?) AND NOT EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=?)`).bind(name,tag,description,uid,uid,uid),
        db.prepare(`INSERT INTO clan_members (clan_id,uid,role)
          SELECT last_insert_rowid(),?,'owner' WHERE changes()=1`).bind(uid)
      ]);
      result=batch?.[0];
      if(!Number(result?.meta?.changes||0)||!Number(batch?.[1]?.meta?.changes||0)){
        if(await one(db,"SELECT clan_id FROM clan_members WHERE uid=? UNION ALL SELECT clan_id FROM brawl_clan_members WHERE uid=? LIMIT 1",uid,uid))return error("Ты уже состоишь в клане. Сначала покинь его.",409);
        return error("Не удалось создать клан. Попробуй ещё раз",409);
      }
    }catch(e){
      const message=String(e?.message||"");
      if(message.includes("player_already_in_a_clan"))return error("Ты уже состоишь в клане. Сначала покинь его.",409);
      if(/unique|constraint/i.test(message))return error("Клан с таким названием или тегом уже существует в Standoff 2 или Brawl Stars",409);
      throw e;
    }
    const clanID=Number(result.meta?.last_row_id||0);
    return response({ok:true,id:clanID});
  }

  if(path==="/api/clans/photo"&&method==="POST"){const data=await body(request),image=String(data.image_data||"");if(image.length>300000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image))return error("Фото не подходит или слишком большое");const clan=await one(db,"SELECT c.id,cm.role FROM clans c JOIN clan_members cm ON cm.clan_id=c.id WHERE cm.uid=?",uid);if(!clan)return error("Сначала вступи в клан");await run(db,"UPDATE clans SET image_url=? WHERE id=?",image,clan.id);return response({ok:true});}

  if (path === "/api/clans/update" && method === "POST") {
    const membership = await one(db, "SELECT clan_id,role FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    if (membership.role !== "owner") return error("Изменять информацию клана может только лидер", 403);
    const ipLimit = await enforceIpRateLimit(db, request, "clan-settings", 20, 600);
    if (ipLimit) return error(ipLimit, 429);
    const data = await body(request);
    const description = String(data.description || "").trim().slice(0,1000);
    const recruitment = data.recruitment_open === true || data.recruitment_open === 1 || data.recruitment_open === "1" || data.recruitment_open === "true" ? 1 : 0;
    const columns = await all(db, "PRAGMA table_info(clans)");
    if (!columns.some(column => column.name === "recruitment_open")) await run(db, "ALTER TABLE clans ADD COLUMN recruitment_open INTEGER NOT NULL DEFAULT 1");
    if (!columns.some(column => column.name === "socials_json")) await run(db, "ALTER TABLE clans ADD COLUMN socials_json TEXT NOT NULL DEFAULT '[]'");
    const socials = Array.isArray(data.socials) ? data.socials.map(x=>String(x||"").trim()).filter(x=>/^https:\/\//i.test(x)).slice(0,5) : [];
    await run(db, "UPDATE clans SET description=?,recruitment_open=?,socials_json=? WHERE id=?", description,recruitment,JSON.stringify(socials),membership.clan_id);
    return response({ok:true,recruitment_open:recruitment});
  }
  if (path === "/api/clans/me" && method === "GET") {
    const clan = await one(db, `
      SELECT c.*, cm.role
      FROM clan_members cm
      JOIN clans c ON c.id = cm.clan_id
      WHERE cm.uid = ?
    `, uid);

    if (!clan) {
      return response({ ok: true, clan: null, members: [] });
    }

    const members = await all(db, `
      SELECT u.uid, u.username, u.photo_url, u.elo, cm.role
      FROM clan_members cm
      JOIN users u ON u.uid = cm.uid
      WHERE cm.clan_id = ?
    `, clan.id);

    return response({ ok: true, clan, members });
  }

  if (path === "/api/clans/chat" && method === "GET") {
    const membership = await one(db, "SELECT clan_id FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    const messages = await all(db, "SELECT m.id,m.content,m.created_at,m.uid,u.username,u.photo_url FROM clan_chat_messages m JOIN users u ON u.uid=m.uid WHERE m.clan_id=? ORDER BY m.id DESC LIMIT 100", membership.clan_id);
    return response({ok:true,messages:await decorateChatMessages(db,"clan",messages.reverse(),uid)});
  }
  if (path === "/api/clans/chat" && method === "POST") {
    const membership = await one(db, "SELECT clan_id FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    const data = await body(request), content = String(data.content || "").trim();
    if (!content || content.length > 1000) return error("Сообщение должно быть от 1 до 1000 символов");
    const chatLimit = await enforceChatRateLimit(db, uid, "clan", content);
    if (chatLimit) return error(chatLimit, 429);
    const replyId=Number(data.reply_to_id||0),original=replyId?await one(db,"SELECT m.id,m.content,u.username FROM clan_chat_messages m JOIN users u ON u.uid=m.uid WHERE m.id=? AND m.clan_id=?",replyId,membership.clan_id):null;
    if(replyId&&!original)return error("Сообщение для ответа не найдено",404);
    const result=await run(db, "INSERT INTO clan_chat_messages(clan_id,uid,content) VALUES(?,?,?)", membership.clan_id, uid, content);
    const messageId=Number(result.meta?.last_row_id||0);
    if(original)await saveChatReply(db,"clan",messageId,{id:original.id,username:original.username,content:original.content});
    return response({ok:true});
  }
  if (path === "/api/clans/posts" && method === "POST") {
    const membership = await one(db, "SELECT clan_id,role FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    if (membership.role !== "owner") return error("Публиковать записи клана может только лидер", 403);
    const data = await body(request), content = String(data.content || "").trim();
    if (!content || content.length > 1200) return error("Публикация должна быть от 1 до 1200 символов");
    await run(db, "INSERT INTO clan_posts(clan_id,uid,content) VALUES(?,?,?)", membership.clan_id, uid, content);
    return response({ok:true});
  }

  if (path === "/api/clans/posts/delete" && method === "POST") {
    await run(db,"CREATE TABLE IF NOT EXISTS feed_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,post_type TEXT NOT NULL,post_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(post_type,post_id,uid))");
    await run(db,"CREATE TABLE IF NOT EXISTS feed_comments (id INTEGER PRIMARY KEY AUTOINCREMENT,post_type TEXT NOT NULL,post_id INTEGER NOT NULL,uid TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    const membership = await one(db, "SELECT clan_id,role FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    if (membership.role !== "owner") return error("Удалять публикации может только лидер клана", 403);
    const data = await body(request), id = Number(data.id);
    if (!Number.isInteger(id) || id < 1) return error("Некорректная публикация");
    const found=await one(db,"SELECT id FROM clan_posts WHERE id=? AND clan_id=?",id,membership.clan_id);
    if (!found) return error("Публикация не найдена", 404);
    const deleted=await db.batch([
      db.prepare("DELETE FROM feed_reactions WHERE post_type='clan' AND post_id=? AND EXISTS(SELECT 1 FROM clan_posts WHERE id=? AND clan_id=?)").bind(id,id,membership.clan_id),
      db.prepare("DELETE FROM feed_comments WHERE post_type='clan' AND post_id=? AND EXISTS(SELECT 1 FROM clan_posts WHERE id=? AND clan_id=?)").bind(id,id,membership.clan_id),
      db.prepare("DELETE FROM clan_posts WHERE id=? AND clan_id=?").bind(id,membership.clan_id)
    ]);
    if(!Number(deleted?.[2]?.meta?.changes||0))return error("Публикация не найдена или уже удалена",404);
    return response({ok:true});
  }

  if (path === "/api/clans/dissolve" && method === "POST") {
    const membership = await one(db, "SELECT clan_id,role FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    if (membership.role !== "owner") return error("Распустить клан может только лидер", 403);
    await db.batch([
      db.prepare("DELETE FROM feed_reactions WHERE post_type='clan' AND post_id IN (SELECT id FROM clan_posts WHERE clan_id=?)").bind(membership.clan_id),
      db.prepare("DELETE FROM feed_comments WHERE post_type='clan' AND post_id IN (SELECT id FROM clan_posts WHERE clan_id=?)").bind(membership.clan_id),
      db.prepare("DELETE FROM clan_posts WHERE clan_id=?").bind(membership.clan_id),
      db.prepare("DELETE FROM clan_chat_messages WHERE clan_id=?").bind(membership.clan_id),
      db.prepare("DELETE FROM clan_members WHERE clan_id=?").bind(membership.clan_id),
      db.prepare("DELETE FROM clans WHERE id=?").bind(membership.clan_id)
    ]);
    return response({ok:true});
  }

  if (path === "/api/clans/leave" && method === "POST") {
    const membership = await one(db, "SELECT clan_id,role FROM clan_members WHERE uid=?", uid);
    if (!membership) return error("Ты не состоишь в клане", 403);
    if (membership.role === "owner") {
      const successor = await one(db, "SELECT uid FROM clan_members WHERE clan_id=? AND uid<>? ORDER BY joined_at ASC, uid ASC LIMIT 1", membership.clan_id, uid);
      if (successor) {
        const transfer=await db.batch([
          db.prepare("UPDATE clan_members SET role='owner' WHERE clan_id=? AND uid=? AND role='member' AND EXISTS(SELECT 1 FROM clan_members WHERE clan_id=? AND uid=? AND role='owner')").bind(membership.clan_id,successor.uid,membership.clan_id,uid),
          db.prepare("UPDATE clan_members SET role='member' WHERE clan_id=? AND uid=? AND role='owner' AND EXISTS(SELECT 1 FROM clan_members WHERE clan_id=? AND uid=? AND role='owner')").bind(membership.clan_id,uid,membership.clan_id,successor.uid)
        ]);
        if(!Number(transfer?.[1]?.meta?.changes||0))return error("Не удалось передать лидерство. Обнови страницу и попробуй снова.",409);
      } else {
        await db.batch([
          db.prepare("DELETE FROM feed_reactions WHERE post_type='clan' AND post_id IN (SELECT id FROM clan_posts WHERE clan_id=?)").bind(membership.clan_id),
          db.prepare("DELETE FROM feed_comments WHERE post_type='clan' AND post_id IN (SELECT id FROM clan_posts WHERE clan_id=?)").bind(membership.clan_id),
          db.prepare("DELETE FROM clan_posts WHERE clan_id=?").bind(membership.clan_id),
          db.prepare("DELETE FROM clan_chat_messages WHERE clan_id=?").bind(membership.clan_id),
          db.prepare("DELETE FROM clan_members WHERE clan_id=?").bind(membership.clan_id),
          db.prepare("DELETE FROM clans WHERE id=?").bind(membership.clan_id)
        ]);
        return response({ok:true,dissolved:true});
      }
    }
    await run(db, "DELETE FROM clan_members WHERE clan_id=? AND uid=?", membership.clan_id, uid);
    return response({ok:true});
  }

      if (path === "/api/clans/join" && method === "POST") {
    const data=await body(request),clanID=Number(data.clan_id||data.id);
    if(!Number.isInteger(clanID)||clanID<1)return error("Некорректный клан");
    if(await one(db,"SELECT clan_id FROM clan_members WHERE uid=? UNION ALL SELECT clan_id FROM brawl_clan_members WHERE uid=? LIMIT 1",uid,uid))return error("Ты уже состоишь в клане другой игры или этого раздела",409);
    const clan=await one(db,"SELECT id,recruitment_open FROM clans WHERE id=?",clanID);
    if(!clan)return error("Клан не найден");
    if(Number(clan.recruitment_open)!==1)return error("В этом клане закрыт набор");
    const count=await one(db,"SELECT COUNT(*) AS total FROM clan_members WHERE clan_id=?",clanID);
    if(Number(count?.total||0)>=10)return error("В клане нет свободных мест");
    await run(db,"CREATE TABLE IF NOT EXISTS clan_join_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
    await run(db,"INSERT OR IGNORE INTO clan_join_requests(clan_id,uid) VALUES(?,?)",clanID,uid);
    return response({ok:true,requested:true});
  }
  if(path==="/api/clans/requests"&&method==="GET"){
    const m=await one(db,"SELECT clan_id,role FROM clan_members WHERE uid=?",uid);
    if(!m||m.role!=="owner")return error("Только лидер может просматривать заявки",403);
    await run(db,"CREATE TABLE IF NOT EXISTS clan_join_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
    const requests=await all(db,"SELECT r.id,r.uid,r.created_at,u.username,u.photo_url FROM clan_join_requests r JOIN users u ON u.uid=r.uid WHERE r.clan_id=? ORDER BY r.id",m.clan_id);
    return response({ok:true,requests});
  }
  if((path==="/api/clans/requests/approve"||path==="/api/clans/requests/reject")&&method==="POST"){
    const m=await one(db,"SELECT clan_id,role FROM clan_members WHERE uid=?",uid);
    if(!m||m.role!=="owner")return error("Только лидер может обрабатывать заявки",403);
    await run(db,"CREATE TABLE IF NOT EXISTS clan_join_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
    const data=await body(request),req=await one(db,"SELECT id,uid FROM clan_join_requests WHERE id=? AND clan_id=?",Number(data.request_id),m.clan_id);
    if(!req)return error("Заявка не найдена");
    if(path.endsWith("/approve")){
      // Membership, one-clan rule and ten-player capacity are checked in the
      // same write statement, so two simultaneous approvals cannot overfill
      // a clan or place one player into two clans.
      let approved;
      try {
        approved=await run(db,`INSERT OR IGNORE INTO clan_members(clan_id,uid)
          SELECT ?,? WHERE
            EXISTS(SELECT 1 FROM clan_join_requests WHERE id=? AND clan_id=? AND uid=?)
            AND EXISTS(SELECT 1 FROM clan_members WHERE clan_id=? AND uid=? AND role='owner')
            AND (SELECT COUNT(*) FROM clan_members WHERE clan_id=?) < 10
            AND NOT EXISTS(SELECT 1 FROM clan_members WHERE uid=?)
            AND NOT EXISTS(SELECT 1 FROM brawl_clan_members WHERE uid=?)`,
          m.clan_id,req.uid,req.id,m.clan_id,req.uid,m.clan_id,uid,m.clan_id,req.uid,req.uid);
      } catch(e) {
        if(String(e?.message||"").includes("player_already_in_a_clan"))return error("Игрок уже состоит в клане другой игры",409);
        throw e;
      }
      if(!approved.meta?.changes){
        if(await one(db,"SELECT clan_id FROM clan_members WHERE uid=? UNION ALL SELECT clan_id FROM brawl_clan_members WHERE uid=? LIMIT 1",req.uid,req.uid))return error("Игрок уже состоит в клане другой игры",409);
        return error("В клане нет свободных мест или заявка уже обработана",409);
      }
    }
    await run(db,"DELETE FROM clan_join_requests WHERE id=?",req.id);
    return response({ok:true});
  }

  if(path==="/api/clans/kick"&&method==="POST"){
    const leader=await one(db,"SELECT clan_id,role FROM clan_members WHERE uid=?",uid);
    if(!leader||leader.role!=="owner")return error("Только лидер может исключать участников",403);
    const data=await body(request),targetUid=String(data.uid||"").trim();
    if(!targetUid||targetUid===uid)return error("Нельзя исключить себя");
    const target=await one(db,"SELECT uid,role FROM clan_members WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
    if(!target)return error("Игрок не состоит в твоём клане",404);
    if(target.role==="owner")return error("Нельзя исключить лидера клана",403);
    await run(db,"DELETE FROM clan_members WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
    await run(db,"DELETE FROM clan_join_requests WHERE clan_id=? AND uid=?",leader.clan_id,targetUid);
    return response({ok:true});
  }

  // ПОИСК КОМАНД: кланы и игроки
  if (path === "/api/team/search" && method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 40);
    if (q.length < 2) return response({ok:true,clans:[],players:[]});
    const pattern = "%" + q + "%";
    const clans = await all(db, "SELECT c.id,c.name,c.description,(SELECT COUNT(*) FROM clan_members cm WHERE cm.clan_id=c.id) AS members FROM clans c WHERE c.name LIKE ? COLLATE NOCASE OR c.description LIKE ? COLLATE NOCASE ORDER BY members DESC LIMIT 15", pattern, pattern);
    const candidates = await all(db, "SELECT uid,username,photo_url,elo FROM users WHERE is_banned=0 ORDER BY username LIMIT 2000");
    const needle = q.toLocaleLowerCase("ru-RU");
    const players = candidates.filter(p => String(p.username || "").toLocaleLowerCase("ru-RU").includes(needle)).slice(0, 15);
    return response({ok:true,clans,players});
  }

  // ПОИСК ИГРОКОВ ПО НИКНЕЙМУ
  if (path === "/api/users/search" && method === "GET") {
    const q=String(url.searchParams.get("q")||"").trim().slice(0,24);
    if(q.length<2)return response({ok:true,users:[]});
    await ensureUserBlocks(db);
    const candidates=await all(db,"SELECT uid,username,photo_url,elo FROM users WHERE is_banned=0 ORDER BY username LIMIT 2000");
    const blocked=await all(db,"SELECT blocked_uid AS other_uid FROM user_blocks WHERE uid=? UNION SELECT uid AS other_uid FROM user_blocks WHERE blocked_uid=?",uid,uid);
    const blockedIds=new Set(blocked.map(x=>String(x.other_uid)));
    const needle=q.toLocaleLowerCase("ru-RU");
    const found=candidates.filter(p=>!blockedIds.has(String(p.uid))&&String(p.username||"").toLocaleLowerCase("ru-RU").includes(needle)).slice(0,20);
    return response({ok:true,users:found});
  }

  // ДРУЗЬЯ

  if (path === "/api/friends" && method === "GET") {
    await ensureUserBlocks(db);
    const friends=await all(db,`
      SELECT f.uid,f.friend_uid,f.status,f.created_at,0 AS is_incoming,u.username,u.photo_url,u.elo FROM friends f JOIN users u ON u.uid=f.friend_uid WHERE f.uid=?
      UNION ALL
      SELECT f.uid,f.friend_uid,f.status,f.created_at,1 AS is_incoming,u.username,u.photo_url,u.elo FROM friends f JOIN users u ON u.uid=f.uid WHERE f.friend_uid=?
    `,uid,uid);
    const blockedUsers=await all(db,"SELECT b.blocked_uid AS uid,u.username,u.photo_url FROM user_blocks b JOIN users u ON u.uid=b.blocked_uid WHERE b.uid=? ORDER BY b.created_at DESC",uid);
    return response({ok:true,friends,blockedUsers});
  }

  if (path === "/api/friends/remove" && method === "POST") {
    const data=await body(request),target=String(data.uid||"");
    if(!target||target===uid)return error("Некорректный игрок");
    const existing=await one(db,"SELECT uid FROM friends WHERE (uid=? AND friend_uid=?) OR (uid=? AND friend_uid=?) LIMIT 1",uid,target,target,uid);
    if(!existing)return error("Связь с игроком не найдена",404);
    await run(db,"DELETE FROM friends WHERE (uid=? AND friend_uid=?) OR (uid=? AND friend_uid=?)",uid,target,target,uid);
    return response({ok:true,removed:true});
  }

  if (path === "/api/users/block" && method === "POST") {
    const data=await body(request),target=String(data.uid||"");
    if(!target||target===uid)return error("Некорректный игрок");
    const exists=await one(db,"SELECT uid FROM users WHERE uid=? AND is_banned=0",target);
    if(!exists)return error("Игрок не найден",404);
    await ensureUserBlocks(db);
    await run(db,"INSERT OR IGNORE INTO user_blocks(uid,blocked_uid) VALUES(?,?)",uid,target);
    await run(db,"DELETE FROM friends WHERE (uid=? AND friend_uid=?) OR (uid=? AND friend_uid=?)",uid,target,target,uid);
    return response({ok:true,blocked:true});
  }

  if(path==="/api/users/report"&&method==="POST"){
    const d=await body(request),target=String(d.uid||""),reason=String(d.reason||"").trim().slice(0,1000);
    if(!target||target===uid)return error("Нельзя пожаловаться на этот профиль");if(reason.length<10)return error("Опиши причину жалобы минимум в 10 символах");
    const exists=await one(db,"SELECT uid,username FROM users WHERE uid=? AND is_banned=0",target);if(!exists)return error("Игрок не найден",404);
    await run(db,"CREATE TABLE IF NOT EXISTS gp_user_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,reporter_uid TEXT NOT NULL,target_uid TEXT NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',admin_note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT)");
    const duplicate=await one(db,"SELECT id FROM gp_user_reports WHERE reporter_uid=? AND target_uid=? AND status='pending' LIMIT 1",uid,target);if(duplicate)return error("Твоя жалоба на этого игрока уже рассматривается",409);
    const r=await run(db,"INSERT INTO gp_user_reports(reporter_uid,target_uid,reason) VALUES(?,?,?)",uid,target,reason);
    await notifyGhostPlayAdmins(db,env,"Новая жалоба на игрока",(user.username||"Игрок")+" пожаловался на "+(exists.username||"пользователя")+".");
    return response({ok:true,id:r.meta?.last_row_id});
  }

  if (path === "/api/users/unblock" && method === "POST") {
    const data=await body(request),target=String(data.uid||"");
    if(!target||target===uid)return error("Некорректный игрок");
    await ensureUserBlocks(db);
    await run(db,"DELETE FROM user_blocks WHERE uid=? AND blocked_uid=?",uid,target);
    return response({ok:true,unblocked:true});
  }

  if (path === "/api/friends/respond" && method === "POST") {
    const data = await body(request);
    const senderUID = String(data.uid || "");
    const action = String(data.action || "");
    if (!senderUID || senderUID === uid || !["accept", "reject"].includes(action)) return error("Некорректный ответ на заявку");
    const result = await run(db,
      "UPDATE friends SET status=? WHERE uid=? AND friend_uid=? AND status='pending'",
      action === "accept" ? "accepted" : "rejected",
      senderUID,
      uid
    );
    if (!result.meta?.changes) return error("Заявка не найдена или уже обработана", 404);
    await notifyUser(db,env,senderUID,action==="accept"?"Заявка в друзья одобрена":"Заявка в друзья отклонена",(user.username||"Игрок")+(action==="accept"?" принял твою заявку в друзья.":" отклонил твою заявку в друзья."));
    return response({ ok: true, status: action === "accept" ? "accepted" : "rejected" });
  }

  if (path === "/api/friends/add" && method === "POST") {
    const data = await body(request);
    const friendUID = String(data.uid || data.friend_uid || "");

    if (!friendUID || friendUID === uid) {
      return error("Некорректный игрок");
    }

    const target = await one(
      db,
      "SELECT uid FROM users WHERE uid = ?",
      friendUID
    );

    if (!target) return error("Игрок не найден");
    await ensureUserBlocks(db);
    const blockedPair=await one(db,"SELECT uid FROM user_blocks WHERE (uid=? AND blocked_uid=?) OR (uid=? AND blocked_uid=?) LIMIT 1",uid,friendUID,friendUID,uid);
    if(blockedPair)return error("Нельзя отправить заявку: один из игроков заблокировал другого",403);

    const existingRequest = await one(db,
      "SELECT uid,friend_uid,status FROM friends WHERE ((uid=? AND friend_uid=?) OR (uid=? AND friend_uid=?)) AND status IN ('pending','accepted') LIMIT 1",
      uid, friendUID, friendUID, uid
    );
    if (existingRequest) {
      return error(existingRequest.status === "accepted" ? "Вы уже друзья" : "Заявка между вами уже существует", 409);
    }
    const pendingCount = await one(db,
      "SELECT COUNT(*) AS total FROM friends WHERE uid=? AND status='pending'",
      uid
    );
    if (Number(pendingCount?.total || 0) >= 50) {
      return error("Слишком много необработанных заявок. Отмени старые заявки и попробуй снова.", 429);
    }
    const inserted = await run(
      db,
      "INSERT OR IGNORE INTO friends (uid, friend_uid, status) VALUES (?, ?, 'pending')",
      uid,
      friendUID
    );
    if (inserted.meta?.changes) {
      await notifyUser(db,env,friendUID,"Новая заявка в друзья",(user.username||"Игрок")+" хочет добавить тебя в друзья.");
    }

    return response({ ok: true });
  }

  // ПУБЛИЧНЫЕ ПРОФИЛИ
  if(path==="/api/users/profile"&&method==="GET"){const target=String(url.searchParams.get("uid")||"");if(!target)return error("Игрок не найден");const p=await one(db,"SELECT uid,username,photo_url,bio,telegram_url,social_links,elo,wins,losses,games_played,is_premium,created_at FROM users WHERE uid=? AND COALESCE(is_banned,0)=0",target);if(!p)return error("Игрок не найден",404);await run(db,"CREATE TABLE IF NOT EXISTS user_profile_wallpapers(uid TEXT PRIMARY KEY,image_data TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");const wallpaper=await one(db,"SELECT image_data FROM user_profile_wallpapers WHERE uid=?",target);return response({ok:true,user:{...p,profile_wallpaper:wallpaper?.image_data||"",isOwner:isAdmin(target,env)}});}
  if(path==="/api/profile/wallpaper"&&method==="POST"){const data=await body(request);const image=String(data.image_data||"");if(image.length>300000)return error("Обои слишком большие. Выбери другое изображение.");if(image&&!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image))return error("Неподдерживаемый формат изображения");await run(db,"CREATE TABLE IF NOT EXISTS user_profile_wallpapers(uid TEXT PRIMARY KEY,image_data TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");if(image)await run(db,"INSERT INTO user_profile_wallpapers(uid,image_data,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET image_data=excluded.image_data,updated_at=CURRENT_TIMESTAMP",uid,image);else await run(db,"DELETE FROM user_profile_wallpapers WHERE uid=?",uid);return response({ok:true,profile_wallpaper:image});}
  if(path==="/api/users/matches"&&method==="GET"){
    const target=String(url.searchParams.get("uid")||"");if(!target)return error("Игрок не найден");
    const exists=await one(db,"SELECT uid FROM users WHERE uid=? AND is_banned=0",target);if(!exists)return error("Игрок не найден",404);
    await ensurePlatformV2Tables(db);
    await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");
    const matches=await all(db,"SELECT m.id,m.tournament_id,t.title AS tournament_title,t.game,m.round_no,m.match_no,m.uid_a,m.uid_b,m.scheduled_at,m.status,m.score,m.winner_uid,CASE WHEN m.uid_a=? THEN ub.username ELSE ua.username END AS opponent,CASE WHEN m.winner_uid=? THEN 'Победа' WHEN m.status='completed' THEN 'Поражение' ELSE 'В процессе' END AS result FROM gp2_tournament_matches m JOIN gp2_tournaments t ON t.id=m.tournament_id LEFT JOIN users ua ON ua.uid=m.uid_a LEFT JOIN users ub ON ub.uid=m.uid_b WHERE m.uid_a=? OR m.uid_b=? ORDER BY m.tournament_id DESC,m.round_no DESC,m.match_no DESC LIMIT 100",target,target,target,target);
    return response({ok:true,matches});
  }
  if(path==="/api/users/achievements"&&method==="GET"){
    const target=String(url.searchParams.get("uid")||"");if(!target)return error("Игрок не найден");
    const targetUser=await one(db,"SELECT uid,wins,games_played FROM users WHERE uid=? AND COALESCE(is_banned,0)=0",target);if(!targetUser)return error("Игрок не найден",404);
    await run(db,"CREATE TABLE IF NOT EXISTS achievements(id INTEGER PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',reward INTEGER NOT NULL DEFAULT 0)");
    await run(db,"CREATE TABLE IF NOT EXISTS user_achievements(uid TEXT NOT NULL,achievement_id INTEGER NOT NULL,unlocked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(uid,achievement_id))");
    const defaults=[
      [9001,"Первый шаг","Сыграть свой первый матч."],
      [9002,"В игре","Сыграть 10 матчей."],
      [9003,"Опытный игрок","Сыграть 50 матчей."],
      [9004,"Первая победа","Одержать первую победу."],
      [9005,"Победная серия","Одержать 10 побед."],
      [9006,"Легенда матчей","Одержать 25 побед."],
      [9007,"Первый турнир","Получить допуск к первому турниру."],
      [9008,"Турнирный ветеран","Получить допуск к пяти турнирам."],
      [9009,"Победа в сетке","Победить хотя бы в одном матче турнирной сетки."],
      [9010,"Часть клана","Вступить в игровой клан."],
      [9011,"Первый друг","Добавить первого друга."],
      [9012,"Своя команда","Собрать 5 друзей."],
      [9013,"Популярный игрок","Собрать 10 друзей."],
      [9014,"Первое задание","Получить одобрение первого задания Battle Pass."],
      [9015,"Мастер заданий","Получить одобрение 10 заданий Battle Pass."]
    ];
    for(const a of defaults)await run(db,"INSERT OR IGNORE INTO achievements(id,title,description,reward) VALUES(?,?,?,0)",...a);
    let approvedTournaments=0,clanMemberships=0,friendCount=0,tournamentWins=0,approvedTasks=0;
    try{await ensurePlatformV2Tables(db);const r=await one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_entries WHERE uid=? AND status='approved'",target);approvedTournaments=Number(r?.n||0)}catch(e){}
    try{const r=await one(db,"SELECT COUNT(*) AS n FROM gp2_clan_members WHERE uid=?",target);clanMemberships=Number(r?.n||0)}catch(e){}
    try{const r=await one(db,"SELECT COUNT(*) AS n FROM friends WHERE status='accepted' AND (uid=? OR friend_uid=?)",target,target);friendCount=Number(r?.n||0)}catch(e){}
    try{await run(db,"CREATE TABLE IF NOT EXISTS gp2_tournament_matches(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,uid_a TEXT NOT NULL,uid_b TEXT,scheduled_at TEXT NOT NULL DEFAULT '',schedule_status TEXT NOT NULL DEFAULT 'none',proposed_by TEXT,status TEXT NOT NULL DEFAULT 'waiting',winner_uid TEXT,score TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,round_no,match_no))");const r=await one(db,"SELECT COUNT(*) AS n FROM gp2_tournament_matches WHERE winner_uid=? AND status='completed'",target);tournamentWins=Number(r?.n||0)}catch(e){}
    try{const r=await one(db,"SELECT COUNT(*) AS n FROM gp2_bp_submissions WHERE uid=? AND status='approved'",target);approvedTasks=Number(r?.n||0)}catch(e){}
    const gamesPlayed=Number(targetUser.games_played||0),wins=Number(targetUser.wins||0);
    const conditions=[
      [9001,gamesPlayed>=1],[9002,gamesPlayed>=10],[9003,gamesPlayed>=50],
      [9004,wins>=1],[9005,wins>=10],[9006,wins>=25],
      [9007,approvedTournaments>=1],[9008,approvedTournaments>=5],[9009,tournamentWins>=1],
      [9010,clanMemberships>=1],[9011,friendCount>=1],[9012,friendCount>=5],[9013,friendCount>=10],
      [9014,approvedTasks>=1],[9015,approvedTasks>=10]
    ];
    for(const [achievementId,earned] of conditions)if(earned&&!await one(db,"SELECT uid FROM user_achievements WHERE uid=? AND achievement_id=? LIMIT 1",target,achievementId))await run(db,"INSERT INTO user_achievements(uid,achievement_id) VALUES(?,?)",target,achievementId);
    const achievements=await all(db,"SELECT a.id,a.title,a.description,ua.unlocked_at,CASE WHEN ua.uid IS NULL THEN 0 ELSE 1 END AS unlocked FROM achievements a LEFT JOIN user_achievements ua ON ua.achievement_id=a.id AND ua.uid=? WHERE a.id BETWEEN 9001 AND 9015 ORDER BY a.id",target);
    return response({ok:true,achievements});
  }

  if (path === "/api/messages/dialogs" && method === "GET") {
    const dialogs = await all(db, `
      WITH peers AS (
        SELECT CASE WHEN sender_uid = ? THEN receiver_uid ELSE sender_uid END AS peer_uid
        FROM messages
        WHERE sender_uid = ? OR receiver_uid = ?
        GROUP BY peer_uid
      )
      SELECT u.uid,u.username,u.photo_url,m.content AS last_content,m.created_at AS last_created_at,
        m.sender_uid AS last_sender_uid,
        (SELECT COUNT(*) FROM notifications n WHERE n.uid=? AND n.kind='direct_message' AND n.sender_uid=u.uid AND n.read_at IS NULL) AS unread_count
      FROM peers p
      JOIN users u ON u.uid=p.peer_uid
      JOIN messages m ON m.id=(SELECT MAX(mx.id) FROM messages mx WHERE
        (mx.sender_uid=? AND mx.receiver_uid=u.uid) OR (mx.sender_uid=u.uid AND mx.receiver_uid=?))
      WHERE u.is_banned=0
      ORDER BY m.id DESC
      LIMIT 100
    `, uid, uid, uid, uid, uid, uid);
    return response({ok:true,dialogs});
  }

  if (path === "/api/messages/read" && method === "POST") {
    const data = await body(request);
    const sender = String(data.sender_uid || "");
    if (!sender || sender === uid) return error("Некорректный диалог");
    await ensureNotificationsTable(db);
    await run(db,"UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE uid=? AND sender_uid=? AND kind='direct_message' AND read_at IS NULL",uid,sender);
    return response({ok:true});
  }

  if (path === "/api/messages" && method === "GET") {
    const other = String(url.searchParams.get("to") || "");

    const messages = other
      ? await all(db, `
          SELECT m.*,u.username,u.photo_url
          FROM messages m JOIN users u ON u.uid=m.sender_uid
          WHERE (m.sender_uid = ? AND m.receiver_uid = ?)
             OR (m.sender_uid = ? AND m.receiver_uid = ?)
          ORDER BY m.id ASC
          LIMIT 200
        `, uid, other, other, uid)
      : await all(db, `
          SELECT m.* FROM messages m
          WHERE m.sender_uid = ? OR m.receiver_uid = ?
          ORDER BY m.id DESC
          LIMIT 100
        `, uid, uid);

    return response({ ok: true, messages: other ? await decorateChatMessages(db,"direct",messages,uid) : messages });
  }

  if (path === "/api/messages" && method === "POST") {
    const data = await body(request);
    const receiver = String(data.receiver || data.to || "");
    const content = String(data.content || data.message || "").trim();

    if (!receiver || receiver === uid) {
      return error("Некорректный получатель");
    }

    if (!content || content.length > 2000) {
      return error("Некорректное сообщение");
    }
    const chatLimit = await enforceChatRateLimit(db, uid, "direct", content);
    if (chatLimit) return error(chatLimit, 429);

    const target = await one(
      db,
      "SELECT uid FROM users WHERE uid = ?",
      receiver
    );

    if (!target) return error("Получатель не найден");
    await ensureUserBlocks(db);
    const blocked=await one(db,"SELECT uid FROM user_blocks WHERE (uid=? AND blocked_uid=?) OR (uid=? AND blocked_uid=?) LIMIT 1",uid,receiver,receiver,uid);
    if(blocked)return error("Нельзя отправить сообщение: один из игроков заблокировал другого",403);

    await run(
      db,
      "INSERT INTO messages (sender_uid, receiver_uid, content) VALUES (?, ?, ?)",
      uid,
      receiver,
      content
    );
    await ensureNotificationsTable(db);await run(db,"INSERT INTO notifications(uid,title,body,kind,sender_uid) VALUES(?,?,?,?,?)",receiver,"Новое личное сообщение","Тебе написал "+(user.username||"игрок"),"direct_message",uid);

    return response({ ok: true });
  }

  // ПОЛЬЗОВАТЕЛЬСКИЕ ГРУППОВЫЕ БЕСЕДЫ
  if (path === "/api/custom-chats" && method === "GET") {
    const chats = await all(db, `
      SELECT c.id,c.name,c.avatar_data,c.invite_token,c.owner_uid,c.created_at,
        (SELECT COUNT(*) FROM custom_chat_members m WHERE m.chat_id=c.id) AS members,
        (SELECT content FROM custom_chat_messages x WHERE x.chat_id=c.id ORDER BY x.id DESC LIMIT 1) AS last_message,
        (SELECT created_at FROM custom_chat_messages x WHERE x.chat_id=c.id ORDER BY x.id DESC LIMIT 1) AS last_message_at
      FROM custom_chat_members mine
      JOIN custom_chats c ON c.id=mine.chat_id
      WHERE mine.uid=?
      ORDER BY c.id DESC
    `, uid);
    return response({ok:true,chats});
  }
  if (path === "/api/custom-chats" && method === "POST") {
    const data=await body(request), name=String(data.name||"").trim().slice(0,40);
    const avatar=String(data.avatar_data||"");
    if(name.length<2) return error("Название должно содержать минимум 2 символа");
    if(avatar && (!avatar.startsWith("data:image/") || avatar.length>400000)) return error("Фото должно быть меньше 300 КБ");
    const token=crypto.randomUUID().replace(/-/g,"");
    const result=await run(db,"INSERT INTO custom_chats(owner_uid,name,avatar_data,invite_token) VALUES(?,?,?,?)",uid,name,avatar,token);
    const id=result.meta?.last_row_id;
    if(!id) return error("Не удалось создать беседу",500);
    await run(db,"INSERT INTO custom_chat_members(chat_id,uid,role) VALUES(?,?,'owner')",id,uid);
    return response({ok:true,id,invite_token:token});
  }
  if (path === "/api/custom-chats/join" && method === "POST") {
    const data=await body(request), token=String(data.token||"").trim();
    const chat=await one(db,"SELECT id FROM custom_chats WHERE invite_token=?",token);
    if(!chat) return error("Ссылка-приглашение недействительна или сброшена",404);
    const existing=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",chat.id,uid);
    if(existing) return response({ok:true,id:chat.id,already_joined:true});
    const joined=await run(db,`INSERT INTO custom_chat_members(chat_id,uid,role)
      SELECT ?,?,'member' WHERE (SELECT COUNT(*) FROM custom_chat_members WHERE chat_id=?) < 25
      ON CONFLICT(chat_id,uid) DO NOTHING`,chat.id,uid,chat.id);
    if(!joined.meta?.changes) return error("В беседе уже 25 участников или ты уже состоишь в ней",409);
    return response({ok:true,id:chat.id});
  }
  if (path === "/api/custom-chats/info" && method === "GET") {
    const id=Number(url.searchParams.get("id"));
    const member=await one(db,"SELECT role FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    const chat=await one(db,"SELECT id,name,avatar_data,invite_token,owner_uid FROM custom_chats WHERE id=?",id);
    const participants=await all(db,"SELECT u.uid,u.username,u.photo_url,m.role FROM custom_chat_members m JOIN users u ON u.uid=m.uid WHERE m.chat_id=? ORDER BY CASE WHEN m.role='owner' THEN 0 ELSE 1 END,m.joined_at",id);
    return response({ok:true,chat,participants});
  }
  if (path === "/api/custom-chats/add-member" && method === "POST") {
    const data=await body(request),id=Number(data.id),targetUid=String(data.uid||"");
    const member=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    if(!targetUid||targetUid===uid) return error("Выбери другого игрока");
    const target=await one(db,"SELECT uid FROM users WHERE uid=? AND is_banned=0",targetUid);
    if(!target) return error("Игрок не найден");
    const existing=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",id,targetUid);
    if(existing) return error("Игрок уже в беседе");
    const added=await run(db,`INSERT INTO custom_chat_members(chat_id,uid,role)
      SELECT ?,?,'member' WHERE (SELECT COUNT(*) FROM custom_chat_members WHERE chat_id=?) < 25
      ON CONFLICT(chat_id,uid) DO NOTHING`,id,targetUid,id);
    if(!added.meta?.changes) return error("В беседе уже 25 участников или игрок уже состоит в ней",409);
    return response({ok:true});
  }
  if (path === "/api/custom-chats/reset-link" && method === "POST") {
    const data=await body(request),id=Number(data.id);
    const member=await one(db,"SELECT role FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    if(member.role!=="owner") return error("Сбросить ссылку может только создатель",403);
    const token=crypto.randomUUID().replace(/-/g,"");
    await run(db,"UPDATE custom_chats SET invite_token=? WHERE id=?",token,id);
    return response({ok:true,invite_token:token});
  }
  if (path === "/api/custom-chats/leave" && method === "POST") {
    const data=await body(request),id=Number(data.id);
    const member=await one(db,"SELECT role FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    if(member.role==="owner"){
      const next=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid<>? ORDER BY joined_at LIMIT 1",id,uid);
      if(next){await run(db,"UPDATE custom_chat_members SET role='owner' WHERE chat_id=? AND uid=?",id,next.uid);await run(db,"UPDATE custom_chats SET owner_uid=? WHERE id=?",next.uid,id);}
      else {await run(db,"DELETE FROM custom_chat_messages WHERE chat_id=?",id);await run(db,"DELETE FROM custom_chat_members WHERE chat_id=?",id);await run(db,"DELETE FROM custom_chats WHERE id=?",id);return response({ok:true,deleted:true});}
    }
    await run(db,"DELETE FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    return response({ok:true});
  }
  if (path === "/api/custom-chats/messages" && method === "GET") {
    const id=Number(url.searchParams.get("id"));
    const member=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    const messages=await all(db,"SELECT m.id,m.content,m.created_at,m.uid,u.username,u.photo_url FROM custom_chat_messages m JOIN users u ON u.uid=m.uid WHERE m.chat_id=? ORDER BY m.id DESC LIMIT 100",id);
    return response({ok:true,messages:await decorateChatMessages(db,"custom",messages.reverse(),uid)});
  }
  if (path === "/api/custom-chats/messages" && method === "POST") {
    const data=await body(request),id=Number(data.id),content=String(data.content||"").trim();
    const member=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);
    if(!member) return error("Ты не состоишь в этой беседе",403);
    if(!content||content.length>1000) return error("Сообщение должно быть от 1 до 1000 символов");
    const chatLimit = await enforceChatRateLimit(db, uid, "custom", content);
    if (chatLimit) return error(chatLimit, 429);
    const replyId=Number(data.reply_to_id||0),original=replyId?await one(db,"SELECT m.id,m.content,u.username FROM custom_chat_messages m JOIN users u ON u.uid=m.uid WHERE m.id=? AND m.chat_id=?",replyId,id):null;
    if(replyId&&!original)return error("Сообщение для ответа не найдено",404);
    const result=await run(db,"INSERT INTO custom_chat_messages(chat_id,uid,content) VALUES(?,?,?)",id,uid,content);
    const messageId=Number(result.meta?.last_row_id||0);
    if(original)await saveChatReply(db,"custom",messageId,{id:original.id,username:original.username,content:original.content});
    return response({ok:true});
  }


  if(path==="/api/shop/catalog"&&method==="GET"){
    await ensureShopTables(db);const game=String(url.searchParams.get("game")||"");if(!["standoff2","oxide","metro_royale"].includes(game))return error("Магазин недоступен для этой игры");
    return response({ok:true,products:await all(db,"SELECT id,game,title,category,description,price_rub,stock,servers,image_data,funpay_url FROM gp_shop_products WHERE game=? AND active=1 ORDER BY id DESC",game)});
  }
  if(path==="/api/telegram/notifications"&&method==="GET"){
    await ensureUserNotificationPrefs(db);
    let prefs=await one(db,"SELECT direct_messages,applications,statuses,system_alerts FROM user_notification_prefs WHERE uid=?",uid);
    if(!prefs){prefs={direct_messages:1,applications:1,statuses:1,system_alerts:1};await run(db,"INSERT OR IGNORE INTO user_notification_prefs(uid) VALUES(?)",uid)}
    return response({ok:true,prefs:Object.fromEntries(Object.entries(prefs).map(([k,v])=>[k,!!v]))});
  }
  if(path==="/api/telegram/notifications"&&method==="POST"){
    await ensureUserNotificationPrefs(db);const d=await body(request),keys=["direct_messages","applications","statuses","system_alerts"];
    await run(db,"INSERT INTO user_notification_prefs(uid,direct_messages,applications,statuses,system_alerts,updated_at) VALUES(?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(uid) DO UPDATE SET direct_messages=excluded.direct_messages,applications=excluded.applications,statuses=excluded.statuses,system_alerts=excluded.system_alerts,updated_at=CURRENT_TIMESTAMP",uid,...keys.map(k=>d[k]===false?0:1));
    return response({ok:true});
  }
  // УВЕДОМЛЕНИЯ
  if(path==="/api/notifications"&&method==="GET"){
    await ensureNotificationsTable(db);
    const notifications=await all(db,"SELECT id,title,body,created_at,read_at,kind,sender_uid FROM notifications WHERE uid=? ORDER BY id DESC LIMIT 30",uid);
    for(const n of notifications){
      if(n.kind==="direct_message"&&n.sender_uid)continue;
      if(String(n.title||"").toLowerCase().includes("личное сообщение")){
        const match=String(n.body||"").match(/^Тебе написал\s+(.+?)\.?$/i);
        if(match){
          const sender=await one(db,"SELECT uid FROM users WHERE lower(username)=lower(?) LIMIT 1",match[1].trim());
          if(sender){n.kind="direct_message";n.sender_uid=sender.uid;}
        }
      }
    }
    return response({ok:true,notifications});
  }
  if(path==="/api/notifications/read"&&method==="POST"){
    await ensureNotificationsTable(db);
    await run(db,"UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE uid=? AND read_at IS NULL",uid);
    return response({ok:true});
  }
  // USER-CREATED ROOMS + GAME CATEGORY ROOMS
  if(path==="/api/group-chats/rooms"&&method==="GET"){
    await ensureGroupChatTable(db);
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_rooms(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL UNIQUE,game TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for(const [column,definition] of [["is_private","INTEGER NOT NULL DEFAULT 0"],["invite_code","TEXT"]]){const cols=new Set((await all(db,"PRAGMA table_info(game_chat_rooms)")).map(x=>x.name));if(!cols.has(column))await run(db,"ALTER TABLE game_chat_rooms ADD COLUMN "+column+" "+definition);}
    await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_game_chat_invite_code ON game_chat_rooms(invite_code) WHERE invite_code IS NOT NULL");
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_room_members(room TEXT NOT NULL,uid TEXT NOT NULL,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(room,uid))");

    const game=String(url.searchParams.get("game")||"");
    if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Игра не найдена");
    const rooms=await all(db,"SELECT r.room,r.game,r.name,r.category,r.description,r.owner_uid,r.created_at,r.is_private FROM game_chat_rooms r WHERE r.game=? AND (r.is_private=0 OR EXISTS(SELECT 1 FROM game_chat_room_members m WHERE m.room=r.room AND m.uid=?)) ORDER BY r.id DESC",game,uid);
    return response({ok:true,rooms});
  }
  if(path==="/api/group-chats/rooms"&&method==="POST"){
    await ensureGroupChatTable(db);
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_rooms(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL UNIQUE,game TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for(const [column,definition] of [["is_private","INTEGER NOT NULL DEFAULT 0"],["invite_code","TEXT"]]){const cols=new Set((await all(db,"PRAGMA table_info(game_chat_rooms)")).map(x=>x.name));if(!cols.has(column))await run(db,"ALTER TABLE game_chat_rooms ADD COLUMN "+column+" "+definition);}
    await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_game_chat_invite_code ON game_chat_rooms(invite_code) WHERE invite_code IS NOT NULL");
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_room_members(room TEXT NOT NULL,uid TEXT NOT NULL,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(room,uid))");

    const d=await body(request),game=String(d.game||""),name=String(d.name||"").trim(),category="general",description=String(d.description||"").trim().slice(0,120),isPrivate=true;
    if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Выбери игру");
    if(name.length<3||name.length>40)return error("Название чата должно содержать от 3 до 40 символов");
    const room="custom_"+crypto.randomUUID().replace(/-/g,"").slice(0,20),inviteCode=isPrivate?crypto.randomUUID().replace(/-/g,"").slice(0,16).toUpperCase():null;
    await run(db,"INSERT INTO game_chat_rooms(room,game,name,category,description,owner_uid,is_private,invite_code) VALUES(?,?,?,?,?,?,?,?)",room,game,name,category,description,uid,isPrivate?1:0,inviteCode);
    await run(db,"INSERT OR IGNORE INTO game_chat_room_members(room,uid) VALUES(?,?)",room,uid);
    return response({ok:true,room,game,category,is_private:isPrivate,invite_code:inviteCode,invite_url:inviteCode?new URL("/?invite="+encodeURIComponent(inviteCode),url.origin).toString():null});
  }
  if(path==="/api/group-chats/join"&&method==="POST"){
    await ensureGroupChatTable(db);
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_rooms(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL UNIQUE,game TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for(const [column,definition] of [["is_private","INTEGER NOT NULL DEFAULT 0"],["invite_code","TEXT"]]){const cols=new Set((await all(db,"PRAGMA table_info(game_chat_rooms)")).map(x=>x.name));if(!cols.has(column))await run(db,"ALTER TABLE game_chat_rooms ADD COLUMN "+column+" "+definition);}
    await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_game_chat_invite_code ON game_chat_rooms(invite_code) WHERE invite_code IS NOT NULL");
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_room_members(room TEXT NOT NULL,uid TEXT NOT NULL,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(room,uid))");

    const d=await body(request),code=String(d.code||"").trim().toUpperCase();
    if(!code)return error("Введи код приглашения");
    const room=await one(db,"SELECT room,game,name FROM game_chat_rooms WHERE invite_code=? AND is_private=1",code);
    if(!room)return error("Приглашение недействительно");
    await run(db,"INSERT OR IGNORE INTO game_chat_room_members(room,uid) VALUES(?,?)",room.room,uid);
    return response({ok:true,room:room.room,game:room.game,name:room.name});
  }
  if(path==="/api/group-chats"&&method==="GET"){
    await ensureGroupChatTable(db);
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_rooms(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL UNIQUE,game TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for(const [column,definition] of [["is_private","INTEGER NOT NULL DEFAULT 0"],["invite_code","TEXT"]]){const cols=new Set((await all(db,"PRAGMA table_info(game_chat_rooms)")).map(x=>x.name));if(!cols.has(column))await run(db,"ALTER TABLE game_chat_rooms ADD COLUMN "+column+" "+definition);}
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_room_members(room TEXT NOT NULL,uid TEXT NOT NULL,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(room,uid))");
    const room=String(url.searchParams.get("room")||"");
    const fixed=/^(standoff2|oxide|brawlstars|metro_royale)_(general|clan-search|player-search|beginners)$/.test(room);
    const custom=room.startsWith("custom_")?await one(db,"SELECT room,is_private FROM game_chat_rooms WHERE room=?",room):null;
    if(custom?.is_private){const member=await one(db,"SELECT room FROM game_chat_room_members WHERE room=? AND uid=?",room,uid);if(!member)return error("Это приватный чат. Войди по коду приглашения.",403);}
    const legacy=["general","team","offtopic","beginners","clan-search","player-search","standoff2","oxide","brawlstars","metro_royale"].includes(room);
    if(!fixed&&!custom&&!legacy)return error("Чат не найден",404);
    const messages=await all(db,"SELECT m.id,m.uid,m.content,m.created_at,u.username,u.photo_url FROM group_chat_messages_v2 m JOIN users u ON u.uid=m.uid WHERE m.room=? ORDER BY m.id DESC LIMIT 100",room);
    return response({ok:true,messages:await decorateChatMessages(db,"group",messages.reverse(),uid)});
  }
  if(path==="/api/group-chats"&&method==="POST"){
    await ensureGroupChatTable(db);
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_rooms(id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL UNIQUE,game TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',owner_uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    for(const [column,definition] of [["is_private","INTEGER NOT NULL DEFAULT 0"],["invite_code","TEXT"]]){const cols=new Set((await all(db,"PRAGMA table_info(game_chat_rooms)")).map(x=>x.name));if(!cols.has(column))await run(db,"ALTER TABLE game_chat_rooms ADD COLUMN "+column+" "+definition);}
    await run(db,"CREATE TABLE IF NOT EXISTS game_chat_room_members(room TEXT NOT NULL,uid TEXT NOT NULL,joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(room,uid))");
    const d=await body(request),room=String(d.room||""),content=String(d.content||"").trim();
    const fixed=/^(standoff2|oxide|brawlstars|metro_royale)_(general|clan-search|player-search|beginners)$/.test(room);
    const custom=room.startsWith("custom_")?await one(db,"SELECT room,is_private FROM game_chat_rooms WHERE room=?",room):null;
    if(custom?.is_private){const member=await one(db,"SELECT room FROM game_chat_room_members WHERE room=? AND uid=?",room,uid);if(!member)return error("Это приватный чат. Войди по коду приглашения.",403);}
    const legacy=["general","team","offtopic","beginners","clan-search","player-search","standoff2","oxide","brawlstars","metro_royale"].includes(room);
    if(!fixed&&!custom&&!legacy)return error("Чат не найден",404);
    if(!content||content.length>1000)return error("Сообщение должно быть от 1 до 1000 символов");
    const chatLimit=await enforceChatRateLimit(db,uid,"group",content);if(chatLimit)return error(chatLimit,429);
    const replyId=Number(d.reply_to_id||0),original=replyId?await one(db,"SELECT m.id,m.content,u.username FROM group_chat_messages_v2 m JOIN users u ON u.uid=m.uid WHERE m.id=? AND m.room=?",replyId,room):null;
    if(replyId&&!original)return error("Сообщение для ответа не найдено",404);
    const result=await run(db,"INSERT INTO group_chat_messages_v2(room,uid,content) VALUES(?,?,?)",room,uid,content),messageId=Number(result.meta?.last_row_id||0);
    if(original)await saveChatReply(db,"group",messageId,{id:original.id,username:original.username,content:original.content});
    return response({ok:true});
  }

  if(path==="/api/chat/reaction"&&method==="POST"){
    await ensureChatExtras(db);
    const data=await body(request),type=String(data.chat_type||""),messageId=Number(data.message_id),reaction=String(data.reaction||"");
    const allowed=["👍","❤️","😂","🔥","😮","👏"];
    if(!messageId||!allowed.includes(reaction)||!["group","clan","custom","direct"].includes(type))return error("Некорректная реакция");
    if(type==="group"){await ensureGroupChatTable(db);const room=String(data.room||"");if(!["general","team","offtopic","beginners","clan-search","player-search","standoff2","oxide","brawlstars","metro_royale"].includes(room)||!await one(db,"SELECT id FROM group_chat_messages_v2 WHERE id=? AND room=?",messageId,room))return error("Сообщение не найдено",404);}
    if(type==="clan"){const member=await one(db,"SELECT clan_id FROM clan_members WHERE uid=?",uid);if(!member||!await one(db,"SELECT id FROM clan_chat_messages WHERE id=? AND clan_id=?",messageId,member.clan_id))return error("Сообщение не найдено",404);}
    if(type==="custom"){const id=Number(data.chat_id),member=await one(db,"SELECT uid FROM custom_chat_members WHERE chat_id=? AND uid=?",id,uid);if(!member||!await one(db,"SELECT id FROM custom_chat_messages WHERE id=? AND chat_id=?",messageId,id))return error("Сообщение не найдено",404);}
    if(type==="direct"){const other=String(data.other_uid||"");const message=await one(db,"SELECT id FROM messages WHERE id=? AND ((sender_uid=? AND receiver_uid=?) OR (sender_uid=? AND receiver_uid=?))",messageId,uid,other,other,uid);if(!other||!message)return error("Сообщение не найдено",404);}
    const existing=await one(db,"SELECT reaction FROM chat_message_reactions WHERE chat_type=? AND message_id=? AND uid=?",type,messageId,uid);
    if(existing?.reaction===reaction)await run(db,"DELETE FROM chat_message_reactions WHERE chat_type=? AND message_id=? AND uid=?",type,messageId,uid);
    else await run(db,"INSERT INTO chat_message_reactions(chat_type,message_id,uid,reaction) VALUES(?,?,?,?) ON CONFLICT(chat_type,message_id,uid) DO UPDATE SET reaction=excluded.reaction,created_at=CURRENT_TIMESTAMP",type,messageId,uid,reaction);
    return response({ok:true});
  }

  // ОБЩЕСТВЕННЫЙ ЧАТ

  if (path === "/api/community/messages" && method === "GET") {
    const messages = await all(db, `
      SELECT m.*, u.username, u.photo_url
      FROM community_messages m
      JOIN users u ON u.uid = m.uid
      ORDER BY m.id DESC
      LIMIT 100
    `);

    return response({
      ok: true,
      messages: messages.reverse()
    });
  }

  if (path === "/api/community/messages" && method === "POST") {
    const data = await body(request);
    const content = String(data.content || data.message || "").trim();

    if (!content || content.length > 1000) {
      return error("Некорректное сообщение");
    }
    const chatLimit = await enforceChatRateLimit(db, uid, "community", content);
    if (chatLimit) return error(chatLimit, 429);

    await run(
      db,
      "INSERT INTO community_messages (uid, content) VALUES (?, ?)",
      uid, 
      content
    );

    return response({ ok: true });
  }
      

    

  // ЛЕНТА: общие публикации игроков и кланов, реакции и комментарии
  if(path.startsWith("/api/feed")){
  const feedColumns=new Set((await all(db,"PRAGMA table_info(feed)")).map(column=>column.name));
  if(!feedColumns.has("game"))await run(db,"ALTER TABLE feed ADD COLUMN game TEXT NOT NULL DEFAULT 'all'");
  if(!feedColumns.has("image_url"))await run(db,"ALTER TABLE feed ADD COLUMN image_url TEXT NOT NULL DEFAULT ''");
  await run(db,"CREATE TABLE IF NOT EXISTS feed_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,post_type TEXT NOT NULL,post_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(post_type,post_id,uid))");
  await run(db,"CREATE INDEX IF NOT EXISTS idx_feed_reactions_post ON feed_reactions(post_type,post_id)");
  await run(db,"CREATE TABLE IF NOT EXISTS feed_comments (id INTEGER PRIMARY KEY AUTOINCREMENT,post_type TEXT NOT NULL,post_id INTEGER NOT NULL,uid TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await run(db,"CREATE INDEX IF NOT EXISTS idx_feed_comments_post ON feed_comments(post_type,post_id,id)");
  }
  // ЛЕНТА

  if (path === "/api/feed" && method === "GET") {
    const game=String(url.searchParams.get("game")||"").trim();
    if(!["standoff2","oxide","brawlstars","metro_royale"].includes(game))return error("Укажи корректную игру для ленты",400);
    const posts = await all(db, `
      SELECT 'user' AS post_type,f.id AS post_id,f.uid,f.content,f.created_at,u.username,u.photo_url,
        f.game,f.image_url,NULL AS clan_id,NULL AS clan_name,NULL AS clan_tag,
        (SELECT COUNT(*) FROM feed_comments fc WHERE fc.post_type='user' AND fc.post_id=f.id) AS comments_count
      FROM feed f JOIN users u ON u.uid=f.uid
      WHERE f.game=?
      ORDER BY f.created_at DESC
      LIMIT 100
    `,game);
    const reactions=await all(db,"SELECT post_type,post_id,emoji,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM feed_reactions GROUP BY post_type,post_id,emoji",uid);
    const shaped=posts.map(p=>({...p,reactions:reactions.filter(r=>r.post_type===p.post_type&&Number(r.post_id)===Number(p.post_id)).map(r=>({emoji:r.emoji,count:Number(r.count),mine:!!r.mine})),comments:[],commentsLoaded:false,comments_count:Number(p.comments_count||0)}));
    return response({ok:true,posts:shaped});
  }

  if(path==="/api/feed/comments"&&method==="GET"){
    const type=String(url.searchParams.get("post_type")||""),id=Number(url.searchParams.get("post_id"));
    if(!["user","clan"].includes(type)||!Number.isInteger(id)||id<1)return error("Некорректная публикация");
    const exists=type==="user"?await one(db,"SELECT id FROM feed WHERE id=?",id):await one(db,"SELECT id FROM clan_posts WHERE id=?",id);
    if(!exists)return error("Публикация не найдена",404);
    await run(db,"CREATE TABLE IF NOT EXISTS feed_comment_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,comment_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(comment_id,uid))");
    const comments=await all(db,"SELECT c.id,c.post_type,c.post_id,c.content,c.created_at,c.uid,u.username,u.photo_url FROM feed_comments c JOIN users u ON u.uid=c.uid WHERE c.post_type=? AND c.post_id=? ORDER BY c.id ASC",type,id);
    for(const c of comments){const rr=await all(db,"SELECT emoji,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM feed_comment_reactions WHERE comment_id=? GROUP BY emoji",uid,c.id);c.reactions=rr.map(x=>({emoji:x.emoji,count:Number(x.count),mine:!!x.mine}));}
    return response({ok:true,comments});
  }

  if (path === "/api/feed/reaction" && method === "POST") {
    const data=await body(request),type=String(data.post_type||""),id=Number(data.post_id),emoji=String(data.emoji||"");
    if(!["user","clan"].includes(type)||!Number.isInteger(id)||id<1||!["👍","❤️","🔥","😂"].includes(emoji))return error("Некорректная реакция");
    const exists=type==="user"?await one(db,"SELECT id FROM feed WHERE id=?",id):await one(db,"SELECT id FROM clan_posts WHERE id=?",id);
    if(!exists)return error("Публикация не найдена",404);
    const old=await one(db,"SELECT id,emoji FROM feed_reactions WHERE post_type=? AND post_id=? AND uid=?",type,id,uid);
    if(old&&old.emoji===emoji)await run(db,"DELETE FROM feed_reactions WHERE post_type=? AND post_id=? AND uid=?",type,id,uid);
    else await run(db,"INSERT INTO feed_reactions(post_type,post_id,uid,emoji) VALUES(?,?,?,?) ON CONFLICT(post_type,post_id,uid) DO UPDATE SET emoji=excluded.emoji,created_at=CURRENT_TIMESTAMP",type,id,uid,emoji);
    const rows=await all(db,"SELECT emoji,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM feed_reactions WHERE post_type=? AND post_id=? GROUP BY emoji",uid,type,id);
    return response({ok:true,reactions:rows.map(r=>({emoji:r.emoji,count:Number(r.count),mine:!!r.mine}))});
  }

  if (path === "/api/comment/reaction" && method === "POST") {
    const data=await body(request),kind=String(data.kind||""),id=Number(data.comment_id),emoji=String(data.emoji||""),allowed=["👍","❤️","🔥","😂"];
    if(!["feed","news"].includes(kind)||!Number.isInteger(id)||id<1||!allowed.includes(emoji))return error("Некорректная реакция");
    const table=kind==="feed"?"feed_comment_reactions":"news_comment_reactions",commentTable=kind==="feed"?"feed_comments":"news_comments";
    if(kind==="feed")await run(db,"CREATE TABLE IF NOT EXISTS feed_comment_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,comment_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(comment_id,uid))");
    else {await ensureNewsEngagement(db);await run(db,"CREATE TABLE IF NOT EXISTS news_comment_reactions (id INTEGER PRIMARY KEY AUTOINCREMENT,comment_id INTEGER NOT NULL,uid TEXT NOT NULL,emoji TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(comment_id,uid))");}
    if(!await one(db,"SELECT id FROM "+commentTable+" WHERE id=?",id))return error("Комментарий не найден",404);
    const old=await one(db,"SELECT id,emoji FROM "+table+" WHERE comment_id=? AND uid=?",id,uid);
    if(old&&old.emoji===emoji)await run(db,"DELETE FROM "+table+" WHERE comment_id=? AND uid=?",id,uid);
    else await run(db,"INSERT INTO "+table+"(comment_id,uid,emoji) VALUES(?,?,?) ON CONFLICT(comment_id,uid) DO UPDATE SET emoji=excluded.emoji,created_at=CURRENT_TIMESTAMP",id,uid,emoji);
    const rows=await all(db,"SELECT emoji,COUNT(*) AS count,MAX(CASE WHEN uid=? THEN 1 ELSE 0 END) AS mine FROM "+table+" WHERE comment_id=? GROUP BY emoji",uid,id);
    return response({ok:true,reactions:rows.map(x=>({emoji:x.emoji,count:Number(x.count),mine:!!x.mine}))});
  }

  if (path === "/api/feed/comments" && method === "POST") {
    const data=await body(request),type=String(data.post_type||""),id=Number(data.post_id),content=String(data.content||"").trim();
    if(!["user","clan"].includes(type)||!Number.isInteger(id)||id<1)return error("Некорректная публикация");
    if(!content||content.length>1000)return error("Комментарий должен быть от 1 до 1000 символов");
    const exists=type==="user"?await one(db,"SELECT id FROM feed WHERE id=?",id):await one(db,"SELECT id FROM clan_posts WHERE id=?",id);
    if(!exists)return error("Публикация не найдена",404);
    const result=await run(db,"INSERT INTO feed_comments(post_type,post_id,uid,content) VALUES(?,?,?,?)",type,id,uid,content);
    const comment=await one(db,"SELECT c.id,c.post_type,c.post_id,c.content,c.created_at,c.uid,u.username,u.photo_url FROM feed_comments c JOIN users u ON u.uid=c.uid WHERE c.id=?",Number(result.meta?.last_row_id||0));
    return response({ok:true,comment});
  }
  if (path === "/api/feed/delete" && method === "POST") {
    const data = await body(request);
    const id = Number(data.id);
    if (!Number.isInteger(id) || id < 1) return error("Некорректная публикация");
    const ownPost = await one(db, "SELECT id FROM feed WHERE id=? AND uid=?", id, uid);
    if (!ownPost) return error("Публикация не найдена или принадлежит другому игроку", 404);
    const deleted=await db.batch([
      db.prepare("DELETE FROM feed_comments WHERE post_type='user' AND post_id=? AND EXISTS(SELECT 1 FROM feed WHERE id=? AND uid=?)").bind(id,id,uid),
      db.prepare("DELETE FROM feed_reactions WHERE post_type='user' AND post_id=? AND EXISTS(SELECT 1 FROM feed WHERE id=? AND uid=?)").bind(id,id,uid),
      db.prepare("DELETE FROM feed WHERE id=? AND uid=?").bind(id,uid)
    ]);
    if(!Number(deleted?.[2]?.meta?.changes||0))return error("Публикация не найдена или уже удалена",404);
    return response({ok:true,deleted:true});
  }

  if (path === "/api/feed" && method === "POST") {
    const data = await body(request);
    const content = String(data.content || "").trim();
    const game = String(data.game || "all");
    const imageData = String(data.image_data || "");
    if (!content || content.length > 2000) return error("Напиши текст публикации (до 2000 символов)");
    if (!["standoff2","oxide","brawlstars","metro_royale"].includes(game)) return error("Выбери одну из четырёх игр");
    if (imageData && (imageData.length > 2500000 || !new RegExp("^data:image/jpeg;base64,[A-Za-z0-9+/=]+$").test(imageData))) return error("Фото не подходит или слишком большое. Загрузи JPEG после сжатия.");
    await run(db,"INSERT INTO feed (uid,content,game,image_url) VALUES (?,?,?,?)",uid,content,game,imageData);
    return response({ok:true});
  }

  // ТУРНИРЫ

  if(path==="/api/tournaments/bracket"&&method==="GET"){
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_team_json TEXT")}catch(e){}
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_team_json TEXT")}catch(e){}
    const id=Number(url.searchParams.get("id"));
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    const tournament=await one(db,"SELECT game FROM tournaments WHERE id=?",id);
    const matches=await all(db,"SELECT m.*,u1.username AS player1_name,u1p.username AS player1_partner_name,u2.username AS player2_name,u2p.username AS player2_partner_name,uw.username AS winner_name FROM tournament_bracket_matches m LEFT JOIN users u1 ON u1.uid=m.player1_uid LEFT JOIN users u1p ON u1p.uid=m.player1_partner_uid LEFT JOIN users u2 ON u2.uid=m.player2_uid LEFT JOIN users u2p ON u2p.uid=m.player2_partner_uid LEFT JOIN users uw ON uw.uid=m.winner_uid WHERE m.tournament_id=? ORDER BY m.round_no,m.match_no",id);
    const enriched=[];
    for(const m of matches){
      const resolve=async json=>{let ids=[];try{ids=JSON.parse(json||"[]")}catch(e){}if(!ids.length)return [];const us=await all(db,"SELECT uid,username FROM users WHERE uid IN ("+ids.map(()=>"?").join(",")+")",...ids);return ids.map(x=>us.find(u=>String(u.uid)===String(x))?.username||"Игрок");};
      const c1=tournament?.game==="brawlstars"?await one(db,"SELECT c.id,c.name,c.image_url FROM tournament_teams tt JOIN brawl_clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,m.player1_uid):await one(db,"SELECT c.id,c.name,c.image_url FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,m.player1_uid);const c2=tournament?.game==="brawlstars"?await one(db,"SELECT c.id,c.name,c.image_url FROM tournament_teams tt JOIN brawl_clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,m.player2_uid):await one(db,"SELECT c.id,c.name,c.image_url FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,m.player2_uid);
      enriched.push({...m,player1_clan_id:c1?.id||null,player1_clan_name:c1?.name||null,player1_clan_image:c1?.image_url||null,player2_clan_id:c2?.id||null,player2_clan_name:c2?.name||null,player2_clan_image:c2?.image_url||null,player1_team_names:await resolve(m.player1_team_json),player2_team_names:await resolve(m.player2_team_json),round_label:"Раунд "+m.round_no});
    }
    return response({ok:true,matches:enriched});
  }

  if(path==="/api/admin/tournaments/bracket"&&method==="POST"){
    if(!isAdmin(uid,env))return error("Недостаточно прав",403);
    const data=await body(request),id=Number(data.id);
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player1_partner_uid TEXT,player2_uid TEXT,player2_partner_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_partner_uid TEXT")}catch(e){}
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_partner_uid TEXT")}catch(e){}
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_team_json TEXT")}catch(e){}
    try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_team_json TEXT")}catch(e){}
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_teams(tournament_id INTEGER NOT NULL,captain_uid TEXT NOT NULL,team_name TEXT NOT NULL DEFAULT '',members_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,captain_uid))");
    const tournament=await one(db,"SELECT id,status,mode FROM tournaments WHERE id=?",id);
    if(!tournament)return error("Турнир не найден");
    if(tournament.status!=="open")return error("Сетка уже сформирована или регистрация закрыта");
    if(["2v2","5v5"].includes(tournament.mode)){
      try{await run(db,"ALTER TABLE tournament_teams ADD COLUMN clan_id INTEGER")}catch(e){}
      const teamSize=tournament.mode==="2v2"?2:5;
      const teams=await all(db,"SELECT captain_uid,members_json FROM tournament_teams WHERE tournament_id=? ORDER BY created_at,captain_uid",id);
      if(teams.length<2)return error("Для сетки 5 на 5 нужно минимум две команды");
      const rosterTeams=[];
      for(const team of teams){
        let members=[];try{members=JSON.parse(team.members_json||"[]")}catch(e){}
        if(members.length!==teamSize||new Set(members).size!==teamSize)return error("У одной из команд повреждён состав. Проверь регистрацию.",409);
        const registered=await all(db,"SELECT uid FROM tournament_players WHERE tournament_id=? AND uid IN ("+members.map(()=>"?").join(",")+")",id,...members);
        if(registered.length!==teamSize)return error("В составе команды отсутствует зарегистрированный игрок",409);
        rosterTeams.push({captain_uid:team.captain_uid,members});
      }
      for(let i=rosterTeams.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[rosterTeams[i],rosterTeams[j]]=[rosterTeams[j],rosterTeams[i]];}
      const size=2**Math.ceil(Math.log2(rosterTeams.length)),rounds=Math.log2(size),firstCount=size/2;
      const first=Array.from({length:firstCount},()=>({a:null,b:null}));
      for(let t=0;t<rosterTeams.length;t++){const ix=t<firstCount?t:t-firstCount;first[ix][t<firstCount?"a":"b"]=rosterTeams[t];}
      const rows=[];
      for(let m=0;m<firstCount;m++){const x=first[m].a,y=first[m].b;rows.push({round_no:1,match_no:m+1,player1_uid:x?.captain_uid||null,player1_team_json:x?JSON.stringify(x.members):null,player2_uid:y?.captain_uid||null,player2_team_json:y?JSON.stringify(y.members):null,winner_uid:x&&!y?x.captain_uid:null,status:x&&!y?"bye":"waiting"});}
      for(let round=2;round<=rounds;round++)for(let m=0;m<size/Math.pow(2,round);m++)rows.push({round_no:round,match_no:m+1,player1_uid:null,player1_team_json:null,player2_uid:null,player2_team_json:null,winner_uid:null,status:"waiting"});
      const batch=await db.batch([
        db.prepare("UPDATE tournaments SET status='bracket' WHERE id=? AND status='open'").bind(id),
        db.prepare("INSERT INTO tournament_bracket_matches(tournament_id,round_no,match_no,player1_uid,player1_team_json,player2_uid,player2_team_json,winner_uid,status) SELECT ?,json_extract(value,'$.round_no'),json_extract(value,'$.match_no'),json_extract(value,'$.player1_uid'),json_extract(value,'$.player1_team_json'),json_extract(value,'$.player2_uid'),json_extract(value,'$.player2_team_json'),json_extract(value,'$.winner_uid'),json_extract(value,'$.status') FROM json_each(?) WHERE changes()>0").bind(id,JSON.stringify(rows)),
        db.prepare("UPDATE tournament_bracket_matches AS target SET player1_uid=(SELECT winner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2-1),player1_team_json=(SELECT player1_team_json FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2-1) WHERE target.tournament_id=? AND target.round_no=2 AND EXISTS(SELECT 1 FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2-1 AND source.status='bye' AND source.winner_uid IS NOT NULL)").bind(id),
        db.prepare("UPDATE tournament_bracket_matches AS target SET player2_uid=(SELECT winner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2),player2_team_json=(SELECT player2_team_json FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2) WHERE target.tournament_id=? AND target.round_no=2 AND EXISTS(SELECT 1 FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2 AND source.status='bye' AND source.winner_uid IS NOT NULL)").bind(id)
      ]);
      if(!batch?.[0]?.meta?.changes)return error("Сетка уже формируется или регистрация закрыта",409);
      return response({ok:true,teams:rosterTeams.length,players:rosterTeams.length*teamSize,matches:size/2,rounds});
    }
    const players=await all(db,"SELECT p.uid FROM tournament_players p WHERE p.tournament_id=? ORDER BY p.rowid",id);
    const teamSize=tournament.mode==="2v2"?2:1;
    if(players.length<teamSize*2)return error(tournament.mode==="2v2"?"Для сетки 2 на 2 нужно минимум 4 игрока":"Для сетки нужно минимум 2 игрока");
    if(players.length%teamSize!==0)return error("Количество игроков не подходит для выбранного формата");

    // Подготавливаем всю сетку в памяти. Запись, перевод турнира в bracket
    // и перенос BYE выполняются одной D1-транзакцией: частичной сетки не останется.
    for(let i=players.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[players[i],players[j]]=[players[j],players[i]];}
    const teams=[];for(let i=0;i<players.length;i+=teamSize)teams.push(players.slice(i,i+teamSize));
    const size=2**Math.ceil(Math.log2(teams.length)),rounds=Math.log2(size);
    const bracketRows=[];
    const firstRoundCount=size/2;
    const firstRoundTeams=Array.from({length:firstRoundCount},()=>({player1:null,player2:null}));
    // Сначала даём каждой паре сетки по одной команде, затем заполняем вторые слоты.
    // Так при 3, 5, 6 и других неполных составах не появляется матч BYE против BYE.
    for(let t=0;t<teams.length;t++){
      const matchIndex=t<firstRoundCount?t:t-firstRoundCount;
      const side=t<firstRoundCount?"player1":"player2";
      firstRoundTeams[matchIndex][side]=teams[t];
    }
    for(let m=0;m<firstRoundCount;m++){
      const team1=firstRoundTeams[m].player1,team2=firstRoundTeams[m].player2;
      const p1=team1?.[0]?.uid||null,p1p=team1?.[1]?.uid||null,p2=team2?.[0]?.uid||null,p2p=team2?.[1]?.uid||null;
      const winner=p1&&!p2?p1:null,status=p1&&!p2?"bye":"waiting";
      bracketRows.push({round_no:1,match_no:m+1,player1_uid:p1,player1_partner_uid:p1p,player2_uid:p2,player2_partner_uid:p2p,winner_uid:winner,status});
    }
    for(let round=2;round<=rounds;round++){
      const count=size/Math.pow(2,round);
      for(let m=0;m<count;m++)bracketRows.push({round_no:round,match_no:m+1,player1_uid:null,player1_partner_uid:null,player2_uid:null,player2_partner_uid:null,winner_uid:null,status:"waiting"});
    }
    const statements=[
      db.prepare("UPDATE tournaments SET status='bracket' WHERE id=? AND status='open'").bind(id),
      db.prepare(`INSERT INTO tournament_bracket_matches(tournament_id,round_no,match_no,player1_uid,player1_partner_uid,player2_uid,player2_partner_uid,winner_uid,status)
        SELECT ?,json_extract(value,'$.round_no'),json_extract(value,'$.match_no'),json_extract(value,'$.player1_uid'),json_extract(value,'$.player1_partner_uid'),json_extract(value,'$.player2_uid'),json_extract(value,'$.player2_partner_uid'),json_extract(value,'$.winner_uid'),json_extract(value,'$.status')
        FROM json_each(?) WHERE changes()>0`).bind(id,JSON.stringify(bracketRows)),
      db.prepare(`UPDATE tournament_bracket_matches AS target
        SET player1_uid=(SELECT source.winner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=(target.match_no*2)-1),
            player1_partner_uid=(SELECT source.player1_partner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=(target.match_no*2)-1)
        WHERE target.tournament_id=? AND target.round_no=2 AND EXISTS(SELECT 1 FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=(target.match_no*2)-1 AND source.status='bye' AND source.winner_uid IS NOT NULL) AND target.player1_uid IS NULL`).bind(id),
      db.prepare(`UPDATE tournament_bracket_matches AS target
        SET player2_uid=(SELECT source.winner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2),
            player2_partner_uid=(SELECT source.player1_partner_uid FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2)
        WHERE target.tournament_id=? AND target.round_no=2 AND EXISTS(SELECT 1 FROM tournament_bracket_matches source WHERE source.tournament_id=target.tournament_id AND source.round_no=1 AND source.match_no=target.match_no*2 AND source.status='bye' AND source.winner_uid IS NOT NULL) AND target.player2_uid IS NULL`).bind(id)
    ];
    const bracketBatch=await db.batch(statements);
    if(!bracketBatch?.[0]?.meta?.changes)return error("Сетка уже формируется или регистрация закрыта",409);
    return response({ok:true,players:players.length,matches:size/2,rounds});
  }

  if (path === "/api/tournaments" && method === "GET") {
    await ensureTournamentGameColumn(db);
    const game = String(url.searchParams.get("game") || "standoff2");
    if (!["standoff2","brawlstars","all"].includes(game)) return error("Неизвестная игра");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_sponsor_proofs(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,uid))");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_teams(tournament_id INTEGER NOT NULL,captain_uid TEXT NOT NULL,team_name TEXT NOT NULL DEFAULT '',members_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,captain_uid))");
    try{await run(db,"ALTER TABLE tournament_teams ADD COLUMN clan_id INTEGER")}catch(e){}
    const tournaments = await all(db, `
      SELECT t.*,
        (CASE WHEN t.mode IN ('2v2','5v5') THEN (SELECT COUNT(*) FROM tournament_teams tt WHERE tt.tournament_id=t.id) ELSE (SELECT COUNT(*) FROM tournament_players p WHERE p.tournament_id=t.id) END) AS players,
        (EXISTS(SELECT 1 FROM tournament_players p WHERE p.tournament_id=t.id AND p.uid=?) OR EXISTS(SELECT 1 FROM tournament_teams tt WHERE tt.tournament_id=t.id AND tt.captain_uid=?)) AS joined,
        (SELECT sp.status FROM tournament_sponsor_proofs sp WHERE sp.tournament_id=t.id AND sp.uid=? LIMIT 1) AS sponsor_proof_status
      FROM tournaments t
      WHERE (? = 'all' OR COALESCE(t.game, 'standoff2') = ?)
      ORDER BY t.id DESC
    `, uid, uid, uid, game, game);
    return response({ ok: true, tournaments });
  }

  if(path==="/api/tournaments/results"&&method==="POST"){
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_results (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL DEFAULT '',details TEXT NOT NULL DEFAULT '',proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT)");
    const data=await body(request),tournamentId=Number(data.tournament_id),score=String(data.score||"").trim().slice(0,100),details=String(data.details||"").trim().slice(0,500),proof=String(data.proof_data||"");
    if(!Number.isInteger(tournamentId)||tournamentId<1)return error("Турнир не найден");
    const tournament=await one(db,"SELECT id,status,mode FROM tournaments WHERE id=?",tournamentId);
    if(!tournament)return error("Турнир не найден",404);
    if(tournament.status!=="finished")return error("Отправить результат можно только после завершения турнира");
    if(!await one(db,"SELECT uid FROM tournament_players WHERE tournament_id=? AND uid=?",tournamentId,uid))return error("Ты не зарегистрирован на этот турнир",403);
    if(!score)return error("Укажи итоговый счёт");
    if(!validateRankedProof(proof))return error("Скриншот должен быть настоящим файлом JPG, PNG или WebP размером до 1,3 МБ");
    // Одна активная или одобренная заявка на результат для участника в каждом турнире.
    // После отклонения новую заявку отправить можно.
    try {
      await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_tournament_results_active_unique ON tournament_results(tournament_id,uid) WHERE status IN ('pending','approved')");
    } catch (e) { /* При старых дублях проверка ниже блокирует повторную отправку. */ }
    const existing=await one(db,"SELECT id,status FROM tournament_results WHERE tournament_id=? AND uid=? AND status IN ('pending','approved') ORDER BY id DESC LIMIT 1",tournamentId,uid);
    if(existing)return error(existing.status==="approved"?"Твой результат для этого турнира уже принят":"Твой результат уже ожидает проверки");
    const result=await run(db,"INSERT INTO tournament_results(tournament_id,uid,score,details,proof_data) SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM tournament_results WHERE tournament_id=? AND uid=? AND status IN ('pending','approved'))",tournamentId,uid,score,details,proof,tournamentId,uid);
    if(!result.meta?.changes)return error("Результат уже отправлен или принят",409);
    return response({ok:true,id:result.meta?.last_row_id||null,status:"pending"});
  }

  if(path==="/api/tournaments/sponsor-proof"&&method==="POST"){
    const data=await body(request),tournamentId=Number(data.tournament_id);
    const proofs=Array.isArray(data.proof_data)?data.proof_data:[data.proof_data];
    if(!Number.isInteger(tournamentId)||tournamentId<1)return error("Некорректный турнир");
    if(!proofs.length||proofs.length>50)return error("Можно отправить от 1 до 50 фотографий");
    const totalLength=proofs.reduce((n,p)=>n+(typeof p==="string"?p.length:0),0);
    if(totalLength>28*1024*1024)return error("Общий размер фотографий после обработки не должен превышать 20 МБ");
    if(proofs.some(p=>typeof p!=="string"||!/^data:image\/(jpeg|png|webp);base64,/i.test(p)||p.length>21*1024*1024))return error("Каждое фото должно быть JPG, PNG или WebP");
    const proof=JSON.stringify(proofs);
    const tournament=await one(db,"SELECT id,title,sponsor_name,sponsor_url,status FROM tournaments WHERE id=?",tournamentId);
    if(!tournament||!tournament.sponsor_url)return error("У турнира не настроен спонсор");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_sponsor_proofs(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,uid))");
    await run(db,"INSERT INTO tournament_sponsor_proofs(tournament_id,uid,proof_data,status) VALUES(?,?,?,'pending') ON CONFLICT(tournament_id,uid) DO UPDATE SET proof_data=excluded.proof_data,status='pending',created_at=CURRENT_TIMESTAMP",tournamentId,uid,proof);
    await notifyGhostPlayAdmins(db,env,"Подтверждение подписки на спонсора","Турнир: "+tournament.title+"\nСпонсор: "+(tournament.sponsor_name||"Спонсор")+"\nИгрок UID: "+uid+"\nПроверь фото в админ-панели GhostPlay.");
    return response({ok:true,status:"pending"});
  }
  if(path==="/api/admin/tournaments/sponsor-proofs/review"&&method==="POST"){
    if(!isAdmin(uid,env))return error("Недостаточно прав",403);
    const data=await body(request),id=Number(data.id),status=String(data.status||""),reason=String(data.reason||"").trim().slice(0,500);
    if(!Number.isInteger(id)||id<1)return error("Некорректная заявка");
    if(!["approved","rejected"].includes(status))return error("Некорректное решение");
    if(status==="rejected"&&!reason)return error("Укажи причину отказа");
    const proof=await one(db,"SELECT p.id,p.uid,p.tournament_id,t.title FROM tournament_sponsor_proofs p LEFT JOIN tournaments t ON t.id=p.tournament_id WHERE p.id=?",id);
    if(!proof)return error("Заявка не найдена",404);
    await run(db,"UPDATE tournament_sponsor_proofs SET status=? WHERE id=?",status,id);
    await notifyUser(db,env,proof.uid,status==="approved"?"Подписка на спонсора подтверждена":"Подписка на спонсора отклонена","Турнир: "+(proof.title||("№"+proof.tournament_id))+(reason?"\nПричина: "+reason:""));
    return response({ok:true,status});
  }

  if(path==="/api/admin/tournaments/sponsor-proofs"&&method==="GET"){
    if(!isAdmin(uid,env))return error("Недостаточно прав",403);
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_sponsor_proofs(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,uid))");
    const proofs=await all(db,"SELECT p.id,p.tournament_id,p.uid,p.proof_data,p.status,p.created_at,t.title AS tournament_title,t.sponsor_name,u.username FROM tournament_sponsor_proofs p LEFT JOIN tournaments t ON t.id=p.tournament_id LEFT JOIN users u ON u.uid=p.uid ORDER BY p.id DESC LIMIT 100");
    return response({ok:true,proofs});
  }

  if (path === "/api/tournaments/clan-apply" && method === "POST") {
    const data=await body(request),tournamentId=Number(data.tournament_id);
    if(!Number.isInteger(tournamentId)||tournamentId<1)return error("Некорректный турнир");
    const tournament=await one(db,"SELECT id,title,status FROM tournaments WHERE id=?",tournamentId);
    if(!tournament)return error("Турнир не найден",404);
    if(tournament.status!=="open")return error("Регистрация на турнир закрыта");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_clan_applications(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,game TEXT NOT NULL,owner_uid TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,clan_id,game))");
    const clan=await one(db,"SELECT c.id,c.name,c.tag,'standoff2' AS game,m.role FROM clan_members m JOIN clans c ON c.id=m.clan_id WHERE m.uid=? AND m.role='owner' UNION ALL SELECT c.id,c.name,c.tag,'brawlstars' AS game,m.role FROM brawl_clan_members m JOIN brawl_clans c ON c.id=m.clan_id WHERE m.uid=? AND m.role='owner' LIMIT 1",uid,uid);
    if(!clan)return error("Подать заявку может только владелец своего клана");
    if(tournament.game && tournament.game!==clan.game)return error("Клан создан для другой игры");
    const result=await run(db,"INSERT OR IGNORE INTO tournament_clan_applications(tournament_id,clan_id,game,owner_uid) VALUES(?,?,?,?)",tournamentId,clan.id,clan.game,uid);
    if(!result.meta?.changes)return error("Заявка этого клана уже отправлена",409);
    await notifyGhostPlayAdmins(db,env,"Новая заявка от клана на турнир","Турнир: "+tournament.title+"\nКлан: "+clan.name+" ["+clan.tag+"]\nИгра: "+clan.game);
    return response({ok:true});
  }

  if (path === "/api/admin/tournaments/clan-applications" && method === "GET") {
    if(!isAdmin(uid,env))return error("Недостаточно прав",403);
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_clan_applications(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,game TEXT NOT NULL,owner_uid TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,clan_id,game))");
    const cols=await all(db,"PRAGMA table_info(tournament_clan_applications)");
    if(!cols.some(c=>c.name==="review_reason"))await run(db,"ALTER TABLE tournament_clan_applications ADD COLUMN review_reason TEXT");
    if(!cols.some(c=>c.name==="reviewed_at"))await run(db,"ALTER TABLE tournament_clan_applications ADD COLUMN reviewed_at TEXT");
    const applications=await all(db,"SELECT a.*,t.title AS tournament_title,u.username AS owner_name,CASE WHEN a.game='brawlstars' THEN bc.name ELSE c.name END AS clan_name,CASE WHEN a.game='brawlstars' THEN bc.tag ELSE c.tag END AS clan_tag FROM tournament_clan_applications a LEFT JOIN tournaments t ON t.id=a.tournament_id LEFT JOIN users u ON u.uid=a.owner_uid LEFT JOIN clans c ON a.game='standoff2' AND c.id=a.clan_id LEFT JOIN brawl_clans bc ON a.game='brawlstars' AND bc.id=a.clan_id ORDER BY a.id DESC LIMIT 200");
    return response({ok:true,applications});
  }

  if(path==="/api/admin/tournaments/clan-applications/review"&&method==="POST"){
    if(!isAdmin(uid,env))return error("Недостаточно прав",403);
    const data=await body(request),id=Number(data.id),status=String(data.status||""),reason=String(data.reason||"").trim().slice(0,500);
    if(!Number.isInteger(id)||id<1)return error("Некорректная заявка");
    if(!["approved","rejected"].includes(status))return error("Некорректное решение");
    if(status==="rejected"&&!reason)return error("Укажи причину отказа");
    const cols=await all(db,"PRAGMA table_info(tournament_clan_applications)");
    if(!cols.some(c=>c.name==="review_reason"))await run(db,"ALTER TABLE tournament_clan_applications ADD COLUMN review_reason TEXT");
    if(!cols.some(c=>c.name==="reviewed_at"))await run(db,"ALTER TABLE tournament_clan_applications ADD COLUMN reviewed_at TEXT");
    const app=await one(db,"SELECT a.id,a.owner_uid,t.title FROM tournament_clan_applications a JOIN tournaments t ON t.id=a.tournament_id WHERE a.id=?",id);
    if(!app)return error("Заявка не найдена",404);
    await run(db,"UPDATE tournament_clan_applications SET status=?,review_reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=?",status,reason||null,id);
    await notifyUser(db,env,app.owner_uid,status==="approved"?"Заявка клана одобрена":"Заявка клана отклонена","Турнир: "+app.title+(reason?" Причина: "+reason:""));
    return response({ok:true,status,reason});
  }

  if (path === "/api/tournaments/participants" && method === "GET") {
    const id=Number(url.searchParams.get("id"));
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    const tournament=await one(db,"SELECT mode,game FROM tournaments WHERE id=?",id);
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_teams(tournament_id INTEGER NOT NULL,captain_uid TEXT NOT NULL,team_name TEXT NOT NULL DEFAULT '',members_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,captain_uid))");
    try{await run(db,"ALTER TABLE tournament_teams ADD COLUMN clan_id INTEGER")}catch(e){}
    const normalizedMode=String(tournament?.mode||"").toLowerCase().replace(/\\s+/g,"").replace(/[×х]/g,"x");
    const hasTeamRegistrations=!!(await one(db,"SELECT captain_uid FROM tournament_teams WHERE tournament_id=? LIMIT 1",id));
    const teamMode=!!tournament&&(/^(2v2|2x2|5v5|5x5)$/.test(normalizedMode)||hasTeamRegistrations);
    if(teamMode){
      if(tournament.game==="brawlstars"){
        await run(db,"UPDATE tournament_teams SET clan_id=(SELECT cm.clan_id FROM brawl_clan_members cm JOIN brawl_clans c ON c.id=cm.clan_id WHERE cm.uid=tournament_teams.captain_uid AND cm.role='owner' AND c.owner_uid=tournament_teams.captain_uid LIMIT 1) WHERE tournament_id=? AND clan_id IS NULL",id);
      }else{
        await run(db,"UPDATE tournament_teams SET clan_id=(SELECT cm.clan_id FROM clan_members cm JOIN clans c ON c.id=cm.clan_id WHERE cm.uid=tournament_teams.captain_uid AND cm.role='owner' AND c.owner_uid=tournament_teams.captain_uid LIMIT 1) WHERE tournament_id=? AND clan_id IS NULL",id);
      }
      const participants=tournament.game==="brawlstars"
       ? await all(db,"SELECT DISTINCT c.id AS clan_id,c.name AS clan_name,c.image_url AS clan_image,c.name AS username,c.image_url AS photo_url FROM tournament_teams tt JOIN brawl_clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.clan_id IS NOT NULL ORDER BY c.name COLLATE NOCASE",id)
       : await all(db,"SELECT DISTINCT c.id AS clan_id,c.name AS clan_name,c.image_url AS clan_image,c.name AS username,c.image_url AS photo_url FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.clan_id IS NOT NULL ORDER BY c.name COLLATE NOCASE",id);
      return response({ok:true,team_mode:true,participants});
    }
    const participants=await all(db,"SELECT u.uid,u.username,u.photo_url FROM tournament_players p JOIN users u ON u.uid=p.uid WHERE p.tournament_id=? ORDER BY p.id",id);
    return response({ok:true,participants});
  }

  if(path==="/api/tournaments/team-game-ids"&&method==="GET"){
    const id=Number(url.searchParams.get("id"));
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_team_game_ids(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,leader_uid TEXT NOT NULL,game_ids_json TEXT NOT NULL,place TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT,UNIQUE(tournament_id,clan_id))");try{await run(db,"ALTER TABLE tournament_team_game_ids ADD COLUMN place TEXT NOT NULL DEFAULT ''")}catch(e){}
    const tournament=await one(db,"SELECT id,mode,status,game,title,winner3 FROM tournaments WHERE id=?",id);
    if(!tournament||!["2v2","5v5"].includes(tournament.mode))return error("Это не командный турнир");
    const team=await one(db,"SELECT tt.clan_id,c.name AS clan_name,tt.members_json FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,uid);
    if(!team)return error("Только лидер зарегистрированного клана может отправить игровые ID",403);
    const final=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=(SELECT MAX(round_no) FROM tournament_bracket_matches WHERE tournament_id=?) AND match_no=1 AND status='completed'",id,id);
    if(!final)return error("Итоговый матч ещё не завершён");
    const place=String(final.winner_uid)===String(uid)?"1 место":String(final.player1_uid)===String(uid)||String(final.player2_uid)===String(uid)?"2 место":String(tournament.winner3||"")===String(team.clan_name||"")?"3 место":"";
    if(!place)return error("Твой клан не занял призовое место");
    const submission=await one(db,"SELECT * FROM tournament_team_game_ids WHERE tournament_id=? AND clan_id=?",id,team.clan_id);
    let gameIds=[];try{gameIds=JSON.parse(submission?.game_ids_json||"[]")}catch(e){}
    return response({ok:true,allowed:true,place,clan_name:team.clan_name,team_size:tournament.mode==="2v2"?2:5,status:submission?.status||"not_submitted",game_ids:gameIds,admin_reason:submission?.admin_reason||""});
  }
  if(path==="/api/tournaments/team-game-ids"&&method==="POST"){
    const data=await body(request),id=Number(data.id);
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_team_game_ids(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,leader_uid TEXT NOT NULL,game_ids_json TEXT NOT NULL,place TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT,UNIQUE(tournament_id,clan_id))");try{await run(db,"ALTER TABLE tournament_team_game_ids ADD COLUMN place TEXT NOT NULL DEFAULT ''")}catch(e){}
    const tournament=await one(db,"SELECT id,mode,status,title,winner3 FROM tournaments WHERE id=?",id);
    if(!tournament||!["2v2","5v5"].includes(tournament.mode))return error("Это не командный турнир");
    if(tournament.status!=="finished")return error("Отправить игровые ID можно после завершения турнира");
    const team=await one(db,"SELECT tt.clan_id,tt.members_json,c.name AS clan_name FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,uid);
    if(!team)return error("Отправить игровые ID может только лидер зарегистрированного клана",403);
    const final=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=(SELECT MAX(round_no) FROM tournament_bracket_matches WHERE tournament_id=?) AND match_no=1 AND status='completed'",id,id);
    if(!final)return error("Итоговый матч ещё не завершён");
    const place=String(final.winner_uid)===String(uid)?"1 место":String(final.player1_uid)===String(uid)||String(final.player2_uid)===String(uid)?"2 место":String(tournament.winner3||"")===String(team.clan_name||"")?"3 место":"";
    if(!place)return error("Твой клан не занял призовое место");
    const count=tournament.mode==="2v2"?2:5,ids=Array.isArray(data.game_ids)?data.game_ids.map(x=>String(x||"").trim()):[];
    if(ids.length!==count||ids.some(x=>!x||x.length>100)||new Set(ids.map(x=>x.toLocaleLowerCase())).size!==count)return error("Введи ровно "+count+" разных игровых ID участников команды");
    const previous=await one(db,"SELECT status FROM tournament_team_game_ids WHERE tournament_id=? AND clan_id=?",id,team.clan_id);
    if(previous?.status==="approved")return error("Игровые ID уже проверены администрацией");
    await run(db,"INSERT INTO tournament_team_game_ids(tournament_id,clan_id,leader_uid,game_ids_json,place,status,submitted_at,reviewed_at,reviewed_by,admin_reason) VALUES(?,?,?,?,?,'pending',CURRENT_TIMESTAMP,NULL,NULL,'') ON CONFLICT(tournament_id,clan_id) DO UPDATE SET leader_uid=excluded.leader_uid,game_ids_json=excluded.game_ids_json,place=excluded.place,status='pending',submitted_at=CURRENT_TIMESTAMP,reviewed_at=NULL,reviewed_by=NULL,admin_reason=''",id,team.clan_id,uid,JSON.stringify(ids),place);
    await notifyGhostPlayAdmins(db,env,"Игровые ID команды ожидают проверки","Турнир: "+tournament.title+"\nКлан: "+team.clan_name+"\nМесто: "+place+"\nЛидер отправил "+count+" игровых ID.");
    return response({ok:true,status:"pending"});
  }

  if (path === "/api/tournaments/join" && method === "POST") {
    await ensureTournamentGameColumn(db);
    await run(db,"CREATE TABLE IF NOT EXISTS tournament_teams(tournament_id INTEGER NOT NULL,captain_uid TEXT NOT NULL,team_name TEXT NOT NULL DEFAULT '',members_json TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(tournament_id,captain_uid))");
    try{await run(db,"ALTER TABLE tournament_teams ADD COLUMN clan_id INTEGER")}catch(e){}
    try{await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_tournament_teams_clan_unique ON tournament_teams(tournament_id,clan_id) WHERE clan_id IS NOT NULL")}catch(e){}
    const data=await body(request),id=Number(data.id||data.tournament_id);
    if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
    const tournament=await one(db,"SELECT id,status,max_players,sponsor_url,title,mode,game FROM tournaments WHERE id=?",id);
    if(!tournament)return error("Турнир не найден",404);
    if(tournament.status!=="open")return error("Регистрация закрыта");
    if(tournament.sponsor_url){
      const proof=await one(db,"SELECT status FROM tournament_sponsor_proofs WHERE tournament_id=? AND uid=?",id,uid);
      if(!proof)return error("Сначала подпишись на спонсора и отправь фото подтверждения");
      if(proof.status!=="approved")return error(proof.status==="rejected"?"Подтверждение отклонено. Отправь новое фото подписки.":"Фото подписки ещё проверяется администрацией");
    }
    if(["2v2","5v5"].includes(tournament.mode)){
      const teamSize=tournament.mode==="2v2"?2:5;
      const selected=Array.isArray(data.member_uids)?data.member_uids.map(x=>String(x||"").trim()).filter(Boolean):[];
      if(selected.length!==teamSize||new Set(selected).size!==teamSize)return error("Выбери ровно "+teamSize+" разных игроков своего клана");
      const isBrawl=tournament.game==="brawlstars";const clan=isBrawl?await one(db,"SELECT c.id,c.name,c.owner_uid,c.image_url FROM brawl_clans c JOIN brawl_clan_members cm ON cm.clan_id=c.id WHERE cm.uid=? AND cm.role='owner' AND c.owner_uid=?",uid,uid):await one(db,"SELECT c.id,c.name,c.owner_uid,c.image_url FROM clans c JOIN clan_members cm ON cm.clan_id=c.id WHERE cm.uid=? AND cm.role='owner' AND c.owner_uid=?",uid,uid);
      if(!clan)return error("Зарегистрировать команду может только лидер своего клана",403);
      const roster=isBrawl?await all(db,"SELECT u.uid,u.username,u.is_banned FROM brawl_clan_members cm JOIN users u ON u.uid=cm.uid WHERE cm.clan_id=? AND cm.uid IN ("+selected.map(()=>"?").join(",")+")",clan.id,...selected):await all(db,"SELECT u.uid,u.username,u.is_banned FROM clan_members cm JOIN users u ON u.uid=cm.uid WHERE cm.clan_id=? AND cm.uid IN ("+selected.map(()=>"?").join(",")+")",clan.id,...selected);
      if(roster.length!==teamSize)return error("Все выбранные игроки должны состоять в твоём клане");
      if(roster.some(x=>x.is_banned))return error("В составе клана есть заблокированный аккаунт");
      if(await one(db,"SELECT captain_uid FROM tournament_teams WHERE tournament_id=? AND clan_id=?",id,clan.id))return error("Твой клан уже зарегистрирован на этот турнир");
      if(await one(db,"SELECT uid FROM tournament_players WHERE tournament_id=? AND uid IN ("+selected.map(()=>"?").join(",")+") LIMIT 1",id,...selected))return error("Один из выбранных игроков уже зарегистрирован в этом турнире");
      const membersJson=JSON.stringify(selected);
      const batch=await db.batch([
        db.prepare("INSERT INTO tournament_teams(tournament_id,captain_uid,team_name,members_json,clan_id) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='open' AND (COALESCE(t.max_players,0)<=0 OR (SELECT COUNT(*) FROM tournament_teams tt WHERE tt.tournament_id=t.id)<t.max_players)) AND NOT EXISTS(SELECT 1 FROM tournament_teams tt WHERE tt.tournament_id=? AND tt.clan_id=?) AND NOT EXISTS(SELECT 1 FROM tournament_players p WHERE p.tournament_id=? AND p.uid IN ("+selected.map(()=>"?").join(",")+"))").bind(id,uid,clan.name,membersJson,clan.id,id,id,clan.id,id,...selected),
        db.prepare("INSERT OR IGNORE INTO tournament_players(tournament_id,uid) SELECT ?,value FROM json_each(?) WHERE changes()>0").bind(id,membersJson)
      ]);
      if(!batch?.[0]?.meta?.changes)return error("Места закончились или один из игроков уже зарегистрирован");
      const chosen=selected.map(x=>roster.find(p=>String(p.uid)===x)?.username||"Игрок"),title=String(tournament.title||"Турнир");
      for(const playerUid of selected)await notifyUser(db,env,playerUid,"Клан зарегистрирован на турнир","Лидер клана «"+clan.name+"» выбрал тебя в состав команды "+(teamSize===2?"2×2":"5×5")+" для турнира «"+title+"».");
      await notifyUser(db,env,uid,"Команда клана зарегистрирована","Клан «"+clan.name+"» зарегистрирован на турнир «"+title+"». Приз в случае победы будет начислен лидеру клана.");
      await notifyGhostPlayAdmins(db,env,"Новая команда клана на турнир","Турнир: "+title+"\nКлан: "+clan.name+"\nЛидер: "+String(user.username||"Игрок")+"\nСостав: "+chosen.join(", "));
      return response({ok:true,team:true,clan_id:clan.id,clan_name:clan.name,members:chosen});
    }
    if(await one(db,"SELECT id FROM tournament_players WHERE tournament_id=? AND uid=?",id,uid))return error("Ты уже зарегистрирован");
    try{await run(db,"CREATE UNIQUE INDEX IF NOT EXISTS idx_tournament_players_unique ON tournament_players(tournament_id,uid)")}catch(e){}
    const joined=await run(db,`INSERT OR IGNORE INTO tournament_players(tournament_id,uid)
      SELECT ?,? WHERE EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='open' AND (COALESCE(t.max_players,0)<=0 OR (SELECT COUNT(*) FROM tournament_players p WHERE p.tournament_id=t.id)<t.max_players))
      AND NOT EXISTS(SELECT 1 FROM tournament_players p WHERE p.tournament_id=? AND p.uid=?)`,id,uid,id,id,uid);
    if(!joined.meta?.changes){
      const latest=await one(db,"SELECT status,max_players FROM tournaments WHERE id=?",id);
      if(!latest)return error("Турнир не найден",404);
      if(latest.status!=="open")return error("Регистрация закрыта");
      if(await one(db,"SELECT id FROM tournament_players WHERE tournament_id=? AND uid=?",id,uid))return error("Ты уже зарегистрирован");
      return error("Все места на турнир уже заняты");
    }
    const tournamentTitle=tournament.title||("№"+id),gameLabel=tournament.game==="brawlstars"?"Brawl Stars":"Standoff 2";
    await notifyUser(db,env,uid,"Регистрация на турнир подтверждена","Ты зарегистрирован на турнир «"+tournamentTitle+"» ("+gameLabel+"). Следи за обновлениями в GhostPlay.");
    await notifyGhostPlayAdmins(db,env,"Новая регистрация на турнир","Турнир: "+tournamentTitle+"\nИгрок: "+String(user.username||"Игрок")+"\nИгра: "+gameLabel);
    return response({ok:true});
  }

  // BATTLE PASS

  if (path === "/api/battlepass" && method === "GET") {
    await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
    await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_open','1')");
    await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_opens_at','')");
    const bpOpen = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='battlepass_open'");
    const bpDateRow = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='battlepass_opens_at'");
    const bpDate = String(bpDateRow?.setting_value || "");
    let bpIsOpen = bpOpen?.setting_value !== "0";
    if (!bpIsOpen && bpDate && Number.isFinite(Date.parse(bpDate)) && Date.parse(bpDate) <= Date.now()) {
      const opened = await run(db, "UPDATE ghostplay_settings SET setting_value='1' WHERE setting_key='battlepass_open' AND setting_value='0'");
      bpIsOpen = true;
      if (opened.meta?.changes) {
        // Consume the scheduled opening date so a later manual close cannot be undone by this old date.
        await run(db, "UPDATE ghostplay_settings SET setting_value='' WHERE setting_key='battlepass_opens_at'");
        await notifyAllTelegram(db, env, "Battle Pass открыт!", "Новый доступ к Battle Pass уже открыт. Заходи в GhostPlay, выполняй задания и продвигайся по уровням!");
      }
    }
    if (!bpIsOpen) return response({ok:true,closed:true,opensAt:bpDate});
    await run(db, "CREATE TABLE IF NOT EXISTS battlepass_level_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, level INTEGER NOT NULL, track TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(uid, level, track))");
    const tasks = await all(db, `
      SELECT t.*, s.id AS submission_id,
        s.status AS submission_status,
        s.proof_url,
        s.admin_reason
      FROM battlepass_tasks t
      LEFT JOIN battlepass_submissions s
        ON s.task_id = t.id AND s.uid = ?
      WHERE t.active = 1
        AND (COALESCE(t.track, "free") = "free" OR ? = 1)
        AND datetime(t.created_at) > datetime('now', '-24 hours')
        AND (s.id IS NULL OR s.status = 'rejected')
      ORDER BY t.id DESC
    `, uid, user.is_premium ? 1 : 0);
    const progress = await one(db, `SELECT COALESCE(SUM(CASE WHEN COALESCE(t.track,'free')='free' THEN 5 ELSE 0 END),0) AS free_xp, COALESCE(SUM(CASE WHEN COALESCE(t.track,'free')='premium' THEN 10 ELSE 0 END),0) AS premium_xp FROM battlepass_submissions s JOIN battlepass_tasks t ON t.id=s.task_id WHERE s.uid=? AND s.status='approved'`, uid);
    const claimedLevels = await all(db, "SELECT level,track FROM battlepass_level_claims WHERE uid=? ORDER BY level", uid);
    const freeXp=Number(progress?.free_xp||0),premiumXp=Number(progress?.premium_xp||0);
    return response({ok:true,tasks:tasks.map(t=>({...t,reward:t.track==="premium"?10:5})),premium:!!user.is_premium,freeXp,premiumXp,claimedLevels});
  }


  if (path === "/api/battlepass/submissions" && method === "GET") {
    const submissions = await all(db, `
      SELECT s.*, t.title, t.description, CASE WHEN COALESCE(t.track,'free')='premium' THEN 10 ELSE 5 END AS reward
      FROM battlepass_submissions s
      JOIN battlepass_tasks t ON t.id = s.task_id
      WHERE s.uid = ?
      ORDER BY s.id DESC
    `, uid);

    return response({ ok: true, submissions });
  }

  if (path === "/api/battlepass/submissions/delete" && method === "POST") {
    const data = await body(request);
    const id = Number(data.id);
    if (!Number.isInteger(id) || id <= 0) return error("Некорректная отправка");
    const submission = await one(db,
      "SELECT id,status FROM battlepass_submissions WHERE id=? AND uid=?",
      id, uid
    );
    if (!submission) return error("Отправка не найдена", 404);
    if (submission.status === "approved") {
      return error("Одобренное задание нельзя удалить: награда уже начислена", 403);
    }
    await run(db, "DELETE FROM battlepass_submissions WHERE id=? AND uid=?", id, uid);
    return response({ ok: true });
  }

  if (
    (path === "/api/battlepass/submissions" ||
     path === "/api/battlepass/submit") &&
    method === "POST"
  ) {
    await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
    await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_open','1')");
    await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_opens_at','')");
    const passState = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='battlepass_open'");
    const passDate = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='battlepass_opens_at'");
    if (passState?.setting_value === "0" && !(passDate?.setting_value && Date.parse(passDate.setting_value) <= Date.now())) return error("Battle Pass сейчас закрыт", 403);
    const data = await body(request);
    const taskID = Number(data.task_id || data.taskId);
    const proofURL = String(
      data.proof_url || data.proofUrl || ""
    ).trim();

    if (!Number.isInteger(taskID)) {
      return error("Некорректное задание");
    }

    const isUploadedProof =
      /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(proofURL) ||
      /^data:video\/(mp4|webm|quicktime);base64,[A-Za-z0-9+/=]+$/.test(proofURL);
    const isLegacyLink = /^https?:\/\//i.test(proofURL);
    if (!proofURL || proofURL.length > 7000000 || (!isUploadedProof && !isLegacyLink)) {
      return error("Прикрепи фото или видео размером до 5 МБ");
    }

    const task = await one(
      db,
      "SELECT id,COALESCE(track,'free') AS track FROM battlepass_tasks WHERE id = ? AND active = 1 AND datetime(created_at) > datetime('now', '-24 hours')",
      taskID
    );

    if (!task) {
      return error("Задание не найдено");
    }
    if (task.track === "premium" && !user.is_premium) {
      return error("Это задание доступно только с Premium",403);
    }

    const existing = await one(
      db,
      "SELECT id, status FROM battlepass_submissions WHERE task_id = ? AND uid = ?",
      taskID,
      uid
    );

    if (existing && existing.status !== "rejected") {
      return error(existing.status === "approved"
        ? "Это задание уже одобрено"
        : "Задание уже отправлено и ожидает проверки");
    }

    if (existing) {
      await run(
        db,
        "UPDATE battlepass_submissions SET proof_url = ?, status = 'pending', admin_reason = NULL, created_at = CURRENT_TIMESTAMP WHERE id = ? AND uid = ? AND status = 'rejected'",
        proofURL,
        existing.id,
        uid
      );
    } else {
      await run(
        db,
        "INSERT INTO battlepass_submissions (task_id, uid, proof_url) VALUES (?, ?, ?)",
        taskID,
        uid,
        proofURL
      );
    }

    return response({ ok: true });
  }

  // ДОСТИЖЕНИЯ

  if (path === "/api/achievements" && method === "GET") {
    const achievements = await all(db, `
      SELECT a.*, ua.unlocked_at,
        CASE WHEN ua.uid IS NULL THEN 0 ELSE 1 END AS unlocked
      FROM achievements a
      LEFT JOIN user_achievements ua
        ON ua.achievement_id = a.id AND ua.uid = ?
      ORDER BY a.id
    `, uid);

    return response({ ok: true, achievements });
  }

  if (path === "/api/achievements/featured" && method === "GET") {
    const featured = await all(db, `
      SELECT f.position, a.id, a.title, a.description
      FROM featured_achievements f
      JOIN achievements a ON a.id = f.achievement_id
      WHERE f.uid = ?
      ORDER BY f.position
    `, uid);

    return response({ ok: true, featured });
  }

  if (path === "/api/rewards" && method === "GET") {
    const rewards = await all(db, `
      SELECT a.id, a.title, a.reward, ua.unlocked_at
      FROM user_achievements ua
      JOIN achievements a ON a.id = ua.achievement_id
      WHERE ua.uid = ?
      ORDER BY ua.unlocked_at DESC
    `, uid);

    return response({ ok: true, rewards });
  }

  // GHOSTPLAY MEDIA
  if(path==="/api/media/me"&&method==="GET"){
    await ensureMediaSubmissionTitle(db);
    const application=await one(db,"SELECT * FROM media_applications WHERE uid=? ORDER BY id DESC LIMIT 1",uid);
    let invite=await one(db,"SELECT code FROM invites WHERE uid=? ORDER BY created_at LIMIT 1",uid);
    if(!invite){
      for(let attempt=0;attempt<5&&!invite;attempt++){
        const code=crypto.randomUUID().replace(/-/g,"").slice(0,8).toUpperCase();
        await run(db,"INSERT OR IGNORE INTO invites(code,uid) VALUES(?,?)",code,uid);
        invite=await one(db,"SELECT code FROM invites WHERE uid=? ORDER BY created_at LIMIT 1",uid);
      }
    }
    let partner=await one(db,"SELECT * FROM media_partners WHERE uid=? AND active=1",uid);
    if(partner)await ensureMediaPartnerCodes(db,uid);
    if(partner && !partner.referral_code){
      const code="GP"+crypto.randomUUID().replace(/-/g,"").slice(0,8).toUpperCase();
      await run(db,"UPDATE media_partners SET referral_code=? WHERE uid=? AND (referral_code IS NULL OR referral_code='')",code,uid);
      partner=await one(db,"SELECT * FROM media_partners WHERE uid=? AND active=1",uid);
    }
    const codes=partner?await all(db,"SELECT code, used, used_at FROM media_codes WHERE partner_uid=? ORDER BY id",uid):[];
    const submissions=partner?await all(db,"SELECT id,title,content_url,status,reward,admin_reason,created_at,reviewed_at FROM media_submissions WHERE uid=? ORDER BY id DESC LIMIT 100",uid):[];
    const referralCount=await one(db,"SELECT (SELECT COUNT(*) FROM invite_uses iu JOIN invites i ON i.id=iu.invite_id WHERE i.uid=?)+(SELECT COUNT(*) FROM media_referrals WHERE partner_uid=?) AS count",uid,uid);
    const referrals=await all(db,"SELECT u.uid AS referred_uid,u.username,iu.created_at FROM invite_uses iu JOIN invites i ON i.id=iu.invite_id JOIN users u ON u.uid=iu.invited_uid WHERE i.uid=? UNION ALL SELECT u.uid AS referred_uid,u.username,mr.rowid AS created_at FROM media_referrals mr JOIN users u ON u.uid=mr.referred_uid WHERE mr.partner_uid=? ORDER BY created_at DESC",uid,uid);
    const earnings=await one(db,`SELECT
      COALESCE(SUM(CASE WHEN description='Бонус за приглашённого игрока' THEN amount ELSE 0 END),0) AS referral_total,
      COALESCE(SUM(CASE WHEN description='Награда GHOSTPLAY MEDIA за публикацию' THEN amount ELSE 0 END),0) AS content_total,
      COALESCE(SUM(CASE WHEN created_at>=date('now','start of month') THEN amount ELSE 0 END),0) AS month_total
      FROM transactions
      WHERE uid=? AND amount>0
        AND description IN ('Бонус за приглашённого игрока','Награда GHOSTPLAY MEDIA за публикацию')`,uid);
    const referralLink=invite?.code?new URL("/?ref="+encodeURIComponent(invite.code),url.origin).toString():"";
    return response({ok:true,application,partner:!!partner,inviteCode:invite?.code||"",partnerInfo:{referral_code:invite?.code||""},codes,submissions,referrals,referralCount:referralCount?.count||0,referralLink,balance:user.coins||0,earnings});
  }
  if(path==="/api/media/requests"&&method==="POST"){
    const partner=await one(db,"SELECT uid FROM media_partners WHERE uid=? AND active=1",uid);
    if(!partner)return error("Запрос доступен только медиа-партнёрам",403);
    await run(db,`CREATE TABLE IF NOT EXISTS media_admin_requests(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      topic TEXT NOT NULL,
      details TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    )`);
    const data=await body(request),topic=String(data.topic||"").trim().slice(0,120),details=String(data.details||"").trim().slice(0,2000);
    const allowed=["Провести турнир","Сотрудничество, коллаборация","Больше промокодов Premium Battle Pass","Промокод GC-коинов для подписчиков","Другое"];
    if(!allowed.includes(topic))return error("Выбери тему запроса");
    if(details.length<10)return error("Опиши запрос подробнее (минимум 10 символов)");
    await run(db,"INSERT INTO media_admin_requests(uid,topic,details) VALUES(?,?,?)",uid,topic,details);
    await notifyGhostPlayAdmins(db,env,"Новое обращение в медиа-кабинете","Игрок: "+String(user.username||"Игрок")+"\nТема: "+topic+"\nСообщение: "+details);
    return response({ok:true});
  }
  if(path==="/api/media/submissions"&&method==="POST"){
    await ensureMediaSubmissionTitle(db);
    const partner=await one(db,"SELECT uid FROM media_partners WHERE uid=? AND active=1",uid);
    if(!partner)return error("Кабинет доступен только медиа-партнёрам",403);
    const data=await body(request),title=String(data.title||"").trim().slice(0,120),link=String(data.content_url||"").trim().slice(0,1000);
    if(title.length<2)return error("Укажи название ролика или публикации");
    if(!/^https:\/\//i.test(link))return error("Отправь действующую ссылку https://");
    const inserted=await run(db, `INSERT INTO media_submissions(uid,title,content_url)
      SELECT ?,?,?
      WHERE NOT EXISTS (
        SELECT 1 FROM media_submissions
        WHERE uid=? AND LOWER(TRIM(content_url))=LOWER(TRIM(?))
      )`, uid,title,link,uid,link);
    if(!inserted.meta?.changes)return error("Эта ссылка уже отправлялась. Укажи ссылку на другую публикацию.",409);
    await notifyGhostPlayAdmins(db,env,"Новая публикация в медиа-кабинете","Партнёр: "+String(user.username||"Игрок")+"\nПубликация: "+title+"\nСсылка: "+link);
    return response({ok:true});
  }
  if(path==="/api/referrals/claim"&&method==="POST"){
    if(auth.provider!=="firebase"||!auth.firebaseProviders.some(p=>p==="google.com"||p==="password"))return error("Для реферальных бонусов войди через Google или Email.",403);
    const data=await body(request),code=String(data.code||"").trim().toUpperCase();
    if(!code)return error("Реферальный код не указан");
    const invite=await one(db,"SELECT id,uid FROM invites WHERE code=?",code);
    const legacyPartner=invite?null:await one(db,"SELECT uid FROM media_partners WHERE referral_code=? AND active=1",code);
    const inviterUid=invite?.uid||legacyPartner?.uid;
    if(!inviterUid)return error("Код приглашения недействителен");
    if(inviterUid===uid)return error("Нельзя приглашать самого себя");
    const newUser=await one(db,"SELECT created_at FROM users WHERE uid=?",uid);
    if(!newUser?.created_at || new Date(newUser.created_at).getTime()<Date.now()-24*60*60*1000)return error("Реферальный бонус доступен только новым аккаунтам в течение первых 24 часов");

    // Единственная запись на Firebase UID независимо от типа или кода приглашения.
    await run(db,`CREATE TABLE IF NOT EXISTS referral_claims (
      uid TEXT PRIMARY KEY,
      inviter_uid TEXT NOT NULL,
      code TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);

    // Учитываем приглашения, записанные старой системой до появления общей таблицы.
    const previousInvite=await one(db,"SELECT invited_uid FROM invite_uses WHERE invited_uid=? LIMIT 1",uid);
    const previousMedia=await one(db,"SELECT referred_uid FROM media_referrals WHERE referred_uid=? LIMIT 1",uid);
    if(previousInvite||previousMedia){
      await run(db,"INSERT OR IGNORE INTO referral_claims(uid,inviter_uid,code) VALUES(?,?,?)",uid,inviterUid,code);
      return response({ok:true,already_claimed:true});
    }

    // Claim, связь приглашения, оба начисления и история — одна D1-транзакция.
    // Каждый следующий шаг выполняется только если предыдущий успешно изменил строку.
    const referralBatch=await db.batch([
      db.prepare("INSERT OR IGNORE INTO referral_claims(uid,inviter_uid,code) VALUES(?,?,?)").bind(uid,inviterUid,code),
      invite
        ? db.prepare("INSERT OR IGNORE INTO invite_uses(invited_uid,invite_id) SELECT ?,? WHERE changes()>0").bind(uid,invite.id)
        : db.prepare("INSERT OR IGNORE INTO media_referrals(partner_uid,referred_uid) SELECT ?,? WHERE changes()>0").bind(inviterUid,uid),
      db.prepare("UPDATE users SET coins=coins+20 WHERE uid=? AND changes()>0").bind(inviterUid),
      db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,20,'credit','Бонус за приглашённого игрока' WHERE changes()>0").bind(inviterUid),
      db.prepare("UPDATE users SET coins=coins+20 WHERE uid=? AND changes()>0").bind(uid),
      db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,20,'credit','Бонус за регистрацию по приглашению' WHERE changes()>0").bind(uid)
    ]);
    if(!referralBatch?.[0]?.meta?.changes)return response({ok:true,already_claimed:true});
    if(referralBatch[2]?.meta?.changes && referralBatch[4]?.meta?.changes){
      await notifyUser(db,env,inviterUid,"Начислены GC-коины","На баланс поступило 20 GC-коинов. Бонус за приглашённого игрока.");
      await notifyUser(db,env,uid,"Начислены GC-коины","На баланс поступило 20 GC-коинов. Бонус за регистрацию по приглашению.");
      return response({ok:true,reward:20});
    }
    return error("Не удалось начислить реферальный бонус. Обратись в поддержку.",500);
  }
  if(path==="/api/media/apply"&&method==="POST"){
    const data=await body(request),social=String(data.social_url||"").trim().slice(0,500),about=String(data.about||"").trim().slice(0,1500);
    if(!/^https:\/\//i.test(social))return error("Укажи ссылку на свою соцсеть (https://)");
    if(about.length<20)return error("Расскажи о себе подробнее (минимум 20 символов)");
    const old=await one(db,"SELECT status FROM media_applications WHERE uid=? ORDER BY id DESC LIMIT 1",uid);
    if(old?.status==="pending")return error("Твоя заявка уже на рассмотрении");
    if(await one(db,"SELECT uid FROM media_partners WHERE uid=? AND active=1",uid))return error("Ты уже медиа-партнёр");
    const application=await run(db,"INSERT INTO media_applications(uid,username,social_url,about,status) VALUES(?,?,?,?,'pending')",uid,user.username,social,about);
    await notifyGhostPlayAdmins(db,env,"Новая заявка на вступление в медиа-партнёры","Игрок: "+String(user.username||"Игрок")+"\nСоцсеть: "+social+"\nОписание: "+about);
    return response({ok:true});
  }
  if(path==="/api/media/redeem"&&method==="POST"){
    const data=await body(request),code=String(data.code||"").trim().toUpperCase();
    if(!code)return error("Введи Premium-код");
    const row=await one(db,"SELECT id,used FROM media_codes WHERE code=?",code);
    if(!row)return error("Код не найден");
    if(row.used)return error("Этот код уже использован");
    const claimed=await db.batch([
      db.prepare("UPDATE media_codes SET used=1,used_by=?,used_at=CURRENT_TIMESTAMP WHERE id=? AND used=0").bind(uid,row.id),
      db.prepare("UPDATE users SET is_premium=1 WHERE uid=? AND changes()>0").bind(uid)
    ]);
    if(!claimed?.[0]?.meta?.changes)return error("Код уже активирован другим игроком");
    if(!claimed?.[1]?.meta?.changes)return error("Не удалось активировать Премиум. Обратись в поддержку.",500);
    await notifyUser(db,env,uid,"Premium Battle Pass активирован","Промокод успешно применён. Премиум-ветка Battle Pass открыта.");
    return response({ok:true,premium:true});
  }

  // АДМИНИСТРАТИВНЫЕ МАРШРУТЫ

  if (path.startsWith("/api/admin/")) {
    const admin = await requireAdmin(request, env);

    if (admin.response) return admin.response;

    const banRoute = path.match(/^\/api\/admin\/users\/([^/]+)\/(ban|unban)$/);
    if (banRoute && method === "POST") {
      let target;
      try { target = decodeURIComponent(banRoute[1]).trim(); }
      catch (_) { return error("Некорректный UID игрока", 400); }
      if (!target || target === admin.identity.uid) return error("Нельзя заблокировать этот аккаунт", 400);
      const targetUser = await one(db, "SELECT uid FROM users WHERE uid = ?", target);
      if (!targetUser) return error("Игрок не найден", 404);
      const banned = banRoute[2] === "ban";
      let reason = "Нарушение правил GhostPlay";
      if (banned) {
        const data = await body(request);
        reason = String(data.reason || reason).trim().slice(0, 300) || reason;
      }
      await run(db, "UPDATE users SET is_banned = ?, ban_reason = ? WHERE uid = ?", banned ? 1 : 0, banned ? reason : null, target);
      return response({ ok: true, uid: target, is_banned: banned, ban_reason: banned ? reason : null });
    }
    
    if(path==="/api/admin/users/reset-progress"&&method==="POST"){
      const data=await body(request),target=String(data.uid||"").trim(),categories=Array.isArray(data.categories)?[...new Set(data.categories.map(x=>String(x)))]:[];
      const allowed=new Set(["achievements","bp_xp","tasks","balance","history"]);
      if(data.confirm!=="СБРОС")return error("Подтверди сброс",400);
      if(!target||!categories.length||categories.some(x=>!allowed.has(x)))return error("Выбери пользователя и корректные пункты сброса",400);
      const targets=target==="all"?await all(db,"SELECT uid FROM users ORDER BY uid"):await all(db,"SELECT uid FROM users WHERE uid=?",target);
      if(!targets.length)return error("Пользователь не найден",404);
      const cleared={},verifiedEmpty={};
      const tableExists=async table=>!!(await one(db,"SELECT name FROM sqlite_master WHERE type='table' AND name=?",table));
      const deleteForUsers=async(table,key,extra="")=>{if(!await tableExists(table)){cleared[table]=0;verifiedEmpty[table]=true;return}const condition=extra?" AND "+extra:"";let total=0;for(let i=0;i<targets.length;i+=80){const chunk=targets.slice(i,i+80).map(x=>x.uid),marks=chunk.map(()=>"?").join(",");const r=await run(db,"DELETE FROM "+table+" WHERE "+key+" IN ("+marks+")"+condition,...chunk);total+=Number(r.meta?.changes||0)}cleared[table]=total;let remainingCount=0;for(let i=0;i<targets.length;i+=80){const chunk=targets.slice(i,i+80).map(x=>x.uid),marks=chunk.map(()=>"?").join(",");const remaining=await one(db,"SELECT COUNT(*) AS count FROM "+table+" WHERE "+key+" IN ("+marks+")"+condition,...chunk);remainingCount+=Number(remaining?.count||0)}verifiedEmpty[table]=remainingCount===0};
      if(categories.includes("achievements")){await deleteForUsers("user_achievements","uid");await deleteForUsers("featured_achievements","uid")}
      if(categories.includes("tasks")){await deleteForUsers("gp2_bp_submissions","uid");await deleteForUsers("battlepass_submissions","uid")}
      if(categories.includes("bp_xp")){
        await deleteForUsers("battlepass_submissions","uid","status='approved'");
        await deleteForUsers("gp2_bp_submissions","uid","status='approved'");
        await deleteForUsers("battlepass_level_claims","uid");
        for(let i=0;i<targets.length;i+=80){const chunk=targets.slice(i,i+80).map(x=>x.uid),marks=chunk.map(()=>"?").join(",");await run(db,"UPDATE users SET is_premium=0,premium_pass=0,pass_tier=0,pass_expires_at=NULL,pass_xp=0,pass_level=1,battlepass_xp=0,battlepass_level=1 WHERE uid IN ("+marks+")",...chunk)}
        cleared.premium_pass=targets.length;verifiedEmpty.premium_pass=true;
      }
      if(categories.includes("balance")){let changed=0;for(let i=0;i<targets.length;i+=80){const chunk=targets.slice(i,i+80).map(x=>x.uid),marks=chunk.map(()=>"?").join(",");const r=await run(db,"UPDATE users SET coins=0 WHERE uid IN ("+marks+")",...chunk);changed+=Number(r.meta?.changes||0)}cleared.balance_users=changed;let remainingBalance=0;for(let i=0;i<targets.length;i+=80){const chunk=targets.slice(i,i+80).map(x=>x.uid),marks=chunk.map(()=>"?").join(",");const remaining=await one(db,"SELECT COUNT(*) AS count FROM users WHERE uid IN ("+marks+") AND COALESCE(coins,0)<>0",...chunk);remainingBalance+=Number(remaining?.count||0)}verifiedEmpty.balance=remainingBalance===0}
      if(categories.includes("history"))await deleteForUsers("transactions","uid");
      return response({ok:true,target:target==="all"?"all":targets[0].uid,target_count:targets.length,categories,cleared,verifiedEmpty,verified:Object.values(verifiedEmpty).every(Boolean)});
    }
    if(path==="/api/admin/test-progress/reset"&&method==="POST"){
      const data=await body(request);
      if(data.confirm!=="СБРОС")return error("Подтверди сброс",400);
      const cleared={},verifiedEmpty={};
      const progressTables=["user_achievements","battlepass_submissions","battlepass_level_claims","gp2_bp_submissions"];
      for(const table of progressTables){
        const exists=await one(db,"SELECT name FROM sqlite_master WHERE type='table' AND name=?",table);
        if(!exists){cleared[table]=0;verifiedEmpty[table]=true;continue;}
        const result=await run(db,"DELETE FROM "+table);
        cleared[table]=Number(result.meta?.changes||0);
        const remaining=await one(db,"SELECT COUNT(*) AS count FROM "+table);
        verifiedEmpty[table]=Number(remaining?.count||0)===0;
      }
      const testRows=await all(db,"SELECT uid,amount,type FROM transactions WHERE lower(COALESCE(description,'')) LIKE '%test%' OR lower(COALESCE(description,'')) LIKE '%тест%'");
      const totals=new Map();
      for(const row of testRows){
        const amount=Math.max(0,Number(row.amount)||0);
        totals.set(row.uid,(totals.get(row.uid)||0)+(row.type==="credit"?amount:row.type==="debit"?-amount:0));
      }
      const batch=[];
      for(const [target,net] of totals)if(net!==0)batch.push(db.prepare("UPDATE users SET coins=MAX(0,coins-?) WHERE uid=?").bind(net,target));
      batch.push(db.prepare("DELETE FROM transactions WHERE lower(COALESCE(description,'')) LIKE '%test%' OR lower(COALESCE(description,'')) LIKE '%тест%'"));
      await db.batch(batch);
      cleared.test_transactions=testRows.length;
      const remainingTests=await one(db,"SELECT COUNT(*) AS count FROM transactions WHERE lower(COALESCE(description,'')) LIKE '%test%' OR lower(COALESCE(description,'')) LIKE '%тест%'");
      verifiedEmpty.test_transactions=Number(remainingTests?.count||0)===0;
      return response({ok:true,scope:"progress_records_all_accounts_and_test_labelled_transactions",cleared,verifiedEmpty,verified:Object.values(verifiedEmpty).every(Boolean)});
    }

    if(path==="/api/admin/match-queue"&&method==="GET"){
      await run(db,`CREATE TABLE IF NOT EXISTS match_queue(uid TEXT PRIMARY KEY,mode TEXT NOT NULL DEFAULT '1v1',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,claim_token TEXT,claim_at TEXT)`);
      await run(db,`CREATE TABLE IF NOT EXISTS brawl_match_queue(uid TEXT PRIMARY KEY,mode TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,claim_token TEXT,claim_at TEXT)`);
      for(const [table,column] of [["match_queue","claim_token"],["match_queue","claim_at"],["match_queue","last_seen_at"],["brawl_match_queue","claim_token"],["brawl_match_queue","claim_at"],["brawl_match_queue","last_seen_at"]]){
        const columns=new Set((await all(db,"PRAGMA table_info("+table+")")).map(item=>item.name));
        if(!columns.has(column))await run(db,"ALTER TABLE "+table+" ADD COLUMN "+column+" TEXT");
      }
      await run(db,"DELETE FROM match_queue WHERE COALESCE(last_seen_at,created_at) < datetime('now','-90 seconds') AND claim_token IS NULL");
      await run(db,"DELETE FROM brawl_match_queue WHERE COALESCE(last_seen_at,created_at) < datetime('now','-90 seconds') AND claim_token IS NULL");
      const standoff=await all(db,`SELECT q.uid,u.username,q.mode,q.created_at,MAX(0,CAST(strftime('%s','now')-strftime('%s',q.created_at) AS INTEGER)) AS waiting_seconds FROM match_queue q LEFT JOIN users u ON u.uid=q.uid WHERE q.claim_token IS NULL ORDER BY q.created_at ASC`);
      const brawl=await all(db,`SELECT q.uid,u.username,q.mode,q.created_at,MAX(0,CAST(strftime('%s','now')-strftime('%s',q.created_at) AS INTEGER)) AS waiting_seconds FROM brawl_match_queue q LEFT JOIN users u ON u.uid=q.uid WHERE q.claim_token IS NULL ORDER BY q.created_at ASC`);
      return response({ok:true,standoff2:standoff,brawlstars:brawl,total:standoff.length+brawl.length});
    }

    if(path==="/api/admin/database/audit"&&method==="GET"){
      await ensureGlobalClanMembershipGuards(db);
      const requiredTables=[
        "ghostplay_db_probe","users","matches","match_players","match_queue","brawl_player_stats","brawl_matches","brawl_match_players","brawl_match_queue",
        "clans","clan_members","clan_join_requests","clan_chat_messages","brawl_clans","brawl_clan_members","brawl_clan_requests",
        "friends","messages","custom_chats","custom_chat_members","custom_chat_messages","group_chat_messages","group_chat_messages_v2",
        "community_messages","feed","feed_comments","feed_comment_reactions","feed_reactions","clan_posts",
        "news","news_comments","news_comment_reactions","news_likes","news_reactions",
        "tournaments","tournament_players","tournament_bracket_matches","tournament_results",
        "battlepass_tasks","battlepass_submissions","battlepass_level_claims","transactions","wallet_withdrawals",
        "notifications","voice_rooms","voice_members","voice_signals","ranked_ratings","ranked_reports","ranked_auto_awards",
        "ranked_match_external_details","ranked_match_finish_state","ranked_match_finish_confirmations",
        "chat_message_meta","chat_message_reactions","ghostplay_settings","app_migrations","user_blocks",
        "invites","invite_uses","media_applications","media_codes","media_materials","media_partners","media_referrals",
        "media_submissions","referral_claims","achievements","featured_achievements","user_achievements"
      ];
      // Создаём таблицы, которые используются отдельными функциями и раньше создавались только при первом обращении к ним.
      await run(db,"CREATE TABLE IF NOT EXISTS brawl_clan_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,clan_id INTEGER NOT NULL,uid TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(clan_id,uid))");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player1_partner_uid TEXT,player2_uid TEXT,player2_partner_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_results (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL DEFAULT '',details TEXT NOT NULL DEFAULT '',proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT)");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_auto_awards(pair_key TEXT PRIMARY KEY,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      await run(db,"CREATE TABLE IF NOT EXISTS ghostplay_db_probe (id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const existingRows=await all(db,"SELECT name FROM sqlite_master WHERE type='table'");
      const existing=new Set(existingRows.map(row=>String(row.name)));
      const tables=[];
      for(const name of requiredTables){
        if(!existing.has(name)){tables.push({name,exists:false,readable:false,rows:null});continue;}
        try{
          const count=await one(db,"SELECT COUNT(*) AS count FROM "+name);
          tables.push({name,exists:true,readable:true,rows:Number(count?.count||0)});
        }catch(e){tables.push({name,exists:true,readable:false,rows:null});}
      }
      const probeId=crypto.randomUUID();
      let writeTest={ok:false,insert:false,read:false,update:false,delete:false,error:null};
      try{
        await run(db,"INSERT INTO ghostplay_db_probe(id) VALUES(?)",probeId);
        writeTest.insert=true;
        const probe=await one(db,"SELECT id FROM ghostplay_db_probe WHERE id=?",probeId);
        writeTest.read=!!probe&&probe.id===probeId;
        if(!writeTest.read)throw new Error("Тестовая запись не прочитана");
        await run(db,"UPDATE ghostplay_db_probe SET created_at='probe-updated' WHERE id=?",probeId);
        const updated=await one(db,"SELECT created_at FROM ghostplay_db_probe WHERE id=?",probeId);
        writeTest.update=updated?.created_at==="probe-updated";
        if(!writeTest.update)throw new Error("Тестовое обновление не подтверждено");
        await run(db,"DELETE FROM ghostplay_db_probe WHERE id=?",probeId);
        writeTest.delete=true;
        writeTest.ok=true;
      }catch(e){
        writeTest.error=String(e?.message||e);
        try{await run(db,"DELETE FROM ghostplay_db_probe WHERE id=?",probeId);writeTest.delete=true}catch{}
      }
      const clanMembershipConflicts=await all(db,`SELECT uid,GROUP_CONCAT(game||':'||clan_id,', ') AS memberships,COUNT(*) AS membership_count
        FROM (
          SELECT uid,clan_id,'standoff2' AS game FROM clan_members
          UNION ALL
          SELECT uid,clan_id,'brawlstars' AS game FROM brawl_clan_members
        )
        GROUP BY uid HAVING COUNT(*)>1 ORDER BY uid LIMIT 100`);
      return response({ok:true,checked_at:new Date().toISOString(),tables,missing:tables.filter(x=>!x.exists).map(x=>x.name),unreadable:tables.filter(x=>!x.readable).map(x=>x.name),writeTest,clanMembershipConflicts});
    }


    if(path==="/api/admin/matches"&&method==="GET"){
      const games=[];
      for(const game of ["standoff2","brawlstars"]){
        const table=game==="standoff2"?"matches":"brawl_matches";
        const playersTable=game==="standoff2"?"match_players":"brawl_match_players";
        const rows=await all(db,`SELECT id,mode,status,winner_uid,created_at FROM ${table} ORDER BY id DESC LIMIT 100`);
        for(const m of rows){
          m.game=game;
          m.players=await all(db,`SELECT p.uid,p.team,u.username FROM ${playersTable} p LEFT JOIN users u ON u.uid=p.uid WHERE p.match_id=? ORDER BY p.team,p.uid`,m.id);
          games.push(m);
        }
      }
      games.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))||b.id-a.id);
      return response({ok:true,matches:games.slice(0,150)});
    }
    if(path==="/api/admin/matches/delete"&&method==="POST"){
      const data=await body(request),game=String(data.game||""),id=Number(data.match_id);
      if(!["standoff2","brawlstars"].includes(game)||!Number.isInteger(id)||id<1)return error("Некорректный матч");
      const table=game==="standoff2"?"matches":"brawl_matches";
      const playersTable=game==="standoff2"?"match_players":"brawl_match_players";
      const queueTable=game==="standoff2"?"match_queue":"brawl_match_queue";
      const found=await one(db,`SELECT id FROM ${table} WHERE id=?`,id);
      if(!found)return error("Матч не найден");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_external_details(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,game_id TEXT,room_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_state(game TEXT NOT NULL,match_id INTEGER NOT NULL,started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_finish_confirmations(game TEXT NOT NULL,match_id INTEGER NOT NULL,uid TEXT NOT NULL,confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(game,match_id,uid))");
      await run(db,`DELETE FROM ${queueTable} WHERE uid IN (SELECT uid FROM ${playersTable} WHERE match_id=?)`,id);
      await run(db,"DELETE FROM ranked_match_external_details WHERE game=? AND match_id=?",game,id);
      await run(db,"DELETE FROM ranked_match_finish_confirmations WHERE game=? AND match_id=?",game,id);
      await run(db,"DELETE FROM ranked_match_finish_state WHERE game=? AND match_id=?",game,id);
      await run(db,`DELETE FROM ${playersTable} WHERE match_id=?`,id);
      await run(db,`DELETE FROM ${table} WHERE id=?`,id);
      return response({ok:true,deleted:true});
    }
    if(path==="/api/admin/ranked/reports"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, game TEXT NOT NULL, mode TEXT NOT NULL, reporter_uid TEXT NOT NULL, team1_json TEXT NOT NULL, team2_json TEXT NOT NULL, score1 INTEGER NOT NULL, score2 INTEGER NOT NULL, winner_team INTEGER NOT NULL, proof_data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT, reviewed_by TEXT)");
      const reports=await all(db,"SELECT r.*,u.username AS reporter_name FROM ranked_reports r LEFT JOIN users u ON u.uid=r.reporter_uid WHERE r.status IN ('pending','disputed') ORDER BY CASE r.status WHEN 'disputed' THEN 0 ELSE 1 END,r.id DESC LIMIT 30");
      const enriched=[];
      for(const r of reports){
        const ids=[...JSON.parse(r.team1_json),...JSON.parse(r.team2_json)];
        const players=await all(db,`SELECT uid,username,photo_url FROM users WHERE uid IN (${ids.map(()=>"?").join(",")})`,...ids);
        enriched.push({...r,team1:JSON.parse(r.team1_json).map(id=>players.find(p=>p.uid===id)||{uid:id}),team2:JSON.parse(r.team2_json).map(id=>players.find(p=>p.uid===id)||{uid:id})});
      }
      return response({ok:true,reports:enriched});
    }
    if(path==="/api/admin/ranked/decision"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_ratings (uid TEXT NOT NULL,game TEXT NOT NULL,mode TEXT NOT NULL,elo INTEGER NOT NULL DEFAULT 500,wins INTEGER NOT NULL DEFAULT 0,losses INTEGER NOT NULL DEFAULT 0,games_played INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(uid,game,mode))");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_reports (id INTEGER PRIMARY KEY AUTOINCREMENT,game TEXT NOT NULL,mode TEXT NOT NULL,reporter_uid TEXT NOT NULL,team1_json TEXT NOT NULL,team2_json TEXT NOT NULL,score1 INTEGER NOT NULL,score2 INTEGER NOT NULL,winner_team INTEGER NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',admin_reason TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT)");
      await run(db,"CREATE TABLE IF NOT EXISTS ranked_match_awards (game TEXT NOT NULL, match_id INTEGER NOT NULL, report_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(game,match_id))");
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const report=await one(db,"SELECT * FROM ranked_reports WHERE id=?",id);
      if(!report||!["pending","disputed"].includes(report.status))return error("Этот результат уже рассмотрен или не найден");
      const claim=await run(db,"UPDATE ranked_reports SET status='processing' WHERE id=? AND status IN ('pending','disputed')",id);
      if(!claim.meta?.changes)return error("Этот результат уже рассматривается");
      const team1=JSON.parse(report.team1_json),team2=JSON.parse(report.team2_json);
      if(decision==="approved"){
        if(!Number.isInteger(Number(report.match_id))||Number(report.match_id)<1){await run(db,"UPDATE ranked_reports SET status='pending' WHERE id=? AND status='processing'",id);return error("Нельзя начислить Elo: отчёт не привязан к матчу",409);}
        const ids=[...new Set([...team1,...team2])];
        if(!team1.length||!team2.length||ids.length!==team1.length+team2.length){
          await run(db,"UPDATE ranked_reports SET status='pending' WHERE id=? AND status='processing'",id);
          return error("Состав команд в отчёте некорректен. Elo не начислен.",409);
        }
        const ratings=await all(db,"SELECT uid,elo FROM ranked_ratings WHERE game=? AND mode=? AND uid IN ("+ids.map(()=>"?").join(",")+")",report.game,report.mode,...ids);
        const avg1=team1.reduce((sum,playerId)=>sum+Number(ratings.find(x=>x.uid===playerId)?.elo||500),0)/team1.length;
        const avg2=team2.reduce((sum,playerId)=>sum+Number(ratings.find(x=>x.uid===playerId)?.elo||500),0)/team2.length;
        const expected1=1/(1+Math.pow(10,(avg2-avg1)/400));
        const expected2=1-expected1;
        const actual1=report.winner_team===1?1:0,actual2=1-actual1;
        const delta1=Math.round(32*(actual1-expected1)),delta2=Math.round(32*(actual2-expected2));
        // Claiming the match, updating every player's rating, and approving the report
        // are one D1 batch. A failure cannot leave a partial Elo award behind.
        const awardStatements=[
          db.prepare("INSERT OR IGNORE INTO ranked_match_awards(game,match_id,report_id) VALUES(?,?,?)").bind(report.game,report.match_id,id),
          ...ids.map(playerId=>db.prepare(`INSERT OR IGNORE INTO ranked_ratings(uid,game,mode)
            SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`).bind(playerId,report.game,report.mode,report.game,report.match_id,id)),
          ...team1.map(playerId=>db.prepare(`UPDATE ranked_ratings SET elo=MAX(0,elo+?),wins=wins+?,losses=losses+?,games_played=games_played+1
            WHERE uid=? AND game=? AND mode=? AND EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`).bind(delta1,actual1,1-actual1,playerId,report.game,report.mode,report.game,report.match_id,id)),
          ...team2.map(playerId=>db.prepare(`UPDATE ranked_ratings SET elo=MAX(0,elo+?),wins=wins+?,losses=losses+?,games_played=games_played+1
            WHERE uid=? AND game=? AND mode=? AND EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)`).bind(delta2,actual2,1-actual2,playerId,report.game,report.mode,report.game,report.match_id,id)),
          db.prepare(`UPDATE ranked_reports SET status='approved',admin_reason=CASE
            WHEN EXISTS(SELECT 1 FROM ranked_match_awards WHERE game=? AND match_id=? AND report_id=?)
            THEN ? ELSE 'Elo за этот матч уже был начислен ранее.' END,
            reviewed_at=CURRENT_TIMESTAMP,reviewed_by=? WHERE id=? AND status='processing'`).bind(report.game,report.match_id,id,String(data.reason||"").slice(0,500),uid,id)
        ];
        const awardBatch=await db.batch(awardStatements);
        const award=awardBatch?.[0];
        if(!award?.meta?.changes)return response({ok:true,status:"approved",already_awarded:true,message:"За этот матч Elo уже начислялся. Повторное начисление заблокировано."});
        return response({ok:true,status:"approved"});
      }
      if(decision==="rejected"){
        const rejected=await run(db,"UPDATE ranked_reports SET status='rejected',admin_reason=?,reviewed_at=CURRENT_TIMESTAMP,reviewed_by=? WHERE id=? AND status='processing'",String(data.reason||"").slice(0,500),uid,id);
        if(!rejected.meta?.changes)return error("Отчёт уже обработан",409);
      }
      return response({ok:true,status:decision});
    }

    if(path==="/api/admin/tournaments/match-result/undo"&&method==="POST"){
      const data=await body(request),tournamentId=Number(data.tournament_id),matchId=Number(data.match_id);
      if(!Number.isInteger(tournamentId)||tournamentId<1||!Number.isInteger(matchId)||matchId<1)return error("Некорректные данные матча");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player2_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_partner_uid TEXT")}catch(e){}
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_partner_uid TEXT")}catch(e){}
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_team_json TEXT")}catch(e){}
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_team_json TEXT")}catch(e){}
      const tournament=await one(db,"SELECT id,status,winner1,winner2,winner3,mode FROM tournaments WHERE id=?",tournamentId);
      if(!tournament)return error("Турнир не найден",404);
      const match=await one(db,"SELECT * FROM tournament_bracket_matches WHERE id=? AND tournament_id=?",matchId,tournamentId);
      if(!match)return error("Матч не найден",404);
      if(match.status!=="completed"||!match.winner_uid)return error("У этого матча нет подтверждённого результата",409);
      const winnerSide=String(match.player1_uid)===String(match.winner_uid)?"player1":String(match.player2_uid)===String(match.winner_uid)?"player2":"";
      if(!winnerSide)return error("В сохранённом результате обнаружена ошибка. Нужна ручная проверка.",409);
      const winnerUid=String(match.winner_uid),partnerUid=match[winnerSide+"_partner_uid"]||null;
      let winnerRoster=[];try{winnerRoster=JSON.parse(match[winnerSide+"_team_json"]||"[]")}catch(e){}
      const roundNo=Number(match.round_no),matchNo=Number(match.match_no);
      const later=await one(db,"SELECT COUNT(*) AS count FROM tournament_bracket_matches WHERE tournament_id=? AND round_no>? AND status='completed'",tournamentId,roundNo);
      if(Number(later?.count||0)>0)return error("Нельзя отменить результат: в следующих раундах уже есть завершённые матчи. Сначала нужно исправить последующие результаты.",409);
      const next=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=? AND match_no=?",tournamentId,roundNo+1,Math.ceil(matchNo/2));
      const roundInfo=await one(db,"SELECT MAX(round_no) AS max_round FROM tournament_bracket_matches WHERE tournament_id=?",tournamentId);
      const slot=matchNo%2===1?"player1":"player2";
      const isFinal=roundNo===Number(roundInfo?.max_round||0)&&matchNo===1;
      if(isFinal&&next)return error("Структура финальной сетки некорректна. Нужна ручная проверка.",409);
      if(!isFinal&&!next)return error("Следующий матч сетки не найден. Безопасная отмена невозможна.",409);
      let statements=[];
      if(!isFinal){
        if(tournament.status!=="bracket")return error("Турнир уже завершён или изменён. Отмена невозможна.",409);
        if(next.status==="completed")return error("Следующий матч уже завершён. Сначала нужно исправить его результат.",409);
        if(String(next[slot+"_uid"]||"")!==winnerUid||String(next[slot+"_partner_uid"]||"")!==String(partnerUid||"")||(["2v2","5v5"].includes(tournament.mode)&&JSON.stringify(JSON.parse(next[slot+"_team_json"]||"[]"))!==JSON.stringify(winnerRoster)))return error("Следующий раунд уже изменён. Безопасно отменить результат нельзя.",409);
        statements=[
          db.prepare("UPDATE tournament_bracket_matches SET winner_uid=NULL,status='waiting' WHERE id=? AND tournament_id=? AND status='completed' AND winner_uid=? AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='bracket') AND EXISTS(SELECT 1 FROM tournament_bracket_matches n WHERE n.id=? AND n.status!='completed' AND n."+slot+"_uid=? AND n."+slot+"_partner_uid IS ? AND (n."+slot+"_team_json IS ? OR ?=0)) AND NOT EXISTS(SELECT 1 FROM tournament_bracket_matches later WHERE later.tournament_id=? AND later.round_no>? AND later.status='completed')").bind(matchId,tournamentId,winnerUid,tournamentId,next.id,winnerUid,partnerUid,["2v2","5v5"].includes(tournament.mode)?JSON.stringify(winnerRoster):null,["2v2","5v5"].includes(tournament.mode)?1:0,tournamentId,roundNo),
          db.prepare("UPDATE tournament_bracket_matches SET "+slot+"_uid=NULL,"+slot+"_partner_uid=NULL,"+slot+"_team_json=NULL WHERE id=? AND changes()>0 AND "+slot+"_uid=? AND "+slot+"_partner_uid IS ?").bind(next.id,winnerUid,partnerUid)
        ];
      }else{
        if(tournament.status!=="finished")return error("Финальный матч не соответствует статусу турнира. Нужна ручная проверка.",409);
        const winnerName=(await one(db,"SELECT username FROM users WHERE uid=?",winnerUid))?.username||"Победитель";
        const partnerName=partnerUid?(await one(db,"SELECT username FROM users WHERE uid=?",partnerUid))?.username:null;
        let championIds=[];try{championIds=JSON.parse(match[winnerSide+"_team_json"]||"[]")}catch(e){}
        const championUsers=championIds.length?await all(db,"SELECT uid,username FROM users WHERE uid IN ("+championIds.map(()=>"?").join(",")+")",...championIds):[];
        const expectedChampion=["2v2","5v5"].includes(tournament.mode)?((await one(db,"SELECT c.name FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",tournamentId,winnerUid))?.name||"Клан"):championIds.length===5?championIds.map(x=>championUsers.find(u=>String(u.uid)===String(x))?.username||"Игрок").join(" / "):[winnerName,partnerName].filter(Boolean).join(" + ");
        if(String(tournament.winner1||"")!==expectedChampion)return error("Имя чемпиона в итогах не совпадает с результатом матча. Нужна ручная проверка.",409);
        statements=[
          db.prepare("UPDATE tournament_bracket_matches SET winner_uid=NULL,status='waiting' WHERE id=? AND tournament_id=? AND status='completed' AND winner_uid=? AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='finished' AND t.winner1=?) AND NOT EXISTS(SELECT 1 FROM tournament_bracket_matches later WHERE later.tournament_id=? AND later.round_no>? AND later.status='completed')").bind(matchId,tournamentId,winnerUid,tournamentId,expectedChampion,tournamentId,roundNo),
          db.prepare("UPDATE tournaments SET status='bracket',winner1=NULL,winner2=NULL,winner3=NULL WHERE id=? AND status='finished' AND winner1=? AND changes()>0").bind(tournamentId,expectedChampion)
        ];
      }
      const undone=await db.batch(statements);
      if(!undone?.[0]?.meta?.changes)return error("Матч или сетка уже изменились. Обнови список и проверь результат.",409);
      if(!undone?.[1]?.meta?.changes)return error("Не удалось полностью отменить результат. Нужна ручная проверка.",500);
      let p1Roster=[],p2Roster=[];try{p1Roster=JSON.parse(match.player1_team_json||"[]")}catch(e){}try{p2Roster=JSON.parse(match.player2_team_json||"[]")}catch(e){}
      const players=[...new Set([...(p1Roster.length?p1Roster:[match.player1_uid,match.player1_partner_uid]),...(p2Roster.length?p2Roster:[match.player2_uid,match.player2_partner_uid])].filter(Boolean))];
      const title=(await one(db,"SELECT title FROM tournaments WHERE id=?",tournamentId))?.title||("№"+tournamentId);
      for(const playerUid of players)await notifyUser(db,env,playerUid,"Результат матча отменён","В турнире «"+title+"» администратор отменил результат матча. Матч ожидает повторного подтверждения.");
      return response({ok:true,undone:true,final:isFinal,cleared_next:!isFinal});
    }

    if(path==="/api/admin/tournaments/match-result"&&method==="POST"){
      await ensureTournamentGameColumn(db);
      const data=await body(request),tournamentId=Number(data.tournament_id),matchId=Number(data.match_id),winnerUid=String(data.winner_uid||"");
      if(!Number.isInteger(tournamentId)||tournamentId<1||!Number.isInteger(matchId)||matchId<1||!winnerUid)return error("Некорректные данные матча");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player2_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_partner_uid TEXT")}catch(e){}
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_partner_uid TEXT")}catch(e){}
      const tournament=await one(db,"SELECT id,status,mode FROM tournaments WHERE id=?",tournamentId);
      if(!tournament)return error("Турнир не найден",404);
      if(tournament.status!=="bracket")return error("Турнирная сетка не активна");
      const match=await one(db,"SELECT * FROM tournament_bracket_matches WHERE id=? AND tournament_id=?",matchId,tournamentId);
      if(!match)return error("Матч не найден",404);
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player1_team_json TEXT")}catch(e){}
      try{await run(db,"ALTER TABLE tournament_bracket_matches ADD COLUMN player2_team_json TEXT")}catch(e){}
      if(["2v2","5v5"].includes(tournament.mode)){
        const teamSize=tournament.mode==="2v2"?2:5;
        if(match.status==="completed")return String(match.winner_uid||"")===winnerUid?response({ok:true,already:true}):error("Результат матча уже сохранён");
        const side=String(match.player1_uid)===winnerUid?"player1":String(match.player2_uid)===winnerUid?"player2":"";
        if(!side)return error("Выбранный капитан не участвует в этом матче");
        let roster=[];try{roster=JSON.parse(match[side+"_team_json"]||"[]")}catch(e){}
        if(roster.length!==teamSize||new Set(roster).size!==teamSize)return error("Состав команды повреждён. Результат не сохранён.",409);
        const registered=await all(db,"SELECT uid FROM tournament_players WHERE tournament_id=? AND uid IN ("+roster.map(()=>"?").join(",")+")",tournamentId,...roster);
        if(registered.length!==teamSize)return error("В составе есть незарегистрированный игрок",409);
        const round=Number(match.round_no),number=Number(match.match_no),info=await one(db,"SELECT MAX(round_no) AS max_round FROM tournament_bracket_matches WHERE tournament_id=?",tournamentId);
        const next=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=? AND match_no=?",tournamentId,round+1,Math.ceil(number/2));
        if(round<Number(info?.max_round||0)&&!next)return error("В сетке отсутствует матч следующего раунда",409);
        if(next){
          const slot=number%2===1?"player1":"player2",json=JSON.stringify(roster),old=next[slot+"_team_json"];
          if(old&&old!==json)return error("Слот следующего раунда уже занят другой командой",409);
          const batch=await db.batch([
            db.prepare("UPDATE tournament_bracket_matches SET winner_uid=?,status='completed' WHERE id=? AND status!='completed' AND EXISTS(SELECT 1 FROM tournaments WHERE id=? AND status='bracket')").bind(winnerUid,matchId,tournamentId),
            db.prepare("UPDATE tournament_bracket_matches SET "+slot+"_uid=?,"+slot+"_team_json=? WHERE id=? AND changes()>0 AND ("+slot+"_team_json IS NULL OR "+slot+"_team_json=?)").bind(winnerUid,json,next.id,json)
          ]);
          if(!batch?.[0]?.meta?.changes)return error("Не удалось сохранить результат матча",409);
          if(!batch?.[1]?.meta?.changes)return error("Результат сохранён, но следующий раунд не обновился. Обратись к администратору.",500);
        }else{
          const names=await all(db,"SELECT uid,username FROM users WHERE uid IN ("+roster.map(()=>"?").join(",")+")",...roster);
          const clan=await one(db,"SELECT c.name FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",tournamentId,winnerUid);
          const label=clan?.name||roster.map(x=>names.find(n=>String(n.uid)===String(x))?.username||"Игрок").join(" / ");
          const done=await run(db,"UPDATE tournament_bracket_matches SET winner_uid=?,status='completed' WHERE id=? AND status!='completed' AND EXISTS(SELECT 1 FROM tournaments WHERE id=? AND status='bracket')",winnerUid,matchId,tournamentId);
          if(!done.meta?.changes)return error("Не удалось сохранить результат матча",409);
          await run(db,"UPDATE tournaments SET status='finished',winner1=? WHERE id=? AND status='bracket'",label,tournamentId);
        }
        let losers=[];try{losers=JSON.parse(match[(side==="player1"?"player2":"player1")+"_team_json"]||"[]")}catch(e){}
        const title=String((await one(db,"SELECT title FROM tournaments WHERE id=?",tournamentId))?.title||"Турнир");
        for(const member of roster)await notifyUser(db,env,member,"Команда прошла дальше!","В турнире «"+title+"» ваша команда прошла дальше.");
        for(const member of losers)await notifyUser(db,env,member,"Матч завершён","В турнире «"+title+"» соперник прошёл дальше. Спасибо за участие!");
        return response({ok:true,advanced:!!next,champion:!next,team:true});
      }
      if(match.status==="completed")return String(match.winner_uid||"")===winnerUid?response({ok:true,already:true}):error("Результат матча уже сохранён");
      if(!match.player1_uid||!match.player2_uid)return error("Матч ещё не готов: ожидаются оба участника");
      const side=String(match.player1_uid)===winnerUid?"player1":String(match.player2_uid)===winnerUid?"player2":"";
      if(!side)return error("Выбранный победитель не участвует в этом матче");
      const partnerUid=match[side+"_partner_uid"]||null;
      const teamSize=tournament.mode==="2v2"?2:1;
      if(!["1v1","2v2"].includes(tournament.mode))return error("Неизвестный формат турнира. Результат не сохранён.",409);
      const matchPlayers=[match.player1_uid,match.player1_partner_uid,match.player2_uid,match.player2_partner_uid].filter(Boolean).map(String);
      if(matchPlayers.length!==teamSize*2||new Set(matchPlayers).size!==matchPlayers.length)return error("Состав матча повреждён: участники или напарники повторяются либо отсутствуют.",409);
      for(const playerUid of matchPlayers){
        if(!await one(db,"SELECT uid FROM tournament_players WHERE tournament_id=? AND uid=?",tournamentId,playerUid))return error("В матче найден игрок, не зарегистрированный на этот турнир. Результат не сохранён.",409);
      }
      const playerCount=Number((await one(db,"SELECT COUNT(*) AS count FROM tournament_players WHERE tournament_id=?",tournamentId))?.count||0);
      if(playerCount<teamSize*2||playerCount%teamSize!==0)return error("Количество участников не позволяет проверить структуру сетки",409);
      const teamCount=playerCount/teamSize;
      const expectedRounds=Math.ceil(Math.log2(teamCount));
      const roundNo=Number(match.round_no),matchNo=Number(match.match_no);
      const expectedMatches=2**(expectedRounds-roundNo);
      if(!Number.isInteger(roundNo)||!Number.isInteger(matchNo)||roundNo<1||roundNo>expectedRounds||matchNo<1||matchNo>expectedMatches)return error("Структура турнирной сетки повреждена. Результат не сохранён.",409);
      const nextRound=roundNo+1,nextMatchNo=Math.ceil(matchNo/2);
      const next=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=? AND match_no=?",tournamentId,nextRound,nextMatchNo);
      if(roundNo<expectedRounds&&!next)return error("В сетке отсутствует обязательный матч следующего раунда. Турнир не будет завершён.",409);
      if(roundNo===expectedRounds&&(matchNo!==1||next))return error("Обнаружена ошибка в финальном раунде. Турнир не будет завершён.",409);
      const slot=matchNo%2===1?"player1":"player2";
      if(next){
        const existingUid=next[slot+"_uid"]||null;
        const existingPartner=next[slot+"_partner_uid"]||null;
        if((existingUid===null)!==(existingPartner===null))return error("Слот следующего раунда повреждён: основной игрок и напарник не совпадают по заполнению.",409);
        if(existingUid&&(String(existingUid)!==winnerUid||String(existingPartner||"")!==String(partnerUid||"")))return error("Следующий матч уже содержит другого игрока или напарника",409);
      }
      const winnerName=(await one(db,"SELECT username FROM users WHERE uid=?",winnerUid))?.username||"Победитель";
      const statements=[
        next
          ? db.prepare("UPDATE tournament_bracket_matches SET winner_uid=?,status='completed' WHERE id=? AND tournament_id=? AND status!='completed' AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='bracket') AND EXISTS(SELECT 1 FROM tournament_bracket_matches n WHERE n.id=? AND ((n."+slot+"_uid IS NULL AND n."+slot+"_partner_uid IS NULL) OR (n."+slot+"_uid=? AND n."+slot+"_partner_uid IS ?)))").bind(winnerUid,matchId,tournamentId,tournamentId,next.id,winnerUid,partnerUid)
          : db.prepare("UPDATE tournament_bracket_matches SET winner_uid=?,status='completed' WHERE id=? AND tournament_id=? AND status!='completed' AND EXISTS(SELECT 1 FROM tournaments t WHERE t.id=? AND t.status='bracket')").bind(winnerUid,matchId,tournamentId,tournamentId),
        ...(next?[db.prepare("UPDATE tournament_bracket_matches SET "+slot+"_uid=?,"+slot+"_partner_uid=? WHERE id=? AND changes()>0 AND (("+slot+"_uid IS NULL AND "+slot+"_partner_uid IS NULL) OR ("+slot+"_uid=? AND "+slot+"_partner_uid IS ?))").bind(winnerUid,partnerUid,next.id,winnerUid,partnerUid)]:[
          db.prepare("UPDATE tournaments SET status='finished',winner1=? WHERE id=? AND status='bracket' AND changes()>0").bind([winnerName,(partnerUid?(await one(db,"SELECT username FROM users WHERE uid=?",partnerUid))?.username:null)].filter(Boolean).join(" + "),tournamentId)
        ])
      ];
      const resultBatch=await db.batch(statements);
      if(!resultBatch?.[0]?.meta?.changes){
        const latest=await one(db,"SELECT winner_uid,status FROM tournament_bracket_matches WHERE id=? AND tournament_id=?",matchId,tournamentId);
        if(latest?.status==="completed"&&String(latest.winner_uid||"")===winnerUid)return response({ok:true,already:true});
        return error("Не удалось сохранить результат: матч или следующий раунд уже изменился",409);
      }
      if(next&&!resultBatch?.[1]?.meta?.changes)return error("Результат сохранён, но следующий раунд не обновлён. Обратись к администратору.",500);
      const tournamentInfo=await one(db,"SELECT title FROM tournaments WHERE id=?",tournamentId);
      for(const playerUid of matchPlayers) await notifyUser(db,env,playerUid,"Результат матча турнира","В турнире «"+(tournamentInfo?.title||("№"+tournamentId))+"» завершён матч. Победитель: "+winnerName+".");
      if(next){
        const winnerTeam=[winnerUid,partnerUid].filter(Boolean);
        const loserTeam=[match[side==="player1"?"player2_uid":"player1_uid"],match[side==="player1"?"player2_partner_uid":"player1_partner_uid"]].filter(Boolean);
        const roundLabel="раунд "+Number(next.round_no);
        for(const playerUid of winnerTeam) await notifyUser(db,env,playerUid,"Ты прошёл в следующий раунд!","В турнире «"+(tournamentInfo?.title||("№"+tournamentId))+"» ты прошёл дальше. Следующий этап: "+roundLabel+".");
        for(const playerUid of loserTeam) await notifyUser(db,env,playerUid,"Ты завершил выступление в турнире","В турнире «"+(tournamentInfo?.title||("№"+tournamentId))+"» соперник прошёл в следующий раунд. Спасибо за участие!");
        return response({ok:true,advanced:true,next_match:Number(next.match_no),next_round:Number(next.round_no)});
      }
      const partner=partnerUid?await one(db,"SELECT username FROM users WHERE uid=?",partnerUid):null;
      const champion=[winnerName,partner?.username].filter(Boolean).join(" + ");
      for(const playerUid of [winnerUid,partnerUid].filter(Boolean)) await notifyUser(db,env,playerUid,"Поздравляем с победой в турнире!","Ты стал победителем турнира «"+(tournamentInfo?.title||("№"+tournamentId))+"»! Поздравляем!");
      for(const playerUid of matchPlayers.filter(playerUid=>playerUid!==winnerUid&&playerUid!==partnerUid)) await notifyUser(db,env,playerUid,"Турнир завершён","В турнире «"+(tournamentInfo?.title||("№"+tournamentId))+"» определён победитель: "+champion+".");
      return response({ok:true,advanced:false,finished:true,champion});
    }

    if(path==="/api/admin/tournaments/text"&&method==="POST"){
      if(!isAdmin(uid,env))return error("Недостаточно прав",403);
      const data=await body(request),id=Number(data.id);
      const description=String(data.description||"").trim().slice(0,1000);
      const rules=String(data.rules||"").trim().slice(0,5000);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const updated=await run(db,"UPDATE tournaments SET description=?,rules=? WHERE id=?",description,rules,id);
      if(!updated.meta?.changes)return error("Турнир не найден",404);
      return response({ok:true,id,description,rules});
    }

    if(path==="/api/admin/tournaments/sponsor"&&method==="POST"){
      await ensureTournamentGameColumn(db);
      const data=await body(request),id=Number(data.id);
      const sponsorName=String(data.sponsor_name||"").trim().slice(0,100);
      const sponsorUrl=String(data.sponsor_url||"").trim().slice(0,500);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      if(sponsorUrl&&!/^https:\/\//i.test(sponsorUrl))return error("Ссылка спонсора должна начинаться с https://");
      const updated=await run(db,"UPDATE tournaments SET sponsor_name=?,sponsor_url=? WHERE id=?",sponsorName,sponsorUrl,id);
      if(!updated.meta?.changes)return error("Турнир не найден",404);
      return response({ok:true,id,sponsor_name:sponsorName,sponsor_url:sponsorUrl});
    }

    if(path==="/api/admin/tournaments/delete"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_sponsor_proofs(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,uid))");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_results (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL DEFAULT '',details TEXT NOT NULL DEFAULT '',proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT)");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player1_partner_uid TEXT,player2_uid TEXT,player2_partner_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
      const data=await body(request),id=Number(data.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const tournament=await one(db,"SELECT id,title FROM tournaments WHERE id=?",id);
      if(!tournament)return error("Турнир не найден",404);
      // Администратор подтвердил удаление в интерфейсе. Удаляем все связанные данные
      // одним batch, чтобы не оставить осиротевшие регистрации, результаты или матчи.
      const deletion=await db.batch([
        db.prepare("DELETE FROM tournament_results WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM tournament_bracket_matches WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM tournament_players WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM tournament_clan_applications WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM tournament_sponsor_proofs WHERE tournament_id=?").bind(id),
        db.prepare("DELETE FROM tournaments WHERE id=?").bind(id)
      ]);
      if(!deletion?.[5]?.meta?.changes)return error("Турнир уже удалён или изменился. Обнови список.",409);
      return response({ok:true,deleted:true,title:tournament.title||""});
    }
    if(path==="/api/admin/tournaments"&&method==="POST"){
      await ensureTournamentGameColumn(db);
      const data=await body(request);
      const title=String(data.title||"").trim().slice(0,100);
      const description=String(data.description||"").trim().slice(0,1000);
      const rules=String(data.rules||"").trim().slice(0,5000);
      const game=String(data.game||"standoff2");
      const cover=String(data.cover_data||"");
      const mode=String(data.mode||"1v1"),maxPlayers=Number(data.max_players||0);
      const sponsorName=String(data.sponsor_name||"").trim().slice(0,100),sponsorUrl=String(data.sponsor_url||"").trim().slice(0,500);
      const prizeFields=["prize_rub_1","prize_rub_2","prize_rub_3","prize_gold_1","prize_gold_2","prize_gold_3","prize_gems_1","prize_gems_2","prize_gems_3","prize_coins_1","prize_coins_2","prize_coins_3","prize_participation"];
      const prizes=Object.fromEntries(prizeFields.map(key=>[key,Math.floor(Number(data[key]||0))]));
      if(!title)return error("Введи название турнира");
      if(!["standoff2","brawlstars"].includes(game))return error("Неизвестная игра");
      if(!["1v1","2v2","5v5"].includes(mode))return error("Выбери формат 1 на 1, 2 на 2 или 5 на 5");
      if(!Number.isInteger(maxPlayers)||maxPlayers<2||maxPlayers>256||(mode==="2v2"&&(maxPlayers<4||maxPlayers%2!==0)))return error("Укажи корректное количество игроков; для 2 на 2 нужно минимум 4 игрока и чётное число");
      if(sponsorUrl && !/^https:\/\//i.test(sponsorUrl))return error("Ссылка спонсора должна начинаться с https://");
      if(prizeFields.some(key=>!Number.isInteger(prizes[key])||prizes[key]<0||prizes[key]>100000000))return error("Проверь суммы призов");
      if(cover && (!validateRankedProof(cover)||cover.length>850000))return error("Фото турнира должно быть настоящим JPG, PNG или WebP и не превышать допустимый размер");
      const result=await run(db,"INSERT INTO tournaments (title,description,rules,status,game,cover_data,mode,max_players,sponsor_name,sponsor_url,prize_rub_1,prize_rub_2,prize_rub_3,prize_gold_1,prize_gold_2,prize_gold_3,prize_gems_1,prize_gems_2,prize_gems_3,prize_coins_1,prize_coins_2,prize_coins_3,prize_participation) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",title,description,rules,"open",game,cover,mode,maxPlayers,sponsorName,sponsorUrl,prizes.prize_rub_1,prizes.prize_rub_2,prizes.prize_rub_3,prizes.prize_gold_1,prizes.prize_gold_2,prizes.prize_gold_3,prizes.prize_gems_1,prizes.prize_gems_2,prizes.prize_gems_3,prizes.prize_coins_1,prizes.prize_coins_2,prizes.prize_coins_3,prizes.prize_participation);
      return response({ok:true,id:result.meta?.last_row_id||null,game,mode,max_players:maxPlayers});
    }
    if(path==="/api/admin/tournaments/winners"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_bracket_matches (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,round_no INTEGER NOT NULL,match_no INTEGER NOT NULL,player1_uid TEXT,player1_partner_uid TEXT,player2_uid TEXT,player2_partner_uid TEXT,winner_uid TEXT,status TEXT NOT NULL DEFAULT 'waiting',UNIQUE(tournament_id,round_no,match_no))");
      await ensureTournamentGameColumn(db);
      const data=await body(request),id=Number(data.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const tournament=await one(db,"SELECT id,status,mode FROM tournaments WHERE id=?",id);
      if(!tournament)return error("Турнир не найден",404);
      const winner1=String(data.winner1||"").trim().slice(0,120),winner2=String(data.winner2||"").trim().slice(0,120),winner3=String(data.winner3||"").trim().slice(0,120),photo=String(data.photo_data||"");
      if(!winner1&&!winner2&&!winner3&&!photo)return error("Укажи победителей или добавь фото");
      if(photo&&(!photo.startsWith("data:image/")||!photo.includes(";base64,")||photo.length>850000))return error("Некорректное фото или слишком большой файл");
      const bracketInfo=await one(db,"SELECT COUNT(*) AS count,MAX(round_no) AS max_round FROM tournament_bracket_matches WHERE tournament_id=?",id);
      let bracketWinnerUid=null;
      if(Number(bracketInfo?.count||0)>0){
        const finalMatch=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=? AND match_no=1",id,Number(bracketInfo.max_round||0));
        if(!finalMatch||finalMatch.status!=="completed"||!finalMatch.winner_uid)return error("Нельзя сохранить итоги: финальный матч сетки ещё не завершён.",409);
        const winnerSide=String(finalMatch.player1_uid)===String(finalMatch.winner_uid)?"player1":String(finalMatch.player2_uid)===String(finalMatch.winner_uid)?"player2":"";
        if(!winnerSide)return error("В финальном матче обнаружен некорректный победитель. Проверь сетку.",409);
        const championUid=String(finalMatch.winner_uid),partnerUid=finalMatch[winnerSide+"_partner_uid"]||null;
        const runnerUpSide=winnerSide==="player1"?"player2":"player1";
        const runnerUpUid=finalMatch[runnerUpSide+"_uid"]||null,runnerUpPartnerUid=finalMatch[runnerUpSide+"_partner_uid"]||null;
        bracketWinnerUid=championUid;
        const getTeamLabel=async (playerUid,partnerPlayerUid,rosterJson)=>{
          if(!playerUid)return "";
          if(["2v2","5v5"].includes(tournament.mode)){
            const clan=await one(db,"SELECT c.name FROM tournament_teams tt JOIN clans c ON c.id=tt.clan_id WHERE tt.tournament_id=? AND tt.captain_uid=?",id,playerUid);
            return clan?.name||"Клан";
          }
          let ids=[];try{ids=JSON.parse(rosterJson||"[]")}catch(e){}
          if(!ids.length)ids=[playerUid,...(partnerPlayerUid?[partnerPlayerUid]:[])];
          const names=await all(db,"SELECT uid,username FROM users WHERE uid IN ("+ids.map(()=>"?").join(",")+")",...ids);
          return ids.map(player=>names.find(x=>String(x.uid)===String(player))?.username||"Игрок").join(ids.length===5?" / ":" + ");
        };
        const expectedChampion=await getTeamLabel(championUid,partnerUid,finalMatch[winnerSide+"_team_json"]);
        if(winner1!==expectedChampion)return error("Первое место должно совпадать с победителем финального матча: "+expectedChampion,409);
        if(winner2){
          const expectedRunnerUp=await getTeamLabel(runnerUpUid,runnerUpPartnerUid,finalMatch[runnerUpSide+"_team_json"]);
          if(!expectedRunnerUp||winner2!==expectedRunnerUp)return error("Второе место должно совпадать со вторым участником финала: "+expectedRunnerUp,409);
        }
      }
      const saved=Number(bracketInfo?.count||0)>0
        ? await run(db,"UPDATE tournaments SET winner1=?,winner2=?,winner3=?,winners_photo=CASE WHEN length(?)=0 THEN winners_photo ELSE ? END,status='finished' WHERE id=? AND status IN ('bracket','finished') AND EXISTS(SELECT 1 FROM tournament_bracket_matches f WHERE f.tournament_id=tournaments.id AND f.round_no=(SELECT MAX(round_no) FROM tournament_bracket_matches WHERE tournament_id=tournaments.id) AND f.match_no=1 AND f.status='completed' AND f.winner_uid=? AND (f.player1_uid=? OR f.player2_uid=?))",winner1,winner2,winner3,photo,photo,id,bracketWinnerUid,bracketWinnerUid,bracketWinnerUid)
        : await run(db,"UPDATE tournaments SET winner1=?,winner2=?,winner3=?,winners_photo=CASE WHEN length(?)=0 THEN winners_photo ELSE ? END,status='finished' WHERE id=?",winner1,winner2,winner3,photo,photo,id);
      if(!saved?.meta?.changes)return error("Не удалось сохранить итоги: финальный матч или турнир уже изменился. Обнови данные и проверь результат.",409);
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_coin_payouts(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,place TEXT NOT NULL,uid TEXT NOT NULL,amount INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,place,uid))");
      const prizeInfo=await one(db,"SELECT prize_coins_1,prize_coins_2,prize_coins_3,prize_participation,title FROM tournaments WHERE id=?",id);
      const awardTeam=async(label,amount,place,knownUids=null)=>{
        amount=Math.floor(Number(amount||0));if(amount<=0||!label)return;
        let members=knownUids;
        if(!members){
          const names=String(label).split(/\s*(?:\+|\/)\s*/).map(x=>x.trim()).filter(Boolean);
          members=[];
          for(const name of names){const user=await one(db,"SELECT uid FROM users WHERE username=? COLLATE NOCASE",name);if(!user)return error("Не найден игрок «"+name+"» для начисления приза. Проверь ник в итогах.",409);members.push(user.uid);}
        }
        const share=Math.floor(amount/members.length),remainder=amount-share*members.length;
        for(let i=0;i<members.length;i++){
          const uid=members[i],value=share+(i===0?remainder:0);
          const paid=await db.batch([
            db.prepare("INSERT OR IGNORE INTO tournament_coin_payouts(tournament_id,place,uid,amount) VALUES(?,?,?,?)").bind(id,place,uid,value),
            db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND changes()>0").bind(value,uid),
            db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit',? WHERE changes()>0").bind(uid,value,"Приз турнира «"+prizeInfo.title+"» — "+place),
          ]);
          if(paid?.[0]?.meta?.changes)await notifyUser(db,env,uid,"Приз турнира начислен","Тебе начислено "+value+" GC-коинов за "+place+" в турнире «"+prizeInfo.title+"».");
        }
      };
      let podiumTeams={};
      if(Number(bracketInfo?.count||0)>0){
        const fm=await one(db,"SELECT * FROM tournament_bracket_matches WHERE tournament_id=? AND round_no=? AND match_no=1",id,Number(bracketInfo.max_round||0));
        const winSide=String(fm.winner_uid)===String(fm.player1_uid)?"player1":"player2",loseSide=winSide==="player1"?"player2":"player1";
        podiumTeams["1 место"]={label:winner1,uids:[fm[winSide+"_uid"],fm[winSide+"_partner_uid"]].filter(Boolean)};
        podiumTeams["2 место"]={label:winner2,uids:[fm[loseSide+"_uid"],fm[loseSide+"_partner_uid"]].filter(Boolean)};
      }else{
        podiumTeams["1 место"]={label:winner1};podiumTeams["2 место"]={label:winner2};podiumTeams["3 место"]={label:winner3};
      }
      const finishedMode=(await one(db,"SELECT mode FROM tournaments WHERE id=?",id))?.mode;
      if(!["2v2","5v5"].includes(finishedMode))for(const [place,key] of [["1 место","prize_coins_1"],["2 место","prize_coins_2"],["3 место","prize_coins_3"]]){
        const team=podiumTeams[place];if(team?.label)await awardTeam(team.label,prizeInfo[key],place,team.uids||null);
      }
      if(Number(prizeInfo?.prize_participation||0)>0){
        const participants=await all(db,"SELECT uid FROM tournament_players WHERE tournament_id=?",id);
        for(const participant of participants)await awardTeam(participant.uid,prizeInfo.prize_participation,"Бонус за участие", [participant.uid]);
      }
      return response({ok:true,status:"finished"});
    }
    if(path==="/api/admin/tournaments/finish"&&method==="POST"){
      const data=await body(request),id=Number(data.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный турнир");
      const changed=await run(db,"UPDATE tournaments SET status='finished' WHERE id=? AND status='open'",id);
      if(!changed.meta?.changes)return error("Турнир не найден или уже завершён");
      const tournamentInfo=await one(db,"SELECT title FROM tournaments WHERE id=?",id);
      const participants=await all(db,"SELECT uid FROM tournament_players WHERE tournament_id=?",id);
      for(const participant of participants) await notifyUser(db,env,participant.uid,"Турнир завершён","Турнир «"+(tournamentInfo?.title||("№"+id))+"» завершён. Результаты доступны в GhostPlay.");
      return response({ok:true,status:"finished"});
    }
    if(path==="/api/admin/tournaments/team-game-ids"&&method==="GET"){
      if(!isAdmin(uid,env))return error("Недостаточно прав",403);
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_team_game_ids(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,leader_uid TEXT NOT NULL,game_ids_json TEXT NOT NULL,place TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT,UNIQUE(tournament_id,clan_id))");try{await run(db,"ALTER TABLE tournament_team_game_ids ADD COLUMN place TEXT NOT NULL DEFAULT ''")}catch(e){}
      const submissions=await all(db,"SELECT s.*,c.name AS clan_name,c.image_url AS clan_image,u.username AS leader_name,t.title AS tournament_title,t.mode FROM tournament_team_game_ids s JOIN clans c ON c.id=s.clan_id JOIN users u ON u.uid=s.leader_uid JOIN tournaments t ON t.id=s.tournament_id WHERE s.status='pending' ORDER BY s.submitted_at,s.id LIMIT 200");
      for(const row of submissions){try{row.game_ids=JSON.parse(row.game_ids_json||"[]")}catch(e){row.game_ids=[]}}
      return response({ok:true,submissions});
    }
    if(path==="/api/admin/tournaments/team-game-ids/decision"&&method==="POST"){
      if(!isAdmin(uid,env))return error("Недостаточно прав",403);
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_team_game_ids(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,clan_id INTEGER NOT NULL,leader_uid TEXT NOT NULL,game_ids_json TEXT NOT NULL,place TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'pending',submitted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT,UNIQUE(tournament_id,clan_id))");try{await run(db,"ALTER TABLE tournament_team_game_ids ADD COLUMN place TEXT NOT NULL DEFAULT ''")}catch(e){}
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_coin_payouts(id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,place TEXT NOT NULL,uid TEXT NOT NULL,amount INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,UNIQUE(tournament_id,place,uid))");
      const item=await one(db,"SELECT s.*,t.title,t.prize_coins_1,t.prize_coins_2,t.prize_coins_3 FROM tournament_team_game_ids s JOIN tournaments t ON t.id=s.tournament_id WHERE s.id=? AND s.status='pending'",id);
      if(!item)return error("Заявка уже обработана или не найдена",409);
      const reason=String(data.reason||"").trim().slice(0,500);
      if(decision==="rejected"){
        const changed=await run(db,"UPDATE tournament_team_game_ids SET status='rejected',reviewed_at=CURRENT_TIMESTAMP,reviewed_by=?,admin_reason=? WHERE id=? AND status='pending'",uid,reason,id);
        if(!changed.meta?.changes)return error("Заявка уже обработана",409);
        await notifyUser(db,env,item.leader_uid,"Игровые ID команды отклонены","Проверь ID участников клана и отправь их повторно."+(reason?" Причина: "+reason:""));
        return response({ok:true,status:"rejected"});
      }
      const amount=Math.floor(Number(item.place==="1 место"?item.prize_coins_1:item.place==="2 место"?item.prize_coins_2:item.prize_coins_3)||0);
      if(amount<0)return error("Некорректная сумма приза",409);
      const batch=await db.batch([
        db.prepare("UPDATE tournament_team_game_ids SET status='approved',reviewed_at=CURRENT_TIMESTAMP,reviewed_by=?,admin_reason=? WHERE id=? AND status='pending'").bind(uid,reason,id),
        db.prepare("INSERT OR IGNORE INTO tournament_coin_payouts(tournament_id,place,uid,amount) SELECT ?,?,?,? WHERE changes()>0").bind(item.tournament_id,item.place,item.leader_uid,amount),
        db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND changes()>0").bind(amount,item.leader_uid),
        db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit',? WHERE changes()>0").bind(item.leader_uid,amount,"Приз турнира «"+item.title+"» — "+item.place),
      ]);
      if(!batch?.[0]?.meta?.changes)return error("Заявка уже обработана",409);
      if(batch?.[1]?.meta?.changes)await notifyUser(db,env,item.leader_uid,"Приз турнира начислен","Тебе начислено "+amount+" GC-коинов за "+item.place+" в турнире «"+item.title+"».");
      return response({ok:true,status:"approved",amount});
    }

    if(path==="/api/admin/tournaments/results"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_results (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL DEFAULT '',details TEXT NOT NULL DEFAULT '',proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT)");
      const results=await all(db,"SELECT r.*,u.username,t.title AS tournament_title,t.game FROM tournament_results r LEFT JOIN users u ON u.uid=r.uid LEFT JOIN tournaments t ON t.id=r.tournament_id WHERE r.status='pending' ORDER BY r.id DESC LIMIT 100");
      return response({ok:true,results});
    }
    if(path==="/api/admin/tournaments/results/decision"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS tournament_results (id INTEGER PRIMARY KEY AUTOINCREMENT,tournament_id INTEGER NOT NULL,uid TEXT NOT NULL,score TEXT NOT NULL DEFAULT '',details TEXT NOT NULL DEFAULT '',proof_data TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,reviewed_by TEXT,admin_reason TEXT)");
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const submission=await one(db,"SELECT r.uid,t.title FROM tournament_results r LEFT JOIN tournaments t ON t.id=r.tournament_id WHERE r.id=?",id);
      const changed=await run(db,"UPDATE tournament_results SET status=?,reviewed_at=CURRENT_TIMESTAMP,reviewed_by=?,admin_reason=? WHERE id=? AND status='pending'",decision,uid,String(data.reason||"").slice(0,500),id);
      if(!changed.meta?.changes)return error("Результат уже рассмотрен или не найден");
      if(submission?.uid) await notifyUser(db,env,submission.uid,decision==="approved"?"Результат турнира принят":"Результат турнира отклонён","Твой результат для турнира «"+(submission.title||"Турнир")+"» "+(decision==="approved"?"принят.":"отклонён.")+(String(data.reason||"").trim()?" Причина: "+String(data.reason).slice(0,300):""));
      return response({ok:true,status:decision});
    }
    if(path==="/api/admin/wallet/withdrawals"&&method==="GET"){
      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const withdrawals=await all(db,"SELECT w.id,w.uid,w.amount,w.method,w.details,w.status,w.created_at,u.username FROM wallet_withdrawals w LEFT JOIN users u ON u.uid=w.uid ORDER BY CASE w.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,w.id DESC LIMIT 200");
      return response({ok:true,withdrawals});
    }
    if(path==="/api/admin/wallet/withdrawals/decision"&&method==="POST"){
      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const item=await one(db,"SELECT * FROM wallet_withdrawals WHERE id=?",id);
      if(!item||item.status!=="pending")return error("Заявка уже обработана");
      // Статус заявки и возврат средств при отказе фиксируются одной транзакцией.
      const decisionBatch=await db.batch([
        db.prepare("UPDATE wallet_withdrawals SET status=? WHERE id=? AND status='pending'").bind(decision,id),
        db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND ?='rejected' AND changes()>0").bind(item.amount,item.uid,decision),
        db.prepare(`INSERT INTO transactions(uid,amount,type,description)
          SELECT ?,?,'credit',? WHERE changes()>0`).bind(item.uid,item.amount,"Возврат GC-коинов: заявка на вывод №"+id+" отклонена")
      ]);
      if(!decisionBatch?.[0]?.meta?.changes)return error("Заявка уже обработана");
      const rubles=Number(item.amount)/20;
      const coinLabel=Number(item.amount).toLocaleString("ru-RU")+" GC-коинов";
      if(decision==="approved"){
        await run(db,"INSERT INTO transactions(uid,amount,type,description) VALUES(?,0,?,?)",item.uid,"info","Вывод одобрен: "+rubles+" ₽ ("+coinLabel+")");
      }
      await notifyUser(db,env,item.uid,decision==="approved"?"Вывод средств одобрен":"Заявка на вывод отклонена",decision==="approved"?"Твоя заявка №"+id+" одобрена. Сумма: "+rubles+" ₽ ("+coinLabel+").":"Твоя заявка №"+id+" отклонена. "+coinLabel+" возвращены на баланс.");
      return response({ok:true,status:decision,refunded:decision==="rejected"?item.amount:0});
    }

    if(path==="/api/admin/media/requests"&&method==="GET"){
      await run(db,`CREATE TABLE IF NOT EXISTS media_admin_requests(
        id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,topic TEXT NOT NULL,details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT
      )`);
      const requests=await all(db,"SELECT r.*,u.username FROM media_admin_requests r LEFT JOIN users u ON u.uid=r.uid WHERE r.status='pending' ORDER BY r.id DESC LIMIT 200");
      return response({ok:true,requests});
    }
    if(path==="/api/admin/media/requests/decision"&&method==="POST"){
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||id<1||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const item=await one(db,"SELECT * FROM media_admin_requests WHERE id=? AND status='pending'",id);
      if(!item)return error("Запрос уже обработан или не найден");
      const reason=String(data.reason||"").trim().slice(0,500);
      const title=decision==="approved"?"Запрос администрации одобрен":"Запрос администрации отклонён";
      const message=decision==="approved"
        ?"Твой запрос «"+item.topic+"» одобрен. Все данные можешь посмотреть в личных сообщениях."
        :"Твой запрос «"+item.topic+"» отклонён."+(reason?" Причина: "+reason:"");
      // Не закрываем запрос, если личное сообщение не удалось записать:
      // статус и сообщение фиксируются одной транзакцией D1.
      await ensureNotificationsTable(db);
      const decisionBatch=await db.batch([
        db.prepare("UPDATE media_admin_requests SET status=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(decision,id),
        db.prepare("INSERT INTO messages(sender_uid,receiver_uid,content) SELECT ?,?,? WHERE changes()>0").bind(uid,item.uid,message),
        db.prepare("INSERT INTO notifications(uid,title,body) SELECT ?,?,? WHERE changes()>0").bind(item.uid,title,"Тебе отправлено личное сообщение по запросу «"+item.topic+"».")
      ]);
      if(!decisionBatch?.[0]?.meta?.changes)return error("Запрос уже обработан",409);
      if(decisionBatch?.[1]?.meta?.changes) {
        const link=env?.TELEGRAM_BOT_TOKEN?await one(db,"SELECT chat_id FROM telegram_user_links WHERE uid=?",item.uid).catch(()=>null):null;
        if(link?.chat_id)await sendTelegramMessage(env,link.chat_id,"🔔 GhostPlay\n"+title+"\n\nТебе отправлено личное сообщение по запросу «"+item.topic+"».").catch(()=>null);
      }
      return response({ok:true,status:decision});
    }
    if(path==="/api/admin/media/applications"&&method==="GET"){
      const applications=await all(db,"SELECT a.*,u.username FROM media_applications a JOIN users u ON u.uid=a.uid WHERE a.status='pending' ORDER BY a.id DESC LIMIT 200");
      return response({ok:true,applications});
    }
    if(path==="/api/admin/media/decision"&&method==="POST"){
      const data=await body(request),id=Number(data.id),decision=String(data.decision||"");
      if(!Number.isInteger(id)||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      const a=await one(db,"SELECT * FROM media_applications WHERE id=?",id);
      if(!a||a.status!=="pending")return error("Заявка уже обработана");
      const reason=String(data.reason||"").slice(0,500);
      // Claim the pending application and activate the partner in one batch.
      // Concurrent admin clicks cannot process the same application twice.
      const applicationBatch=await db.batch([
        db.prepare("UPDATE media_applications SET status=?,admin_reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'")
          .bind(decision,decision==="rejected"?reason:null,id),
        db.prepare(`INSERT INTO media_partners(uid,application_id,social_url)
          SELECT ?,?,? WHERE changes()>0 AND ?='approved'
          ON CONFLICT(uid) DO UPDATE SET active=1,social_url=excluded.social_url`)
          .bind(a.uid,id,a.social_url,decision)
      ]);
      if(!applicationBatch?.[0]?.meta?.changes)return error("Заявка уже обработана",409);
      if(decision==="approved")await ensureMediaPartnerCodes(db,a.uid);
      return response({ok:true});
    }
    if(path==="/api/admin/media/partners"&&method==="GET"){
      const partners=await all(db,`SELECT p.uid,u.username,p.social_url,p.active,p.referral_code,
       (SELECT COUNT(*) FROM media_codes c WHERE c.partner_uid=p.uid) total_codes,
       (SELECT COUNT(*) FROM media_codes c WHERE c.partner_uid=p.uid AND c.used=1) used_codes,
       (SELECT COUNT(*) FROM media_referrals r WHERE r.partner_uid=p.uid) referrals
       FROM media_partners p JOIN users u ON u.uid=p.uid ORDER BY p.id DESC`);
      for(const partner of partners){if(Number(partner.active)===1)await ensureMediaPartnerCodes(db,partner.uid);}
      return response({ok:true,partners});
    }
    if(path==="/api/admin/media/submissions"&&method==="GET"){
      await ensureMediaSubmissionTitle(db);
      const submissions=await all(db,"SELECT s.*,u.username FROM media_submissions s JOIN users u ON u.uid=s.uid ORDER BY CASE s.status WHEN 'pending' THEN 0 ELSE 1 END,s.id DESC LIMIT 200");
      return response({ok:true,submissions});
    }
    if(path==="/api/admin/media/submissions/delete"&&method==="POST"){
      const data=await body(request),id=Number(data.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный ID публикации");
      const item=await one(db,"SELECT id FROM media_submissions WHERE id=?",id);
      if(!item)return error("Публикация не найдена",404);
      await run(db,"DELETE FROM media_submissions WHERE id=?",id);
      return response({ok:true});
    }
    if(path==="/api/admin/media/submissions/review"&&method==="POST"){
      const data=await body(request),id=Number(data.id),decision=String(data.decision||""),reward=Math.floor(Number(data.reward||0));
      if(!Number.isInteger(id)||!["approved","rejected"].includes(decision))return error("Некорректное решение");
      if(decision==="approved"&&(!Number.isInteger(reward)||reward<0||reward>500))return error("Награда должна быть от 0 до 500 GC-коинов");
      const item=await one(db,"SELECT * FROM media_submissions WHERE id=?",id);
      if(!item||item.status!=="pending")return error("Публикация уже проверена");
      const reason=String(data.reason||"").slice(0,500);
      // Условное обновление и начисление в одной D1-транзакции:
      // только первый запрос, изменивший pending -> approved, получает право начислить награду.
      const reviewBatch=await db.batch([
        db.prepare("UPDATE media_submissions SET status=?,reward=?,admin_reason=?,reviewed_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'")
          .bind(decision,decision==="approved"?reward:0,decision==="rejected"?reason:null,id),
        db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND ?='approved' AND changes()>0")
          .bind(reward,item.uid,decision),
        db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit',? WHERE changes()>0 AND ?='approved' AND ?>0")
          .bind(item.uid,reward,"Награда GHOSTPLAY MEDIA за публикацию",decision,reward)
      ]);
      if(!reviewBatch?.[0]?.meta?.changes)return error("Публикация уже проверена");
      if(decision==="approved"&&reward>0)await notifyUser(db,env,item.uid,"Начислена награда GHOSTPLAY MEDIA","За публикацию начислено "+reward+" GC-коинов.");
      return response({ok:true});
    }

    if(path==="/api/admin/media/materials"&&method==="GET"){
      const materials=await all(db,"SELECT * FROM media_materials ORDER BY id DESC LIMIT 100");
      return response({ok:true,materials});
    }
    if(path==="/api/admin/media/materials"&&method==="POST"){
      const data=await body(request),title=String(data.title||"").trim().slice(0,120),content=String(data.content||"").trim().slice(0,3000);
      if(!title||!content)return error("Заполни название и содержание материала");
      await run(db,"INSERT INTO media_materials(title,content,created_by) VALUES(?,?,?)",title,content,uid);
      return response({ok:true});
    }
    if(path==="/api/admin/media/materials/delete"&&method==="POST"){
      const data=await body(request),id=Number(data.id);
      if(!Number.isInteger(id)||id<1)return error("Некорректный материал");
      await run(db,"DELETE FROM media_materials WHERE id=?",id);
      return response({ok:true});
    }

    if (path === "/api/admin/ideas" && method === "GET") {
      if (!isAdmin(uid, env)) return error("Недостаточно прав", 403);
      await run(db, "CREATE TABLE IF NOT EXISTS idea_suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const ideas = await all(db, "SELECT i.*, u.username, u.photo_url FROM idea_suggestions i LEFT JOIN users u ON u.uid=i.uid ORDER BY CASE i.status WHEN 'pending' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'added' THEN 2 ELSE 3 END, i.id DESC LIMIT 300");
      return response({ok:true,ideas});
    }
    if (path === "/api/admin/ideas/review" && method === "POST") {
      if (!isAdmin(uid, env)) return error("Недостаточно прав", 403);
      await run(db, "CREATE TABLE IF NOT EXISTS idea_suggestions (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const data = await body(request), id = Number(data.id), status = String(data.status || "");
      if (!Number.isInteger(id) || id < 1) return error("Некорректная идея");
      if (!["in_progress","added","rejected"].includes(status)) return error("Некорректный статус идеи");
      const note = String(data.admin_note || "").trim().slice(0, 500);
      const idea = await one(db, "SELECT uid,title,status FROM idea_suggestions WHERE id=?", id);
      if (!idea) return error("Идея не найдена", 404);
      const result = await run(db, "UPDATE idea_suggestions SET status=?, admin_note=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", status, note, id);
      if (!result.meta?.changes) return error("Идея не найдена", 404);
      if (idea.status !== status && ["added","rejected"].includes(status)) {
        const approved = status === "added";
        const title = approved ? "Твоя идея одобрена!" : "Твоя идея отклонена";
        const message = "Идея: «" + String(idea.title || "").slice(0,100) + "»." + (note ? "\\nКомментарий администрации: " + note : "");
        await notifyUser(db, env, idea.uid, title, message, "applications").catch(() => null);
      }
      return response({ok:true});
    }

    if (path === "/api/admin/support" && method === "GET") {
      if (!isAdmin(uid, env)) return error("Недостаточно прав", 403);
      await run(db, "CREATE TABLE IF NOT EXISTS support_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, contact TEXT NOT NULL DEFAULT '', topic TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const requests = await all(db, "SELECT * FROM support_requests ORDER BY CASE WHEN status='open' THEN 0 ELSE 1 END, id DESC LIMIT 200");
      return response({ok:true,requests});
    }
    if (path === "/api/admin/support/resolve" && method === "POST") {
      if (!isAdmin(uid, env)) return error("Недостаточно прав", 403);
      const data = await body(request), id = Number(data.id);
      if (!Number.isInteger(id) || id < 1) return error("Некорректное обращение");
      await run(db, "UPDATE support_requests SET status='resolved' WHERE id=?", id);
      return response({ok:true});
    }

    if (path === "/api/admin/overview" && method === "GET") {
      const counts = await stats(db);

      const totalCoins = await one(
        db,
        "SELECT COALESCE(SUM(coins), 0) AS total FROM users"
      );

      await run(db,"CREATE TABLE IF NOT EXISTS wallet_withdrawals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT NOT NULL, details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const pending = await one(db,"SELECT COUNT(*) AS count FROM wallet_withdrawals WHERE status='pending'");

      const pendingBP = await one(
        db,
        "SELECT COUNT(*) AS count FROM battlepass_submissions WHERE status = 'pending'"
      );

      return response({
        ok: true,
        ...counts,
        totalCoins: totalCoins?.total || 0,
        pending: pending?.count || 0,
        pendingBattlepass: pendingBP?.count || 0
      });
    }
                if(path==="/api/admin/users/premium-reset"&&method==="POST"){
      if(!isAdmin(uid,env))return error("Недостаточно прав",403);
      const d=await body(request),target=String(d.uid||"").trim();
      if(!target||target===uid)return error("Некорректный пользователь");
      if(d.confirm!=="СБРОС ПАССА")return error("Подтверди сброс Премиум-пасса",400);
      await run(db,"UPDATE users SET is_premium=0,premium_pass=0,pass_tier=0,pass_expires_at=NULL,pass_xp=0,pass_level=1,battlepass_xp=0,battlepass_level=1 WHERE uid=?",target);
      await run(db,"UPDATE media_codes SET used=0,used_by=NULL,used_at=NULL WHERE used_by=?",target);
      return response({ok:true,uid:target});
    }
    if (path === "/api/admin/users/search" && method === "GET") {
      const q = String(url.searchParams.get("q") || "").trim().slice(0, 40);
      if (q.length < 2) return response({ ok: true, users: [] });
      const like = "%" + q + "%";
      const users = await all(db, `
        SELECT uid, email, username, username AS display_name,
          photo_url, created_at, last_seen, is_banned, ban_reason,
          elo, wins, losses, games_played, coins, is_premium
        FROM users
        WHERE username LIKE ? COLLATE NOCASE OR uid LIKE ? COLLATE NOCASE
        ORDER BY username COLLATE NOCASE
        LIMIT 100
      `, like, like);
      return response({ ok: true, users });
    }

    if (path === "/api/admin/users" && method === "GET") {
      const users = await all(db, `
        SELECT uid, email, username, username AS display_name,
          photo_url, created_at, last_seen, is_banned, ban_reason,
          elo, wins, losses, games_played, coins, is_premium
        FROM users
        ORDER BY created_at DESC
      `);

      return response({ ok: true, users });
    }

    if (path === "/api/admin/ban" && method === "POST") {
      const data = await body(request);
      const target = String(data.uid || "");
      const banned = data.banned !== false && data.action !== "unban";
      const reason = String(data.reason || "Нарушение правил");

      if (!target || target === uid) {
        return error("Некорректный игрок");
      }

      await run(
        db,
        "UPDATE users SET is_banned = ?, ban_reason = ? WHERE uid = ?",
        banned ? 1 : 0,
        banned ? reason : null,
        target
      );

      return response({ ok: true });
    }

    if (path === "/api/admin/wallet/credit" && method === "POST") {
      const data = await body(request);
      const target = String(data.uid || "");
      const amount = Math.floor(Number(data.amount));

      if (!target) return error("Укажи UID игрока");

      if (
        !Number.isInteger(amount) ||
        amount <= 0 ||
        amount > 1000000
      ) {
        return error("Некорректная сумма");
      }

      const targetUser = await one(
        db,
        "SELECT uid FROM users WHERE uid = ?",
        target
      );

      if (!targetUser) return error("Игрок не найден");

      await addCoins(
        db,
        target,
        amount,
        String(data.description || "Начисление администратором"),
        "credit",
        env
      );

      return response({ ok: true });
    }

    if (path === "/api/admin/wallet/debit" && method === "POST") {
      const data = await body(request);
      const target = String(data.uid || "").trim();
      const amount = Math.floor(Number(data.amount));

      if (!target) return error("Укажи UID игрока");

      if (
        !Number.isInteger(amount) ||
        amount <= 0 ||
        amount > 1000000
      ) {
        return error("Некорректная сумма");
      }

      const description = String(
        data.description || "Списание администратором"
      ).slice(0, 250);

      // Списание баланса и история — одна D1-транзакция.
      const debitBatch = await db.batch([
        db.prepare("UPDATE users SET coins = coins - ? WHERE uid = ? AND coins >= ?")
          .bind(amount, target, amount),
        db.prepare(`
          INSERT INTO transactions (uid, amount, type, description)
          SELECT ?, ?, 'debit', ? WHERE changes() > 0
        `).bind(target, -amount, description)
      ]);

      if (!debitBatch?.[0]?.meta?.changes) {
        const targetUser = await one(db, "SELECT coins FROM users WHERE uid = ?", target);
        if (!targetUser) return error("Игрок не найден");
        return error("Недостаточно GC-коинов на балансе игрока");
      }

      return response({
        ok: true,
        debited: amount
      });
    }

    if (path === "/api/admin/home-banner" && method === "GET") {
      await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
      const rows = await all(db, "SELECT setting_key, setting_value FROM ghostplay_settings WHERE setting_key IN ('home_banner_image','home_banner_url','home_banner_active')");
      const settings = Object.fromEntries(rows.map(row => [row.setting_key, row.setting_value]));
      return response({ok:true,image_url:settings.home_banner_image||"",link_url:settings.home_banner_url||"",active:settings.home_banner_active==="1"});
    }

    if (path === "/api/admin/home-banner" && method === "POST") {
      const data = await body(request);
      const link = String(data.link_url||"").trim().slice(0,1000);
      const active = data.active === true;
      const image = String(data.image_data||"");
      if (!link) return error("Укажи ссылку, куда должен вести баннер.");
      let parsedLink;try{parsedLink=new URL(link);}catch(e){return error("Укажи корректную ссылку.");}
      if (!["https:","http:"].includes(parsedLink.protocol)) return error("Ссылка должна начинаться с https:// или http://.");
      await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
      const existing = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='home_banner_image'");
      if (image && (image.length > 2500000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(image))) return error("Изображение не подходит или слишком большое. Выбери JPEG-фото.");
      if (!image && !existing?.setting_value) return error("Сначала загрузи изображение баннера.");
      await db.batch([
        ...(image ? [db.prepare("INSERT INTO ghostplay_settings(setting_key,setting_value) VALUES('home_banner_image',?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value").bind(image)] : []),
        db.prepare("INSERT INTO ghostplay_settings(setting_key,setting_value) VALUES('home_banner_url',?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value").bind(link),
        db.prepare("INSERT INTO ghostplay_settings(setting_key,setting_value) VALUES('home_banner_active',?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value").bind(active?"1":"0")
      ]);
      return response({ok:true,active});
    }

    if (path === "/api/admin/news" && method === "GET") {
      const news = await all(db, "SELECT id, title, content, image_url, author, active, created_at FROM news ORDER BY id DESC LIMIT 100");
      return response({ ok: true, news });
    }

    if (path === "/api/admin/news" && method === "POST") {
      const data = await body(request);
      const title = String(data.title || "").trim().slice(0, 120);
      const content = String(data.content || data.body || "").trim().slice(0, 5000);
      const image = String(data.image_data || "");
      if (!title || !content) return error("Заполни заголовок и текст");
      if (image && (image.length > 1500000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) return error("Фото новости должно быть JPG, PNG или WebP и не превышать 1,5 МБ после сжатия");
      await run(db, "INSERT INTO news (title, content, author, image_url, active) VALUES (?, ?, ?, ?, 1)", title, content, user.username, image || null);
      return response({ ok: true });
    }

    if (path === "/api/admin/news/update" && method === "POST") {
      const data = await body(request), id = Number(data.id);
      const title = String(data.title || "").trim().slice(0, 120);
      const content = String(data.content || "").trim().slice(0, 5000);
      const image = String(data.image_data || "");
      if (!Number.isInteger(id) || id < 1) return error("Некорректная новость");
      if (!title || !content) return error("Заполни заголовок и текст");
      if (image && (image.length > 1500000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) return error("Фото новости должно быть JPG, PNG или WebP и не превышать 1,5 МБ после сжатия");
      const result = await run(db, image
        ? "UPDATE news SET title=?,content=?,image_url=? WHERE id=?"
        : "UPDATE news SET title=?,content=? WHERE id=?",
        ...(image ? [title,content,image,id] : [title,content,id]));
      if (!result.meta?.changes) return error("Новость не найдена",404);
      return response({ok:true});
    }

    if (path === "/api/admin/news/comments/delete" && method === "POST") {
      await ensureNewsEngagement(db);
      const data = await body(request), id = Number(data.id);
      if (!Number.isInteger(id) || id < 1) return error("Некорректный комментарий");
      const exists = await one(db,"SELECT id FROM news_comments WHERE id=?",id);
      if (!exists) return error("Комментарий не найден",404);
      await db.batch([
        db.prepare("DELETE FROM news_comment_reactions WHERE comment_id=?").bind(id),
        db.prepare("DELETE FROM news_comments WHERE id=?").bind(id)
      ]);
      return response({ok:true});
    }

    if (path === "/api/admin/news/deactivate" && method === "POST") {
      const data = await body(request);
      const id = Number(data.id);
      if (!Number.isInteger(id) || id < 1) return error("Некорректная новость");
      const result = await run(db, "UPDATE news SET active = 0 WHERE id = ?", id);
      if (!result.meta?.changes) return error("Новость не найдена");
      return response({ ok: true });
    }

    if (path === "/api/admin/news/delete" && method === "POST") {
      const data = await body(request);
      const id = Number(data.id);
      if (!Number.isInteger(id) || id < 1) return error("Некорректная новость");
      await ensureNewsEngagement(db);
      const exists = await one(db,"SELECT id FROM news WHERE id=?",id);
      if (!exists) return error("Новость не найдена");
      await db.batch([
        db.prepare("DELETE FROM news_comment_reactions WHERE comment_id IN (SELECT id FROM news_comments WHERE news_id=?)").bind(id),
        db.prepare("DELETE FROM news_comments WHERE news_id=?").bind(id),
        db.prepare("DELETE FROM news_reactions WHERE news_id=?").bind(id),
        db.prepare("DELETE FROM news_likes WHERE news_id=?").bind(id),
        db.prepare("DELETE FROM news WHERE id=?").bind(id)
      ]);
      return response({ ok: true });
    }

    if (path === "/api/admin/battlepass/settings" && method === "GET") {
      await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
      await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_open','1')");
      await run(db, "INSERT OR IGNORE INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_opens_at','')");
      const state = await all(db, "SELECT setting_key,setting_value FROM ghostplay_settings WHERE setting_key IN ('battlepass_open','battlepass_opens_at')");
      const values = Object.fromEntries(state.map(x=>[x.setting_key,x.setting_value]));
      return response({ok:true,isOpen:values.battlepass_open !== "0",opensAt:values.battlepass_opens_at || ""});
    }
    if (path === "/api/admin/battlepass/settings" && method === "POST") {
      const data = await body(request);
      const isOpen = data.is_open === true;
      let opensAt = String(data.opens_at || "").trim();
      if (opensAt && (!Number.isFinite(Date.parse(opensAt)) || opensAt.length > 40)) return error("Укажи корректную дату и время открытия");
      // A past date is not a valid future schedule. When an admin closes the pass,
      // discard stale/expired dates so the public GET endpoint cannot reopen it again.
      if (!isOpen && (!opensAt || Date.parse(opensAt) <= Date.now())) opensAt = "";
      await run(db, "CREATE TABLE IF NOT EXISTS ghostplay_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL DEFAULT '')");
      const previous = await one(db, "SELECT setting_value FROM ghostplay_settings WHERE setting_key='battlepass_open'");
      const wasOpen = previous?.setting_value !== "0";
      await run(db, "INSERT INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_open',?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value", isOpen ? "1" : "0");
      await run(db, "INSERT INTO ghostplay_settings(setting_key,setting_value) VALUES('battlepass_opens_at',?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value", opensAt);
      if (wasOpen !== isOpen) {
        if (isOpen) {
          await notifyAllTelegram(db, env, "Battle Pass открыт!", "Battle Pass снова доступен! Заходи в GhostPlay, выполняй задания и продвигайся по уровням.");
        } else {
          await notifyAllTelegram(db, env, "Battle Pass закрыт", "Текущий Battle Pass закрыт. Выполнение заданий и отправка результатов временно недоступны.");
        }
      }
      return response({ok:true,isOpen,opensAt});
    }

    if (path === "/api/admin/battlepass/tasks" && method === "GET") {
      const tasks = await all(
        db,
        "SELECT * FROM battlepass_tasks WHERE active = 1 AND datetime(created_at) > datetime('now', '-24 hours') ORDER BY id DESC"
      );

      return response({ ok: true, tasks });
    }

    if (path === "/api/admin/battlepass/tasks" && method === "POST") {
      const data = await body(request);
      const title = String(data.title || "").trim();
      const description = String(data.description || "").trim();
      const track = data.track === "premium" ? "premium" : "free";
      const reward = track === "premium" ? 10 : 5;
      const dailyLimit = track === "premium" ? 1 : 2;
      if (!title) return error("Укажи название задания");
      // Enforce the agreed daily track limits in the INSERT itself, so
      // simultaneous admin submissions cannot exceed 2 free / 1 premium task.
      const result = await run(db, `
        INSERT INTO battlepass_tasks (title, description, reward, active, track)
        SELECT ?, ?, ?, 1, ?
        WHERE (SELECT COUNT(*) FROM battlepass_tasks
          WHERE track=? AND datetime(created_at)>datetime('now','-24 hours')) < ?
      `, title, description, reward, track, track, dailyLimit);
      if (!result.meta?.changes) {
        return error(track === "premium"
          ? "Лимит премиум-заданий на последние 24 часа уже достигнут (1)."
          : "Лимит бесплатных заданий на последние 24 часа уже достигнут (2).", 409);
      }

      return response({
        ok: true,
        id: result.meta?.last_row_id
      });
    }

    if (path === "/api/admin/battlepass/tasks/deactivate" && method === "POST") {
      const data = await body(request);
      const id = Number(data.id);
      if (!Number.isInteger(id) || id < 1) return error("Некорректное задание");
      const result = await run(db, "UPDATE battlepass_tasks SET active = 0 WHERE id = ?", id);
      if (!result.meta?.changes) return error("Задание не найдено");
      return response({ ok: true });
    }

    if (
      path === "/api/admin/battlepass/submissions" &&
      method === "GET"
    ) {
      const submissions = await all(db, `
        SELECT s.*, t.title, t.description, t.reward,
          u.username, u.email
        FROM battlepass_submissions s
        JOIN battlepass_tasks t ON t.id = s.task_id
        JOIN users u ON u.uid = s.uid
        WHERE s.status = 'pending'
        ORDER BY s.id DESC
        LIMIT 300
      `);

      return response({ ok: true, submissions });
    }

    if (
      path === "/api/admin/battlepass/submissions" &&
      method === "POST"
    ) {
      const data = await body(request);
      const id = Number(data.id || data.submission_id);
      const decision = String(data.decision || data.status || "");
      const reason = String(data.reason || data.admin_reason || "");

      if (!Number.isInteger(id)) {
        return error("Некорректная заявка");
      }

      if (!["approved", "rejected"].includes(decision)) {
        return error("Некорректное решение");
      }

      const submission = await one(db, `
        SELECT s.*, t.track, CASE WHEN COALESCE(t.track,'free')='premium' THEN 10 ELSE 5 END AS reward
        FROM battlepass_submissions s
        JOIN battlepass_tasks t ON t.id = s.task_id
        WHERE s.id = ?
      `, id);

      if (!submission || submission.status !== "pending") {
        return error("Заявка уже обработана");
      }

      // Решение и награда фиксируются атомарно: нельзя получить одобренный статус
      // без начисления GC или начислить награду повторным запросом.
      const taskReviewBatch = await db.batch([
        db.prepare(`
          UPDATE battlepass_submissions
          SET status = ?, admin_reason = ?
          WHERE id = ? AND status = 'pending'
        `).bind(decision, reason, id),
        db.prepare(`
          UPDATE users SET coins = coins + ?
          WHERE uid = ? AND ? = 'approved' AND changes() > 0
        `).bind(submission.reward, submission.uid, decision),
        db.prepare(`
          INSERT INTO transactions(uid, amount, type, description)
          SELECT ?, ?, 'credit', ?
          WHERE changes() > 0 AND ? = 'approved' AND ? > 0
        `).bind(submission.uid, submission.reward, "Награда за задание Battle Pass", decision, submission.reward)
      ]);

      if (!taskReviewBatch?.[0]?.meta?.changes) {
        return error("Заявка уже обработана");
      }

      const taskInfo = await one(db, "SELECT title FROM battlepass_tasks WHERE id = ?", submission.task_id);
      const notificationTitle = decision === "approved" ? "Задание Battle Pass одобрено" : "Задание Battle Pass отклонено";
      const notificationBody = decision === "approved"
        ? "Твоё выполнение задания «" + (taskInfo?.title || "Battle Pass") + "» принято. Начислено: " + Number(submission.reward || 0) + " GC-коинов."
        : "Твоё выполнение задания «" + (taskInfo?.title || "Battle Pass") + "» отклонено." + (reason.trim() ? " Причина: " + reason.trim() : " Проверь требования задания.");

      await notifyUser(db,env,submission.uid,notificationTitle,notificationBody);

      // Автоматически выдаём награды за контрольные отметки 10, 20 и 30 уровней.
      if (decision === "approved") {
        await run(db, "CREATE TABLE IF NOT EXISTS battlepass_level_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, level INTEGER NOT NULL, track TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(uid, level, track))");
        const track = submission.track === "premium" ? "premium" : "free";
        const trackProgress = await one(db, `SELECT COUNT(*) AS count FROM battlepass_submissions s JOIN battlepass_tasks t ON t.id=s.task_id WHERE s.uid=? AND s.status='approved' AND COALESCE(t.track,'free')=?`, submission.uid, track);
        const reachedXp = Number(trackProgress?.count||0) * (track==="premium"?10:5);
        const milestoneRewards = track==="premium"?{10:20,20:40,30:60}:{10:10,20:20,30:30};
        await ensureNotificationsTable(db);
        for (const milestone of [10,20,30]) {
          if (reachedXp < milestone * 10) continue;
          const amount = milestoneRewards[milestone];
          const description = "Награда Battle Pass: " + milestone + " уровень (" + (track==="premium"?"Premium":"Бесплатный") + ")";
          const milestoneBatch = await db.batch([
            db.prepare("INSERT OR IGNORE INTO battlepass_level_claims(uid,level,track) VALUES(?,?,?)").bind(submission.uid,milestone,track),
            db.prepare("UPDATE users SET coins=coins+? WHERE uid=? AND changes()>0").bind(amount,submission.uid),
            db.prepare("INSERT INTO transactions(uid,amount,type,description) SELECT ?,?,'credit',? WHERE changes()>0").bind(submission.uid,amount,description)
          ]);
          if (!milestoneBatch?.[0]?.meta?.changes) continue;
          if (milestoneBatch[1]?.meta?.changes) {
            await notifyUser(db,env,submission.uid,"Новая награда Battle Pass!","Ты достиг " + milestone + " уровня " + (track==="premium"?"Premium":"бесплатного") + " пропуска! На баланс начислено " + amount + " GC-коинов.");
          }
        }
      }

      return response({
        ok: true,
        reward: decision === "approved" ? submission.reward : 0
      });
    }

    if (path === "/api/admin/battlepass/premium" && method === "POST") {
      const data = await body(request);
      const target = String(data.uid || "");
      const enabled = data.enabled !== false && data.premium !== false;

      const targetUser = await one(
        db,
        "SELECT uid FROM users WHERE uid = ?",
        target
      );

      if (!targetUser) return error("Игрок не найден");

      await run(
        db,
        "UPDATE users SET is_premium = ? WHERE uid = ?",
        enabled ? 1 : 0,
        target
      );

      return response({
        ok: true,
        premium: enabled
      });
    }

    return error("Административный маршрут не найден", 404);
  }

  return error("Маршрут не найден", 404);
}

export default {
  async fetch(request, env) {
    let result;
    try {
      result = await handle(request, env);
    } catch (e) {
      console.error("GhostPlay:", e);
      result = response({
        ok: false,
        error: "Внутренняя ошибка сервера"
      }, 500);
    }

    // Apply CORS for the actual request origin to every response, including
    // errors and redirects. Some route-level error helpers do not receive
    // the Request and otherwise fall back to the primary domain.
    const headers = new Headers(result.headers);
    headers.delete("Access-Control-Allow-Origin");
    for (const [name, value] of Object.entries(corsHeaders(request))) {
      // Preserve the per-document nonce policy added to HTML asset responses.
      if (name.toLowerCase() === "content-security-policy" && headers.has(name)) continue;
      headers.set(name, value);
    }

    return new Response(result.body, {
      status: result.status,
      statusText: result.statusText,
      headers
    });
  }
};
