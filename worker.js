
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

async function body(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

/* Проверка Firebase ID Token */
async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ")
    ? header.slice(7).trim()
    : "";

  if (!token || !env.FIREBASE_API_KEY) return null;

  try {
    const result = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          idToken: token
        })
      }
    );

    if (!result.ok) return null;

    const data = await result.json();
    return data.users?.[0] || null;
  } catch (error) {
    console.error("Firebase verification error:", error);
    return null;
  }
}

function isAdmin(user, env) {
  const ids = (env.ADMIN_UIDS || "")
    .split(",")
    .map(x => x.trim())
    .filter(Boolean);

  return !!user && ids.includes(user.localId);
}

/* Создание или обновление игрока */
async function ensureUser(db, authUser) {
  await db.prepare(`
    INSERT INTO users
      (uid,email,username,photo_url,last_seen)
    VALUES
      (?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(uid) DO UPDATE SET
      email=excluded.email,
      last_seen=CURRENT_TIMESTAMP
  `).bind(
    authUser.localId,
    authUser.email || "",
    authUser.displayName || "Игрок",
    authUser.photoUrl || ""
  ).run();

  return db.prepare(
    "SELECT * FROM users WHERE uid=?"
  ).bind(authUser.localId).first();
}

async function requireUser(request, env) {
  if (!env.DB) return null;

  const auth = await authenticate(request, env);
  if (!auth) return null;

  const user = await ensureUser(env.DB, auth);

  if (!user || user.is_banned) return null;

  return { auth, user };
}

async function requireAdmin(request, env) {
  const session = await requireUser(request, env);

  if (!session || !isAdmin(session.auth, env)) {
    return null;
  }

  return session;
}

