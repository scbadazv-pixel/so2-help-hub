
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization"
};

const json = (data, status = 200) => new Response(
  JSON.stringify(data),
  { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }
);

const fail = (message, status = 400) => json({ error: message }, status);

function uid() {
  return crypto.randomUUID();
}

function now() {
  return new Date().toISOString();
}

function amount(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : NaN;
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) throw new Error("Необходим вход в аккаунт");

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
  const user = data.users?.[0];

  if (!response.ok || !user || user.disabled) {
    throw new Error("Недействительный или заблокированный аккаунт");
  }

  return {
    uid: user.localId,
    email: user.email || "",
    name: user.displayName || "Игрок",
    photo: user.photoUrl || ""
  };
}

function isAdmin(user, env) {
  const ids = (env.ADMIN_UIDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

  return ids.includes(user.uid);
}

async function ensureUser(db, user) {
  await db.prepare(`
    INSERT OR IGNORE INTO users
    (uid,email,display_name,photo_url,bio,elo,wins,losses,balance,banned,created_at)
    VALUES(?,?,?,?,?,1000,0,0,0,0,?)
  `).bind(
    user.uid, user.email, user.name, user.photo, "", now()
  ).run();

  const existing = await db.prepare(
    "SELECT banned FROM users WHERE uid=?"
  ).bind(user.uid).first();

  if (!existing) throw new Error("Не удалось создать профиль");
  if (existing.banned) throw new Error("Аккаунт заблокирован");
}

async function getUser(db, uidValue) {
  return db.prepare("SELECT * FROM users WHERE uid=?")
    .bind(uidValue).first();
}

async function requireAdmin(user, env) {
  if (!isAdmin(user, env)) throw new Error("Недостаточно прав");
}

async function addCoins(db, userUid, value, kind, note) {
  const n = amount(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error("Некорректное количество GC");
  }

  await db.batch([
    db.prepare(
      "UPDATE users SET balance=balance+? WHERE uid=?"
    ).bind(n, userUid),
    db.prepare(`
      INSERT INTO transactions(id,uid,kind,amount,status,note,created_at)
      VALUES(?,?,?,?,?,?,?)
    `).bind(uid(), userUid, kind, n, "completed", note, now())
  ]);
}

async function route(request, env, user) {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/me" && method === "GET") {
    const u = await getUser(db, user.uid);
    return json({
      user: u,
      wallet: { balance: u.balance },
      isAdmin: isAdmin(user, env)
    });
  }

  if (path === "/api/profile" && method === "POST") {
    const b = await body(request);
    const name = String(b.displayName || "").trim().slice(0, 32);
    const bio = String(b.bio || "").trim().slice(0, 240);
    if (!name) return fail("Укажи имя игрока");

    await db.prepare(
      "UPDATE users SET display_name=?,bio=? WHERE uid=?"
    ).bind(name, bio, user.uid).run();

    return json({ success: true });
  }

  if (path === "/api/wallet" && method === "GET") {
    const u = await getUser(db, user.uid);
    const transactions = await db.prepare(
      "SELECT * FROM transactions WHERE uid=? ORDER BY created_at DESC LIMIT 100"
    ).bind(user.uid).all();

    return json({
      wallet: { balance: u.balance },
      transactions: transactions.results || []
    });
  }

  if (path === "/api/withdrawals" && method === "POST") {
    const b = await body(request);
    const n = amount(b.amount);

    if (!Number.isSafeInteger(n) || n < 100) {
      return fail("Минимальная сумма — 100 GC");
    }

    if (!String(b.details || "").trim()) {
      return fail("Укажи реквизиты");
    }

    const u = await getUser(db, user.uid);
    if (u.balance < n) return fail("Недостаточно GC");

    const id = uid();

    await db.batch([
      db.prepare("UPDATE users SET balance=balance-? WHERE uid=?")
        .bind(n, user.uid),
      db.prepare(`
        INSERT INTO withdrawals(id,uid,amount,method,details,status,created_at)
        VALUES(?,?,?,?,?,'pending',?)
      `).bind(
        id, user.uid, n,
        String(b.method || "").slice(0, 60),
        String(b.details).slice(0, 500),
        now()
      ),
      db.prepare(`
        INSERT INTO transactions(id,uid,kind,amount,status,note,created_at)
        VALUES(?,?,?,?,?,?,?)
      `).bind(uid(), user.uid, "withdrawal", -n, "pending",
        "Заявка на вывод " + id, now())
    ]);

    return json({ success: true, id });
  }

  if (path === "/api/news" && method === "GET") {
    const result = await db.prepare(
      "SELECT * FROM news ORDER BY created_at DESC LIMIT 50"
    ).all();
    return json({ news: result.results || [] });
  }

  if (path === "/api/leaderboard" && method === "GET") {
    const result = await db.prepare(`
      SELECT uid,display_name,elo,wins,losses
      FROM users WHERE banned=0
      ORDER BY elo DESC,wins DESC LIMIT 100
    `).all();

    return json({
      players: (result.results || []).map((p, i) => ({
        ...p, place: i + 1
      }))
    });
  }

  if (path === "/api/matches/join" && method === "POST") {
    const b = await body(request);
    if (!["1v1", "2v2"].includes(b.mode)) return fail("Неизвестный режим");

    const existing = await db.prepare(
      "SELECT id FROM match_queue WHERE uid=?"
    ).bind(user.uid).first();

    if (existing) return json({ message: "Ты уже находишься в очереди." });

    await db.prepare(`
      INSERT INTO match_queue(id,uid,mode,created_at)
      VALUES(?,?,?,?)
    `).bind(uid(), user.uid, b.mode, now()).run();

    return json({ message: "Ты добавлен в очередь. Ожидай соперника." });
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await db.prepare("DELETE FROM match_queue WHERE uid=?")
      .bind(user.uid).run();
    return json({ success: true });
  }

  if (path === "/api/matches/history" && method === "GET") {
    const result = await db.prepare(`
      SELECT * FROM matches
      WHERE player_a=? OR player_b=?
      ORDER BY created_at DESC LIMIT 100
    `).bind(user.uid, user.uid).all();

    return json({ matches: result.results || [] });
  }

  if (path === "/api/clans" && method === "GET") {
    const result = await db.prepare(`
      SELECT c.*,
      (SELECT COUNT(*) FROM clan_members m WHERE m.clan_id=c.id) AS members
      FROM clans c ORDER BY c.created_at DESC
    `).all();

    return json({ clans: result.results || [] });
  }

  if (path === "/api/clans" && method === "POST") {
    const b = await body(request);
    const name = String(b.name || "").trim().slice(0, 32);
    const tag = String(b.tag || "").trim().slice(0, 6).toUpperCase();

    if (name.length < 3 || tag.length < 2) {
      return fail("Название должно содержать минимум 3 символа, тег — 2");
    }

    const existing = await db.prepare(
      "SELECT id FROM clan_members WHERE uid=?"
    ).bind(user.uid).first();

    if (existing) return fail("Ты уже состоишь в клане");

    const id = uid();

    await db.batch([
      db.prepare(`
        INSERT INTO clans(id,name,tag,description,owner_uid,created_at)
        VALUES(?,?,?,?,?,?)
      `).bind(
        id, name, tag,
        String(b.description || "").slice(0, 300),
        user.uid, now()
      ),
      db.prepare(`
        INSERT INTO clan_members(id,clan_id,uid,role,created_at)
        VALUES(?,?,?,'leader',?)
      `).bind(uid(), id, user.uid, now())
    ]);

    return json({ success: true, id });
  }

  if (path === "/api/clans/join" && method === "POST") {
    const b = await body(request);
    const clan = await db.prepare(
      "SELECT id FROM clans WHERE id=?"
    ).bind(b.clanId).first();

    if (!clan) return fail("Клан не найден");

    const member = await db.prepare(
      "SELECT id FROM clan_members WHERE uid=?"
    ).bind(user.uid).first();

    if (member) return fail("Ты уже состоишь в клане");

    await db.prepare(`
      INSERT INTO clan_members(id,clan_id,uid,role,created_at)
      VALUES(?,?,?,'member',?)
    `).bind(uid(), clan.id, user.uid, now()).run();

    return json({ success: true });
  }

  if (path === "/api/clans/me" && method === "GET") {
    const member = await db.prepare(`
      SELECT c.* FROM clans c
      JOIN clan_members m ON m.clan_id=c.id
      WHERE m.uid=?
    `).bind(user.uid).first();

    if (!member) return json({ clan: null, members: [] });

    const members = await db.prepare(`
      SELECT u.uid,u.display_name,m.role
      FROM clan_members m JOIN users u ON u.uid=m.uid
      WHERE m.clan_id=?
    `).bind(member.id).all();

    return json({ clan: member, members: members.results || [] });
  }

  if (path === "/api/friends" && method === "GET") {
    const result = await db.prepare(`
      SELECT f.status,u.uid,u.display_name
      FROM friends f JOIN users u
      ON u.uid=CASE WHEN f.from_uid=? THEN f.to_uid ELSE f.from_uid END
      WHERE f.from_uid=? OR f.to_uid=?
    `).bind(user.uid, user.uid, user.uid).all();

    return json({ friends: result.results || [] });
  }

  if (path === "/api/friends/add" && method === "POST") {
    const b = await body(request);
    const target = String(b.uid || "").trim();
    if (!target || target === user.uid) return fail("Некорректный UID");

    const other = await getUser(db, target);
    if (!other) return fail("Игрок не найден");

    await db.prepare(`
      INSERT OR IGNORE INTO friends(id,from_uid,to_uid,status,created_at)
      VALUES(?,?,?,'pending',?)
    `).bind(uid(), user.uid, target, now()).run();

    return json({ success: true });
  }

  if (path === "/api/messages" && method === "GET") {
    const peer = url.searchParams.get("with");
    if (!peer) return fail("Не указан собеседник");

    const result = await db.prepare(`
      SELECT * FROM messages
      WHERE (sender_uid=? AND receiver_uid=?)
      OR (sender_uid=? AND receiver_uid=?)
      ORDER BY created_at ASC LIMIT 100
    `).bind(user.uid, peer, peer, user.uid).all();

    return json({ messages: result.results || [] });
  }

  if (path === "/api/messages" && method === "POST") {
    const b = await body(request);
    const peer = String(b.to || "").trim();
    const text = String(b.message || "").trim();

    if (!peer || !text || text.length > 2000) return fail("Проверь сообщение");
    if (!(await getUser(db, peer))) return fail("Собеседник не найден");

    await db.prepare(`
      INSERT INTO messages(id,sender_uid,receiver_uid,body,created_at)
      VALUES(?,?,?,?,?)
    `).bind(uid(), user.uid, peer, text, now()).run();

    return json({ success: true });
  }

  if (path === "/api/invites" && method === "GET") {
    let invite = await db.prepare(
      "SELECT * FROM invites WHERE owner_uid=?"
    ).bind(user.uid).first();

    if (!invite) {
      const code = crypto.randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
      await db.prepare(`
        INSERT INTO invites(owner_uid,code,created_at)
        VALUES(?,?,?)
      `).bind(user.uid, code, now()).run();
      invite = { owner_uid: user.uid, code };
    }

    const stats = await db.prepare(`
      SELECT COUNT(*) AS invited,
      COALESCE(SUM(rewarded),0) AS earned
      FROM invite_uses WHERE owner_uid=?
    `).bind(user.uid).first();

    return json({
      code: invite.code,
      link: "https://so2-help-hub.scbadazv.workers.dev/?ref=" + invite.code,
      invited: stats.invited || 0,
      earned: stats.earned || 0
    });
  }

  if (path === "/api/achievements" && method === "GET") {
    const list = await db.prepare(
      "SELECT * FROM achievements ORDER BY title"
    ).all();

    const selected = await db.prepare(
      "SELECT achievement_id FROM featured_achievements WHERE uid=?"
    ).bind(user.uid).all();

    return json({
      achievements: list.results || [],
      selected: (selected.results || []).map(x => x.achievement_id)
    });
  }

  if (path === "/api/achievements/featured" && method === "POST") {
    const b = await body(request);
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids)].slice(0, 3) : [];

    await db.prepare("DELETE FROM featured_achievements WHERE uid=?")
      .bind(user.uid).run();

    for (const id of ids) {
      const exists = await db.prepare(
        "SELECT id FROM achievements WHERE id=?"
      ).bind(id).first();

      if (exists) {
        await db.prepare(`
          INSERT INTO featured_achievements(uid,achievement_id)
          VALUES(?,?)
        `).bind(user.uid, id).run();
      }
    }

    return json({ success: true });
  }

  if (path === "/api/rewards" && method === "GET") {
    const result = await db.prepare(
      "SELECT * FROM trophies WHERE uid=? ORDER BY created_at DESC"
    ).bind(user.uid).all();

    return json({ trophies: result.results || [] });
  }

  if (path === "/api/battlepass" && method === "GET") {
    const tasks = await db.prepare(`
      SELECT id,title,description,type,reward
      FROM battlepass_tasks WHERE active=1
      ORDER BY created_at DESC
    `).all();

    return json({
      level: 1,
      progress: 0,
      tasks: tasks.results || []
    });
  }

  if (path === "/api/battlepass/submissions" && method === "GET") {
    const result = await db.prepare(`
      SELECT s.*,t.title AS task_title
      FROM battlepass_submissions s
      JOIN battlepass_tasks t ON t.id=s.task_id
      WHERE s.uid=? ORDER BY s.created_at DESC
    `).bind(user.uid).all();

    return json({ submissions: result.results || [] });
  }

  if (path === "/api/battlepass/submissions" && method === "POST") {
    if (!env.MEDIA) return fail("Не подключено хранилище R2", 503);

    const form = await request.formData();
    const taskId = String(form.get("taskId") || "");
    const photo = form.get("photo");

    if (!photo || typeof photo.arrayBuffer !== "function") {
      return fail("Фотография не найдена");
    }
    if (!photo.type?.startsWith("image/")) return fail("Нужна фотография");
    if (photo.size > 8 * 1024 * 1024) return fail("Максимум 8 МБ");

    const task = await db.prepare(
      "SELECT id FROM battlepass_tasks WHERE id=? AND active=1"
    ).bind(taskId).first();

    if (!task) return fail("Задание не найдено");

    const duplicate = await db.prepare(`
      SELECT id FROM battlepass_submissions
      WHERE uid=? AND task_id=? AND status='pending'
    `).bind(user.uid, taskId).first();

    if (duplicate) return fail("Заявка уже ожидает проверки");

    const key = "proofs/" + user.uid + "/" + uid();
    await env.MEDIA.put(key, await photo.arrayBuffer(), {
      httpMetadata: { contentType: photo.type }
    });

    await db.prepare(`
      INSERT INTO battlepass_submissions
      (id,uid,task_id,photo_key,status,created_at)
      VALUES(?,?,?,?,'pending',?)
    `).bind(uid(), user.uid, taskId, key, now()).run();

    return json({ success: true });
  }

  if (path === "/api/community/messages" && method === "GET") {
    const result = await db.prepare(`
      SELECT m.body,m.created_at,u.display_name
      FROM community_messages m JOIN users u ON u.uid=m.uid
      ORDER BY m.created_at DESC LIMIT 100
    `).all();

    return json({ messages: (result.results || []).reverse() });
  }

  if (path === "/api/community/messages" && method === "POST") {
    const b = await body(request);
    const text = String(b.message || "").trim();
    if (!text || text.length > 1000) return fail("Некорректное сообщение");

    await db.prepare(`
      INSERT INTO community_messages(id,uid,body,created_at)
      VALUES(?,?,?,?)
    `).bind(uid(), user.uid, text, now()).run();

    return json({ success: true });
  }

  if (path === "/api/feed" && method === "GET") {
    const result = await db.prepare(`
      SELECT f.*,u.display_name FROM feed f
      JOIN users u ON u.uid=f.uid
      ORDER BY f.created_at DESC LIMIT 100
    `).all();

    return json({ posts: result.results || [] });
  }

  if (path === "/api/feed" && method === "POST") {
    const b = await body(request);
    const text = String(b.body || "").trim();
    if (!text || text.length > 1000) return fail("Некорректная публикация");

    await db.prepare(`
      INSERT INTO feed(id,uid,body,created_at)
      VALUES(?,?,?,?)
    `).bind(uid(), user.uid, text, now()).run();

    return json({ success: true });
  }

  if (path === "/api/wars" && method === "GET") {
    const result = await db.prepare(
      "SELECT * FROM wars ORDER BY created_at DESC LIMIT 50"
    ).all();
    return json({ wars: result.results || [] });
  }

  if (path === "/api/clips" && method === "GET") {
    const result = await db.prepare(
      "SELECT * FROM clips ORDER BY created_at DESC LIMIT 50"
    ).all();
    return json({ clips: result.results || [] });
  }

  if (path === "/api/support" && method === "POST") {
    const b = await body(request);
    const text = String(b.message || "").trim();
    if (!text || text.length > 3000) return fail("Некорректное обращение");

    await db.prepare(`
      INSERT INTO support_tickets(id,uid,message,status,created_at)
      VALUES(?,?,?,'open',?)
    `).bind(uid(), user.uid, text, now()).run();

    return json({ success: true });
  }

  if (path.startsWith("/api/admin/")) {
    await requireAdmin(user, env);

    if (path === "/api/admin/overview" && method === "GET") {
      const users = await db.prepare(
        "SELECT COUNT(*) AS n FROM users"
      ).first();
      const pending = await db.prepare(
        "SELECT COUNT(*) AS n FROM withdrawals WHERE status='pending'"
      ).first();
      const queue = await db.prepare(
        "SELECT COUNT(*) AS n FROM match_queue"
      ).first();
      const withdrawals = await db.prepare(`
        SELECT w.*,u.display_name,u.email
        FROM withdrawals w JOIN users u ON u.uid=w.uid
        ORDER BY w.created_at DESC LIMIT 100
      `).all();

      return json({
        users: users.n,
        pending: pending.n,
        queue: queue.n,
        withdrawals: withdrawals.results || []
      });
    }

    if (path === "/api/admin/news" && method === "POST") {
      const b = await body(request);
      const title = String(b.title || "").trim();
      const text = String(b.body || "").trim();
      if (!title || !text) return fail("Заполни заголовок и текст");

      await db.prepare(`
        INSERT INTO news(id,title,body,created_at)
        VALUES(?,?,?,?)
      `).bind(uid(), title.slice(0, 120), text.slice(0, 10000), now()).run();

      return json({ success: true });
    }

    if (path === "/api/admin/withdrawal" && method === "POST") {
      const b = await body(request);
      const decision = b.decision;
      if (!["approve", "reject"].includes(decision)) return fail("Неверное решение");

      const w = await db.prepare(
        "SELECT * FROM withdrawals WHERE id=?"
      ).bind(b.id).first();

      if (!w || w.status !== "pending") return fail("Заявка уже обработана");

      if (decision === "reject") {
        await db.batch([
          db.prepare("UPDATE withdrawals SET status='rejected' WHERE id=? AND status='pending'")
            .bind(w.id),
          db.prepare("UPDATE users SET balance=balance+? WHERE uid=?")
            .bind(w.amount, w.uid),
          db.prepare(`
            INSERT INTO transactions(id,uid,kind,amount,status,note,created_at)
            VALUES(?,?,?,?,?,?,?)
          `).bind(uid(), w.uid, "withdrawal_refund", w.amount, "completed",
            "Возврат отклонённой заявки", now())
        ]);
      } else {
        await db.prepare(
          "UPDATE withdrawals SET status='approved' WHERE id=? AND status='pending'"
        ).bind(w.id).run();
      }

      return json({ success: true });
    }

    if (path === "/api/admin/ban" && method === "POST") {
      const b = await body(request);
      await db.prepare(
        "UPDATE users SET banned=? WHERE uid=?"
      ).bind(b.banned ? 1 : 0, String(b.uid || "")).run();
      return json({ success: true });
    }

    if (path === "/api/admin/wallet/credit" && method === "POST") {
      const b = await body(request);
      const target = String(b.uid || "");
      if (!(await getUser(db, target))) return fail("Игрок не найден");

      await addCoins(
        db, target, b.amount, "admin_credit",
        String(b.reason || "Начисление администрацией").slice(0, 200)
      );
      return json({ success: true });
    }

    if (path === "/api/admin/battlepass/submissions" && method === "GET") {
      const result = await db.prepare(`
        SELECT s.*,u.display_name,t.title AS task_title
        FROM battlepass_submissions s
        JOIN users u ON u.uid=s.uid
        JOIN battlepass_tasks t ON t.id=s.task_id
        ORDER BY s.created_at DESC LIMIT 100
      `).all();

      return json({ submissions: result.results || [] });
    }

    if (path.startsWith("/api/admin/battlepass/submissions/") && method === "POST") {
      const id = decodeURIComponent(path.split("/").pop());
      const b = await body(request);
      if (!["approve", "reject"].includes(b.decision)) return fail("Неверное решение");

      const s = await db.prepare(`
        SELECT s.*,t.reward FROM battlepass_submissions s
        JOIN battlepass_tasks t ON t.id=s.task_id
        WHERE s.id=?
      `).bind(id).first();

      if (!s || s.status !== "pending") return fail("Заявка уже обработана");

      if (b.decision === "approve") {
        const reward = amount(s.reward);
        if (!Number.isSafeInteger(reward) || reward <= 0) return fail("Некорректная награда");

        await db.batch([
          db.prepare(`
            UPDATE battlepass_submissions
            SET status='approved',admin_note=?
            WHERE id=? AND status='pending'
          `).bind(String(b.note || "").slice(0, 300), id),
          db.prepare("UPDATE users SET balance=balance+? WHERE uid=?")
            .bind(reward, s.uid),
          db.prepare(`
            INSERT INTO transactions(id,uid,kind,amount,status,note,created_at)
            VALUES(?,?,?,?,?,?,?)
          `).bind(uid(), s.uid, "battlepass_reward", reward, "completed",
            "Награда за задание Battle Pass", now())
        ]);
      } else {
        await db.prepare(`
          UPDATE battlepass_submissions
          SET status='rejected',admin_note=?
          WHERE id=? AND status='pending'
        `).bind(String(b.note || "").slice(0, 300), id).run();
      }

      return json({ success: true });
    }

    if (path === "/api/admin/battlepass/premium" && method === "POST") {
      const b = await body(request);
      const target = String(b.uid || "");
      if (!(await getUser(db, target))) return fail("Игрок не найден");

      await db.prepare(`
        INSERT INTO premium(uid,enabled,updated_at)
        VALUES(?,?,?)
        ON CONFLICT(uid) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at
      `).bind(target, b.enabled ? 1 : 0, now()).run();

      return json({ success: true });
    }

    if (path === "/api/admin/battlepass/tasks" && method === "POST") {
      const b = await body(request);
      const title = String(b.title || "").trim();
      const reward = amount(b.reward);

      if (!title || !Number.isSafeInteger(reward) || reward <= 0) {
        return fail("Проверь название и награду");
      }

      await db.prepare(`
        INSERT INTO battlepass_tasks(id,title,description,type,reward,active,created_at)
        VALUES(?,?,?,?,?,1,?)
      `).bind(
        uid(), title.slice(0, 120),
        String(b.description || "").slice(0, 1000),
        String(b.type || "daily").slice(0, 20),
        reward, now()
      ).run();

      return json({ success: true });
    }
  }

  return fail("Маршрут не найден", 404);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS });
    }

    try {
      if (!env.DB) return fail("Не подключена база данных D1", 503);

      const user = await authenticate(request, env);
      await ensureUser(env.DB, user);

      return await route(request, env, user);
    } catch (error) {
      return fail(error.message || "Внутренняя ошибка сервера", 400);
    }
  }
};
