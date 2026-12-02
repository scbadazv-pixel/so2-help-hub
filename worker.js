const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization"
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });

const error = (message, status = 400) => json({ ok: false, error: message }, status);

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function adminUIDs(env) {
  return String(env.ADMIN_UIDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);
}

function isAdmin(uid, env) {
  return adminUIDs(env).includes(uid);
}

function now() {
  return new Date().toISOString();
}

function usernameFromEmail(email) {
  if (!email) return "Игрок";
  return email.split("@")[0].slice(0, 24) || "Игрок";
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (!token) return null;
  if (!env.FIREBASE_API_KEY) throw new Error("FIREBASE_API_KEY не настроен");

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: token })
    }
  );

  if (!response.ok) return null;

  const data = await response.json();
  const user = data.users?.[0];

  if (!user?.localId) return null;

  return {
    uid: user.localId,
    email: user.email || "",
    name: user.displayName || "",
    photo: user.photoUrl || ""
  };
}

async function ensureUser(db, user) {
  const username = user.name || usernameFromEmail(user.email);

  await db.prepare(`
    INSERT INTO users (uid, email, username, photo_url, last_seen)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(uid) DO UPDATE SET
      email = excluded.email,
      photo_url = COALESCE(excluded.photo_url, users.photo_url),
      last_seen = CURRENT_TIMESTAMP
  `).bind(user.uid, user.email, username, user.photo).run();

  const result = await db.prepare(`
    SELECT * FROM users WHERE uid = ?
  `).bind(user.uid).first();

  return result;
}

async function requireUser(request, env) {
  const identity = await authenticate(request, env);
  if (!identity) return { response: error("Не авторизован", 401) };

  const user = await ensureUser(env.DB, identity);

  if (user.is_banned) {
    return {
      response: error(user.ban_reason || "Аккаунт заблокирован", 403)
    };
  }

  return { identity, user };
}

async function requireAdmin(request, env) {
  const auth = await requireUser(request, env);
  if (auth.response) return auth;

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
  return db.prepare(sql).bind(...values).run();
}

function publicUser(user) {
  return {
    uid: user.uid,
    username: user.username,
    display_name: user.username,
    email: user.email,
    photo_url: user.photo_url,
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
  const registered = await one(db, `
    SELECT COUNT(*) AS count FROM users
  `);

  const online = await one(db, `
    SELECT COUNT(*) AS count
    FROM users
    WHERE last_seen >= datetime('now', '-90 seconds')
      AND is_banned = 0
  `);

  const matches = await one(db, `
    SELECT COUNT(*) AS count FROM matches
  `);

  return {
    registered: registered?.count || 0,
    users: registered?.count || 0,
    online: online?.count || 0,
    matches: matches?.count || 0
  };
}

async function addCoins(db, uid, amount, description, type = "credit") {
  amount = Math.floor(Number(amount));

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Некорректная сумма");
  }

  await db.batch([
    db.prepare(`
      UPDATE users SET coins = coins + ? WHERE uid = ?
    `).bind(amount, uid),

    db.prepare(`
      INSERT INTO transactions (uid, amount, type, description)
      VALUES (?, ?, ?, ?)
    `).bind(uid, amount, type, description || "Начисление Ghost Coins")
  ]);
}

async function debitCoins(db, uid, amount, description, type = "debit") {
  amount = Math.floor(Number(amount));

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Некорректная сумма");
  }

  const result = await run(db, `
    UPDATE users
    SET coins = coins - ?
    WHERE uid = ? AND coins >= ?
  `, amount, uid, amount);

  if (!result.meta?.changes) {
    throw new Error("Недостаточно Ghost Coins");
  }

  await run(db, `
    INSERT INTO transactions (uid, amount, type, description)
    VALUES (?, ?, ?, ?)
  `, uid, -amount, type, description || "Списание Ghost Coins");
}

async function adminLog(db, adminUID, action, targetUID = null, details = "") {
  await run(db, `
    INSERT INTO admin_logs (admin_uid, action, target_uid, details)
    VALUES (?, ?, ?, ?)
  `, adminUID, action, targetUID, details);
}

