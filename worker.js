
const ADMIN_EMAIL = "ngrebnev45@gmail.com";
const ONLINE_SECONDS = 90;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Content-Type": "application/json; charset=utf-8"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}

function error(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (!token) throw new Error("Сначала войдите через Google");

  if (!env.FIREBASE_API_KEY) {
    throw new Error("На сервере не настроен FIREBASE_API_KEY");
  }

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: token })
    }
  );

  const data = await response.json();
  const account = data.users?.[0];

  if (!response.ok || !account) {
    throw new Error("Сессия истекла. Войдите снова");
  }

  if (account.disabled) throw new Error("Аккаунт отключён");

  const email = (account.email || "").toLowerCase();

  return {
    uid: account.localId,
    email,
    name: account.displayName || email.split("@")[0],
    photo: account.photoUrl || ""
  };
}

async function ensureUser(db, user) {
  const now = Math.floor(Date.now() / 1000);

  await db.prepare(`
    INSERT INTO users
      (uid, email, username, photo_url, created_at, last_seen)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(uid) DO UPDATE SET
      email = excluded.email,
      username = excluded.username,
      photo_url = excluded.photo_url,
      last_seen = excluded.last_seen
  `).bind(
    user.uid, user.email, user.name, user.photo, now, now
  ).run();

  const account = await db.prepare(
    "SELECT is_banned, ban_reason FROM users WHERE uid = ?"
  ).bind(user.uid).first();

  if (account?.is_banned) {
    throw new Error(account.ban_reason || "Ваш аккаунт заблокирован");
  }
}

async function requireAdmin(user) {
  if (user.email !== ADMIN_EMAIL) {
    throw new Error("Доступ запрещён. Нужны права администратора");
  }
}

async function stats(env) {
  const now = Math.floor(Date.now() / 1000);

  const result = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS total FROM users"),
    env.DB.prepare(
      "SELECT COUNT(*) AS total FROM users WHERE last_seen >= ?"
    ).bind(now - ONLINE_SECONDS)
  ]);

  return {
    registered: result[0].results[0]?.total || 0,
    online: result[1].results[0]?.total || 0
  };
}

