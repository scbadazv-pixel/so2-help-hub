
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

const error = (message, status = 400) => json({ error: message }, status);

const now = () => new Date().toISOString();

const uidCode = (length = 10) => {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += chars[Math.floor(Math.random() * chars.length)];
  }
  return result;
};

const getBody = async request => {
  try {
    return await request.json();
  } catch {
    return {};
  }
};

const all = async (DB, sql, ...values) => {
  const result = await DB.prepare(sql).bind(...values).all();
  return result.results || [];
};

const one = async (DB, sql, ...values) =>
  DB.prepare(sql).bind(...values).first();

const run = async (DB, sql, ...values) =>
  DB.prepare(sql).bind(...values).run();

const batch = async (DB, statements) => DB.batch(statements);

const clean = (value, max = 500) =>
  String(value ?? "").trim().slice(0, max);

const number = (value, min = 0, max = 100000000) => {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
};

const isImage = value =>
  typeof value === "string" &&
  /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(value);

const validUrl = value => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
};

const isAdminUid = (uid, env) =>
  (env.ADMIN_UIDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean)
    .includes(uid);

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (!token) throw new Error("Необходим вход в аккаунт");

  if (!env.FIREBASE_API_KEY) {
    throw new Error("Не настроен FIREBASE_API_KEY");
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

  if (!response.ok || !data.users?.length) {
    throw new Error("Недействительный токен авторизации");
  }

  const user = data.users[0];

  return {
    uid: user.localId,
    email: user.email || "",
    name: user.displayName || "",
    photo: user.photoUrl || ""
  };
}

async function ensureUser(DB, auth) {
  const existing = await one(
    DB,
    "SELECT uid FROM users WHERE uid = ?",
    auth.uid
  );

  if (existing) {
    await run(
      DB,
      `UPDATE users
       SET email = ?,
           username = CASE
             WHEN username IS NULL OR username = '' THEN ?
             ELSE username
           END,
           photo_url = CASE
             WHEN photo_url IS NULL OR photo_url = '' THEN ?
             ELSE photo_url
           END,
           last_seen = CURRENT_TIMESTAMP
       WHERE uid = ?`,
      auth.email,
      auth.name || "Игрок",
      auth.photo,
      auth.uid
    );

    return false;
  }

  await run(
    DB,
    `INSERT INTO users
     (uid, email, username, photo_url)
     VALUES (?, ?, ?, ?)`,
    auth.uid,
    auth.email,
    auth.name || "Игрок",
    auth.photo
  );

  await run(
    DB,
    `INSERT OR IGNORE INTO profile_details (uid)
     VALUES (?)`,
    auth.uid
  );

  // Реферальное начисление происходит только при первой регистрации.
  const pending = await one(
    DB,
    `SELECT partner_uid FROM referral_pending WHERE uid = ?`,
    auth.uid
  );

  if (pending && pending.partner_uid !== auth.uid) {
    const partner = await one(
      DB,
      `SELECT uid FROM media_partners
       WHERE uid = ? AND active = 1`,
      pending.partner_uid
    );

    if (partner) {
      const already = await one(
        DB,
        `SELECT id FROM referral_rewards WHERE invited_uid = ?`,
        auth.uid
      );

      if (!already) {
        await batch(DB, [
          DB.prepare(
            `INSERT INTO referral_rewards
             (partner_uid, invited_uid, partner_reward, invited_reward)
             VALUES (?, ?, 10, 10)`
          ).bind(pending.partner_uid, auth.uid),

          DB.prepare(
            `UPDATE users SET coins = coins + 10 WHERE uid = ?`
          ).bind(pending.partner_uid),

          DB.prepare(
            `UPDATE users SET coins = coins + 10 WHERE uid = ?`
          ).bind(auth.uid),

          DB.prepare(
            `INSERT INTO transactions (uid, type, amount, description)
             VALUES (?, 'referral', 10, 'Бонус за приглашение нового игрока')`
          ).bind(pending.partner_uid),

          DB.prepare(
            `INSERT INTO transactions (uid, type, amount, description)
             VALUES (?, 'referral', 10, 'Бонус за регистрацию по приглашению')`
          ).bind(auth.uid)
        ]);
      }
    }

    await run(DB, "DELETE FROM referral_pending WHERE uid = ?", auth.uid);
  }

  return true;
}

async function requireUser(request, env) {
  const auth = await authenticate(request, env);
  await ensureUser(env.DB, auth);

  const user = await one(
    env.DB,
    "SELECT * FROM users WHERE uid = ?",
    auth.uid
  );

  if (!user) throw new Error("Пользователь не найден");
  if (user.is_banned) throw new Error("Аккаунт заблокирован");

  return { ...auth, user };
}

async function requireAdmin(request, env) {
  const current = await requireUser(request, env);

  if (!isAdminUid(current.uid, env)) {
    throw new Error("Недостаточно прав");
  }

  return current;
}

function publicUser(user) {
  if (!user) return null;

  return {
    uid: user.uid,
    username: user.username,
    photo_url: user.photo_url,
    elo: user.elo,
    wins: user.wins,
    losses: user.losses,
    games_played: user.games_played,
    is_premium: user.is_premium,
    is_banned: user.is_banned
  };
}

async function addCoins(DB, uid, amount, description, type = "reward") {
  amount = number(amount, 0, 1000000);
  if (!amount) return;

  await batch(DB, [
    DB.prepare(
      "UPDATE users SET coins = coins + ? WHERE uid = ?"
    ).bind(amount, uid),

    DB.prepare(
      `INSERT INTO transactions (uid, type, amount, description)
       VALUES (?, ?, ?, ?)`
    ).bind(uid, type, amount, clean(description, 300))
  ]);
}

async function removeCoins(DB, uid, amount, description) {
  amount = number(amount, 0, 1000000);

  const user = await one(
    DB,
    "SELECT coins FROM users WHERE uid = ?",
    uid
  );

  if (!user || user.coins < amount) {
    throw new Error("Недостаточно GC Points");
  }

  await batch(DB, [
    DB.prepare(
      "UPDATE users SET coins = coins - ? WHERE uid = ?"
    ).bind(amount, uid),

    DB.prepare(
      `INSERT INTO transactions (uid, type, amount, description)
       VALUES (?, 'withdrawal', ?, ?)`
    ).bind(uid, -amount, clean(description, 300))
  ]);
}