async function handle(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (!env.DB) return error("D1 binding DB не настроен", 500);

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;
  const db = env.DB;

  // Публичная проверка сервера
  if (path === "/api/health" && method === "GET") {
    return json({
      ok: true,
      service: "GhostPlay",
      firebaseConfigured: !!env.FIREBASE_API_KEY,
      databaseConfigured: !!env.DB,
      projectConfigured: !!env.FIREBASE_PROJECT_ID
    });
  }

  if (path === "/api/stats" && method === "GET") {
    return json({ ok: true, ...(await stats(db)) });
  }

  // Все остальные маршруты требуют авторизации
  const auth = await requireUser(request, env);
  if (auth.response) return auth.response;

  const { identity, user } = auth;
  const uid = identity.uid;

  // Обновление активности
  if (path === "/api/heartbeat" && method === "POST") {
    await run(db, `
      UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE uid = ?
    `, uid);

    return json({ ok: true });
  }

  // Текущий пользователь
  if (path === "/api/me" && method === "GET") {
    return json({
      ok: true,
      user: publicUser(user),
      isAdmin: isAdmin(uid, env),
      is_admin: isAdmin(uid, env)
    });
  }

  // Профиль
  if (path === "/api/profile" && method === "POST") {
    const body = await readBody(request);
    const username = String(
      body.username || body.displayName || body.display_name || ""
    ).trim();

    if (username.length < 2 || username.length > 24) {
      return error("Имя должно содержать от 2 до 24 символов");
    }

    await run(db, `
      UPDATE users SET username = ? WHERE uid = ?
    `, username, uid);

    const updated = await one(db, `
      SELECT * FROM users WHERE uid = ?
    `, uid);

    return json({ ok: true, user: publicUser(updated) });
  }

  // Кошелёк и история операций
  if (path === "/api/wallet" && method === "GET") {
    const transactions = await all(db, `
      SELECT id, amount, type, description, created_at
      FROM transactions
      WHERE uid = ?
      ORDER BY id DESC
      LIMIT 100
    `, uid);

    return json({
      ok: true,
      balance: user.coins,
      coins: user.coins,
      wallet: { balance: user.coins, coins: user.coins },
      transactions: transactions.map(t => ({
        ...t,
        kind: t.type,
        status: "completed",
        note: t.description
      }))
    });
  }

  // Вывод средств
  if (path === "/api/withdrawals" && method === "GET") {
    const withdrawals = await all(db, `
      SELECT id, amount, method, details, status, created_at
      FROM withdrawals
      WHERE uid = ?
      ORDER BY id DESC
    `, uid);

    return json({ ok: true, withdrawals });
  }

  if (path === "/api/withdrawals" && method === "POST") {
    const body = await readBody(request);
    const amount = Math.floor(Number(body.amount));
    const methodName = String(body.method || "").trim();
    const details = String(body.details || "").trim();

    if (!Number.isInteger(amount) || amount <= 0) {
      return error("Укажи корректную сумму");
    }

    if (!methodName || !details) {
      return error("Укажи способ и реквизиты");
    }

    if (amount > user.coins) {
      return error("Недостаточно Ghost Coins");
    }

    const update = await run(db, `
      UPDATE users SET coins = coins - ?
      WHERE uid = ? AND coins >= ?
    `, amount, uid, amount);

    if (!update.meta?.changes) return error("Недостаточно Ghost Coins");

    const inserted = await run(db, `
      INSERT INTO withdrawals (uid, amount, method, details)
      VALUES (?, ?, ?, ?)
    `, uid, amount, methodName, details);

    await run(db, `
      INSERT INTO transactions (uid, amount, type, description)
      VALUES (?, ?, 'withdrawal', ?)
    `, uid, -amount, "Заявка на вывод средств");

    return json({
      ok: true,
      id: inserted.meta?.last_row_id || null,
      message: "Заявка отправлена администратору"
    });
  }

  // Новости
  if (path === "/api/news" && method === "GET") {
    const news = await all(db, `
      SELECT id, title, content, content AS body, author, created_at
      FROM news ORDER BY id DESC LIMIT 50
    `);

    return json({ ok: true, news });
  }

  // Таблица лидеров
  if (path === "/api/leaderboard" && method === "GET") {
    const leaders = await all(db, `
      SELECT uid, username, username AS display_name, photo_url,
             elo, wins, losses, games_played, coins
      FROM users
      WHERE is_banned = 0
      ORDER BY elo DESC, wins DESC
      LIMIT 100
    `);

    return json({
      ok: true,
      leaderboard: leaders.map((u, index) => ({
        ...u,
        place: index + 1,
        rank: index + 1
      })),
      users: leaders
    });
  }

  // Поиск и вступление в матч
  if (path === "/api/matches/join" && method === "POST") {
    const body = await readBody(request);
    const mode = String(body.mode || "1v1");

    if (!["1v1", "2v2"].includes(mode)) {
      return error("Неизвестный режим матча");
    }

    await run(db, `
      INSERT INTO match_queue (uid, mode)
      VALUES (?, ?)
      ON CONFLICT(uid) DO UPDATE SET
        mode = excluded.mode,
        created_at = CURRENT_TIMESTAMP
    `, uid, mode);

    return json({ ok: true, status: "searching", mode });
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await run(db, `DELETE FROM match_queue WHERE uid = ?`, uid);
    return json({ ok: true });
  }

  if (path === "/api/matches/history" && method === "GET") {
    const history = await all(db, `
      SELECT m.id, m.mode, m.status, m.winner_uid, m.created_at,
             mp.team
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      WHERE mp.uid = ?
      ORDER BY m.id DESC
      LIMIT 50
    `, uid);

    return json({ ok: true, matches: history, history });
  }

  // Кланы
  if (path === "/api/clans" && method === "GET") {
    const clans = await all(db, `
      SELECT c.id, c.name, c.description, c.owner_uid,
             c.created_at,
             (SELECT COUNT(*) FROM clan_members cm
              WHERE cm.clan_id = c.id) AS members
      FROM clans c
      ORDER BY members DESC, c.id DESC
    `);

    return json({ ok: true, clans });
  }

  if (path === "/api/clans" && method === "POST") {
    const body = await readBody(request);
    const name = String(body.name || "").trim();
    const description = String(body.description || "").trim();

    if (name.length < 3 || name.length > 32) {
      return error("Название клана должно быть от 3 до 32 символов");
    }

    const exists = await one(db, `
      SELECT id FROM clan_members WHERE uid = ?
    `, uid);

    if (exists) return error("Ты уже состоишь в клане");

    try {
      const result = await run(db, `
        INSERT INTO clans (name, description, owner_uid)
        VALUES (?, ?, ?)
      `, name, description, uid);

      const clanID = result.meta.last_row_id;

      await run(db, `
        INSERT INTO clan_members (clan_id, uid, role)
        VALUES (?, ?, 'owner')
      `, clanID, uid);

      return json({ ok: true, id: clanID });
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) {
        return error("Клан с таким названием уже существует");
      }
      throw e;
    }
  }

  if (path === "/api/clans/me" && method === "GET") {
    const clan = await one(db, `
      SELECT c.*, cm.role
      FROM clan_members cm
      JOIN clans c ON c.id = cm.clan_id
      WHERE cm.uid = ?
    `, uid);

    if (!clan) return json({ ok: true, clan: null, members: [] });

    const members = await all(db, `
      SELECT u.uid, u.username, u.photo_url, u.elo, cm.role
      FROM clan_members cm
      JOIN users u ON u.uid = cm.uid
      WHERE cm.clan_id = ?
      ORDER BY cm.role = 'owner' DESC, u.elo DESC
    `, clan.id);

    return json({ ok: true, clan, members });
  }

  if (path === "/api/clans/join" && method === "POST") {
    const body = await readBody(request);
    const clanID = Number(body.clan_id || body.id);

    if (!Number.isInteger(clanID)) return error("Некорректный клан");

    const existing = await one(db, `
      SELECT clan_id FROM clan_members WHERE uid = ?
    `, uid);

    if (existing) return error("Ты уже состоишь в клане");

    const clan = await one(db, `
      SELECT id FROM clans WHERE id = ?
    `, clanID);

    if (!clan) return error("Клан не найден");

    await run(db, `
      INSERT INTO clan_members (clan_id, uid, role)
      VALUES (?, ?, 'member')
    `, clanID, uid);

    return json({ ok: true });
  }

  // Друзья
  if (path === "/api/friends" && method === "GET") {
    const friends = await all(db, `
      SELECT f.uid, f.friend_uid, f.status, f.created_at,
             u.username, u.photo_url, u.elo, u.last_seen
      FROM friends f
      JOIN users u ON u.uid = f.friend_uid
      WHERE f.uid = ?
      UNION ALL
      SELECT f.uid, f.friend_uid, f.status, f.created_at,
             u.username, u.photo_url, u.elo, u.last_seen
      FROM friends f
      JOIN users u ON u.uid = f.uid
      WHERE f.friend_uid = ?
    `, uid, uid);

    return json({ ok: true, friends });
  }

  if (path === "/api/friends/add" && method === "POST") {
    const body = await readBody(request);
    const friendUID = String(body.uid || body.friend_uid || "").trim();

    if (!friendUID || friendUID === uid) return error("Некорректный игрок");

    const target = await one(db, `
      SELECT uid FROM users WHERE uid = ?
    `, friendUID);

    if (!target) return error("Игрок не найден");

    await run(db, `
      INSERT OR IGNORE INTO friends (uid, friend_uid, status)
      VALUES (?, ?, 'pending')
    `, uid, friendUID);

    return json({ ok: true });
  }

  if (path === "/api/friends/accept" && method === "POST") {
    const body = await readBody(request);
    const friendUID = String(body.uid || body.friend_uid || "");

    const result = await run(db, `
      UPDATE friends SET status = 'accepted'
      WHERE uid = ? AND friend_uid = ? AND status = 'pending'
    `, friendUID, uid);

    if (!result.meta?.changes) return error("Заявка не найдена");

    return json({ ok: true });
  }

  // Личные сообщения
  if (path === "/api/messages" && method === "GET") {
    const other = String(url.searchParams.get("to") || "");

    let messages;

    if (other) {
      messages = await all(db, `
        SELECT * FROM messages
        WHERE (sender_uid = ? AND receiver_uid = ?)
           OR (sender_uid = ? AND receiver_uid = ?)
        ORDER BY id ASC LIMIT 200
      `, uid, other, other, uid);
    } else {
      messages = await all(db, `
        SELECT * FROM messages
        WHERE sender_uid = ? OR receiver_uid = ?
        ORDER BY id DESC LIMIT 100
      `, uid, uid);
    }

    return json({ ok: true, messages });
  }

  if (path === "/api/messages" && method === "POST") {
    const body = await readBody(request);
    const receiver = String(body.receiver || body.to || "");
    const content = String(body.content || body.message || "").trim();

    if (!receiver || receiver === uid) return error("Некорректный получатель");
    if (!content || content.length > 2000) return error("Сообщение пустое или слишком длинное");

    const target = await one(db, `
      SELECT uid FROM users WHERE uid = ?
    `, receiver);

    if (!target) return error("Получатель не найден");

    await run(db, `
      INSERT INTO messages (sender_uid, receiver_uid, content)
      VALUES (?, ?, ?)
    `, uid, receiver, content);

    return json({ ok: true });
  }

  // Общий чат сообщества
  if (path === "/api/community/messages" && method === "GET") {
    const messages = await all(db, `
      SELECT m.id, m.uid, m.content, m.created_at,
             u.username, u.photo_url
      FROM community_messages m
      JOIN users u ON u.uid = m.uid
      ORDER BY m.id DESC LIMIT 100
    `);

    return json({ ok: true, messages: messages.reverse() });
  }

  if (path === "/api/community/messages" && method === "POST") {
    const body = await readBody(request);
    const content = String(body.content || body.message || "").trim();

    if (!content || content.length > 1000) return error("Некорректное сообщение");

    await run(db, `
      INSERT INTO community_messages (uid, content)
      VALUES (?, ?)
    `, uid, content);

    return json({ ok: true });
  }

  // Лента публикаций
  if (path === "/api/feed" && method === "GET") {
    const posts = await all(db, `
      SELECT f.id, f.uid, f.content, f.created_at,
             u.username, u.photo_url
      FROM feed f
      JOIN users u ON u.uid = f.uid
      ORDER BY f.id DESC LIMIT 100
    `);

    return json({ ok: true, posts });
  }

  if (path === "/api/feed" && method === "POST") {
    const body = await readBody(request);
    const content = String(body.content || "").trim();

    if (!content || content.length > 2000) return error("Некорректная публикация");

    await run(db, `
      INSERT INTO feed (uid, content) VALUES (?, ?)
    `, uid, content);

    return json({ ok: true });
  }

  // Турниры
  if (path === "/api/tournaments" && method === "GET") {
    const tournaments = await all(db, `
      SELECT t.*,
        (SELECT COUNT(*) FROM tournament_players p
         WHERE p.tournament_id = t.id) AS players,
        EXISTS(
          SELECT 1 FROM tournament_players p
          WHERE p.tournament_id = t.id AND p.uid = ?
        ) AS joined
      FROM tournaments t
      ORDER BY t.id DESC
    `, uid);

    return json({ ok: true, tournaments });
  }

  if (path === "/api/tournaments/join" && method === "POST") {
    const body = await readBody(request);
    const id = Number(body.id || body.tournament_id);

    const tournament = await one(db, `
      SELECT id, status FROM tournaments WHERE id = ?
    `, id);

    if (!tournament) return error("Турнир не найден");
    if (tournament.status !== "open") return error("Регистрация закрыта");

    await run(db, `
      INSERT OR IGNORE INTO tournament_players (tournament_id, uid)
      VALUES (?, ?)
    `, id, uid);

    return json({ ok: true });
  }

  // Battle Pass
  if (path === "/api/battlepass" && method === "GET") {
    const tasks = await all(db, `
      SELECT t.*,
        s.id AS submission_id,
        s.status AS submission_status,
        s.proof_url,
        s.admin_reason
      FROM battlepass_tasks t
      LEFT JOIN battlepass_submissions s
        ON s.task_id = t.id AND s.uid = ?
      WHERE t.active = 1
      ORDER BY t.id DESC
    `, uid);

    return json({
      ok: true,
      tasks,
      premium: !!user.is_premium,
      progress: tasks.filter(t => t.submission_status === "approved").length,
      level: 1
    });
  }

  if (path === "/api/battlepass/submissions" && method === "GET") {
    const submissions = await all(db, `
      SELECT s.*, t.title, t.description, t.reward
      FROM battlepass_submissions s
      JOIN battlepass_tasks t ON t.id = s.task_id
      WHERE s.uid = ?
      ORDER BY s.id DESC
    `, uid);

    return json({ ok: true, submissions });
  }

  if (path === "/api/battlepass/submissions" && method === "POST") {
    const body = await readBody(request);
    const taskID = Number(body.task_id || body.taskId);
    const proofURL = String(body.proof_url || body.proofUrl || "").trim();

    if (!Number.isInteger(taskID)) return error("Некорректное задание");
    if (!proofURL || proofURL.length > 2000) return error("Добавь ссылку на доказательство");

    const task = await one(db, `
      SELECT id FROM battlepass_tasks WHERE id = ? AND active = 1
    `, taskID);

    if (!task) return error("Задание не найдено или неактивно");

    try {
      await run(db, `
        INSERT INTO battlepass_submissions (task_id, uid, proof_url)
        VALUES (?, ?, ?)
      `, taskID, uid, proofURL);
    } catch (e) {
      if (String(e.message).includes("UNIQUE")) {
        return error("Ты уже отправлял это задание");
      }
      throw e;
    }

    return json({ ok: true, message: "Доказательство отправлено на проверку" });
  }

  // Приглашения
  if (path === "/api/invites" && method === "GET") {
    let invite = await one(db, `
      SELECT code FROM invites WHERE uid = ?
    `, uid);

    if (!invite) {
      const code = "GP" + uid.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toUpperCase()
        + Math.random().toString(36).slice(2, 6).toUpperCase();

      await run(db, `
        INSERT OR IGNORE INTO invites (code, uid) VALUES (?, ?)
      `, code, uid);

      invite = await one(db, `
        SELECT code FROM invites WHERE uid = ?
      `, uid);
    }

    const uses = await one(db, `
      SELECT COUNT(*) AS count FROM invite_uses
      WHERE code = ?
    `, invite.code);

    return json({
      ok: true,
      code: invite.code,
      uses: uses?.count || 0,
      reward: 10
    });
  }

  if (path === "/api/invites/use" && method === "POST") {
    const body = await readBody(request);
    const code = String(body.code || "").trim().toUpperCase();

    const invite = await one(db, `
      SELECT uid FROM invites WHERE code = ?
    `, code);

    if (!invite) return error("Приглашение не найдено");
    if (invite.uid === uid) return error("Нельзя использовать своё приглашение");

    const used = await one(db, `
      SELECT invited_uid FROM invite_uses WHERE invited_uid = ?
    `, uid);

    if (used) return error("Ты уже использовал приглашение");

    await run(db, `
      INSERT INTO invite_uses (invited_uid, code) VALUES (?, ?)
    `, uid, code);

    await addCoins(db, invite.uid, 10, "Награда за приглашённого друга");
    await addCoins(db, uid, 10, "Бонус за регистрацию по приглашению");

    return json({ ok: true, reward: 10 });
  }

  // Достижения
  if (path === "/api/achievements" && method === "GET") {
    const achievements = await all(db, `
      SELECT a.*,
        ua.unlocked_at,
        CASE WHEN ua.uid IS NULL THEN 0 ELSE 1 END AS unlocked
      FROM achievements a
      LEFT JOIN user_achievements ua
        ON ua.achievement_id = a.id AND ua.uid = ?
      ORDER BY a.id
    `, uid);

    return json({ ok: true, achievements });
  }

  if (path === "/api/achievements/featured" && method === "GET") {
    const featured = await all(db, `
      SELECT f.position, a.id, a.title, a.description
      FROM featured_achievements f
      JOIN achievements a ON a.id = f.achievement_id
      WHERE f.uid = ?
      ORDER BY f.position
    `, uid);

    return json({ ok: true, featured });
  }

  if (path === "/api/achievements/featured" && method === "POST") {
    const body = await readBody(request);
    const ids = Array.isArray(body.ids) ? body.ids.slice(0, 3) : [];

    await run(db, `DELETE FROM featured_achievements WHERE uid = ?`, uid);

    for (let i = 0; i < ids.length; i++) {
      const unlocked = await one(db, `
        SELECT achievement_id FROM user_achievements
        WHERE uid = ? AND achievement_id = ?
      `, uid, String(ids[i]));

      if (unlocked) {
        await run(db, `
          INSERT OR REPLACE INTO featured_achievements
          (uid, achievement_id, position) VALUES (?, ?, ?)
        `, uid, String(ids[i]), i + 1);
      }
    }

    return json({ ok: true });
  }

  // Награды: список полученных достижений
  if (path === "/api/rewards" && method === "GET") {
    const rewards = await all(db, `
      SELECT a.id, a.title, a.reward, ua.unlocked_at
      FROM user_achievements ua
      JOIN achievements a ON a.id = ua.achievement_id
      WHERE ua.uid = ?
      ORDER BY ua.unlocked_at DESC
    `, uid);

    return json({ ok: true, rewards });
  }

  // Администраторские маршруты
  if (path.startsWith("/api/admin/")) {
    const admin = await requireAdmin(request, env);
    if (admin.response) return admin.response;

    if (path === "/api/admin/overview" && method === "GET") {
      const counts = await stats(db);
      const totalCoins = await one(db, `
        SELECT COALESCE(SUM(coins), 0) AS total FROM users
      `);
      const pending = await one(db, `
        SELECT COUNT(*) AS count FROM withdrawals WHERE status = 'pending'
      `);
      const pendingTasks = await one(db, `
        SELECT COUNT(*) AS count FROM battlepass_submissions
        WHERE status = 'pending'
      `);
      const matches = await one(db, `
        SELECT COUNT(*) AS count FROM matches
      `);

      return json({
        ok: true,
        ...counts,
        totalCoins: totalCoins?.total || 0,
        pending: pending?.count || 0,
        pendingBattlepass: pendingTasks?.count || 0,
        matches: matches?.count || 0
      });
    }

    if (path === "/api/admin/users" && method === "GET") {
      const users = await all(db, `
        SELECT uid, email, username, username AS display_name,
               photo_url, created_at, last_seen, is_banned,
               ban_reason, elo, wins, losses, games_played,
               coins, is_premium
        FROM users
        ORDER BY created_at DESC LIMIT 500
      `);

      return json({ ok: true, users });
    }

    if (path === "/api/admin/ban" && method === "POST") {
      const body = await readBody(request);
      const target = String(body.uid || "");
      const banned = body.banned !== false && body.action !== "unban";
      const reason = String(body.reason || "Нарушение правил").slice(0, 500);

      if (!target || target === uid) return error("Нельзя заблокировать этот аккаунт");

      await run(db, `
        UPDATE users SET is_banned = ?, ban_reason = ?
        WHERE uid = ?
      `, banned ? 1 : 0, banned ? reason : null, target);

      await adminLog(db, uid, banned ? "ban" : "unban", target, reason);

      return json({ ok: true });
    }

    if (path === "/api/admin/wallet/credit" && method === "POST") {
      const body = await readBody(request);
      const target = String(body.uid || "");
      const amount = Math.floor(Number(body.amount));
      const description = String(body.description || "Начисление администратором");

      const targetUser = await one(db, `
        SELECT uid FROM users WHERE uid = ?
      `, target);

      if (!targetUser) return error("Игрок не найден");
      if (!Number.isInteger(amount) || amount <= 0 || amount > 1000000) {
        return error("Некорректная сумма");
      }

      await addCoins(db, target, amount, description);
      await adminLog(db, uid, "wallet_credit", target, String(amount));

      return json({ ok: true });
    }

    if (path === "/api/admin/news" && method === "POST") {
      const body = await readBody(request);
      const title = String(body.title || "").trim();
      const content = String(body.content || body.body || "").trim();

      if (!title || !content) return error("Заполни заголовок и текст новости");

      await run(db, `
        INSERT INTO news (title, content, author)
        VALUES (?, ?, ?)
      `, title, content, user.username);

      await adminLog(db, uid, "create_news", null, title);

      return json({ ok: true });
    }

    if (path === "/api/admin/withdrawal" && method === "POST") {
      const body = await readBody(request);
      const id = Number(body.id);
      const decision = String(body.decision || body.status || "");

      if (!Number.isInteger(id)) return error("Некорректная заявка");
      if (!["approved", "rejected"].includes(decision)) {
        return error("Некорректное решение");
      }

      const withdrawal = await one(db, `
        SELECT * FROM withdrawals WHERE id = ?
      `, id);

      if (!withdrawal || withdrawal.status !== "pending") {
        return error("Заявка уже обработана или не найдена");
      }

      await run(db, `
        UPDATE withdrawals SET status = ?
        WHERE id = ? AND status = 'pending'
      `, decision, id);

      if (decision === "rejected") {
        await addCoins(db, withdrawal.uid, withdrawal.amount,
          "Возврат отклонённой заявки на вывод", "refund");
      }

      await adminLog(db, uid, "withdrawal_" + decision, withdrawal.uid, String(id));

      return json({ ok: true });
    }

    if (path === "/api/admin/withdrawals" && method === "GET") {
      const withdrawals = await all(db, `
        SELECT w.*, u.username, u.email
        FROM withdrawals w
        JOIN users u ON u.uid = w.uid
        ORDER BY w.id DESC LIMIT 200
      `);

      return json({ ok: true, withdrawals });
    }

    if (path === "/api/admin/battlepass/submissions" && method === "GET") {
      const submissions = await all(db, `
        SELECT s.*, t.title, t.description, t.reward,
               u.username, u.email
        FROM battlepass_submissions s
        JOIN battlepass_tasks t ON t.id = s.task_id
        JOIN users u ON u.uid = s.uid
        ORDER BY
          CASE WHEN s.status = 'pending' THEN 0 ELSE 1 END,
          s.id DESC
        LIMIT 300
      `);

      return json({ ok: true, submissions });
    }

    if (path === "/api/admin/battlepass/submissions" && method === "POST") {
      const body = await readBody(request);
      const id = Number(body.id || body.submission_id);
      const decision = String(body.decision || body.status || "");
      const reason = String(body.reason || body.admin_reason || "").slice(0, 500);

      if (!Number.isInteger(id)) return error("Некорректная заявка");
      if (!["approved", "rejected"].includes(decision)) {
        return error("Некорректное решение");
      }

      const submission = await one(db, `
        SELECT s.*, t.reward
        FROM battlepass_submissions s
        JOIN battlepass_tasks t ON t.id = s.task_id
        WHERE s.id = ?
      `, id);

      if (!submission || submission.status !== "pending") {
        return error("Заявка уже проверена или не найдена");
      }

      const reviewedAt = now();

      const updated = await run(db, `
        UPDATE battlepass_submissions
        SET status = ?, admin_reason = ?, reviewed_at = ?
        WHERE id = ? AND status = 'pending'
      `, decision, reason, reviewedAt, id);

      if (!updated.meta?.changes) return error("Заявка уже обработана");

      if (decision === "approved") {
        const reward = Math.max(0, Number(submission.reward) || 0);

        if (reward > 0) {
          await addCoins(
            db,
            submission.uid,
            reward,
            "Награда за задание Battle Pass"
          );
        }
      }

      await adminLog(db, uid, "battlepass_" + decision, submission.uid, String(id));

      return json({ ok: true, reward: decision === "approved" ? submission.reward : 0 });
    }

    if (path === "/api/admin/battlepass/tasks" && method === "POST") {
      const body = await readBody(request);
      const title = String(body.title || "").trim();
      const description = String(body.description || "").trim();
      const reward = Math.floor(Number(body.reward));
      const taskType = String(body.task_type || body.type || "daily");

      if (!title) return error("Укажи название задания");
      if (!Number.isInteger(reward) || reward < 0 || reward > 1000000) {
        return error("Некорректная награда");
      }

      const result = await run(db, `
        INSERT INTO battlepass_tasks (title, description, reward, task_type)
        VALUES (?, ?, ?, ?)
      `, title, description, reward, taskType);

      await adminLog(db, uid, "battlepass_task_create", null, title);

      return json({ ok: true, id: result.meta?.last_row_id });
    }

    if (path === "/api/admin/battlepass/tasks" && method === "GET") {
      const tasks = await all(db, `
        SELECT * FROM battlepass_tasks ORDER BY id DESC
      `);

      return json({ ok: true, tasks });
    }

    if (path === "/api/admin/battlepass/premium" && method === "POST") {
      const body = await readBody(request);
      const target = String(body.uid || "");
      const enabled = body.enabled !== false && body.premium !== false;

      const targetUser = await one(db, `
        SELECT uid FROM users WHERE uid = ?
      `, target);

      if (!targetUser) return error("Игрок не найден");

      await run(db, `
        UPDATE users SET is_premium = ? WHERE uid = ?
      `, enabled ? 1 : 0, target);

      await adminLog(db, uid, enabled ? "premium_enable" : "premium_disable", target);

      return json({ ok: true, premium: enabled });
    }

    return error("Административный маршрут не найден", 404);
  }

  return error("Маршрут не найден", 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      console.error("GhostPlay error:", e);
      return json({
        ok: false,
        error: "Внутренняя ошибка сервера",
        details: String(e?.message || e)
      }, 500);
    }
  }
};