async function route(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/me" && method === "GET") {
    const profile = await env.DB.prepare(
      "SELECT * FROM users WHERE uid = ?"
    ).bind(user.uid).first();

    return json({ ok: true, user: profile });
  }

  if (path === "/api/heartbeat" && method === "POST") {
    const now = Math.floor(Date.now() / 1000);

    await env.DB.prepare(
      "UPDATE users SET last_seen = ? WHERE uid = ?"
    ).bind(now, user.uid).run();

    return json({ ok: true });
  }

  if (path === "/api/profile" && method === "GET") {
    const profile = await env.DB.prepare(`
      SELECT uid, username, photo_url, elo, wins, losses,
             games_played, created_at
      FROM users WHERE uid = ?
    `).bind(user.uid).first();

    return json({ ok: true, profile });
  }

  if (path === "/api/profile" && method === "POST") {
    const body = await request.json();
    const username = String(body.username || "").trim();

    if (username.length < 2 || username.length > 24) {
      return error("Никнейм должен содержать от 2 до 24 символов");
    }

    await env.DB.prepare(
      "UPDATE users SET username = ? WHERE uid = ?"
    ).bind(username, user.uid).run();

    return json({ ok: true });
  }

  if (path === "/api/wallet" && method === "GET") {
    const account = await env.DB.prepare(
      "SELECT coins FROM users WHERE uid = ?"
    ).bind(user.uid).first();

    const transactions = await env.DB.prepare(`
      SELECT id, type, amount, description, created_at
      FROM transactions
      WHERE uid = ?
      ORDER BY created_at DESC LIMIT 50
    `).bind(user.uid).all();

    return json({
      ok: true,
      coins: account?.coins || 0,
      transactions: transactions.results || []
    });
  }

  if (path === "/api/news" && method === "GET") {
    const items = await env.DB.prepare(
      "SELECT * FROM news ORDER BY created_at DESC LIMIT 50"
    ).all();

    return json({ ok: true, news: items.results || [] });
  }

  if (path === "/api/leaderboard" && method === "GET") {
    const items = await env.DB.prepare(`
      SELECT username, photo_url, elo, wins, games_played
      FROM users
      WHERE is_banned = 0
      ORDER BY elo DESC LIMIT 100
    `).all();

    return json({ ok: true, players: items.results || [] });
  }

  if (path === "/api/matches/join" && method === "POST") {
    const body = await request.json();
    const mode = String(body.mode || "");

    if (!["1v1", "2v2"].includes(mode)) {
      return error("Неверный режим игры");
    }

    const player = await env.DB.prepare(
      "SELECT elo FROM users WHERE uid = ?"
    ).bind(user.uid).first();

    await env.DB.prepare(`
      INSERT INTO match_queue (uid, mode, joined_at, elo)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(uid) DO UPDATE SET
        mode = excluded.mode,
        joined_at = excluded.joined_at,
        elo = excluded.elo
    `).bind(
      user.uid, mode, Math.floor(Date.now() / 1000),
      player?.elo || 1000
    ).run();

    return json({
      ok: true,
      message: "Вы добавлены в очередь поиска соперников"
    });
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await env.DB.prepare(
      "DELETE FROM match_queue WHERE uid = ?"
    ).bind(user.uid).run();

    return json({ ok: true });
  }

  if (path === "/api/clans" && method === "GET") {
    const clans = await env.DB.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM clan_members m
         WHERE m.clan_id = c.id) AS members
      FROM clans c ORDER BY members DESC
    `).all();

    return json({ ok: true, clans: clans.results || [] });
  }

  if (path === "/api/clans" && method === "POST") {
    const body = await request.json();
    const name = String(body.name || "").trim();
    const tag = String(body.tag || "").trim().toUpperCase();

    if (name.length < 3 || name.length > 30) {
      return error("Название клана: от 3 до 30 символов");
    }

    if (!/^[A-Z0-9]{2,6}$/.test(tag)) {
      return error("Тег должен содержать 2–6 латинских букв или цифр");
    }

    try {
      const result = await env.DB.prepare(`
        INSERT INTO clans (name, tag, owner_uid, created_at)
        VALUES (?, ?, ?, ?)
      `).bind(
        name, tag, user.uid, Math.floor(Date.now() / 1000)
      ).run();

      await env.DB.prepare(`
        INSERT INTO clan_members (clan_id, uid, role, joined_at)
        VALUES (?, ?, 'owner', ?)
      `).bind(
        result.meta.last_row_id, user.uid,
        Math.floor(Date.now() / 1000)
      ).run();

      return json({ ok: true, id: result.meta.last_row_id });
    } catch {
      return error("Такое название или тег уже заняты");
    }
  }

  if (path === "/api/friends" && method === "GET") {
    const friends = await env.DB.prepare(`
      SELECT u.uid, u.username, u.photo_url, u.elo, f.status
      FROM friends f
      JOIN users u ON u.uid =
        CASE WHEN f.uid = ? THEN f.friend_uid ELSE f.uid END
      WHERE (f.uid = ? OR f.friend_uid = ?)
    `).bind(user.uid, user.uid, user.uid).all();

    return json({ ok: true, friends: friends.results || [] });
  }

  if (path === "/api/messages" && method === "GET") {
    const other = url.searchParams.get("uid");
    if (!other) return error("Не указан собеседник");

    const messages = await env.DB.prepare(`
      SELECT * FROM messages
      WHERE (sender_uid = ? AND receiver_uid = ?)
         OR (sender_uid = ? AND receiver_uid = ?)
      ORDER BY created_at DESC LIMIT 100
    `).bind(user.uid, other, other, user.uid).all();

    return json({ ok: true, messages: messages.results || [] });
  }

  if (path === "/api/messages" && method === "POST") {
    const body = await request.json();
    const receiver = String(body.receiver_uid || "");
    const message = String(body.body || "").trim();

    if (!receiver || !message || message.length > 1000) {
      return error("Проверьте текст сообщения");
    }

    await env.DB.prepare(`
      INSERT INTO messages (sender_uid, receiver_uid, body, created_at)
      VALUES (?, ?, ?, ?)
    `).bind(
      user.uid, receiver, message, Math.floor(Date.now() / 1000)
    ).run();

    return json({ ok: true });
  }

  if (path === "/api/battlepass" && method === "GET") {
    const tasks = await env.DB.prepare(`
      SELECT t.*,
        s.status AS my_status,
        s.admin_reason
      FROM battlepass_tasks t
      LEFT JOIN battlepass_submissions s
        ON s.task_id = t.id AND s.uid = ?
      WHERE t.active = 1
      ORDER BY t.id DESC
    `).bind(user.uid).all();

    return json({ ok: true, tasks: tasks.results || [] });
  }

  if (path === "/api/admin/overview" && method === "GET") {
    await requireAdmin(user);

    const counts = await env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS total FROM users"),
      env.DB.prepare("SELECT COUNT(*) AS total FROM withdrawals WHERE status='pending'"),
      env.DB.prepare("SELECT COUNT(*) AS total FROM battlepass_submissions WHERE status='pending'"),
      env.DB.prepare("SELECT COUNT(*) AS total FROM matches")
    ]);

    return json({
      ok: true,
      registered: counts[0].results[0].total,
      pendingWithdrawals: counts[1].results[0].total,
      pendingTasks: counts[2].results[0].total,
      matches: counts[3].results[0].total
    });
  }

  if (path === "/api/admin/users" && method === "GET") {
    await requireAdmin(user);

    const result = await env.DB.prepare(`
      SELECT uid, email, username, coins, elo, is_banned, created_at, last_seen
      FROM users ORDER BY created_at DESC LIMIT 200
    `).all();

    return json({ ok: true, users: result.results || [] });
  }

  if (path === "/api/admin/ban" && method === "POST") {
    await requireAdmin(user);

    const body = await request.json();
    const target = String(body.uid || "");
    const banned = body.banned ? 1 : 0;
    const reason = String(body.reason || "Нарушение правил").slice(0, 300);

    if (!target || target === user.uid) {
      return error("Нельзя заблокировать этот аккаунт");
    }

    await env.DB.prepare(`
      UPDATE users SET is_banned = ?, ban_reason = ?
      WHERE uid = ?
    `).bind(banned, banned ? reason : "", target).run();

    await env.DB.prepare(`
      INSERT INTO admin_logs (admin_uid, action, target_uid, details, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      user.uid, banned ? "ban" : "unban", target, reason,
      Math.floor(Date.now() / 1000)
    ).run();

    return json({ ok: true });
  }

  if (path === "/api/admin/wallet/credit" && method === "POST") {
    await requireAdmin(user);

    const body = await request.json();
    const target = String(body.uid || "");
    const amount = Number(body.amount);
    const description = String(body.description || "Начисление администратора");

    if (!target || !Number.isSafeInteger(amount) || amount < 1 || amount > 100000) {
      return error("Некорректная сумма");
    }

    const id = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000);

    try {
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE users SET coins = coins + ? WHERE uid = ?
        `).bind(amount, target),
        env.DB.prepare(`
          INSERT INTO transactions
            (id, uid, type, amount, description, created_at)
          VALUES (?, ?, 'credit', ?, ?, ?)
        `).bind(id, target, amount, description, now),
        env.DB.prepare(`
          INSERT INTO admin_logs
            (admin_uid, action, target_uid, details, created_at)
          VALUES (?, 'credit', ?, ?, ?)
        `).bind(user.uid, target, `${amount} GC`, now)
      ]);
    } catch {
      return error("Не удалось начислить GC");
    }

    return json({ ok: true });
  }

  if (path === "/api/admin/news" && method === "POST") {
    await requireAdmin(user);

    const body = await request.json();
    const title = String(body.title || "").trim();
    const content = String(body.body || "").trim();

    if (!title || !content || title.length > 120 || content.length > 10000) {
      return error("Проверьте заголовок и текст новости");
    }

    await env.DB.prepare(`
      INSERT INTO news (title, body, created_at, author)
      VALUES (?, ?, ?, ?)
    `).bind(
      title, content, Math.floor(Date.now() / 1000), user.email
    ).run();

    return json({ ok: true });
  }

  return error("Такого API-адреса пока нет", 404);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    const url = new URL(request.url);

    if (url.pathname === "/api/stats" && request.method === "GET") {
      try {
        return json({ ok: true, ...(await stats(env)) });
      } catch {
        return error("Не удалось получить статистику", 500);
      }
    }

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS
        ? env.ASSETS.fetch(request)
        : error("Не подключены файлы сайта", 503);
    }

    try {
      if (!env.DB) return error("Не подключена база данных D1", 503);

      const user = await authenticate(request, env);
      await ensureUser(env.DB, user);

      return await route(request, env, user);
    } catch (e) {
      const message = e.message || "Ошибка сервера";
      const status = message.includes("Доступ запрещён") ? 403 : 400;
      return error(message, status);
    }
  }
};