async function logAdmin(DB, adminUid, action, details = "") {
  await run(
    DB,
    `INSERT INTO admin_logs (admin_uid, action, details)
     VALUES (?, ?, ?)`,
    adminUid,
    clean(action, 100),
    clean(details, 1000)
  );
}

async function getProfile(DB, uid) {
  return await one(
    DB,
    `SELECT
       u.uid, u.email, u.username, u.photo_url,
       u.created_at, u.last_seen, u.is_banned,
       u.ban_reason, u.elo, u.wins, u.losses,
       u.games_played, u.coins, u.is_premium,
       p.bio, p.tiktok_url, p.youtube_url,
       p.telegram_url, p.other_url, p.other_label
     FROM users u
     LEFT JOIN profile_details p ON p.uid = u.uid
     WHERE u.uid = ?`,
    uid
  );
}

async function adminOverview(DB) {
  const stats = await one(
    DB,
    `SELECT
       (SELECT COUNT(*) FROM users) AS users,
       (SELECT COUNT(*) FROM users WHERE is_banned = 1) AS banned,
       (SELECT COUNT(*) FROM matches) AS matches,
       (SELECT COUNT(*) FROM clans) AS clans,
       (SELECT COUNT(*) FROM tournaments) AS tournaments,
       (SELECT COALESCE(SUM(coins), 0) FROM users) AS totalCoins`
  );

  const pendingWithdrawals = await one(
    DB,
    "SELECT COUNT(*) AS count FROM withdrawals WHERE status = 'pending'"
  );

  const pendingTasks = await one(
    DB,
    "SELECT COUNT(*) AS count FROM battlepass_submissions WHERE status = 'pending'"
  );

  const pendingPartners = await one(
    DB,
    `SELECT COUNT(*) AS count
     FROM media_partner_applications WHERE status = 'pending'`
  );

  const pendingContent = await one(
    DB,
    "SELECT COUNT(*) AS count FROM partner_content WHERE status = 'pending'"
  );

  return {
    ...stats,
    pending: pendingWithdrawals?.count || 0,
    pendingWithdrawals: pendingWithdrawals?.count || 0,
    pendingTasks: pendingTasks?.count || 0,
    pendingBattlepass: pendingTasks?.count || 0,
    pendingPartners: pendingPartners?.count || 0,
    pendingContent: pendingContent?.count || 0
  };
}