/* Статистика */
async function stats(env) {
  const total = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM users"
  ).first();

  const online = await env.DB.prepare(`
    SELECT COUNT(*) AS count
    FROM users
    WHERE last_seen >= datetime('now','-90 seconds')
  `).first();

  return {
    registered: total?.count ?? 0,
    online: online?.count ?? 0
  };
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: CORS
    });
  }

  /* Проверка состояния сервера */
  if (path === "/api/health") {
    return response({
      ok: true,
      service: "GhostPlay",
      firebaseConfigured: !!env.FIREBASE_API_KEY,
      databaseConfigured: !!env.DB,
      projectConfigured: !!env.FIREBASE_PROJECT_ID
    });
  }

  /* Публичная статистика */
  if (path === "/api/stats" && method === "GET") {
    if (!env.DB) {
      return response({ error: "База данных не подключена" }, 500);
    }

    return response(await stats(env));
  }

  /* Статические файлы сайта */
  if (!path.startsWith("/api/")) {
    return env.ASSETS.fetch(request);
  }

  if (!env.DB) {
    return response({ error: "База данных не подключена" }, 500);
  }

  /* Авторизация */
  const session = await requireUser(request, env);

  if (!session) {
    return response({
      error: "Требуется вход"
    }, 401);
  }

  const { user, auth } = session;
  const db = env.DB;

  /* Мой аккаунт */
  if (path === "/api/me" && method === "GET") {
    return response({
      user: {
        uid: user.uid,
        username: user.username,
        email: user.email,
        photo_url: user.photo_url,
        coins: user.coins,
        elo: user.elo,
        wins: user.wins,
        losses: user.losses,
        games_played: user.games_played,
        premium: !!user.is_premium
      },
      isAdmin: isAdmin(auth, env)
    });
  }

  /* Онлайн */
  if (path === "/api/heartbeat" && method === "POST") {
    await db.prepare(`
      UPDATE users
      SET last_seen=CURRENT_TIMESTAMP
      WHERE uid=?
    `).bind(user.uid).run();

    return response(await stats(env));
  }

  /* Профиль */
  if (path === "/api/profile" && method === "GET") {
    return response({ user });
  }

  if (path === "/api/profile" && method === "POST") {
    const data = await body(request);
    const username = String(data.username || "")
      .trim()
      .slice(0, 20);

    if (username.length < 3) {
      return response({
        error: "Имя должно содержать минимум 3 символа"
      }, 400);
    }

    await db.prepare(`
      UPDATE users
      SET username=?
      WHERE uid=?
    `).bind(username, user.uid).run();

    return response({ ok: true });
  }

  /* Кошелёк */
  if (path === "/api/wallet" && method === "GET") {
    const result = await db.prepare(`
      SELECT id,amount,type,description,created_at
      FROM transactions
      WHERE uid=?
      ORDER BY id DESC
      LIMIT 100
    `).bind(user.uid).all();

    return response({
      coins: user.coins,
      transactions: result.results || []
    });
  }

  /* Новости */
  if (path === "/api/news" && method === "GET") {
    const result = await db.prepare(`
      SELECT
        id,
        title,
        content AS body,
        author,
        created_at
      FROM news
      ORDER BY id DESC
      LIMIT 50
    `).all();

    return response({
      news: result.results || []
    });
  }

  /* Рейтинг */
  if (path === "/api/leaderboard" && method === "GET") {
    const result = await db.prepare(`
      SELECT
        username,
        photo_url,
        elo,
        wins,
        losses,
        games_played
      FROM users
      WHERE is_banned=0
      ORDER BY elo DESC
      LIMIT 100
    `).all();

    return response({
      players: result.results || []
    });
  }

  /* Матчи */
  if (path === "/api/matches/join" && method === "POST") {
    const data = await body(request);
    const mode = ["1v1", "2v2"].includes(data.mode)
      ? data.mode
      : null;

    if (!mode) {
      return response({ error: "Неверный режим" }, 400);
    }

    await db.prepare(`
      INSERT INTO match_queue(uid,mode)
      VALUES(?,?)
      ON CONFLICT(uid)
      DO UPDATE SET
        mode=excluded.mode,
        created_at=CURRENT_TIMESTAMP
    `).bind(user.uid, mode).run();

    return response({
      ok: true,
      status: "searching",
      message: "Вы добавлены в очередь"
    });
  }

  if (path === "/api/matches/leave" && method === "POST") {
    await db.prepare(
      "DELETE FROM match_queue WHERE uid=?"
    ).bind(user.uid).run();

    return response({ ok: true });
  }

  /* Кланы */
  if (path === "/api/clans" && method === "GET") {
    const result = await db.prepare(`
      SELECT
        c.*,
        COUNT(cm.uid) AS members
      FROM clans c
      LEFT JOIN clan_members cm
        ON cm.clan_id=c.id
      GROUP BY c.id
      ORDER BY c.id DESC
    `).all();

    return response({
      clans: result.results || []
    });
  }

  if (path === "/api/clans" && method === "POST") {
    const data = await body(request);

    const name = String(data.name || "")
      .trim()
      .slice(0, 24);

    const tag = String(data.tag || "")
      .trim()
      .slice(0, 8)
      .toUpperCase();

    if (name.length < 3) {
      return response({
        error: "Название слишком короткое"
      }, 400);
    }

    if (!tag) {
      return response({
        error: "Укажи тег клана"
      }, 400);
    }

    try {
      const result = await db.prepare(`
        INSERT INTO clans
          (name,tag,description,owner_uid)
        VALUES (?,?,?,?)
      `).bind(
        name,
        tag,
        String(data.description || "").slice(0, 200),
        user.uid
      ).run();

      await db.prepare(`
        INSERT INTO clan_members
          (clan_id,uid,role)
        VALUES (?,?,'owner')
      `).bind(
        result.meta.last_row_id,
        user.uid
      ).run();

      return response({
        ok: true,
        id: result.meta.last_row_id
      });
    } catch (error) {
      console.error("Clan creation:", error);

      return response({
        error: "Не удалось создать клан. Возможно, название или тег заняты."
      }, 400);
    }
  }

  /* Друзья */
  if (path === "/api/friends" && method === "GET") {
    const result = await db.prepare(`
      SELECT
        u.uid,
        u.username,
        u.photo_url,
        f.status
      FROM friends f
      JOIN users u ON u.uid =
        CASE
          WHEN f.uid=? THEN f.friend_uid
          ELSE f.uid
        END
      WHERE
        (f.uid=? OR f.friend_uid=?)
        AND f.status='accepted'
    `).bind(
      user.uid,
      user.uid,
      user.uid
    ).all();

    return response({
      friends: result.results || []
    });
  }

  /* Личные сообщения */
  if (path === "/api/messages" && method === "GET") {
    const other = url.searchParams.get("with");

    if (!other) {
      return response({
        error: "Укажи собеседника"
      }, 400);
    }

    const result = await db.prepare(`
      SELECT *
      FROM messages
      WHERE
        (sender_uid=? AND receiver_uid=?)
        OR
        (sender_uid=? AND receiver_uid=?)
      ORDER BY id DESC
      LIMIT 100
    `).bind(
      user.uid,
      other,
      other,
      user.uid
    ).all();

    return response({
      messages: (result.results || []).reverse()
    });
  }

  if (path === "/api/messages" && method === "POST") {
    const data = await body(request);

    const receiver = String(data.receiver || "");
    const content = String(data.content || "")
      .trim()
      .slice(0, 1000);

    if (!receiver || !content) {
      return response({
        error: "Пустое сообщение"
      }, 400);
    }

    await db.prepare(`
      INSERT INTO messages
        (sender_uid,receiver_uid,content)
      VALUES (?,?,?)
    `).bind(
      user.uid,
      receiver,
      content
    ).run();

    return response({ ok: true });
  }

  /* Battle Pass */
  if (path === "/api/battlepass" && method === "GET") {
    const tasks = await db.prepare(`
      SELECT
        t.*,
        s.status,
        s.admin_reason
      FROM battlepass_tasks t
      LEFT JOIN battlepass_submissions s
        ON s.task_id=t.id AND s.uid=?
      WHERE t.active=1
      ORDER BY t.id DESC
    `).bind(user.uid).all();

    return response({
      premium: !!user.is_premium,
      tasks: tasks.results || []
    });
  }

  /* Админ-панель */
  if (path.startsWith("/api/admin/")) {
    const admin = await requireAdmin(request, env);

    if (!admin) {
      return response({
        error: "Нет доступа"
      }, 403);
    }

    if (path === "/api/admin/overview" && method === "GET") {
      const totals = await stats(env);

      const coins = await db.prepare(`
        SELECT COALESCE(SUM(coins),0) AS total
        FROM users
      `).first();

      const matches = await db.prepare(`
        SELECT COUNT(*) AS count
        FROM matches
      `).first();

      return response({
        ...totals,
        totalCoins: coins?.total ?? 0,
        matches: matches?.count ?? 0
      });
    }

    if (path === "/api/admin/users" && method === "GET") {
      const result = await db.prepare(`
        SELECT
          uid,
          email,
          username,
          coins,
          elo,
          is_banned,
          created_at,
          last_seen
        FROM users
        ORDER BY created_at DESC
        LIMIT 200
      `).all();

      return response({
        users: result.results || []
      });
    }

    if (path === "/api/admin/ban" && method === "POST") {
      const data = await body(request);

      const target = String(data.uid || "");

      if (!target) {
        return response({
          error: "Не указан UID игрока"
        }, 400);
      }

      if (target === admin.user.uid) {
        return response({
          error: "Нельзя заблокировать самого себя"
        }, 400);
      }

      await db.prepare(`
        UPDATE users
        SET
          is_banned=?,
          ban_reason=?
        WHERE uid=?
      `).bind(
        data.banned ? 1 : 0,
        String(data.reason || ""),
        target
      ).run();

      return response({ ok: true });
    }

    /* Начисление Ghost Coins */
    if (
      path === "/api/admin/wallet/credit" &&
      method === "POST"
    ) {
      const data = await body(request);

      const amount = Math.floor(Number(data.amount));
      const target = String(data.uid || "");

      if (
        !Number.isSafeInteger(amount) ||
        amount < 1 ||
        amount > 1000000
      ) {
        return response({
          error: "Неверная сумма"
        }, 400);
      }

      if (!target) {
        return response({
          error: "Укажи UID игрока"
        }, 400);
      }

      const targetUser = await db.prepare(
        "SELECT uid FROM users WHERE uid=?"
      ).bind(target).first();

      if (!targetUser) {
        return response({
          error: "Игрок не найден"
        }, 404);
      }

      await db.batch([
        db.prepare(`
          UPDATE users
          SET coins=coins+?
          WHERE uid=?
        `).bind(amount, target),

        db.prepare(`
          INSERT INTO transactions
            (uid,amount,type,description)
          VALUES (?,?,?,?)
        `).bind(
          target,
          amount,
          "admin_credit",
          String(data.description || "Начисление администратором").slice(0, 200)
        )
      ]);

      return response({ ok: true });
    }

    /* Публикация новости */
    if (
      path === "/api/admin/news" &&
      method === "POST"
    ) {
      const data = await body(request);

      const title = String(data.title || "")
        .trim()
        .slice(0, 120);

      const content = String(data.body || data.content || "")
        .trim()
        .slice(0, 5000);

      if (!title || !content) {
        return response({
          error: "Заполни заголовок и текст"
        }, 400);
      }

      await db.prepare(`
        INSERT INTO news
          (title,content,author)
        VALUES (?,?,?)
      `).bind(
        title,
        content,
        admin.user.username
      ).run();

      return response({ ok: true });
    }

    return response({
      error: "Неизвестный admin endpoint"
    }, 404);
  }

  return response({
    error: "Маршрут не найден"
  }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error("GhostPlay Worker error:", error);

      return response({
        error: "Внутренняя ошибка сервера",
        details: String(error?.message || error)
      }, 500);
    }
  }
};