async function route(request, env) {
  const DB = env.DB;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (!DB) return error("Не подключена база данных DB", 500);

  // Публичный переход по реферальной ссылке.
  if (path === "/api/referral/click" && method === "GET") {
    const code = clean(url.searchParams.get("code"), 40);

    if (!code) return error("Не указан код");

    const partner = await one(
      DB,
      `SELECT uid FROM media_partners
       WHERE referral_code = ? AND active = 1`,
      code
    );

    if (!partner) return error("Реферальная ссылка недействительна", 404);

    await run(
      DB,
      `INSERT INTO referral_clicks (partner_uid)
       VALUES (?)`,
      partner.uid
    );

    return json({
      success: true,
      partner_uid: partner.uid
    });
  }

  // Привязка реферала к новому аккаунту.
  if (path === "/api/referral/attach" && method === "POST") {
    const current = await requireUser(request, env);
    const body = await getBody(request);
    const code = clean(body.code, 40);

    const partner = await one(
      DB,
      `SELECT uid FROM media_partners
       WHERE referral_code = ? AND active = 1`,
      code
    );

    if (!partner) return error("Реферальный код не найден");

    if (partner.uid === current.uid) {
      return error("Нельзя использовать собственную ссылку");
    }

    const rewardExists = await one(
      DB,
      "SELECT id FROM referral_rewards WHERE invited_uid = ?",
      current.uid
    );

    const pendingExists = await one(
      DB,
      "SELECT uid FROM referral_pending WHERE uid = ?",
      current.uid
    );

    if (rewardExists || pendingExists) {
      return error("Реферальный бонус уже использован");
    }

    await run(
      DB,
      `INSERT INTO referral_pending (uid, partner_uid)
       VALUES (?, ?)`,
      current.uid,
      partner.uid
    );

    return json({ success: true });
  }

  // Все остальные маршруты требуют авторизации.
  const current = await requireUser(request, env);
  const uid = current.uid;
  const body = method === "POST" ? await getBody(request) : {};

  // ПРОФИЛЬ
  if (path === "/api/me" && method === "GET") {
    const profile = await getProfile(DB, uid);

    return json({
      ...profile,
      isAdmin: isAdminUid(uid, env)
    });
  }

  if (path === "/api/profile" && method === "POST") {
    const username = clean(body.username, 30);
    const bio = clean(body.bio, 300);
    const tiktok = clean(body.tiktok_url, 300);
    const youtube = clean(body.youtube_url, 300);
    const telegram = clean(body.telegram_url, 300);
    const otherUrl = clean(body.other_url, 300);
    const otherLabel = clean(body.other_label, 40);
    const avatar = body.avatar_data;

    if (!username || username.length < 2) {
      return error("Никнейм должен содержать минимум 2 символа");
    }

    if (avatar && (!isImage(avatar) || avatar.length > 300000)) {
      return error("Фото должно быть JPEG, PNG или WebP и не больше 300 КБ");
    }

    for (const link of [tiktok, youtube, telegram, otherUrl]) {
      if (link && !validUrl(link)) return error("Некорректная ссылка");
    }

    await run(
      DB,
      `UPDATE users
       SET username = ?,
           photo_url = CASE WHEN ? != '' THEN ? ELSE photo_url END
       WHERE uid = ?`,
      username,
      avatar || "",
      avatar || "",
      uid
    );

    await run(
      DB,
      `INSERT INTO profile_details
       (uid, bio, tiktok_url, youtube_url, telegram_url,
        other_url, other_label, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(uid) DO UPDATE SET
         bio = excluded.bio,
         tiktok_url = excluded.tiktok_url,
         youtube_url = excluded.youtube_url,
         telegram_url = excluded.telegram_url,
         other_url = excluded.other_url,
         other_label = excluded.other_label,
         updated_at = CURRENT_TIMESTAMP`,
      uid,
      bio,
      tiktok,
      youtube,
      telegram,
      otherUrl,
      otherLabel
    );

    return json({
      success: true,
      profile: await getProfile(DB, uid)
    });
  }

  // СТАТИСТИКА И АКТИВНОСТЬ
  if (path === "/api/stats" && method === "GET") {
    const stats = await one(
      DB,
      `SELECT
         COUNT(*) AS users,
         (SELECT COUNT(*) FROM matches) AS matches,
         (SELECT COUNT(*) FROM clans) AS clans
       FROM users`
    );

    return json(stats);
  }

  if (path === "/api/heartbeat" && method === "POST") {
    await run(
      DB,
      "UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE uid = ?",
      uid
    );

    return json({ success: true });
  }

  // КОШЕЛЁК
  if (path === "/api/wallet" && method === "GET") {
    const user = await one(
      DB,
      "SELECT coins FROM users WHERE uid = ?",
      uid
    );

    const transactions = await all(
      DB,
      `SELECT id, type, amount, description, created_at
       FROM transactions
       WHERE uid = ?
       ORDER BY id DESC LIMIT 100`,
      uid
    );

    const withdrawals = await all(
      DB,
      `SELECT id, amount, status, details, created_at
       FROM withdrawals
       WHERE uid = ?
       ORDER BY id DESC LIMIT 50`,
      uid
    );

    return json({
      coins: user?.coins || 0,
      transactions,
      withdrawals,
      conversion: "10 GC Points = 1 ₽",
      minimumWithdrawal: 200
    });
  }

  // ЗАЯВКА НА ВЫВОД GC POINTS.
  if (path === "/api/withdrawals" && method === "POST") {
    const amount = number(body.amount, 0, 1000000);
    const details = clean(body.details, 500);

    if (amount < 200) {
      return error("Минимальный вывод — 200 GC Points");
    }

    if (!details) {
      return error("Укажи реквизиты или способ связи для выплаты");
    }

    const user = await one(
      DB,
      "SELECT coins FROM users WHERE uid = ?",
      uid
    );

    if (!user || user.coins < amount) {
      return error("Недостаточно GC Points");
    }

    const pending = await one(
      DB,
      `SELECT id FROM withdrawals
       WHERE uid = ? AND status = 'pending'`,
      uid
    );

    if (pending) {
      return error("У тебя уже есть заявка на рассмотрении");
    }

    await removeCoins(DB, uid, amount, "Резерв GC Points для вывода");

    await run(
      DB,
      `INSERT INTO withdrawals (uid, amount, status, details)
       VALUES (?, ?, 'pending', ?)`,
      uid,
      amount,
      details
    );

    return json({ success: true });
  }

  // НОВОСТИ
  if (path === "/api/news" && method === "GET") {
    const news = await all(
      DB,
      `SELECT id, title, content, author, image_data, created_at
       FROM news
       ORDER BY id DESC LIMIT 50`
    );

    return json(news);
  }

  // РЕЙТИНГ
  if (path === "/api/leaderboard" && method === "GET") {
    const players = await all(
      DB,
      `SELECT uid, username, photo_url, elo, wins, losses,
              games_played, is_premium
       FROM users
       WHERE is_banned = 0
       ORDER BY elo DESC
       LIMIT 100`
    );

    return json(players);
  }

  // МАТЧИ
  if (path === "/api/matches/join" && method === "POST") {
    const mode = clean(body.mode || "1v1", 30);

    const existing = await one(
      DB,
      "SELECT id FROM match_queue WHERE uid = ?",
      uid
    );

    if (existing) {
      return json({ success: true, queued: true });
    }

    await run(
      DB,
      `INSERT INTO match_queue (uid, mode)
       VALUES (?, ?)`,
      uid,
      mode
    );

    return json({ success: true, queued: true });
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await run(DB, "DELETE FROM match_queue WHERE uid = ?", uid);
    return json({ success: true });
  }

  if (path === "/api/matches/history" && method === "GET") {
    const matches = await all(
      DB,
      `SELECT m.*, mp.team
       FROM match_players mp
       JOIN matches m ON m.id = mp.match_id
       WHERE mp.uid = ?
       ORDER BY m.id DESC LIMIT 50`,
      uid
    );

    return json(matches);
  }

  // КЛАНЫ
  if (path === "/api/clans" && method === "GET") {
    const clans = await all(
      DB,
      `SELECT c.*,
       (SELECT COUNT(*) FROM clan_members cm
        WHERE cm.clan_id = c.id) AS members
       FROM clans c
       ORDER BY members DESC LIMIT 100`
    );

    return json(clans);
  }

  if (path === "/api/clans" && method === "POST") {
    const name = clean(body.name, 30);
    const tag = clean(body.tag, 8).toUpperCase();
    const description = clean(body.description, 300);

    if (name.length < 3) return error("Название слишком короткое");

    const existing = await one(
      DB,
      "SELECT id FROM clan_members WHERE uid = ?",
      uid
    );

    if (existing) return error("Ты уже состоишь в клане");

    const result = await run(
      DB,
      `INSERT INTO clans (name, tag, description, owner_uid)
       VALUES (?, ?, ?, ?)`,
      name,
      tag,
      description,
      uid
    );

    const clanId = result.meta.last_row_id;

    await run(
      DB,
      `INSERT INTO clan_members (clan_id, uid, role)
       VALUES (?, ?, 'owner')`,
      clanId,
      uid
    );

    return json({ success: true, clanId });
  }

  if (path === "/api/clans/me" && method === "GET") {
    const clan = await one(
      DB,
      `SELECT c.*, cm.role
       FROM clan_members cm
       JOIN clans c ON c.id = cm.clan_id
       WHERE cm.uid = ?`,
      uid
    );

    return json(clan || null);
  }

  if (path === "/api/clans/join" && method === "POST") {
    const clanId = number(body.clan_id, 0, 2147483647);

    const existing = await one(
      DB,
      "SELECT id FROM clan_members WHERE uid = ?",
      uid
    );

    if (existing) return error("Ты уже состоишь в клане");

    const clan = await one(
      DB,
      "SELECT id FROM clans WHERE id = ?",
      clanId
    );

    if (!clan) return error("Клан не найден");

    await run(
      DB,
      `INSERT INTO clan_members (clan_id, uid)
       VALUES (?, ?)`,
      clanId,
      uid
    );

    return json({ success: true });
  }

  // ДРУЗЬЯ: ПОИСК
  if (path === "/api/friends/search" && method === "GET") {
    const q = clean(url.searchParams.get("q"), 30);

    if (q.length < 2) return json([]);

    const players = await all(
      DB,
      `SELECT uid, username, photo_url, elo, is_premium
       FROM users
       WHERE uid != ?
         AND is_banned = 0
         AND username LIKE ?
       ORDER BY username LIMIT 30`,
      uid,
      `%${q}%`
    );

    return json(players);
  }

  // СПИСОК ДРУЗЕЙ И ЗАЯВОК
  if (path === "/api/friends" && method === "GET") {
    const friends = await all(
      DB,
      `SELECT f.id, f.uid, f.friend_uid, f.status,
              f.created_at,
              u.username, u.photo_url, u.elo, u.is_premium
       FROM friends f
       JOIN users u ON u.uid =
         CASE WHEN f.uid = ? THEN f.friend_uid ELSE f.uid END
       WHERE (f.uid = ? OR f.friend_uid = ?)
       ORDER BY f.id DESC`,
      uid,
      uid,
      uid
    );

    return json(friends);
  }

  // ОТПРАВИТЬ ЗАЯВКУ В ДРУЗЬЯ
  if (path === "/api/friends/add" && method === "POST") {
    const friendUid = clean(body.friend_uid, 150);

    if (!friendUid || friendUid === uid) {
      return error("Нельзя добавить самого себя");
    }

    const target = await one(
      DB,
      "SELECT uid FROM users WHERE uid = ? AND is_banned = 0",
      friendUid
    );

    if (!target) return error("Игрок не найден");

    const exists = await one(
      DB,
      `SELECT id FROM friends
       WHERE (uid = ? AND friend_uid = ?)
          OR (uid = ? AND friend_uid = ?)`,
      uid,
      friendUid,
      friendUid,
      uid
    );

    if (exists) return error("Заявка или дружба уже существует");

    await run(
      DB,
      `INSERT INTO friends (uid, friend_uid, status)
       VALUES (?, ?, 'pending')`,
      uid,
      friendUid
    );

    return json({ success: true });
  }

  // ПРИНЯТЬ ИЛИ ОТКЛОНИТЬ ЗАЯВКУ
  if (path === "/api/friends/respond" && method === "POST") {
    const id = number(body.id, 0, 2147483647);
    const action = clean(body.action, 20);

    const friendship = await one(
      DB,
      `SELECT * FROM friends
       WHERE id = ? AND friend_uid = ? AND status = 'pending'`,
      id,
      uid
    );

    if (!friendship) return error("Заявка не найдена");

    if (action === "accept") {
      await run(
        DB,
        "UPDATE friends SET status = 'accepted' WHERE id = ?",
        id
      );
    } else if (action === "reject") {
      await run(DB, "DELETE FROM friends WHERE id = ?", id);
    } else {
      return error("Неизвестное действие");
    }

    return json({ success: true });
  }

  // УДАЛИТЬ ИЗ ДРУЗЕЙ
  if (path === "/api/friends/remove" && method === "POST") {
    const friendUid = clean(body.friend_uid, 150);

    await run(
      DB,
      `DELETE FROM friends
       WHERE status = 'accepted'
         AND ((uid = ? AND friend_uid = ?)
           OR (uid = ? AND friend_uid = ?))`,
      uid,
      friendUid,
      friendUid,
      uid
    );

    return json({ success: true });
  }

  // ЛИЧНЫЕ СООБЩЕНИЯ: СПИСОК ДИАЛОГОВ
  if (path === "/api/messages/conversations" && method === "GET") {
    const conversations = await all(
      DB,
      `SELECT
         u.uid, u.username, u.photo_url,
         (SELECT content FROM messages m
          WHERE (m.sender_uid = ? AND m.receiver_uid = u.uid)
             OR (m.sender_uid = u.uid AND m.receiver_uid = ?)
          ORDER BY m.id DESC LIMIT 1) AS last_message,
         (SELECT created_at FROM messages m
          WHERE (m.sender_uid = ? AND m.receiver_uid = u.uid)
             OR (m.sender_uid = u.uid AND m.receiver_uid = ?)
          ORDER BY m.id DESC LIMIT 1) AS last_message_at,
         (SELECT COUNT(*) FROM messages m
          WHERE m.sender_uid = u.uid
            AND m.receiver_uid = ?
            AND m.is_read = 0) AS unread
       FROM users u
       WHERE u.uid IN (
         SELECT receiver_uid FROM messages WHERE sender_uid = ?
         UNION
         SELECT sender_uid FROM messages WHERE receiver_uid = ?
       )
       ORDER BY last_message_at DESC`,
      uid, uid, uid, uid, uid, uid, uid
    );

    return json(conversations);
  }

  // ПОЛУЧИТЬ СООБЩЕНИЯ
  if (path === "/api/messages" && method === "GET") {
    const otherUid = clean(url.searchParams.get("uid"), 150);

    if (!otherUid || otherUid === uid) return error("Неверный получатель");

    const messages = await all(
      DB,
      `SELECT id, sender_uid, receiver_uid, content, created_at
       FROM messages
       WHERE (sender_uid = ? AND receiver_uid = ?)
          OR (sender_uid = ? AND receiver_uid = ?)
       ORDER BY id ASC LIMIT 200`,
      uid,
      otherUid,
      otherUid,
      uid
    );

    await run(
      DB,
      `UPDATE messages
       SET is_read = 1
       WHERE sender_uid = ? AND receiver_uid = ?`,
      otherUid,
      uid
    );

    return json(messages);
  }

  // ОТПРАВИТЬ СООБЩЕНИЕ ЛЮБОМУ ИГРОКУ
  if (path === "/api/messages" && method === "POST") {
    const receiverUid = clean(body.receiver_uid, 150);
    const content = clean(body.content, 2000);

    if (!receiverUid || receiverUid === uid) {
      return error("Неверный получатель");
    }

    if (!content) return error("Сообщение пустое");

    const receiver = await one(
      DB,
      "SELECT uid FROM users WHERE uid = ? AND is_banned = 0",
      receiverUid
    );

    if (!receiver) return error("Игрок не найден");

    await run(
      DB,
      `INSERT INTO messages
       (sender_uid, receiver_uid, content)
       VALUES (?, ?, ?)`,
      uid,
      receiverUid,
      content
    );

    return json({ success: true });
  }

  // BATTLE PASS: ЗАДАНИЯ
  if (path === "/api/battlepass" && method === "GET") {
    const tasks = await all(
      DB,
      `SELECT t.*,
       (SELECT s.id FROM battlepass_submissions s
        WHERE s.task_id = t.id AND s.uid = ?
        ORDER BY s.id DESC LIMIT 1) AS submission_id,
       (SELECT s.status FROM battlepass_submissions s
        WHERE s.task_id = t.id AND s.uid = ?
        ORDER BY s.id DESC LIMIT 1) AS submission_status,
       (SELECT s.admin_reason FROM battlepass_submissions s
        WHERE s.task_id = t.id AND s.uid = ?
        ORDER BY s.id DESC LIMIT 1) AS admin_reason
       FROM battlepass_tasks t
       WHERE t.active = 1
       ORDER BY t.id DESC`,
      uid,
      uid,
      uid
    );

    return json({
      tasks,
      isPremium: !!current.user.is_premium
    });
  }

  // ОТПРАВИТЬ ДОКАЗАТЕЛЬСТВО ВЫПОЛНЕНИЯ ЗАДАНИЯ
  if (path === "/api/battlepass/submit" && method === "POST") {
    const taskId = number(body.task_id, 0, 2147483647);
    const proof = clean(body.proof_url, 400000);

    if (!proof) return error("Добавь фотографию или ссылку на доказательство");

    if (proof.startsWith("data:") &&
        (!isImage(proof) || proof.length > 350000)) {
      return error("Фото должно быть JPEG, PNG или WebP и не больше 350 КБ");
    }

    if (!proof.startsWith("data:") && !validUrl(proof)) {
      return error("Укажи корректную ссылку или загрузи фото");
    }

    const task = await one(
      DB,
      "SELECT * FROM battlepass_tasks WHERE id = ? AND active = 1",
      taskId
    );

    if (!task) return error("Задание не найдено");

    if (task.track === "premium" && !current.user.is_premium) {
      return error("Это задание доступно только в Premium Pass");
    }

    const previous = await one(
      DB,
      `SELECT id FROM battlepass_submissions
       WHERE task_id = ? AND uid = ? AND status IN ('pending', 'approved')`,
      taskId,
      uid
    );

    if (previous) {
      return error("Ты уже отправил это задание");
    }

    await run(
      DB,
      `INSERT INTO battlepass_submissions
       (task_id, uid, proof_url, status)
       VALUES (?, ?, ?, 'pending')`,
      taskId,
      uid,
      proof
    );

    return json({ success: true });
  }

  // ИСТОРИЯ МОИХ ЗАДАНИЙ
  if (path === "/api/battlepass/submissions" && method === "GET") {
    const submissions = await all(
      DB,
      `SELECT s.*, t.title, t.reward
       FROM battlepass_submissions s
       JOIN battlepass_tasks t ON t.id = s.task_id
       WHERE s.uid = ?
       ORDER BY s.id DESC`,
      uid
    );

    return json(submissions);
  }

  // МЕДИА-ПАРТНЁР: МОЯ ИНФОРМАЦИЯ
  if (path === "/api/partner/me" && method === "GET") {
    const partner = await one(
      DB,
      `SELECT * FROM media_partners WHERE uid = ?`,
      uid
    );

    const application = await one(
      DB,
      `SELECT * FROM media_partner_applications
       WHERE uid = ? ORDER BY id DESC LIMIT 1`,
      uid
    );

    const stats = partner ? await one(
      DB,
      `SELECT
         (SELECT COUNT(*) FROM referral_clicks
          WHERE partner_uid = ?) AS clicks,
         (SELECT COUNT(*) FROM referral_rewards
          WHERE partner_uid = ?) AS registrations,
         (SELECT COALESCE(SUM(partner_reward), 0)
          FROM referral_rewards WHERE partner_uid = ?) AS earned`,
      uid, uid, uid
    ) : null;

    const content = await all(
      DB,
      `SELECT * FROM partner_content
       WHERE uid = ? ORDER BY id DESC LIMIT 50`,
      uid
    );

    return json({
      isPartner: !!partner,
      partner,
      application,
      stats,
      content,
      referralLink: partner
        ? `${url.origin}/?ref=${partner.referral_code}`
        : null
    });
  }

  // ПОДАТЬ ЗАЯВКУ В МЕДИА-ПАРТНЁРЫ
  if (path === "/api/partner/apply" && method === "POST") {
    const socialUrl = clean(body.social_url, 300);
    const subscribers = number(body.subscribers, 0, 100000000);
    const about = clean(body.about, 1000);
    const promotionPlan = clean(body.promotion_plan, 1000);

    if (!validUrl(socialUrl)) return error("Укажи корректную ссылку на соцсеть");

    const existingPartner = await one(
      DB,
      "SELECT uid FROM media_partners WHERE uid = ?",
      uid
    );

    if (existingPartner) return error("Ты уже являешься медиа-партнёром");

    const pending = await one(
      DB,
      `SELECT id FROM media_partner_applications
       WHERE uid = ? AND status = 'pending'`,
      uid
    );

    if (pending) return error("Твоя заявка уже рассматривается");

    await run(
      DB,
      `INSERT INTO media_partner_applications
       (uid, social_url, subscribers, about, promotion_plan)
       VALUES (?, ?, ?, ?, ?)`,
      uid,
      socialUrl,
      subscribers,
      about,
      promotionPlan
    );

    return json({ success: true });
  }

  // ОТПРАВИТЬ КОНТЕНТ НА ПРОВЕРКУ
  if (path === "/api/partner/content" && method === "POST") {
    const title = clean(body.title, 150);
    const contentUrl = clean(body.url, 500);

    if (!title) return error("Укажи название публикации");
    if (!validUrl(contentUrl)) return error("Некорректная ссылка");

    const partner = await one(
      DB,
      "SELECT uid FROM media_partners WHERE uid = ? AND active = 1",
      uid
    );

    if (!partner) return error("Эта функция доступна медиа-партнёрам");

    await run(
      DB,
      `INSERT INTO partner_content (uid, title, url)
       VALUES (?, ?, ?)`,
      uid,
      title,
      contentUrl
    );

    return json({ success: true });
  }

  // АКТИВАЦИЯ PREMIUM-КОДА
  if (path === "/api/premium/activate" && method === "POST") {
    const code = clean(body.code, 40).toUpperCase();

    if (!code) return error("Введи код");

    if (current.user.is_premium) {
      return error("Premium Pass уже активирован");
    }

    const premiumCode = await one(
      DB,
      `SELECT * FROM premium_codes
       WHERE code = ? AND used_by IS NULL`,
      code
    );

    if (!premiumCode) return error("Код недействителен или уже использован");

    await batch(DB, [
      DB.prepare(
        `UPDATE premium_codes
         SET used_by = ?, used_at = CURRENT_TIMESTAMP
         WHERE id = ? AND used_by IS NULL`
      ).bind(uid, premiumCode.id),

      DB.prepare(
        `UPDATE users SET is_premium = 1 WHERE uid = ?`
      ).bind(uid)
    ]);

    return json({ success: true });
  }

  // АДМИН-ПАНЕЛЬ
  if (path.startsWith("/api/admin/")) {
    await requireAdmin(request, env);

    if (path === "/api/admin/overview" && method === "GET") {
      return json(await adminOverview(DB));
    }

    if (path === "/api/admin/users" && method === "GET") {
      const q = clean(url.searchParams.get("q"), 50);

      const users = await all(
        DB,
        `SELECT uid, email, username, photo_url,
                coins, elo, wins, losses, games_played,
                is_banned, ban_reason, is_premium, last_seen
         FROM users
         WHERE (? = ''
           OR username LIKE ?
           OR email LIKE ?
           OR uid = ?)
         ORDER BY created_at DESC LIMIT 200`,
        q,
        `%${q}%`,
        `%${q}%`,
        q
      );

      return json(users);
    }

    // НАЧИСЛЕНИЕ ИЛИ СПИСАНИЕ GC POINTS
    if (path === "/api/admin/wallet/credit" && method === "POST") {
      const targetUid = clean(body.uid, 150);
      const amount = number(body.amount, 0, 1000000);
      const description = clean(body.description || body.reason, 300);
      const operation = body.operation === "debit" ? "debit" : "credit";

      if (!targetUid || !amount) return error("Укажи игрока и сумму");

      const target = await one(
        DB,
        "SELECT uid FROM users WHERE uid = ?",
        targetUid
      );

      if (!target) return error("Игрок не найден");

      if (operation === "debit") {
        await removeCoins(DB, targetUid, amount, description || "Списание администратором");
      } else {
        await addCoins(DB, targetUid, amount, description || "Начисление администратором", "admin");
      }

      await run(
        DB,
        `INSERT INTO wallet_admin_logs
         (admin_uid, target_uid, amount, operation, reason)
         VALUES (?, ?, ?, ?, ?)`,
        uid,
        targetUid,
        amount,
        operation,
        description
      );

      await logAdmin(
        DB,
        uid,
        operation === "credit" ? "wallet_credit" : "wallet_debit",
        `${targetUid}: ${amount} GC Points. ${description}`
      );

      return json({ success: true });
    }

    // БЛОКИРОВКА И РАЗБЛОКИРОВКА
    if (path === "/api/admin/ban" && method === "POST") {
      const targetUid = clean(body.uid, 150);
      const banned = body.banned !== false;
      const reason = clean(body.reason, 300);

      if (!targetUid) return error("Не указан UID");
      if (targetUid === uid) return error("Нельзя заблокировать самого себя");

      await run(
        DB,
        `UPDATE users
         SET is_banned = ?, ban_reason = ?
         WHERE uid = ?`,
        banned ? 1 : 0,
        banned ? reason : "",
        targetUid
      );

      await logAdmin(
        DB,
        uid,
        banned ? "user_banned" : "user_unbanned",
        targetUid
      );

      return json({ success: true });
    }

    // СОЗДАНИЕ НОВОСТИ
    if (path === "/api/admin/news" && method === "POST") {
      const title = clean(body.title, 150);
      const content = clean(body.content, 10000);
      const imageData = body.image_data || "";

      if (!title || !content) return error("Заполни заголовок и текст");

      if (imageData &&
          (!isImage(imageData) || imageData.length > 500000)) {
        return error("Изображение должно быть JPEG, PNG или WebP и не больше 500 КБ");
      }

      await run(
        DB,
        `INSERT INTO news (title, content, author, image_data)
         VALUES (?, ?, ?, ?)`,
        title,
        content,
        current.user.username || "Администратор",
        imageData
      );

      await logAdmin(DB, uid, "news_published", title);

      return json({ success: true });
    }

    // УДАЛЕНИЕ НОВОСТИ
    if (path === "/api/admin/news/delete" && method === "POST") {
      const id = number(body.id, 0, 2147483647);

      await run(DB, "DELETE FROM news WHERE id = ?", id);
      return json({ success: true });
    }

    // СОЗДАТЬ ЗАДАНИЕ BATTLE PASS
    if (path === "/api/admin/battlepass/tasks" && method === "POST") {
      const title = clean(body.title, 150);
      const description = clean(body.description, 1000);
      const reward = number(body.reward, 0, 100000);
      const taskType = body.task_type === "weekly" ? "weekly" : "daily";
      const track = body.track === "premium" ? "premium" : "free";
      const deadline = clean(body.deadline, 40);

      if (!title) return error("Укажи название задания");

      await run(
        DB,
        `INSERT INTO battlepass_tasks
         (title, description, reward, task_type, track, deadline, active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        title,
        description,
        reward,
        taskType,
        track,
        deadline || null
      );

      await logAdmin(DB, uid, "battlepass_task_created", title);

      return json({ success: true });
    }

    // СПИСОК ВСЕХ ЗАДАНИЙ BATTLE PASS
    if (path === "/api/admin/battlepass/tasks" && method === "GET") {
      return json(await all(
        DB,
        "SELECT * FROM battlepass_tasks ORDER BY id DESC"
      ));
    }

    // ВКЛЮЧИТЬ / ВЫКЛЮЧИТЬ ЗАДАНИЕ
    if (path === "/api/admin/battlepass/task-toggle" && method === "POST") {
      const id = number(body.id, 0, 2147483647);
      const active = body.active ? 1 : 0;

      await run(
        DB,
        "UPDATE battlepass_tasks SET active = ? WHERE id = ?",
        active,
        id
      );

      return json({ success: true });
    }

    // ЗАЯВКИ BATTLE PASS
    if (path === "/api/admin/battlepass/submissions" && method === "GET") {
      const submissions = await all(
        DB,
        `SELECT s.*, t.title, t.reward, t.track,
                u.username, u.email, u.photo_url
         FROM battlepass_submissions s
         JOIN battlepass_tasks t ON t.id = s.task_id
         JOIN users u ON u.uid = s.uid
         ORDER BY
           CASE WHEN s.status = 'pending' THEN 0 ELSE 1 END,
           s.id DESC
         LIMIT 200`
      );

      return json(submissions);
    }

    // ПРОВЕРКА ЗАДАНИЯ
    if (path === "/api/admin/battlepass/review" && method === "POST") {
      const id = number(body.id, 0, 2147483647);
      const action = clean(body.action, 20);
      const reason = clean(body.reason, 500);

      const submission = await one(
        DB,
        `SELECT s.*, t.reward
         FROM battlepass_submissions s
         JOIN battlepass_tasks t ON t.id = s.task_id
         WHERE s.id = ?`,
        id
      );

      if (!submission || submission.status !== "pending") {
        return error("Заявка уже проверена или не найдена");
      }

      if (action === "approve") {
        await run(
          DB,
          `UPDATE battlepass_submissions
           SET status = 'approved',
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reason,
          id
        );

        await addCoins(
          DB,
          submission.uid,
          submission.reward,
          "Награда за задание Battle Pass",
          "battlepass"
        );
      } else if (action === "reject") {
        await run(
          DB,
          `UPDATE battlepass_submissions
           SET status = 'rejected',
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reason,
          id
        );
      } else {
        return error("Неизвестное действие");
      }

      await logAdmin(DB, uid, "battlepass_review", `Заявка ${id}: ${action}`);

      return json({ success: true });
    }

    // ЗАЯВКИ НА ВЫВОД
    if (path === "/api/admin/withdrawals" && method === "GET") {
      return json(await all(
        DB,
        `SELECT w.*, u.username, u.email
         FROM withdrawals w
         JOIN users u ON u.uid = w.uid
         ORDER BY
           CASE WHEN w.status = 'pending' THEN 0 ELSE 1 END,
           w.id DESC
         LIMIT 200`
      ));
    }

    if (path === "/api/admin/withdrawals/review" && method === "POST") {
      const id = number(body.id, 0, 2147483647);
      const action = clean(body.action, 20);
      const reason = clean(body.reason, 300);

      const withdrawal = await one(
        DB,
        "SELECT * FROM withdrawals WHERE id = ?",
        id
      );

      if (!withdrawal || withdrawal.status !== "pending") {
        return error("Заявка уже обработана или не найдена");
      }

      if (action === "approve") {
        await run(
          DB,
          "UPDATE withdrawals SET status = 'approved' WHERE id = ?",
          id
        );
      } else if (action === "reject") {
        await run(
          DB,
          "UPDATE withdrawals SET status = 'rejected' WHERE id = ?",
          id
        );

        await addCoins(
          DB,
          withdrawal.uid,
          withdrawal.amount,
          "Возврат GC Points: заявка на вывод отклонена",
          "refund"
        );
      } else {
        return error("Неизвестное действие");
      }

      await logAdmin(DB, uid, "withdrawal_review", `${id}: ${action}. ${reason}`);

      return json({ success: true });
    }

    // ЗАЯВКИ МЕДИА-ПАРТНЁРОВ
    if (path === "/api/admin/partners/applications" && method === "GET") {
      return json(await all(
        DB,
        `SELECT a.*, u.username, u.email, u.photo_url
         FROM media_partner_applications a
         JOIN users u ON u.uid = a.uid
         ORDER BY
           CASE WHEN a.status = 'pending' THEN 0 ELSE 1 END,
           a.id DESC
         LIMIT 200`
      ));
    }

    // ОДОБРИТЬ / ОТКЛОНИТЬ МЕДИА-ПАРТНЁРА
    if (path === "/api/admin/partners/review" && method === "POST") {
      const id = number(body.id, 0, 2147483647);
      const action = clean(body.action, 20);
      const reason = clean(body.reason, 500);

      const application = await one(
        DB,
        "SELECT * FROM media_partner_applications WHERE id = ?",
        id
      );

      if (!application || application.status !== "pending") {
        return error("Заявка уже обработана или не найдена");
      }

      if (action === "approve") {
        let referralCode = uidCode(10);

        for (let i = 0; i < 5; i++) {
          const exists = await one(
            DB,
            "SELECT uid FROM media_partners WHERE referral_code = ?",
            referralCode
          );

          if (!exists) break;
          referralCode = uidCode(10);
        }

        await run(
          DB,
          `INSERT OR IGNORE INTO media_partners
           (uid, referral_code, active)
           VALUES (?, ?, 1)`,
          application.uid,
          referralCode
        );

        // Создаём 10 уникальных одноразовых Premium-кодов.
        const existingCodes = await one(
          DB,
          "SELECT COUNT(*) AS count FROM premium_codes WHERE partner_uid = ?",
          application.uid
        );

        if (!existingCodes?.count) {
          const statements = [];

          for (let i = 0; i < 10; i++) {
            statements.push(
              DB.prepare(
                `INSERT INTO premium_codes (code, partner_uid)
                 VALUES (?, ?)`
              ).bind(uidCode(12), application.uid)
            );
          }

          await batch(DB, statements);
        }

        await run(
          DB,
          `UPDATE media_partner_applications
           SET status = 'approved',
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reason,
          id
        );
      } else if (action === "reject") {
        await run(
          DB,
          `UPDATE media_partner_applications
           SET status = 'rejected',
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reason,
          id
        );
      } else {
        return error("Неизвестное действие");
      }

      await logAdmin(DB, uid, "partner_application_review", `${id}: ${action}`);

      return json({ success: true });
    }

    // СПИСОК МЕДИА-ПАРТНЁРОВ
    if (path === "/api/admin/partners" && method === "GET") {
      return json(await all(
        DB,
        `SELECT p.*, u.username, u.email,
         (SELECT COUNT(*) FROM referral_clicks r
          WHERE r.partner_uid = p.uid) AS clicks,
         (SELECT COUNT(*) FROM referral_rewards r
          WHERE r.partner_uid = p.uid) AS registrations,
         (SELECT COALESCE(SUM(partner_reward), 0)
          FROM referral_rewards r WHERE r.partner_uid = p.uid) AS earned
         FROM media_partners p
         JOIN users u ON u.uid = p.uid
         ORDER BY p.approved_at DESC`
      ));
    }

    // ДОБАВИТЬ МЕДИА-ПАРТНЁРА ВРУЧНУЮ
    if (path === "/api/admin/partners/add" && method === "POST") {
      const targetUid = clean(body.uid, 150);

      const target = await one(
        DB,
        "SELECT uid FROM users WHERE uid = ?",
        targetUid
      );

      if (!target) return error("Игрок не найден");

      const existing = await one(
        DB,
        "SELECT uid FROM media_partners WHERE uid = ?",
        targetUid
      );

      if (existing) return error("Игрок уже партнёр");

      const code = uidCode(10);

      await run(
        DB,
        `INSERT INTO media_partners (uid, referral_code)
         VALUES (?, ?)`,
        targetUid,
        code
      );

      const statements = [];

      for (let i = 0; i < 10; i++) {
        statements.push(
          DB.prepare(
            "INSERT INTO premium_codes (code, partner_uid) VALUES (?, ?)"
          ).bind(uidCode(12), targetUid)
        );
      }

      await batch(DB, statements);

      await logAdmin(DB, uid, "partner_added", targetUid);

      return json({ success: true, referral_code: code });
    }

    // УДАЛИТЬ / ОТКЛЮЧИТЬ ПАРТНЁРА
    if (path === "/api/admin/partners/toggle" && method === "POST") {
      const targetUid = clean(body.uid, 150);
      const active = body.active ? 1 : 0;

      await run(
        DB,
        "UPDATE media_partners SET active = ? WHERE uid = ?",
        active,
        targetUid
      );

      await logAdmin(DB, uid, "partner_toggle", `${targetUid}: ${active}`);

      return json({ success: true });
    }

    // СПИСОК КОДОВ ПАРТНЁРА
    if (path === "/api/admin/partners/codes" && method === "GET") {
      const targetUid = clean(url.searchParams.get("uid"), 150);

      return json(await all(
        DB,
        `SELECT code, used_by, used_at, created_at
         FROM premium_codes
         WHERE partner_uid = ?
         ORDER BY id DESC`,
        targetUid
      ));
    }

    // ПРОВЕРКА КОНТЕНТА ПАРТНЁРОВ
    if (path === "/api/admin/partners/content" && method === "GET") {
      return json(await all(
        DB,
        `SELECT c.*, u.username, u.email
         FROM partner_content c
         JOIN users u ON u.uid = c.uid
         ORDER BY
           CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END,
           c.id DESC
         LIMIT 200`
      ));
    }

    if (path === "/api/admin/partners/content/review" && method === "POST") {
      const id = number(body.id, 0, 2147483647);
      const action = clean(body.action, 20);
      const reason = clean(body.reason, 500);
      const reward = number(body.reward, 0, 500);

      const item = await one(
        DB,
        "SELECT * FROM partner_content WHERE id = ?",
        id
      );

      if (!item || item.status !== "pending") {
        return error("Публикация уже проверена или не найдена");
      }

      if (action === "approve") {
        await run(
          DB,
          `UPDATE partner_content
           SET status = 'approved',
               reward = ?,
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reward,
          reason,
          id
        );

        if (reward > 0) {
          await addCoins(
            DB,
            item.uid,
            reward,
            "Награда за публикацию медиа-партнёра",
            "partner_content"
          );
        }
      } else if (action === "reject") {
        await run(
          DB,
          `UPDATE partner_content
           SET status = 'rejected',
               admin_reason = ?,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          reason,
          id
        );
      } else {
        return error("Неизвестное действие");
      }

      await logAdmin(DB, uid, "partner_content_review", `${id}: ${action}`);

      return json({ success: true });
    }

    return error("Административный маршрут не найден", 404);
  }

  return error("Маршрут не найден", 404);
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      const message = err?.message || "Внутренняя ошибка сервера";

      const status =
        message.includes("Необходим вход") ||
        message.includes("Недействительный токен")
          ? 401
          : message.includes("Недостаточно прав")
            ? 403
            : message.includes("заблокирован")
              ? 403
              : 500;

      return json({ error: message }, status);
    }
  }
};
