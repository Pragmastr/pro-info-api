const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const axios = require('axios');
const app = express();


const { Redis } = require('@upstash/redis');
const DEV_KEY = process.env.DEV_KEY; 
// Разрешаем фронтенду подключаться
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// =========================================================================
// 🚀 УСКОРЕНИЕ №1: gzip-сжатие ответов. JSON ленты постов с полными
// текстами статей весит сотни килобайт — со сжатием он летает в 3-5 раз
// меньше, страницы на мобильном интернете открываются заметно быстрее.
// (Если пакета нет — просто работаем без сжатия, ничего не ломается.)
// =========================================================================
try {
    const compression = require('compression');
    app.use(compression());
} catch (e) {
    console.warn('Пакет compression не установлен — отвечаем без сжатия (npm install compression)');
}


// 1. Настройка CORS для Express
// На Render в app.js (примерно 28 строка)
const allowedOrigins = [
    'https://pro-info.vercel.app',
    'http://127.0.0.1:5500',
    'http://127.0.0.1:5501',
    'http://localhost:5500',
    'https://iposting.vercel.app',
    'https://info-t.vercel.app',
    'https://iposters.vercel.app'
];

app.use(cors({
    origin: function (origin, callback) {
        // Логируем для отладки
        console.log("Пришел запрос с Origin:", origin);

        // Разрешаем, если адреса нет (например, серверные запросы) или он в списке
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            console.error("CORS отклонил запрос с:", origin);
            callback(new Error('CORS blocked this request'));
        }
    },
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS', 'PATCH', 'DELETE',],
    allowedHeaders: ['Content-Type', 'Authorization']
}));

// =========================================================================
// 🛡 БЕЗОПАСНОСТЬ №1: запрет браузерного кэша для всех API-ответов.
// Раньше Express не отправлял Cache-Control, и браузеры по эвристике
// кэшировали GET /api/article/:id и /api/posts. После правки или
// удаления статьи посетитель мог ещё долго видеть устаревшую версию
// («статья висит в кэше»). Теперь каждый запрос к API идёт честно в сеть,
// а «мгновенность» обеспечивает только наш серверный кэш с принудительной
// инвалидацией при изменениях данных.
// =========================================================================
app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
});

// =========================================================================
// 🛡 БЕЗОПАСНОСТЬ №2: примитивный rate limiter (токен-ведро на IP).
// Без него любой желающий мог долбить /api/publish, /api/comments,
// /api/upload-image и auth-роуты хоть сотней запросов в секунду —
// спам, раздутая база и разбудить-положить Render. Лимиты мягкие:
// обычному пользователю их не заметить.
// =========================================================================
const rateBuckets = new Map();

function rateLimit(bucketKey, max, windowMs) {
    const now = Date.now();
    let bucket = rateBuckets.get(bucketKey);
    if (!bucket || now > bucket.resetAt) {
        bucket = { count: 0, resetAt: now + windowMs };
        rateBuckets.set(bucketKey, bucket);
    }
    // Не даём Map бесконечно расти: подчищаем протухшие ключи
    if (rateBuckets.size > 10000) {
        for (const [key, b] of rateBuckets) {
            if (now > b.resetAt) rateBuckets.delete(key);
        }
    }
    bucket.count++;
    return bucket.count <= max;
}

function clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
    return req.socket.remoteAddress || 'unknown';
}

// 🛡 БЕЗОПАСНОСТЬ №3: валидация и чистка входных данных.
// Все запросы к Supabase идут через supabase-js (PostgREST, параметры
// экранируются библиотекой), поэтому классические SQL-инъекции тут
// невозможны. Но мы всё равно проверяем форматы id и длины полей —
// это отсекает мусор, не даёт протухшим скриптам ломать логику и
// экономит походы в базу.

// Строгая проверка UUID (все id статей, пользователей, закладок)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(value) {
    return typeof value === 'string' && UUID_RE.test(value);
}

// Комментарии в базе имеют числовые id
const NUM_ID_RE = /^\d{1,18}$/;
function isNumericId(value) {
    return (typeof value === 'number' && Number.isInteger(value)) ||
           (typeof value === 'string' && NUM_ID_RE.test(value));
}

// Вырезает ЛЮБЫЕ HTML-теги — для полей, которые обязаны быть чистым
// текстом (заголовки, комменты, имена, никнеймы)
function stripAllTags(value, maxLen = 300) {
    if (typeof value !== 'string') return '';
    const text = value
        .replace(/<[^>]*>/g, ' ')        // сами теги
        .replace(/ +/g, ' ')            // схлопываем пробелы
        .trim();
    return text.slice(0, maxLen);
}

// 🛡 БЕЗОПАСНОСТЬ №4: серверный санитайзер HTML статей (защита от XSS).
// Тексты статей — нарочно HTML (rich-редактор: жирный, размеры, картинки),
// поэтому мы не вырезаем всё, а убираем только опасное:
//   • <script>, <style>, <iframe>, <object>, <embed> и пр. — целиком;
//   • любые on*-обработчики (onerror, onclick...);
//   • javascript:/vbscript: в href/src и посторонние data:-URL.
// Валидные теги оформления (b, i, font, div, img, span...) остаются.
function sanitizeArticleHtml(html, maxLen = 300000) {
    if (typeof html !== 'string' || !html) return '';
    let out = html;

    out = out.replace(/<!--[\s\S]*?-->/g, '');                    // HTML-комментарии
    out = out.replace(/<script[\s\S]*?<\/script\s*>/gi, '');     // скрипты целиком
    out = out.replace(/<style[\s\S]*?<\/style\s*>/gi, '');       // стили целиком
    out = out.replace(/<(iframe|object|embed|svg|math|form|textarea|button|select|input|meta|link|base|applet|audio|video|canvas|template|noscript|frame)\b[\s\S]*?<\/\1\s*>/gi, '');
    out = out.replace(/<\/?\s*(script|iframe|object|embed|svg|math|form|textarea|button|select|input|meta|link|base|applet|audio|video|canvas|template|noscript|style|frame|frameset)\b[^>]*>/gi, '');

    // Все on*="..." / on*='...' / on*=bare атрибуты — вон
    out = out.replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

    // Проверяем значения href/src/srcset: убиваем javascript:, vbscript:
    // и data: (кроме data:image/...;base64 — их вставляет сам буфер обмена)
    out = out.replace(/(\s(?:href|src|srcset)\s*=\s*)(["']?)([^"'>\s]+)\2/gi,
        (match, prefix, quote, value) => {
            const v = value.trim();
            if (/^(javascript|vbscript)\s*:/i.test(v)) return `${prefix}${quote}#${quote}`;
            if (/^data\s*:/i.test(v) && !/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(v)) {
                return `${prefix}${quote}#${quote}`;
            }
            return match;
        });

    return out.slice(0, maxLen);
}

// Картинки статьи: только http(s) или относительный путь от корня сайта
function sanitizeImageUrl(value, fallback = '/img/staty/газета.png') {
    if (typeof value !== 'string' || !value.trim()) return fallback;
    const v = value.trim();
    if (v.length > 2000) return fallback;
    if (/^https?:\/\//i.test(v) || v.startsWith('/') ||
        /^data:image\/(png|jpe?g|gif|webp|bmp);base64,/i.test(v)) {
        return v;
    }
    return fallback;
}

// Никнеймы/имена: чистый текст без тегов
function sanitizeName(value, maxLen = 60) {
    return stripAllTags(value, maxLen);
}


// =========================================================================
// 🗂 КАТЕГОРИИ ПОСТОВ (ручной выбор при создании + автовыбор движка)
// =========================================================================
// Фронтенд даёт автору выбрать категорию пилюлями; если он оставил «Авто»,
// движок классифицирует текст сам и присылает готовое значение. Сервер
// принимает ТОЛЬКО эти категории (или null = без категории, «Инфо»):
// защита от того, чтобы в базу записали произвольный ярлык.
const ALLOWED_CATEGORIES = ['Еда', 'Интернет', 'Искусство', 'Природа', 'Спорт', 'Технологии'];

// Проверка категории: строгое сравнение со списком (никаких «похоже на»)
function normalizeCategory(value) {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    return ALLOWED_CATEGORIES.includes(v) ? v : null;
}

// =========================================================================
// 👥 СООБЩЕСТВА (разделы «как на Пикабу»)
// =========================================================================
// slug — латинский адрес сообщества (community.html?slug=...). Имена у
// пользователей русские, поэтому translitSlug превращает «Капибар-Клуб»
// в «kapibar-klub». Цифры, дефис и латиница остаются, остальное — мимо.
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

function translitSlug(text) {
    const map = {
        'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e',
        'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm',
        'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u',
        'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'ch', 'ш': 'sh', 'щ': 'sch',
        'ъ': '', 'ы': 'y', 'ь': '', 'э': 'e', 'ю': 'yu', 'я': 'ya'
    };
    return String(text || '')
        .toLowerCase()
        .split('')
        .map(ch => (map[ch] !== undefined ? map[ch] : ch))
        .join('')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '');
}

// Проверка «живого» сообщества (для публикации в него).
// Если таблиц ещё нет (SQL-миграция не выполнена) — считаем, что
// сообществ нет вообще, и публикация уйдёт «без сообщества».
async function communitySlugExists(slug) {
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return false;
    try {
        const { data, error } = await supabase
            .from('communities')
            .select('slug')
            .eq('slug', slug)
            .limit(1);
        if (error) return false; // таблицы нет / базы нет — сообщества выключены
        return !!(data && data.length);
    } catch (e) {
        return false;
    }
}

// True, если ошибка Supabase означает «колонки category/community_slug ещё
// не добавлены» (SQL-миграция не выполнена). Тогда публикуем без них —
// сайт продолжает работать, а движок-классификатор фронтенда всё равно
// определит категорию на лету.
function isMissingColumnError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '');
    return code === 'PGRST204' || code === '42703' ||
        (msg.includes('column') && (msg.includes('does not exist') || msg.includes('не существует'))) ||
        msg.includes('Could not find the column');
}


// 2. Ответ для главной страницы
app.get('/', (req, res) => {
    res.json({ message: "Бэкенд Про-Инфо работает!" });
});

// =========================================================================
// 🚀 УСКОРЕНИЕ №2: лёгкий health-check. Отвечает мгновенно и БД не трогает.
// Фронтенд пингует его каждые 13 минут с любой открытой страницы — пока
// хоть у кого-то открыт сайт, бесплатный инстанс Render не засыпает
// (cold start = 30-60 секунд ожидания для всех остальных).
// =========================================================================
app.get('/api/health', (req, res) => {
    res.json({ ok: true, ts: Date.now() });
});

const server = http.createServer(app);

// 3. Настраиваем сокеты (добавлены пропущенные запятые)
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"], // тут была пропущена запятая
        credentials: true
    }, // тут была пропущена запятая
    allowEIO3: true 
});

// let onlineCount = 0;

// io.on('connection', (socket) => {
//     onlineCount++;
//     io.emit('updateCount', onlineCount);

//     socket.on('disconnect', () => {
//         onlineCount--;
//         io.emit('updateCount', onlineCount);
//     });
// });






// const redis = new Redis({
//   url: process.env.KV_REST_API_URL,
//   token: process.env.KV_REST_API_TOKEN,
// });

// // ПАРОЛЬ: измени 'admin123' на свой!
// const ADMIN_PASS = process.env.ADMIN_PASS; 

// // Маршрут получения сообщений
// app.post('/get-msgs', async (req, res) => {
//     try {
//         if (req.body.pass !== ADMIN_PASS) return res.status(403).json({error: "Нет доступа"});
        
//         // Получаем последние 100 сообщений из списка 'chat'
//         const rawMsgs = await redis.lrange('chat', 0, 99);
//         // Декодируем и переворачиваем, чтобы новые были внизу
//         const msgs = rawMsgs.reverse();
//         res.json(msgs);
//     } catch (err) {
//         res.status(500).json({error: err.message});
//     }
// });

// // Маршрут отправки сообщения
// app.post('/add-msg', async (req, res) => {
//     try {
//         const { pass, text, author } = req.body; 
//         if (req.body.pass !== ADMIN_PASS) return res.status(403).json({error: "Нет доступа"});
        
//         const newMsg = {
             
//     text: req.body.text,
//     author: author || "Аноним", 
//     // Эта строка гарантирует московское время вне зависимости от сервера
//     time: new Date().toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' })
  
//         };

        
//         // Сохраняем в начало списка
//         await redis.lpush('chat', newMsg);
//         res.json({status: "ok"});
//     } catch (err) {
//         res.status(500).json({error: err.message});
//     }
// });
// // Роут для удаления сообщения
// app.post('/delete-msg', async (req, res) => {
//     try {
//         const { pass, msgData } = req.body;
//         if (pass !== ADMIN_PASS) return res.status(403).json({ error: "Нет доступа" });

//         // Удаляем именно то сообщение, которое совпадает по тексту и времени
//         // Мы превращаем объект обратно в строку, так как в Redis всё хранится строками
//         await redis.lrem('chat', 0, JSON.stringify(msgData));
        
//         res.json({ status: "deleted" });
//     } catch (err) {
//         res.status(500).json({ error: err.message });
//     }
// });











// // Настройка CORS для работы с Cookie


// const ADMIN_HOME = process.env.ADMIN_HOME;

// app.post('/api/login', (req, res) => {
//     if (req.body.password === ADMIN_HOME) {
//         // Устанавливаем куку, которая будет жить 1 день
//         res.cookie('access_pass', ADMIN_HOME, {
//             maxAge: 86400000, // 24 часа
//             httpOnly: false,  // Чтобы JS на фронте мог её прочитать (для простоты)
//             secure: true,     // Обязательно для Render (HTTPS)
//             sameSite: 'none'  // Обязательно для разных доменов (Vercel -> Render)
//         });
//         return res.json({ success: true });
//     }
//     res.status(401).json({ success: false });
// });

// // Проверка доступа
// app.get('/api/check', (req, res) => {
//     // В реальном мире тут проверяется ТОКЕН, но раз просил только ПАРОЛЬ:
//     if (req.headers.cookie?.includes(`access_pass=${ADMIN_HOME}`)) {
//         res.json({ authorized: true, data: "Добро пожаловать в ваш кабинет!" });
//     } else {
//         res.status(401).json({ authorized: false });
//     }
// });


// let pagesStatus = {
//     global: false,      // Общий рубильник (весь сайт)
//     '/index.html': false,
//     '/second.html': false,
//     '/two page.html': false,
//     '/carta.html': false,
//     '/fact.html': false,
//     '/holiday.html': false,
//     '/why.html': false,
//     // и так далее для всех 8 страниц
// };

// // Универсальный роут для переключения
// app.post('/api/admin/toggle-page', (req, res) => {
//     if (req.headers.cookie?.includes(`access_pass=${ADMIN_HOME}`)) {
//         const { path, status } = req.body; // Получаем путь (например 'global' или '/about.html')
        
//         pagesStatus[path] = status;
        
//         res.json({ success: true, pagesStatus });
//     } else {
//         res.status(403).send("No access");
//     }
// });

// // Публичный роут для проверки статуса
// app.get('/api/public/status', (req, res) => {
//     res.json(pagesStatus); 
// });


// app.get('/api/logout', (req, res) => {
//     res.clearCookie('access_pass', {
//         secure: true,
//         sameSite: 'none'
//     });
//     res.json({ success: true });
// });




const { createClient } = require('@supabase/supabase-js');
// const supabaseUrl = 'https://nwopcdkydnuudovkgvxs.supabase.co'; // замените на свой URL
// const supabaseKey = process.env.SUPABASE_KEY;
// const supabase = createClient(supabaseUrl, supabaseKey);
const crypto = require('crypto');
const GITHUB_TOKEN = process.env.GITHUB_TOKEN; 
const REPO = "Sozdatel1/PRO-info";
const PATH = "posts.json";
require('dotenv').config();
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);
// 🔥 ШАГ 2. АБСОЛЮТНЫЙ ФИКС СИНИОРА: Объявляем и инициализируем суверенный мастер-клиент supabaseAdmin!
// Он берет секретный service_role из переменных окружения и обходит любые блокировки валидатора!
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY, // Наш секретный ключ из env!
  {
    auth: {
        autoRefreshToken: false,
        persistSession: false
    }
  }
);

// =========================================================================
// 🦫 ПЕРЕНОС SUPABASE НА БЭКЕНД
// // С этого момента фронтенд НИКОГДА не обращается к Supabase напрямую:
// // все запросы идут на наш Render-бэкенд. Для auth-роутов (регистрация,
// // вход, обновление токена) нужен ПУБЛИЧНЫЙ ключ — с ним Supabase
// // присылает письмо подтверждения почты точно так же, как раньше.
// // Лучше задать SUPABASE_ANON_KEY в переменных окружения Render;
// // ключ ниже публичный по своей природе (publishable), раньше он
// // и так лежал в открытом коде фронтенда.
// =========================================================================
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_U38NKz2Gg_btgccNGzIDCA_ynTC9x7q';
const supabaseAnon = createClient(process.env.SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
        autoRefreshToken: false,
        persistSession: false
    }
});

// Достаём Bearer-токен из заголовка Authorization (или null)
function getBearerToken(req) {
    const header = req.headers.authorization;
    return header && header.startsWith('Bearer ') ? header.split(' ')[1] : null;
}

// =========================================================================
// 🚀 УСКОРЕНИЕ №3: кэш в памяти процесса.
// Никаких внешних сервисов — обычная Map с TTL. Именно она убирает
// главные тормоза бэкенда:
//   • список пользователей Supabase Auth кэшируется на 5 минут — раньше
//     КАЖДЫЙ запрос ленты/комментов/проверки ника перечитывал всю базу
//     через admin API (сотни миллисекунд, проверка ника — секунды);
//   • проверка Bearer-токена кэшируется на 5 минут — переключение закладки
//     или подписки больше не ждёт отдельный поход в Supabase Auth;
//   • готовые ответы (лента, статья, комменты, счётчики) кэшируются на
//     15-60 секунд и принудительно сбрасываются при изменении данных.
// =========================================================================
const memoryCache = new Map();

function cacheSet(key, value, ttlMs) {
    memoryCache.set(key, { value, expires: Date.now() + ttlMs });
}

function cacheGet(key) {
    const hit = memoryCache.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expires) {
        memoryCache.delete(key);
        return undefined;
    }
    return hit.value;
}

// Сбрасывает все ключи, начинающиеся с prefix
// (например 'myart:' — все личные ленты, или точный ключ 'article:<id>')
function cacheInvalidate(prefix) {
    for (const key of Array.from(memoryCache.keys())) {
        if (key.startsWith(prefix)) memoryCache.delete(key);
    }
}

// Кэшированная страница списка пользователей Auth (5 минут).
// Один и тот же список нужен ленте, комментам и проверкам ника/почты —
// теперь он читается из Supabase один раз, а не при каждом запросе.
async function listUsersCached(page = 1, perPage = 100) {
    const key = `users:p${page}:pp${perPage}`;
    const cached = cacheGet(key);
    if (cached) return cached;

    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage });
    if (error) throw error;

    const result = { users: (data && data.users) || [] };
    cacheSet(key, result, 5 * 60 * 1000);
    return result;
}

// Тот же список, но никогда не бросает исключений — для маршрутов, где
// имена авторов лишь приятный бонус (лента проживёт и без Auth API).
async function safeListUsers(perPage = 1000) {
    try {
        const { users } = await listUsersCached(1, perPage);
        return { users, error: null };
    } catch (e) {
        console.error("Supabase Auth недоступен, имена возьмём из статей:", e.message);
        return { users: [], error: e };
    }
}

// Пользователь по id: сначала из кэшированного списка, потом точечный запрос
async function getUserByIdCached(userId) {
    if (!userId) return null;
    try {
        const { users } = await listUsersCached(1, 1000);
        const found = users.find(u => u.id === userId);
        if (found) return found;
    } catch (e) { /* список не взлетел — пробуем точечно */ }
    try {
        const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
        if (!error && data && data.user) return data.user;
    } catch (e) { /* и точечно не вышло */ }
    return null;
}

// Проверяем сессию по Bearer-токену и возвращаем пользователя Supabase Auth.
// 🚀 Токен одного и того же пользователя проверяется один раз за 5 минут,
// а не при каждом запросе: переключение закладки/подписки экономит целый
// сетевой поход до Supabase Auth (это была половина её задержки).
async function getUserFromRequest(req) {
    const token = getBearerToken(req);
    if (!token) return { user: null, error: { status: 401, message: 'Не авторизован' } };

    const cacheKey = `token:${token}`;
    const cachedUser = cacheGet(cacheKey);
    if (cachedUser) return { user: cachedUser, error: null };

    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return { user: null, error: { status: 401, message: 'Сессия истекла' } };

    cacheSet(cacheKey, user, 5 * 60 * 1000);
    return { user, error: null };
}

// Поддерживаем строку профиля пользователя в public.profiles —
// имя на публичных страницах аккаунта всегда остаётся свежим.
// Ошибки не критичны: сайт работает и без этой таблицы.
async function upsertProfileRow(userId, username) {
    try {
        await supabase.from('profiles').upsert({
            id: userId,
            username: username || 'Аноним'
        }, { onConflict: 'id' });
    } catch (e) { /* таблицы может не быть — не страшно */ }
}

// =========================================================================
// 🛡 СТРОГИЕ ПОСИМВОЛЬНЫЕ ПРОВЕРКИ АККАУНТОВ (регистрозависимые)
// =========================================================================
// Правила системы (одинаковы для регистрации, входа, смены имени и админки):
//   • Названия аккаунтов сравниваются СТРОГО символ в символ: "kapibara",
//     "Kapibara" и "KAPIBARA" — это ТРИ РАЗНЫХ аккаунта.
//   • При регистрации/смене имени запрещено ТОЛЬКО точное посимвольное
//     совпадение с существующим ником; вариант другого регистра разрешён
//     (если есть "kapibara" — создать "Kapibara" МОЖНО).
//   • Вход по нику ищет почту только при точном посимвольном совпадении.
//   • Админ-права тоже строго посимвольные: если админом назначили
//     "kapibara", то "Kapibara" админом НЕ становится.
// =========================================================================

// Единственный супер-админ: аккаунт с именем ровно "SYSTEM"
// (посимвольно: "system", "System", "SYStem" и т.п. — НЕ супер-админы).
const SYSTEM_ACCOUNT = 'SYSTEM';

// Строгое имя пользователя из метаданных Auth (регистр сохраняется как есть)
function getDisplayName(user) {
    if (!user) return '';
    const meta = user.user_metadata || {};
    return (meta.display_name || meta.name || '').trim();
}

// Основатели-админы из переменных окружения Render (через запятую,
// регистр важен посимвольно). По умолчанию — kapibara, чтобы после
// деплоя текущий админ не потерял доступ, пока SYSTEM не назначит других.
// Меняется в Render -> Environment: ADMIN_USERNAMES="kapibara,DrugoiAdmin"
function getFounderAdmins() {
    const raw = process.env.ADMIN_USERNAMES || 'kapibara';
    return raw.split(',')
        .map(s => s.trim())
        .filter(Boolean);
}

// Таблица public.admins — список админов, назначенных через панель SYSTEM.
// Хранится в Supabase, кэшируется на 60 секунд (сбрасывается при add/remove).
// Столбец username — текст; сравнение всегда строгое, посимвольное.
async function getAdminList() {
    const cached = cacheGet('admins:all');
    if (cached) return cached;

    let rows = [];
    try {
        const { data, error } = await supabase
            .from('admins')
            .select('username, added_by, created_at')
            .order('created_at', { ascending: false });
        if (!error && Array.isArray(data)) rows = data;
        else if (error) console.warn('Таблица admins недоступна:', error.message);
    } catch (e) {
        console.warn('Таблица admins недоступна (выполни supabase-setup.sql):', e.message);
    }

    const result = { rows };
    cacheSet('admins:all', result, 60 * 1000);
    return result;
}

// ГЛАВНАЯ АДМИН-ПРОВЕРКА: имя сверяется со всеми списками строго
// посимвольно (JavaScript === чувствителен к регистру каждой буквы).
// SYSTEM — всегда админ (это супер-админ), фаундеры и таблица — остальные.
async function isAdminUsername(username) {
    if (typeof username !== 'string' || !username) return false;
    if (username === SYSTEM_ACCOUNT) return true;
    if (getFounderAdmins().some(name => name === username)) return true;
    const { rows } = await getAdminList();
    return rows.some(row => row.username === username);
}

// Супер-админ — только аккаунт с именем ровно "SYSTEM", посимвольно
async function isSystemUsername(username) {
    return typeof username === 'string' && username === SYSTEM_ACCOUNT;
}

// Сессия + строго посимвольный статус админа одним вызовом.
// Возвращает { user, error, admin, system, username }.
async function getAdminFromRequest(req) {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return { user: null, error: authResult.error, admin: false, system: false, username: '' };
    }
    const username = getDisplayName(authResult.user);
    const admin = await isAdminUsername(username);
    const system = await isSystemUsername(username);
    return { user: authResult.user, error: null, admin, system, username };
}

// Проверка уникальности ника ПРИ РЕГИСТРАЦИИ и СМЕНЕ ИМЕНИ:
// пробегаем всех пользователей Auth и ищем ТОЧНОЕ посимвольное
// совпадение имени. Вариант другого регистра ("Kapibara" при наличии
// "kapibara") разрешён — возвращаем false.
async function usernameTakenExact(cleanUsername) {
    if (!cleanUsername) return false;
    let page = 1;
    while (true) {
        const { users } = await listUsersCached(page, 100);
        if (!users || users.length === 0) return false;
        if (users.some(u => getDisplayName(u) === cleanUsername)) return true;
        page++;
    }
}

app.post('/api/check-email', async (req, res) => {
    const { email } = req.body;
    
    if (!email || !email.trim()) {
        return res.status(400).json({ error: "Email обязателен для проверки" });
    }

    try {
        // 🚀 УСКОРЕНИЕ: список пользователей берём из 5-минутного кэша —
        // проверка почты, которая раньше листала всю базу Auth через
        // admin API, теперь отвечает почти мгновенно.
        const cleanEmail = email.trim().toLowerCase();
        let emailExists = false;
        for (let page = 1; page <= 20; page++) {
            const { users } = await listUsersCached(page, 100);
            if (!users || users.length === 0) break;
            if (users.some(user => user.email && user.email.toLowerCase() === cleanEmail)) {
                emailExists = true;
                break;
            }
        }

        if (emailExists) {
            return res.json({ exists: true, message: "Пользователь с такой почтой уже зарегистрирован!" });
        }

        // Если совпадений нет — всё хорошо
        return res.json({ exists: false });

    } catch (err) {
        console.error("Ошибка сервера при проверке email:", err.message);
        return res.status(500).json({ error: "Ошибка сервера при проверке email" });
    }
});

// 🔥 СУВЕРЕННЫЙ СТРОГИЙ РОУТ ПРОВЕРКИ НИКНЕЙМА С УЧЕТОМ РЕГИСТРА БУКВ
// Отвечает ТОЛЬКО на точное посимвольное совпадение: если есть "kapibara",
// то "Kapibara" — свободен и создавать его МОЖНО, а вот второй "kapibara"
// символ в символ — нельзя.
app.post('/api/check-username', async (req, res) => {
    try {
        const { username } = req.body;
        if (!username) return res.status(400).json({ error: "Username is required" });

        // Отрезаем только случайные пробелы по краям, РЕГИСТР БУКВ ОСТАВЛЯЕМ ОРИГИНАЛЬНЫМ!
        const cleanUsername = username.trim();
        if (!cleanUsername) {
            return res.status(400).json({ error: "Никнейм не может состоять из одних пробелов" });
        }
 
        let page = 1;
        let hasMoreUsers = true;
        let nameExists = false;
        while (hasMoreUsers) {
            // 🚀 УСКОРЕНИЕ: страницы списка пользователей кэшируются на 5 минут —
            // повторные проверки ника отвечают за миллисекунды вместо секунд.
            const { users } = await listUsersCached(page, 100);

            // Если пользователей на этой странице больше нет — останавливаем цикл
            if (!users || users.length === 0) {
                hasMoreUsers = false;
                break;
            }

            // Проверяем текущую пачку на совпадение регистра букв
            nameExists = users.some(u => {
                const metaName = u.user_metadata?.display_name || u.user_metadata?.name || '';
                return metaName === cleanUsername; // "kapibara" !== "Kapibara"
            });

            // Если нашли совпадение — сразу прерываем все проверки и выходим
            if (nameExists) {
                break;
            }

            page++; // Переходим к следующей пачке
        }

        if (nameExists) {
            return res.json({ exists: true, message: `❌ Никнейм "${cleanUsername}" уже занят другим автором!` });
        }

        // Если прошли абсолютно всех юзеров базы и совпадений нет
        res.json({ exists: false });

    } catch (err) {
        console.error("Ошибка проверки никнейма на сервере:", err.message);
        res.status(500).json({ error: err.message });
    }
});


// ВХОД ПО НИКУ: почта возвращается ТОЛЬКО при точном посимвольном
// совпадении имени — "Kapibara" не войдёт в аккаунт "kapibara".
app.post('/api/get-email-by-username', async (req, res) => {
    try {
        const { username } = req.body;
        if (!username) return res.status(400).json({ error: "Username is required" });

        const cleanUsername = username.trim();
        if (!cleanUsername) {
            return res.status(400).json({ error: "Никнейм не может состоять из одних пробелов" });
        }

        let page = 1;
        let hasMoreUsers = true;
        let targetUser = null;
        while (hasMoreUsers) {
            // 🚀 УСКОРЕНИЕ: кэшированные страницы пользователей — вход по нику
            // больше не листает всю базу Auth с нуля при каждом заходе.
            const { users } = await listUsersCached(page, 100);

            if (!users || users.length === 0) {
                hasMoreUsers = false;
                break;
            }

            // Ищем строгое совпадение регистра в текущей пачке
            const found = users.find(u => {
                const metaName = u.user_metadata?.display_name || u.user_metadata?.name || '';
                return metaName === cleanUsername;
            });

            if (found) {
                targetUser = found;
                break; // Нашли — останавливаем поиск
            }

            page++;
        }

        if (!targetUser) {
            return res.status(404).json({ error: "Неверный никнейм (проверьте большие и маленькие буквы)" });
        }

        res.json({ email: targetUser.email });

    } catch (err) {
        console.error("Ошибка поиска почты:", err.message);
        res.status(500).json({ error: err.message });
    }
});



app.post('/api/delete-user', async (req, res) => {
        const { userId } = req.body;

        if (!isUuid(userId)) {
            return res.status(400).json({ error: 'User ID is required (UUID)' });
        }

  // 🔒 Безопасность: раньше роут принимал любой userId БЕЗ проверки,
  // и удалить можно было чужой аккаунт. Теперь удалять можно ТОЛЬКО
  // свой аккаунт — по живому Bearer-токену из заголовка Authorization.
  const authResult = await getUserFromRequest(req);
  if (authResult.error) {
    return res.status(authResult.error.status).json({ error: authResult.error.message });
  }
  if (authResult.user.id !== userId) {
    return res.status(403).json({ error: 'Можно удалить только свой аккаунт' });
  }

  try {
    // Удаляем пользователя. Статьи удалятся автоматически благодаря связи Cascade
    const { error } = await supabase.auth.admin.deleteUser(userId);

    if (error) throw error;

    return res.json({ success: true, message: 'Пользователь удален' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

const fetch = require('node-fetch'); // Убедись, что у тебя установлен node-fetch или используй встроенный в node v18+

// 1. Роут загрузки строки на FreeImage со стороны сервера
// 🔥 АБСОЛЮТНЫЙ НЕУЯЗВИМЫЙ ВАРИАНТ РОУТА ЗАГРУЗКИ ДЛЯ SERVER.JS (БЕЗ FORMDATA)
app.post('/api/upload-image', async (req, res) => {
    try {
        const { imageBase64 } = req.body || {};
        if (!imageBase64) return res.status(400).json({ error: "No image content provided" });

        // 🛡 Валидация: только чистая base64-строка и разумный размер
        if (typeof imageBase64 !== 'string') {
            return res.status(400).json({ error: "Некорректный формат данных" });
        }
        if (imageBase64.length > 8 * 1024 * 1024) {
            return res.status(413).json({ error: "Картинка слишком большая (лимит ~6 МБ)" });
        }
        if (!/^[A-Za-z0-9+\/=\s]+$/.test(imageBase64.slice(0, 1000))) {
            return res.status(400).json({ error: "Некорректный формат данных" });
        }

        // 🛡 Rate limit: 10 загрузок в минуту с одного IP — защиты от спама
        if (!rateLimit(`upload:${clientIp(req)}`, 10, 60 * 1000)) {
            return res.status(429).json({ error: "Слишком много загрузок, подождите минуту" });
        }

        const FREEIMAGE_API_KEY = '6d207e02198a847aa98d0a2a901485a5';

        // ИСПОЛЬЗУЕМ КЛАССИЧЕСКИЙ СЕРВЕРНЫЙ КOНТУР URLSearchParams ДЛЯ СВЕРХНАДЕЖНОЙ ПЕРЕДАЧИ СТРОК С БАЗЫ
        const params = new URLSearchParams();
        params.append('source', imageBase64); // Передаем чистую строку base64
        params.append('action', 'upload');
        params.append('format', 'json');

        // Стремительный POST-запрос со стороны сервера напрямую на FreeImage API v1
        const response = await fetch(`https://freeimage.host/api/1/upload?key=${FREEIMAGE_API_KEY}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded' // Жестко задали серверный тип контента!
            },
            body: params
        });

        if (!response.ok) throw new Error("FreeImage REST API connection error");
        
        const result = await response.json();
        
        if (result && result.status_code === 200 && result.image && result.image.url) {
            // Сборка нашей вечной прокси-ссылки на Рендер
            const secureProxyUrl = `https://pro-info-api.onrender.com/api/image-proxy?url=${encodeURIComponent(result.image.url)}`;
            res.json({ url: secureProxyUrl }); // Возвращаем фронтенду идеальную ссылку!
        } else {
            console.error("Детали отказа серверов FreeImage:", result);
            throw new Error('Server upload failure');
        }
    } catch (err) {
        console.error("Критический сбой на бэкенде сервера:", err.message);
        res.status(500).json({ error: err.message });
    }
});

// 2. Роут скачивания и отдачи пикселей (Браузер думает, что картинку нарисовал твой сервер!)
app.get('/api/image-proxy', async (req, res) => {
    try {
        const targetUrl = req.query.url;
        if (!targetUrl) return res.status(400).send('No URL specified');

        // 🛡 SSRF-ЩИТ: раньше прокси качал ЛЮБОЙ URL — можно было заставить
        // наш сервер ходить по внутренним адресам (метаданные хостинга,
        // внутренние сервисы). Теперь качаем картинки ТОЛЬКО с хостингов,
        // на которые их загружает сам сайт (freeimage.host и его CDN iili.io).
        const IMAGE_PROXY_HOSTS = ['freeimage.host', 'iili.io'];

        let parsed;
        try {
            parsed = new URL(String(targetUrl));
        } catch (e) {
            return res.status(400).send('Bad URL');
        }
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return res.status(403).send('Protocol not allowed');
        }
        const host = parsed.hostname.toLowerCase();
        const hostAllowed = IMAGE_PROXY_HOSTS.some(h => host === h || host.endsWith('.' + h));
        if (!hostAllowed) return res.status(403).send('Host not allowed');

        // Скачиваем бинарный поток картинки сервером Рендера из-за рубежа
        // (с таймаутом, чтобы прокси не зависал на мёртвых ссылках)
        const response = await fetch(parsed.toString(), { timeout: 15000 });
        if (!response.ok) return res.status(500).send('Failed to fetch image');

        // 🛡 Отдаём только настоящие картинки и не больше 10 МБ
        const contentType = response.headers.get('content-type') || '';
        if (!/^image\//i.test(contentType)) return res.status(415).send('Not an image');
        const contentLen = parseInt(response.headers.get('content-length') || '0', 10);
        if (contentLen > 10 * 1024 * 1024) return res.status(413).send('Too large');

        // Копируем тип контента (image/jpeg, image/png) и выплевываем буфер в браузер!
        res.setHeader('Content-Type', contentType);
        response.body.pipe(res);
    } catch (err) {
        res.status(500).send('Failed to fetch image');
    }
});

app.get('/api/posts', async (req, res) => {
    try {
        // 🚀 УСКОРЕНИЕ: готовая лента кэшируется на 45 секунд. Лента нужна
        // главной, странице профиля и публичным аккаунтам — теперь второй
        // и следующие посетители за полминуты получают её мгновенно.
        // Кэш сбрасывается при публикации/одобрении/удалении и лайках ниже.
        const cachedFeed = cacheGet('posts:all');
        if (cachedFeed) return res.json(cachedFeed);

        // 🔥 ФИКС СИНИОРА: Склеиваем параллельно данные, защищая каждый запрос!
        const [resArticles, resLikes, resViews, resComments, resUsers] = await Promise.all([
            supabase.from('articles').select('*').eq('is_approved', true).order('created_at', { ascending: false }),
            supabase.from('likes').select('post_id'),
            supabase.from('views').select('post_id'),
            supabase.from('comments').select('post_id'),
            // 🚀 Список пользователей теперь из 5-минутного кэша, а не из admin API при каждом заходе
            safeListUsers(1000)
        ]);

        // 🔥 ФИКС СИНИОРА: Жесткий файрвол ошибок! Если хоть один запрос упал — кидаем ошибку
        if (resArticles.error) throw resArticles.error;
        if (resLikes.error) throw resLikes.error;
        if (resViews.error) throw resViews.error;
        if (resComments.error) throw resComments.error;
        if (resUsers.error) console.error("Внимание, Supabase Auth недоступен:", resUsers.error.message);

        const articles = resArticles.data || [];
        const allLikes = resLikes.data || [];
        const allViews = resViews.data || [];
        const allComments = resComments.data || [];
        const allUsersList = resUsers.users || [];

        // 👥 Имена сообществ для карточек: slug → название. Список маленький,
        // кэшируем на 5 минут; если таблиц ещё нет — чип просто не появится
        let communityNames = {};
        const commCache = cacheGet('communities:names');
        if (commCache) {
            communityNames = commCache;
        } else {
            const { data: commRows } = await supabase.from('communities').select('slug, name');
            if (commRows && commRows.length) {
                commRows.forEach(c => { communityNames[c.slug] = c.name; });
            }
            cacheSet('communities:names', communityNames, 5 * 60 * 1000);
        }

        const processedData = articles.map(post => {
            const authorAccount = allUsersList.find(u => u.id === post.user_id);
            
            let beautifulName = "Аноним";
            if (authorAccount) {
                beautifulName = authorAccount.user_metadata?.display_name || 
                                authorAccount.user_metadata?.name || 
                                authorAccount.email.split('@')[0];
            } else {
                const rawDbName = post.author_name || "Аноним";
                beautifulName = rawDbName.charAt(0).toUpperCase() + rawDbName.slice(1);
            }

            return {
                ...post,
                author_name: beautifulName,
                // Человекочитаемое имя сообщества для чипа на карточке
                community_name: post.community_slug ? (communityNames[post.community_slug] || null) : null,
                // Безопасный подсчет длин массивов
                real_likes: allLikes.filter(l => l.post_id === post.id).length,
                viewCount: allViews.filter(v => v.post_id === post.id).length,
                commentCount: allComments.filter(c => c.post_id === post.id).length
            };
        });

        // Кэшируем готовый ответ на 45 секунд: лента, топ-3 и счётчики
        // для следующих посетителей собираются мгновенно.
        cacheSet('posts:all', processedData, 45 * 1000);

        // Отправляем чистый JSON без задержек сети!
        res.json(processedData);

    } catch (err) {
        console.error("Критическая Ошибка сервера:", err.message);
        res.status(500).json({ error: err.message });
    }
});



// =========================================================================
// 🦫 СУВЕРЕННЫЙ РОУТ ЛИЧНЫХ СТАТЕЙ ЮЗЕРА С СИНХРОНИЗАЦИЕЙ ВСЕЙ СТАТИСТИКИ
// =========================================================================
app.get('/api/my-articles', async (req, res) => {
    try {
        // 🔥 ФИКС #1: Забираем userId напрямую GET-параметром из адресной строки!
        // Никаких supabase.auth.getUser(token), обходим блокировки DPI на 1000%!
        const userId = req.query.userId;
        if (!isUuid(userId)) return res.status(401).json({ error: "Unauthorized: Missing userId parameter" });

        // 🚀 УСКОРЕНИЕ: готовый список личных статей кэшируем на 15 секунд —
        // переключение вкладок профиля больше не пересобирает статистику заново.
        // Кэш сбрасывается при публикации/удалении статей.
        const myCacheKey = `myart:${userId}`;
        const myCached = cacheGet(myCacheKey);
        if (myCached) return res.json(myCached);

        // 🔥 ФИКС #2: Врубаем асинхронный Promise.all для параллельного сбора всей статистики карточек!
        const [resArticles, resLikes, resViews, resComments, resUsers] = await Promise.all([
            supabase.from('articles').select('*').eq('user_id', userId).order('created_at', { ascending: false }),
            supabase.from('likes').select('post_id'),
            supabase.from('views').select('post_id'),
            supabase.from('comments').select('post_id'),
            safeListUsers(1000) // 🚀 Кэшированный список пользователей (5 минут)
        ]);

        if (resArticles.error) throw resArticles.error;

        const articles = resArticles.data || [];
        const allLikes = resLikes.data || [];
        const allViews = resViews.data || [];
        const allComments = resComments.data || [];
        const allUsersList = resUsers.users || [];

        // 🔥 ШАГ 3. КВАНТОВЫЙ МAППИНГ: Намертво склеиваем цифры счетчиков с каждой личной карточкой!
        const processedData = articles.map(post => {
            const authorAccount = allUsersList.find(u => u.id === post.user_id);
            
            let beautifulName = "Аноним";
            if (authorAccount) {
                beautifulName = authorAccount.user_metadata?.display_name || authorAccount.user_metadata?.name || authorAccount.email.split('@')[0];
            } else {
                const rawDbName = post.author_name || "Аноним";
                beautifulName = rawDbName.charAt(0).toUpperCase() + rawDbName.slice(1);
            }

            return {
                ...post,
                author_name: beautifulName, // Имя автора горит красивым регистром с больших букв!
                // Названия переменных строго совпадают с главной index.html для совместимости UI!
                real_likes: allLikes.filter(l => l.post_id === post.id).length,
                viewCount: allViews.filter(v => v.post_id === post.id).length,
                commentCount: allComments.filter(c => c.post_id === post.id).length
            };
        });

        // 🚀 Кэшируем личную ленту на 15 секунд — вкладки профиля летают
        cacheSet(myCacheKey, processedData, 15 * 1000);

        // Отдаем фронтенду полностью укомплектованный массив постов со всеми лайками и просмотрами!
        res.json(processedData);

    } catch (err) {
        console.error("Ошибка роута личных статей профиля:", err.message);
        res.status(500).json({ error: err.message });
    }
});



app.get('/api/article/:id', async (req, res) => {
    try {
        const { id } = req.params;

        // 🛡 id приходит из адресной строки — пропускаем только валидные UUID
        if (!isUuid(id)) return res.status(400).json({ error: "Некорректный id статьи" });

        // 🚀 УСКОРЕНИЕ: готовая статья кэшируется на 15 секунд — её читают
        // много раз подряд (переходы из ленты, счётчики, правки).
        // Кэш сбрасывается при лайках и редактировании статьи.
        const articleCacheKey = `article:${id}`;
        const cachedArticle = cacheGet(articleCacheKey);
        if (cachedArticle) return res.json(cachedArticle);

        // Запускаем параллельно саму статью, счетчик лайков и просмотров
        const [artRes, likesRes, viewsRes] = await Promise.all([
            supabase.from('articles').select('*').eq('id', id).single(),
            supabase.from('likes').select('*', { count: 'exact', head: true }).eq('post_id', id),
            supabase.from('views').select('*', { count: 'exact', head: true }).eq('post_id', id)
        ]);

        if (artRes.error) throw artRes.error;

        // 🔥 КИБЕР-ЗАМОК: Если статья скрыта (is_approved === false), выдаем
        // ошибку 404 всем, КРОМЕ её автора — только он может открыть её на
        // странице редактирования (edit.html) и в превью статьи.
        if (artRes.data && artRes.data.is_approved === false) {
            let isAuthorPreview = false;
            try {
                const token = getBearerToken(req);
                if (token) {
                    const { data: { user: requester } } = await supabase.auth.getUser(token);
                    if (requester && requester.id === artRes.data.user_id) {
                        isAuthorPreview = true;
                    }
                }
            } catch (e) { /* нет сессии — значит точно не автор */ }

            if (!isAuthorPreview) {
                return res.status(404).json({ error: "Статья находится на проверке модератора!" });
            }

            // Автору отдаём без кэша: неодобренный черновик не должен
            // «утекать» следующему гостю из общего кэша на 15 секунд
            const draftPayload = {
                ...artRes.data,
                real_likes: likesRes.count || 0,
                view_count: viewsRes.count || 0
            };
            let draftAuthor = "Аноним";
            const draftAcc = await getUserByIdCached(artRes.data.user_id);
            if (draftAcc) {
                draftAuthor = draftAcc.user_metadata?.display_name || draftAcc.user_metadata?.name || draftAcc.email.split('@')[0];
            }
            draftPayload.author_name = draftAuthor;
            return res.json(draftPayload);
        }

        // 🔥 КВАНТОВЫЙ ШЛЮЗ СИНИОРА: Стучимся в Authentication -> Users через мастер-клиент supabaseAdmin!
        // 🚀 УСКОРЕНИЕ: имя автора берём из кэшированного списка пользователей
        // (5 минут) — отдельный поход в admin API за одним именем больше не нужен.
        let beautifulAuthorName = "Аноним";
        const authorAccount = await getUserByIdCached(artRes.data.user_id);
        if (authorAccount) {
            // Считываем твой сочный, измененный красивый регистр букв Yaa / Kapibara!
            beautifulAuthorName = authorAccount.user_metadata?.display_name || authorAccount.user_metadata?.name || authorAccount.email.split('@')[0];
        } else {
            beautifulAuthorName = artRes.data.author_name || "Аноним";
        }

        // 2. СБОРКА ИДЕАЛЬНОГО ОТВЕТА СЕРВЕРА С ОБНОВЛЕННЫМ ИМЕНЕМ АВТОРА С БОЛЬШИХ БУКВ
        const payload = {
            ...artRes.data,
            author_name: beautifulAuthorName, // Выведет на фронт строго красивое живое имя!
            real_likes: likesRes.count || 0,
            view_count: viewsRes.count || 0
        };

        cacheSet(articleCacheKey, payload, 15 * 1000);
        res.json(payload);

    } catch (err) {
        res.status(404).json({ error: "Статья не найдена" });
    }
});


// =========================================================================
// 🔥 🔥 🔥 НОВЫЕ АДМИНСКИЕ РОУТЫ СТАТЕЙ (ТО, ЧЕГО НЕ ХВАТАЛО ДЛЯ СВЯЗКИ С ФРОНТОМ)
// =========================================================================

// 4. GET: Просмотр очереди НЕОДОБРЕННЫХ СТАТЕЙ
// 🛡 Доступ: супер-админ SYSTEM + фаундеры (env) + админы из таблицы admins.
// Проверка имени строго посимвольная: "Kapibara" ≠ "kapibara".
app.get('/api/admin/unapproved-posts', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    // 🛡 ЖЕСТКИЙ ФАЙРВОЛ: имя сверено с админ-списками символ в символ
    if (!adminResult.admin) {
        return res.status(403).json({ error: 'У вас нет прав на просмотр очереди постов! 🛑' });
    }

    try {
        // Вытаскиваем из таблицы articles строки, у которых флаг равен false
        const { data, error } = await supabase
            .from('articles')
            .select('*')
            .eq('is_approved', false)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data || []); // Возвращаем чистый JSON-массив фронтенду!
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 5. PATCH: Одобрение статьи по её ID
app.patch('/api/posts/approve/:postId', async (req, res) => {
    const { postId } = req.params;

    // 🛡 пропускаем только валидные UUID
    if (!isUuid(postId)) return res.status(400).json({ error: 'Некорректный id статьи' });

    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    // 🛡 ЖЕСТКИЙ ФАЙРВОЛ: строго посимвольная проверка админ-имени
    if (!adminResult.admin) {
        return res.status(403).json({ error: 'Вы не админ! 🛑' });
    }

    try {
        // Обновляем флаг на true в таблице articles
        const { error: updateError } = await supabase
            .from('articles')
            .update({ is_approved: true })
            .eq('id', postId);

        if (updateError) throw updateError;

        // 🚀 Новая статья одобрена — лента и личные ленты меняются прямо сейчас
        cacheInvalidate('posts:all');
        cacheInvalidate('myart:');

        res.status(200).json({ success: true, message: 'Статья успешно опубликована! 📄👍' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 СУВЕРЕННЫЙ РОУТ ВЫДАЧИ КОММЕНТАРИЕВ С ЖИВЫМ ВЫРАВНИВАНИЕМ РЕГИСТРА ИМЕН
// =========================================================================
app.get('/api/comments/:postId', async (req, res) => {
    try {
        const { postId } = req.params;

        // 🛡 пропускаем только валидные UUID
        if (!isUuid(postId)) return res.status(400).json({ error: "Некорректный id статьи" });

        // 🚀 УСКОРЕНИЕ: готовое дерево комментов кэшируем на 30 секунд —
        // разворачивание нескольких карточек подряд больше не дёргает Auth API.
        // Кэш сбрасывается при удалении/одобрении комментариев ниже.
        const commentsCacheKey = `comments:${postId}`;
        const cachedComments = cacheGet(commentsCacheKey);
        if (cachedComments) return res.json(cachedComments);

        // 🔥 ШАГ 1. ФИКС СИНИОРА: Запускаем параллельно сбор комментов и штурм актуальной базы имен из ядра!
        // Твой боевой фильтр шрапнели модерации .eq('is_approved', true) сохранен на 1000%!
        const [commRes, usersResult] = await Promise.all([
            supabase
                .from('comments')
                .select('*')
                .eq('post_id', postId)
                .eq('is_approved', true) 
                .order('created_at', { ascending: false }), // Для рекурсивных деревьев сорт ascending/descending подхватится фронтом
            safeListUsers(1000) // 🚀 Кэшированный список пользователей вместо admin API при каждом заходе
        ]);

        if (commRes.error) throw commRes.error;

        const comments = commRes.data || [];
        const allUsersList = usersResult.users || [];

        // 🔥 ШАГ 2. КВАНТОВЫЙ МAППИНГ: Перезаписываем user_name красивым регистром из display_name!
        const processedComments = comments.map(c => {
            // Ищем аккаунт комментатора в базе пользователей по id
            const account = allUsersList.find(u => u.id === c.user_id);
            
            let beautifulName = "Аноним";
            if (account) {
                // Добавили точный индекс [0] на конце сплита для абсолютной безопасности!
                beautifulName = account.user_metadata?.display_name || account.user_metadata?.name || account.email.split('@')[0];
            } else {
                // Если аккаунт удален или не найден, берем старый текст из базы и делаем первую букву большой!
                const rawName = c.user_name || "Аноним";
                beautifulName = rawName.charAt(0).toUpperCase() + rawName.slice(1);
            }

            return {
                ...c,
                user_name: beautifulName // Поле гарантированно вернет красивый регистр с большими буквами!
            };
        });

        cacheSet(commentsCacheKey, processedComments, 30 * 1000);
        res.json(processedComments);

    } catch (err) {
        console.error("Критический сбой роута комментариев на бэкенде:", err.message);
        res.status(500).json({ error: err.message });
    }
});


// 2. POST: Принудительный загон любого нового коммента на карантин (false)
app.post('/api/comments', async (req, res) => {
    const { postId, text, parentId } = req.body || {};
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) return res.status(401).json({ error: 'Не авторизован' });

    // 🛡 Rate limit: 10 комментариев в минуту с одного IP
    if (!rateLimit(`comment:${clientIp(req)}`, 10, 60 * 1000)) {
        return res.status(429).json({ error: 'Слишком много комментариев, подождите минуту' });
    }

    // 🛡 Валидация входа: postId — UUID, текст — чистый текст без тегов
    if (!isUuid(postId)) return res.status(400).json({ error: 'Некорректный id статьи' });
    if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ error: 'Текст комментария обязателен' });
    }
    const cleanText = stripAllTags(text, 2000);
    if (!cleanText) return res.status(400).json({ error: 'Текст комментария обязателен' });

    let cleanParentId = null;
    if (parentId != null) {
        if (!isNumericId(parentId)) return res.status(400).json({ error: 'Некорректный id родительского комментария' });
        cleanParentId = parseInt(parentId, 10);
    }

    try {
        const { data: { user }, error: authError } = await supabase.auth.getUser(token);
        if (authError || !user) throw new Error('Ошибка авторизации');

        const username = sanitizeName(user.user_metadata?.display_name || user.user_metadata?.name || '') || null;
        const { error: insertError } = await supabase.from('comments').insert([{
            post_id: postId,
            user_id: user.id,
            user_name: username,
            content: cleanText,
            parent_id: cleanParentId,
            is_approved: false // 🔥 ЖЕСТКИЙ ЗАМОК: всегда false на старте!
        }]);

        if (insertError) throw insertError;
        res.status(200).json({ success: true, message: 'Отправлено на модерацию!' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. 🔥 РОУТ PATCH: Одобрение комментария
// 🛡 Доступ: SYSTEM + фаундеры + админы из таблицы admins, строго посимвольно
app.patch('/api/comments/approve/:commentId', async (req, res) => {
    const { commentId } = req.params;

    // 🛡 id комментария — строго число
    if (!isNumericId(commentId)) return res.status(400).json({ error: 'Некорректный id комментария' });

    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    // 🦫 ЖЕСТКИЙ КИБЕР-ЩИТ: имя сверено с админ-списками символ в символ
    if (!adminResult.admin) {
        return res.status(403).json({ error: 'Доступ заблокирован: Вы не админ! 🛑' });
    }

    try {
        // Обновляем флаг на true в Supabase
        const { error: updateError } = await supabase
            .from('comments')
            .update({ is_approved: true })
            .eq('id', commentId);

        if (updateError) throw updateError;

        // 🚀 Комментарий одобрен — сбрасываем кэш комментов
        cacheInvalidate('comments:');
        // 🚀 ФИКС СТАРОЙ ДЫРЫ: счётчик commentCount живёт ещё и в ленте,
        // и в личных лентах — после одобрения коммента они тоже меняются.
        // Раньше эти кэши не сбрасывались, и числа в карточках зависали.
        cacheInvalidate('posts:all');
        cacheInvalidate('myart:');

        res.status(200).json({ success: true, message: 'Комментарий успешно опубликован! 👍' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. 🔥 GET РОУТ: Просмотр очереди модерации
// 🛡 Доступ: SYSTEM + фаундеры + админы из таблицы admins, строго посимвольно
app.get('/api/admin/unapproved', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    // 🦫 Бьем по рукам любого левого чела, который ломится в карантин
    if (!adminResult.admin) {
        return res.status(403).json({ error: 'У вас нет прав на просмотр очереди модерации! 🛑' });
    }

    try {
        const { data, error } = await supabase
            .from('comments')
            .select('*')
            .eq('is_approved', false)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json(data || []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🛡 ПАНЕЛЬ ДОСТУПА К АДМИНИСТРАТОРАМ — ДЛЯ СУПЕР-АДМИНА SYSTEM
// =========================================================================
// Только аккаунт с именем ровно "SYSTEM" (посимвольно: "system" и "System"
// не пройдут) может назначать и снимать админов. Назначенные админы получают
// доступ к панели модерации постов и комментариев (роуты выше), но НЕ к
// этой панели управления. Все сравнения имён — строго посимвольные.
// =========================================================================

// Проверка сессии + строго посимвольная проверка супер-админа SYSTEM
async function requireSystem(req, res) {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        res.status(adminResult.error.status).json({ error: adminResult.error.message });
        return null;
    }
    if (!adminResult.system) {
        // Для всех, кто не SYSTEM (включая обычных админов) — глухая стена
        res.status(403).json({ error: 'Панель управления админами доступна только аккаунту SYSTEM 🛑' });
        return null;
    }
    return adminResult;
}

// Кто я для админ-панели: { admin, system } — фронт по этому ответу
// решает, показывать ли «Диспетчер» и блок управления админами.
app.get('/api/admin/check', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }
    return res.json({ admin: adminResult.admin, system: adminResult.system });
});

// Список всех админов: фаундеры (env) + назначенные через панель
app.get('/api/admin/managers', async (req, res) => {
    const sys = await requireSystem(req, res);
    if (!sys) return;

    try {
        const { rows } = await getAdminList();
        // Фаундеров читаем заново (env может измениться без перезапуска —
        // на Render процесс один, но аккуратность не помешает)
        return res.json({
            founders: getFounderAdmins(),
            admins: rows.map(r => ({
                username: r.username,
                added_by: r.added_by || 'SYSTEM',
                created_at: r.created_at
            }))
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Назначить админа: имя хранится и сравнивается СТРОГО посимвольно
app.post('/api/admin/managers/add', async (req, res) => {
    const sys = await requireSystem(req, res);
    if (!sys) return;

    try {
        const { username } = req.body || {};
        if (typeof username !== 'string' || !username.trim()) {
            return res.status(400).json({ error: 'Никнейм аккаунта обязателен' });
        }

        // Чистый текст, как при регистрации: без тегов, до 60 символов.
        // РЕГИСТР КАЖДОЙ БУКВЫ СОХРАНЯЕМ КАК ЕСТЬ — админ будет допускаться
        // только при точном посимвольном совпадении.
        const cleanName = sanitizeName(username, 60);
        if (!cleanName) {
            return res.status(400).json({ error: 'Никнейм не может состоять из одних пробелов' });
        }
        if (cleanName === SYSTEM_ACCOUNT) {
            return res.status(400).json({ error: 'SYSTEM — супер-админ, он уже имеет полный доступ' });
        }

        // Уже есть в таблице с точным совпадением? Второй раз не добавляем
        const { rows } = await getAdminList();
        if (rows.some(r => r.username === cleanName)) {
            return res.status(409).json({ error: `❌ Аккаунт "${cleanName}" уже назначен админом` });
        }
        // Фаундер из env — тоже уже админ
        if (getFounderAdmins().some(n => n === cleanName)) {
            return res.status(409).json({ error: `❌ Аккаунт "${cleanName}" уже админ (основатель из настроек сервера)` });
        }

        // Существует ли вообще аккаунт с таким именем символ в символ?
        // Если нет — добавлять бессмысленно: он никогда не пройдёт проверку.
        const accountMissing = !(await usernameTakenExact(cleanName));
        if (accountMissing) {
            return res.status(404).json({
                error: `❌ Аккаунт "${cleanName}" не найден. Проверь написание: регистр каждой буквы важен (Kapibara ≠ kapibara)`
            });
        }

        const { error: insError } = await supabase
            .from('admins')
            .insert([{ username: cleanName, added_by: SYSTEM_ACCOUNT }]);

        if (insError) {
            // Понятное сообщение, если SQL-миграцию ещё не запускали
            if (/relation .*admins.* does not exist/i.test(insError.message || '')) {
                return res.status(500).json({
                    error: 'Таблица admins ещё не создана — выполни обновлённый supabase-setup.sql в SQL-редакторе Supabase'
                });
            }
            throw insError;
        }

        // 🚀 Список админов изменился — кэш обязан сброситься немедленно,
        // иначе новый админ до минуты не попадал бы в панель модерации.
        cacheInvalidate('admins:all');

        return res.json({
            success: true,
            message: `✅ Аккаунт "${cleanName}" назначен админом (доступ строго посимвольно)`
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Снять админа: удаление ТОЛЬКО при точном посимвольном совпадении имени
// (.eq в Postgres сравнивает текст с учётом регистра каждой буквы)
app.post('/api/admin/managers/remove', async (req, res) => {
    const sys = await requireSystem(req, res);
    if (!sys) return;

    try {
        const { username } = req.body || {};
        if (typeof username !== 'string' || !username.trim()) {
            return res.status(400).json({ error: 'Никнейм аккаунта обязателен' });
        }

        const cleanName = sanitizeName(username, 60);
        if (!cleanName) {
            return res.status(400).json({ error: 'Никнейм не может состоять из одних пробелов' });
        }
        if (cleanName === SYSTEM_ACCOUNT) {
            return res.status(400).json({ error: 'Снять права с SYSTEM невозможно' });
        }
        if (getFounderAdmins().some(n => n === cleanName)) {
            return res.status(400).json({ error: '❌ Основателя-админа нельзя снять из панели — он задан в настройках сервера (ADMIN_USERNAMES)' });
        }

        const { data: removed, error: delError } = await supabase
            .from('admins')
            .delete()
            .eq('username', cleanName)
            .select('username');

        if (delError) {
            if (/relation .*admins.* does not exist/i.test(delError.message || '')) {
                return res.status(500).json({
                    error: 'Таблица admins ещё не создана — выполни обновлённый supabase-setup.sql в SQL-редакторе Supabase'
                });
            }
            throw delError;
        }

        cacheInvalidate('admins:all');

        if (!removed || removed.length === 0) {
            // Ничего не удалилось — значит имя не совпало символ в символ
            return res.status(404).json({
                error: `❌ Админ "${cleanName}" не найден в списке. Регистр букв важен: "Kapibara" ≠ "kapibara"`
            });
        }

        return res.json({
            success: true,
            message: `✅ Аккаунт "${cleanName}" больше не админ`
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});
app.post('/api/like', async (req, res) => {
    try {
        const { postId } = req.body || {};
        if (!isUuid(postId)) return res.status(400).json({ error: 'postId обязателен (UUID)' });

        // 🛡 Rate limit: 30 лайков в минуту — хватает с запасом
        if (!rateLimit(`like:${clientIp(req)}`, 30, 60 * 1000)) {
            return res.status(429).json({ error: 'Слишком часто' });
        }

        const authHeader = req.headers.authorization;
        let userId = null;

        // Извлекаем userId, если есть токен
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.split(' ')[1];
            const { data: { user }, error: authError } = await supabase.auth.getUser(token);
            if (user) userId = user.id;
        }

        // Попытка вставить лайк
        const { error: insertError } = await supabase
            .from('likes')
            .insert([{ post_id: postId, user_id: userId }]);

        if (insertError) {
            // 23505 — код нарушения уникальности (уже лайкнул)
            if (insertError.code === '23505') {
                return res.status(400).json({ error: "already_liked" });
            }
            throw insertError;
        }

        // Считаем актуальное кол-во лайков
        const { count, error: countError } = await supabase
            .from('likes')
            .select('*', { count: 'exact', head: true })
            .eq('post_id', postId);

        if (countError) throw countError;

        // 🚀 Лайки изменились — сбрасываем кэш ленты и этой статьи,
        // чтобы счётчики везде оставались свежими.
        cacheInvalidate('posts:all');
        cacheInvalidate(`article:${postId}`);

        res.json({ success: true, count: count || 0 });
    } catch (err) {
        console.error("Like error:", err.message);
        res.status(500).json({ error: "Server error" });
    }
});



// В твоем основном файле сервера (например, index.js или server.js)
app.post('/api/view/:postId', async (req, res) => {
    const { postId } = req.params;

    // 🛡 пропускаем только валидные UUID
    if (!isUuid(postId)) return res.status(400).json({ error: 'Некорректный id' });

    // 🛡 Rate limit: 60 регистраций просмотров в минуту
    if (!rateLimit(`view:${clientIp(req)}`, 60, 60 * 1000)) {
        return res.status(429).json({ error: 'Слишком часто' });
    }

    // Получаем IP пользователя (это замена navigator.userAgent на сервере)
    const viewerIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

    try {
        // Пытаемся вставить запись в таблицу views
        // Supabase сам отсечет дубликат, если у тебя стоит Unique на (post_id, viewer_id)
        const { error } = await supabase
            .from('views')
            .insert([{ 
                post_id: postId, 
                viewer_id: viewerIp // Используем IP как уникальный ID анонима
            }]);

        if (error) {
            // Если ошибка 23505 (дубликат), просто отвечаем 200, это не страшно
            return res.status(200).json({ message: 'Already viewed' });
        }

        res.status(200).json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Server error' });
    }
});



app.get('/api/view-count/:postId', async (req, res) => {
    const { postId } = req.params;

    // 🛡 пропускаем только валидные UUID
    if (!isUuid(postId)) return res.status(400).json({ error: 'Некорректный id' });

    try {
        const { count, error } = await supabase
            .from('views')
            .select('*', { count: 'exact', head: true })
            .eq('post_id', postId);

        if (error) throw error;

        res.status(200).json({ count: count || 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


app.post('/api/publish', async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        const { title, text, image, id, category, community_slug } = req.body || {}; // id — редактирование; category/community_slug — ручной выбор автора

        if (!authHeader) return res.status(401).json({ error: "Нужна авторизация" });
        const token = authHeader.split(' ')[1];

        // 🛡 Rate limit: 12 публикаций/правок в минуту с одного IP
        if (!rateLimit(`publish:${clientIp(req)}`, 12, 60 * 1000)) {
            return res.status(429).json({ error: "Слишком часто. Подождите минуту" });
        }

        // 1. Проверяем пользователя
        const { data: { user }, error: authError } = await supabase.auth.getUser(token);
        if (authError || !user) throw new Error("Сессия истекла");

        // 🛡 ВАЛИДАЦИЯ ВХОДА: заголовок и текст обязаны существовать, id
        // (если передан) — быть валидным UUID. Мусор отсеиваем ДО базы.
        if (typeof title !== 'string' || !title.trim()) {
            return res.status(400).json({ error: "Заголовок обязателен" });
        }
        if (typeof text !== 'string' || !text.trim()) {
            return res.status(400).json({ error: "Текст статьи обязателен" });
        }
        if (id && !isUuid(id)) {
            return res.status(400).json({ error: "Некорректный id статьи" });
        }

        // 🛡 ЧИСТКА ВХОДА (защита от XSS прямо в базе):
        //   • заголовок — ЧИСТЫЙ текст, любые теги вырезаются;
        //   • текст — HTML из rich-редактора, вырезается только опасное
        //     (script/iframe/on*/javascript:) — форматирование остаётся;
        //   • картинка — только http(s)/относительный/data:image URL.
        const cleanTitle = stripAllTags(title, 300);
        const cleanText = sanitizeArticleHtml(text, 300000);
        const cleanImage = sanitizeImageUrl(image);

        if (!cleanTitle) return res.status(400).json({ error: "Заголовок обязателен" });
        if (!stripAllTags(cleanText, 400000).trim()) {
            return res.status(400).json({ error: "Текст статьи обязателен" });
        }

        const generatedName = sanitizeName(user.user_metadata?.display_name || user.user_metadata?.name || '') || null;

        // 🗂 КАТЕГОРИЯ: принимаем только список разрешённых (или null = «Инфо»,
        // движок фронта определит её сам при показе). Произвольные ярлыки — мимо.
        const cleanCategory = normalizeCategory(category);

        // 👥 СООБЩЕСТВО: публикация уйдёт в него, только если оно реально
        // существует. Кривой slug молча превращается в «без сообщества» —
        // автор не должен застревать с ошибкой на ровном месте.
        let cleanCommunity = null;
        if (community_slug) {
            const slugOk = await communitySlugExists(community_slug);
            if (slugOk) cleanCommunity = community_slug.trim().toLowerCase();
        }

        const postData = {
            title: cleanTitle,
            text: cleanText,
            image: cleanImage,
            user_id: user.id,
            author_name: generatedName,
            category: cleanCategory,
            community_slug: cleanCommunity
        };

        if (id) {
            // --- РЕДАКТИРОВАНИЕ ---
            // 🗂 При правке категория тоже меняется: автор мог осознанно
            // перенести пост в другой раздел. null = «Авто» (снимает выбор).
            const { data: updatedRows, error: updError } = await supabase
                .from('articles')
                .update({
                    title: cleanTitle,
                    text: cleanText,
                    image: cleanImage,
                    category: cleanCategory,
                    community_slug: cleanCommunity
                })
                .eq('id', id)
                .eq('user_id', user.id) // Защита: редактировать может только автор
                .select('id');

            // 🗂 SQL-миграция ещё не выполнена (колонок нет) — сохраняем
            // без категории и сообщества, чтобы правка не блокировалась
            if (updError && isMissingColumnError(updError)) {
                const { data: updatedRows2, error: updError2 } = await supabase
                    .from('articles')
                    .update({ title: cleanTitle, text: cleanText, image: cleanImage })
                    .eq('id', id)
                    .eq('user_id', user.id)
                    .select('id');
                if (updError2) throw updError2;
                if (!updatedRows2 || updatedRows2.length === 0) {
                    return res.status(404).json({ error: "Статья не найдена или вам не принадлежит" });
                }
            } else {
                if (updError) throw updError;
                if (!updatedRows || updatedRows.length === 0) {
                    return res.status(404).json({ error: "Статья не найдена или вам не принадлежит" });
                }
            }
        } else {
            // --- СОЗДАНИЕ ---
            const { error: insError } = await supabase.from('articles').insert([postData]);

            // 🗂 Колонок category/community_slug ещё нет — вставляем
            // классический набор полей (миграцию можно выполнить позже)
            if (insError && isMissingColumnError(insError)) {
                const legacy = { ...postData };
                delete legacy.category;
                delete legacy.community_slug;
                const { error: insError2 } = await supabase.from('articles').insert([legacy]);
                if (insError2) throw insError2;
            } else if (insError) {
                throw insError;
            }
        }

        // 🚀 Контент изменился — сбрасываем кэши ленты, статьи и личных лент
        // (только ПОСЛЕ успешной записи, чтобы кэш не остался «сломанным»)
        cacheInvalidate('posts:all');
        if (id) cacheInvalidate(`article:${id}`);
        cacheInvalidate('myart:');

        res.json({ success: true });

    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});






// =========================================================================
// 👥 👥 👥 СООБЩЕСТВА — разделы «как на Пикабу»
// Данные живут в Supabase (communities + community_members, см. шаг 6
// в supabase-setup.sql фронтенда). Пока SQL-миграция не выполнена,
// все роуты отвечают «пустым» результатом вместо 500 — сайт работает.
// =========================================================================

// Таблицы сообществ ещё не созданы?
function isMissingTableError(error) {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '');
    return code === '42P01' || code === 'PGRST205' || code === 'PGRST204' ||
        /relation .* does not exist|schema cache|Could not find the table/i.test(msg);
}

// Список всех сообществ с числом участников и постов.
// 🚀 Кэш 60 секунд: блок в сайдбаре главной дёргает роут при каждом
// заходе — пусть считает один раз, а не по десять раз в минуту.
app.get('/api/communities', async (req, res) => {
    try {
        const cached = cacheGet('communities:all');
        if (cached) return res.json(cached);

        const [resCommunities, resMembers, resArticles] = await Promise.all([
            supabase.from('communities').select('*').order('created_at', { ascending: true }),
            supabase.from('community_members').select('slug'),
            supabase.from('articles').select('community_slug').eq('is_approved', true)
        ]);

        if (resCommunities.error) {
            if (isMissingTableError(resCommunities.error)) {
                return res.json([]); // миграция не выполнена — сообществ «нет»
            }
            throw resCommunities.error;
        }

        const members = resMembers.data || [];
        const articles = resArticles.data || [];

        const list = (resCommunities.data || []).map(c => ({
            ...c,
            members: members.filter(m => m.slug === c.slug).length,
            posts: articles.filter(a => a.community_slug === c.slug).length
        }));

        // Самые живые — сверху (как лента сообществ у Пикабу)
        list.sort((a, b) => (b.members - a.members) || (b.posts - a.posts));

        cacheSet('communities:all', list, 60 * 1000);
        res.json(list);
    } catch (err) {
        console.error("Ошибка списка сообществ:", err.message);
        res.json([]); // каталог — не критичная страница: пусто вместо ошибки
    }
});

// Создать сообщество (только для авторизованных).
// Имя 3-40 символов, описание до 300. Slug генерируем транслитом
// и гарантируем уникальность: «Капибар-Клуб» → kapibar-klub, при
// занятости → kapibar-klub-2, -3...
app.post('/api/communities', async (req, res) => {
    try {
        const { user, error: authErr } = await getUserFromRequest(req);
        if (authErr || !user) return res.status(401).json({ error: "Нужна авторизация" });

        // 🛡 Спам-щит: не больше 3 сообществ в 10 минут с одного IP
        if (!rateLimit(`comm-create:${clientIp(req)}`, 3, 10 * 60 * 1000)) {
            return res.status(429).json({ error: "Слишком часто. Попробуйте позже" });
        }

        const cleanName = stripAllTags(req.body?.name, 40).trim();
        const cleanDesc = stripAllTags(req.body?.description, 300).trim();
        if (cleanName.length < 3) {
            return res.status(400).json({ error: "Название: минимум 3 символа" });
        }

        // Базовый slug: транслит названия; если не осилил транслит (сплошные
        // эмодзи?) — предлагаем латиницу из счётчика
        let base = translitSlug(cleanName).slice(0, 30);
        if (!SLUG_RE.test(base)) base = 'community';

        // Ищем свободный slug (обычно сходу)
        const { data: existing, error: exErr } = await supabase
            .from('communities')
            .select('slug')
            .like('slug', `${base}%`);
        if (exErr) {
            if (isMissingTableError(exErr)) {
                return res.status(503).json({ error: "Сообщества ещё не включены: выполните новый шаг supabase-setup.sql" });
            }
            throw exErr;
        }

        let slug = base;
        if (existing && existing.some(c => c.slug === slug)) {
            for (let n = 2; n <= 60; n++) {
                if (!existing.some(c => c.slug === `${base}-${n}`)) {
                    slug = `${base}-${n}`;
                    break;
                }
            }
        }

        const founderName = sanitizeName(user.user_metadata?.display_name || user.user_metadata?.name || '') || null;

        // Создаём сообщество
        const { data: created, error: insErr } = await supabase
            .from('communities')
            .insert([{ slug, name: cleanName, description: cleanDesc, owner_id: user.id, owner_name: founderName }])
            .select('*');
        if (insErr) throw insErr;

        // Создатель сразу участник (иначе странный «владелец без участия»)
        try {
            await supabase.from('community_members')
                .insert([{ slug, user_id: user.id }]);
        } catch (e) { /* участие не критично */ }

        cacheInvalidate('communities:');

        res.json({ success: true, community: created ? created[0] : { slug, name: cleanName, description: cleanDesc } });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Информация об одном сообществе (+ число участников и постов)
app.get('/api/communities/slug/:slug', async (req, res) => {
    try {
        const slug = String(req.params.slug || '').toLowerCase();
        if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "Некорректный адрес сообщества" });

        const cached = cacheGet(`community:${slug}`);
        if (cached) return res.json(cached);

        const [resC, resM, resP] = await Promise.all([
            supabase.from('communities').select('*').eq('slug', slug).limit(1),
            supabase.from('community_members').select('user_id').eq('slug', slug),
            supabase.from('articles').select('id').eq('community_slug', slug).eq('is_approved', true)
        ]);

        if (resC.error) {
            if (isMissingTableError(resC.error)) return res.status(404).json({ error: "Сообщество не найдено" });
            throw resC.error;
        }
        if (!resC.data || !resC.data.length) {
            return res.status(404).json({ error: "Сообщество не найдено" });
        }

        const info = {
            ...resC.data[0],
            members: (resM.data || []).length,
            posts: (resP.data || []).length
        };
        cacheSet(`community:${slug}`, info, 30 * 1000);
        res.json(info);
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// ✏️ ИЗМЕНИТЬ СООБЩЕСТВО (название/описание): владелец или админ
// (SYSTEM/фаундер/назначенный — строго посимвольно, как везде).
// Адрес (slug) менять нельзя — на него уже ссылаются посты и участники.
app.patch('/api/communities/slug/:slug', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    try {
        const slug = String(req.params.slug || '').toLowerCase();
        if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "Некорректный адрес сообщества" });

        // 🛡 Спам-щит: не больше 10 правок в 10 минут с одного IP
        if (!rateLimit(`comm-edit:${clientIp(req)}`, 10, 10 * 60 * 1000)) {
            return res.status(429).json({ error: "Слишком часто. Попробуйте позже" });
        }

        const { data: comm, error: selErr } = await supabase
            .from('communities')
            .select('*')
            .eq('slug', slug)
            .maybeSingle();
        if (selErr) {
            if (isMissingTableError(selErr)) return res.status(404).json({ error: "Сообщество не найдено" });
            throw selErr;
        }
        if (!comm) return res.status(404).json({ error: "Сообщество не найдено" });

        const isOwner = comm.owner_id === adminResult.user.id;
        if (!isOwner && !adminResult.admin) {
            return res.status(403).json({ error: "Изменять сообщество может только его владелец или админ" });
        }

        const cleanName = stripAllTags(req.body?.name, 40).trim();
        const cleanDesc = stripAllTags(req.body?.description, 300).trim();
        if (cleanName.length < 3) {
            return res.status(400).json({ error: "Название: минимум 3 символа" });
        }

        const { data: updated, error: updErr } = await supabase
            .from('communities')
            .update({ name: cleanName, description: cleanDesc })
            .eq('slug', slug)
            .select('*');
        if (updErr) throw updErr;

        // 🚀 Имя сообщества вшито в ответы ленты, каталога и шапки —
        // сбрасываем все зависимые кэши, чтобы нигде не висело старое
        cacheInvalidate('communities:');
        cacheInvalidate(`community:${slug}`);
        cacheInvalidate('posts:all');
        cacheInvalidate('myart:');

        res.json({
            success: true,
            community: (updated && updated[0]) || { slug, name: cleanName, description: cleanDesc }
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Вступить/выйти (toggle) — как кнопка «Подписаться» у Пикабу
app.post('/api/communities/join', async (req, res) => {
    try {
        const { user, error: authErr } = await getUserFromRequest(req);
        if (authErr || !user) return res.status(401).json({ error: "Нужна авторизация" });

        const slug = String(req.body?.slug || '').toLowerCase();
        if (!SLUG_RE.test(slug)) return res.status(400).json({ error: "Некорректный адрес сообщества" });

        // Сообщество должно существовать
        const exists = await communitySlugExists(slug);
        if (!exists) return res.status(404).json({ error: "Сообщество не найдено" });

        // Уже участник? → выходим; нет? → вступаем
        const { data: mine, error: selErr } = await supabase
            .from('community_members')
            .select('slug')
            .eq('slug', slug)
            .eq('user_id', user.id)
            .limit(1);
        if (selErr) throw selErr;

        if (mine && mine.length) {
            const { error: delErr } = await supabase
                .from('community_members')
                .delete()
                .eq('slug', slug)
                .eq('user_id', user.id);
            if (delErr) throw delErr;
            cacheInvalidate('communities:');
            cacheInvalidate(`community:${slug}`);
            cacheInvalidate(`comm-mine:${user.id}`);
            return res.json({ joined: false });
        }

        const { error: insErr } = await supabase
            .from('community_members')
            .insert([{ slug, user_id: user.id }]);
        if (insErr) throw insErr;

        cacheInvalidate('communities:');
        cacheInvalidate(`community:${slug}`);
        cacheInvalidate(`comm-mine:${user.id}`);
        res.json({ joined: true });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// Проверка участия (для кнопки на странице сообщества)
app.get('/api/communities/member', async (req, res) => {
    try {
        const slug = String(req.query.slug || '').toLowerCase();
        const userId = req.query.userId;
        if (!SLUG_RE.test(slug) || !isUuid(userId)) {
            return res.json({ joined: false });
        }
        const { data, error } = await supabase
            .from('community_members')
            .select('slug')
            .eq('slug', slug)
            .eq('user_id', userId)
            .limit(1);
        if (error) return res.json({ joined: false }); // таблиц нет — не участник
        res.json({ joined: !!(data && data.length) });
    } catch (err) {
        res.json({ joined: false });
    }
});

// Мои сообщества — нужны редактору поста (селект «опубликовать в…»)
app.get('/api/communities/mine', async (req, res) => {
    try {
        const userId = req.query.userId;
        if (!isUuid(userId)) return res.json({ communities: [] });

        const cached = cacheGet(`comm-mine:${userId}`);
        if (cached) return res.json(cached);

        // Шаг 1: slug'и, в которых состоит пользователь
        const { data: memberRows, error } = await supabase
            .from('community_members')
            .select('slug')
            .eq('user_id', userId);
        if (error) return res.json({ communities: [] });

        const slugs = (memberRows || []).map(r => r.slug).filter(Boolean);
        if (!slugs.length) {
            const empty = { communities: [] };
            cacheSet(`comm-mine:${userId}`, empty, 60 * 1000);
            return res.json(empty);
        }

        // Шаг 2: названия этих сообществ (без FK-embedded: slug — текст)
        const { data: commRows, error: commErr } = await supabase
            .from('communities')
            .select('slug, name')
            .in('slug', slugs);
        if (commErr) return res.json({ communities: [] });

        const nameBySlug = {};
        (commRows || []).forEach(c => { nameBySlug[c.slug] = c.name || c.slug; });

        const rows = slugs.map(s => ({ slug: s, name: nameBySlug[s] || s }));
        const payload = { communities: rows };
        cacheSet(`comm-mine:${userId}`, payload, 60 * 1000);
        res.json(payload);
    } catch (err) {
        res.json({ communities: [] });
    }
});


// =========================================================================
// 🦫 🦫 🦫 AUTH-ПРОКСИ: регистрация, вход, обновление токена, выход,
// смена имени/пароля. Фронтенд хранит только {access_token, refresh_token,
// expires_at, user} в localStorage и ходит за всем сюда.
// =========================================================================

// РЕГИСТРАЦИЯ (аналог supabase.auth.signUp на фронте)
app.post('/api/auth/signup', async (req, res) => {
    try {
        const { email, password, username, emailRedirectTo } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({ error: 'Email и пароль обязательны' });
        }

        // 🛡 Rate limit: 5 регистраций в минуту с одного IP
        if (!rateLimit(`signup:${clientIp(req)}`, 5, 60 * 1000)) {
            return res.status(429).json({ error: 'Слишком много попыток, подождите минуту' });
        }

        // 🛡 Никнейм — чистый текст без тегов (он потом рендерится
        // на публичных страницах — так мы не храним XSS прямо в Auth)
        const cleanUsername = username ? sanitizeName(username, 60) : undefined;

        // 🛡 СТРОГИЙ ПОСИМВОЛЬНЫЙ КОНТРОЛЬ УНИКАЛЬНОСТИ НИКА НА САМОМ СЕРВЕРЕ.
        // Фронтендовая предпроверка /api/check-username — лишь удобство UI:
        // мимо неё можно пройти прямым POST-ом или в гонке двух вкладок.
        // Здесь отклоняем ТОЛЬКО точное совпадение символ в символ —
        // если в базе есть "kapibara", то "Kapibara" создать МОЖНО.
        if (cleanUsername) {
            const taken = await usernameTakenExact(cleanUsername);
            if (taken) {
                return res.status(409).json({
                    error: `❌ Никнейм "${cleanUsername}" уже занят — имя совпало символ в символ (регистр букв учтён)`
                });
            }
        }

        const options = {
            data: {
                display_name: cleanUsername || undefined,
                name: cleanUsername || undefined
            }
        };
        if (emailRedirectTo) options.emailRedirectTo = emailRedirectTo;

        const { data, error } = await supabaseAnon.auth.signUp({
            email: email.trim(),
            password: password,
            options
        });

        if (error) return res.status(400).json({ error: error.message });

        // 🚀 Новый аккаунт создан — сбрасываем кэш списка пользователей,
        // чтобы ближайшие посимвольные проверки ника сразу видели его.
        cacheInvalidate('users:');

        // Профиль создаём сразу (дублирует триггер on_auth_user_created,
        // но подстраховывает, если SQL-скрипт ещё не выполняли).
        // 🚀 Делаем это в фоне: ответ регистрации не ждёт лишний запрос к БД.
        if (data.user) {
            const uname = cleanUsername || (data.user.email || email).split('@')[0] || 'Аноним';
            upsertProfileRow(data.user.id, uname);
        }

        // Если подтверждение почты выключено в проекте — Supabase вернёт
        // готовую сессию, и пользователь сразу окажется залогинен.
        return res.json({ user: data.user || null, session: data.session || null });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ВХОД (аналог supabase.auth.signInWithPassword)
app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body || {};
        if (!email || !password) {
            return res.status(400).json({ error: 'Email и пароль обязательны' });
        }

        // 🛡 Rate limit: 10 попыток входа в минуту с одного IP
        // (защита от перебора паролей)
        if (!rateLimit(`login:${clientIp(req)}`, 10, 60 * 1000)) {
            return res.status(429).json({ error: 'Слишком много попыток входа, подождите минуту' });
        }

        const { data, error } = await supabaseAnon.auth.signInWithPassword({
            email: email.trim(),
            password: password
        });

        if (error) return res.status(401).json({ error: error.message });

        // Обновляем свою строку профиля — раньше это делал фронт (social.js).
        // 🚀 upsert уходит в фон: окно входа закрывается не ждая лишнюю запись в БД.
        if (data.user) {
            const uname = data.user.user_metadata?.display_name ||
                          data.user.user_metadata?.name ||
                          (data.user.email || '').split('@')[0] || 'Аноним';
            upsertProfileRow(data.user.id, uname);
        }

        return res.json({ session: data.session || null, user: data.user || null });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ОБНОВЛЕНИЕ ПРОСРОЧЕННОГО ТОКЕНА по refresh_token
app.post('/api/auth/refresh', async (req, res) => {
    try {
        const { access_token, refresh_token } = req.body || {};
        if (!access_token || !refresh_token) {
            return res.status(400).json({ error: 'Нужны оба токена: access_token и refresh_token' });
        }

        const { data, error } = await supabaseAnon.auth.setSession({ access_token, refresh_token });
        if (error || !data.session) {
            return res.status(401).json({ error: (error && error.message) || 'Сессия истекла' });
        }

        return res.json({ session: data.session, user: data.user || null });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ВЫХОД: отзываем сессию на стороне Supabase Auth.
// Локальное хранилище чистит сам фронтенд.
app.post('/api/auth/logout', async (req, res) => {
    const token = getBearerToken(req);
    if (token) {
        try {
            await fetch(`${process.env.SUPABASE_URL}/auth/v1/logout`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'apikey': SUPABASE_ANON_KEY
                }
            });
        } catch (e) { /* даже если не отозвался — локальную сессию фронт всё равно чистит */ }
    }
    return res.json({ success: true });
});

// СМЕНА ИМЕНИ / ПАРОЛЯ (аналог supabase.auth.updateUser)
app.post('/api/auth/update-user', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }
    const user = authResult.user;

    try {
        const { data: userData, password } = req.body || {};
        const updates = {};
        let newName = null;
        if (userData) {
            // 🛡 Имя — чистый текст без тегов и не длиннее 60 символов:
            // оно рендерится в лентах, комментах и на страницах аккаунтов
            ['display_name', 'name'].forEach(key => {
                if (typeof userData[key] === 'string') {
                    userData[key] = sanitizeName(userData[key], 60);
                }
            });
            updates.data = userData;      // смена имени: { display_name, name }

            // 🛡 СТРОГАЯ ПОСИМВОЛЬНАЯ ПРОВЕРКА НОВОГО ИМЕНИ.
            // Менять имя можно на любой вариант регистра (это разрешено),
            // но ТОЧНОЕ посимвольное совпадение с чужим ником — отказ.
            // Своё текущее имя не считается занятым (это no-op).
            newName = (typeof userData.display_name === 'string' && userData.display_name) ||
                      (typeof userData.name === 'string' && userData.name) || null;
            if (newName && newName !== getDisplayName(user)) {
                const taken = await usernameTakenExact(newName);
                if (taken) {
                    return res.status(409).json({
                        error: `❌ Никнейм "${newName}" уже занят — имя совпало символ в символ (регистр букв учтён)`
                    });
                }
            }
        }
        if (password) updates.password = password;  // смена пароля
        if (!Object.keys(updates).length) {
            return res.status(400).json({ error: 'Нет полей для обновления' });
        }

        const { data: updated, error: updError } = await supabaseAdmin.auth.admin.updateUserById(user.id, updates);
        if (updError) return res.status(400).json({ error: updError.message });

        // Меняем имя и в публичной таблице профилей
        if (newName) await upsertProfileRow(user.id, newName);

        // 🚀 Имя обновлено — сбрасываем кэш списка пользователей (его читают
        // посимвольные проверки ника/входа) и кэш токенов (в нём сидит старый
        // user-объект со старым display_name — админ-проверки обязаны
        // сразу видеть новое имя символ в символ).
        if (newName && newName !== getDisplayName(user)) {
            cacheInvalidate('users:');
            cacheInvalidate('token:');
        }

        return res.json({ user: updated.user || user });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 ЗАКЛАДКИ (таблица bookmarks) — всё через бэкенд, RLS больше не нужна
// =========================================================================

// Список закладок текущего пользователя (для кнопок и вкладки профиля)
app.get('/api/bookmarks', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const { data, error } = await supabase
            .from('bookmarks')
            .select('post_id, created_at')
            .eq('user_id', authResult.user.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        return res.json(data || []);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Добавить/убрать закладку (переключатель)
app.post('/api/bookmarks/toggle', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const { postId } = req.body || {};
        if (!isUuid(postId)) return res.status(400).json({ error: 'postId обязателен (UUID)' });

        // 🛡 Rate limit: 60 переключений в минуту
        if (!rateLimit(`bm:${clientIp(req)}`, 60, 60 * 1000)) {
            return res.status(429).json({ error: 'Слишком часто' });
        }

        const { data: existing, error: selError } = await supabase
            .from('bookmarks')
            .select('id')
            .eq('user_id', authResult.user.id)
            .eq('post_id', postId)
            .limit(1);
        if (selError) throw selError;

        if (existing && existing.length > 0) {
            const { error: delError } = await supabase
                .from('bookmarks')
                .delete()
                .eq('user_id', authResult.user.id)
                .eq('post_id', postId);
            if (delError) throw delError;
            // 🚀 Число закладок в шапке профиля меняется — сбрасываем его кэш
            cacheInvalidate(`mestats:${authResult.user.id}`);
            return res.json({ bookmarked: false });
        }

        const { error: insError } = await supabase
            .from('bookmarks')
            .insert({ user_id: authResult.user.id, post_id: postId });
        if (insError) throw insError;
        // 🚀 и здесь тоже
        cacheInvalidate(`mestats:${authResult.user.id}`);
        return res.json({ bookmarked: true });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 ПОДПИСКИ (таблица follows)
// =========================================================================

// Список моих подписок (вкладка «Подписки» в профиле)
app.get('/api/follows/list', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const { data, error } = await supabase
            .from('follows')
            .select('following_id, created_at')
            .eq('follower_id', authResult.user.id)
            .order('created_at', { ascending: false });
        if (error) throw error;
        return res.json(data || []);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Подписан ли я на пользователя?  GET /api/follows/check?targetUserId=...
app.get('/api/follows/check', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const targetUserId = req.query.targetUserId;
        if (!isUuid(targetUserId)) return res.status(400).json({ error: 'targetUserId обязателен (UUID)' });

        const { data, error } = await supabase
            .from('follows')
            .select('id')
            .eq('follower_id', authResult.user.id)
            .eq('following_id', targetUserId)
            .limit(1);
        if (error) throw error;
        return res.json({ following: !!(data && data.length > 0) });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Подписаться/отписаться (переключатель)
app.post('/api/follows/toggle', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const { targetUserId } = req.body || {};
        if (!isUuid(targetUserId)) return res.status(400).json({ error: 'targetUserId обязателен (UUID)' });

        // 🛡 Rate limit: 30 переключений подписки в минуту
        if (!rateLimit(`fw:${clientIp(req)}`, 30, 60 * 1000)) {
            return res.status(429).json({ error: 'Слишком часто' });
        }

        // На самого себя подписаться нельзя (повторяем constraint из SQL)
        if (authResult.user.id === targetUserId) {
            return res.status(400).json({ error: 'Нельзя подписаться на самого себя' });
        }

        const { data: existing, error: selError } = await supabase
            .from('follows')
            .select('id')
            .eq('follower_id', authResult.user.id)
            .eq('following_id', targetUserId)
            .limit(1);
        if (selError) throw selError;

        const nowFollowing = !(existing && existing.length > 0);

        if (!nowFollowing) {
            const { error: delError } = await supabase
                .from('follows')
                .delete()
                .eq('follower_id', authResult.user.id)
                .eq('following_id', targetUserId);
            if (delError) throw delError;
        } else {
            const { error: insError } = await supabase
                .from('follows')
                .insert({ follower_id: authResult.user.id, following_id: targetUserId });
            if (insError) throw insError;
        }

        // 🚀 УСКОРЕНИЕ: сразу отдаём свежее число подписчиков цели — фронтенду
        // больше не нужен второй запрос к /api/follows/count после переключения.
        // Заодно сбрасываем кэш того счётчика.
        cacheInvalidate(`fcount:${targetUserId}`);
        let followersNow = null;
        try {
            const { count, error: cntError } = await supabase
                .from('follows')
                .select('id', { count: 'exact', head: true })
                .eq('following_id', targetUserId);
            if (!cntError) followersNow = count || 0;
        } catch (e) { /* счётчик не критичен — ответим без него */ }

        const payload = { following: nowFollowing };
        if (followersNow !== null) payload.followers = followersNow;
        return res.json(payload);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Счётчики подписчиков/подписок любого пользователя (публичный)
app.get('/api/follows/count/:userId', async (req, res) => {
    try {
        const { userId } = req.params;

        // 🛡 пропускаем только валидные UUID
        if (!isUuid(userId)) return res.status(400).json({ error: 'Некорректный id пользователя' });

        // 🚀 УСКОРЕНИЕ: счётчики кэшируем на 30 секунд — публичные страницы
        // аккаунтов открываются без повторного пересчёта каждой цифры.
        // Кэш сбрасывается при подписке/отписке ниже.
        const fCountKey = `fcount:${userId}`;
        const cachedCounts = cacheGet(fCountKey);
        if (cachedCounts) return res.json(cachedCounts);

        const [resFollowers, resFollowing] = await Promise.all([
            supabase.from('follows').select('id', { count: 'exact', head: true }).eq('following_id', userId),
            supabase.from('follows').select('id', { count: 'exact', head: true }).eq('follower_id', userId)
        ]);
        if (resFollowers.error) throw resFollowers.error;
        if (resFollowing.error) throw resFollowing.error;

        const countsPayload = {
            followers: resFollowers.count || 0,
            following: resFollowing.count || 0
        };
        cacheSet(fCountKey, countsPayload, 30 * 1000);

        return res.json(countsPayload);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 ПРОФИЛИ (таблица profiles) — публичные страницы user.html?id=...
// =========================================================================

// Профиль одного пользователя (или { profile: null }, если строки нет)
app.get('/api/profiles/:userId', async (req, res) => {
    try {
        const { userId } = req.params;

        // 🛡 пропускаем только валидные UUID
        if (!isUuid(userId)) return res.status(400).json({ error: 'Некорректный id пользователя' });

        const { data, error } = await supabase
            .from('profiles')
            .select('username, created_at')
            .eq('id', userId)
            .maybeSingle();
        if (error) return res.status(500).json({ error: error.message });
        if (!data) return res.json({ profile: null });
        return res.json({ id: userId, username: data.username, created_at: data.created_at });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Имена пользователей по списку id: { "id1": "Имя", "id2": "Имя" }
app.post('/api/profiles/names', async (req, res) => {
    try {
        let { ids } = req.body || {};
        if (!Array.isArray(ids)) ids = [];
        ids = ids.slice(0, 200); // защита от гигантских запросов
        if (!ids.length) return res.json({});

        const { data, error } = await supabase
            .from('profiles')
            .select('id, username')
            .in('id', ids);
        if (error) throw error;

        const names = {};
        (data || []).forEach(row => { names[row.id] = row.username; });
        return res.json(names);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 🚀 КОМБИНИРОВАННАЯ ВЫДАЧА ДЛЯ СТРАНИЦЫ АККАУНТА (user.html?id=...)
// Раньше фронт ходил за профилем, счётчиками, состоянием подписки и
// постами автора ЧЕТЫРЬМЯ отдельными запросами. Теперь всё приезжает
// одним ответом — публичная страница аккаунта открывается в разы быстрее.
// =========================================================================
app.get('/api/user-page/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        if (!isUuid(userId)) return res.status(400).json({ error: 'Некорректный id пользователя' });

        // Если пришёл токен — параллельно выясним, подписан ли этот человек
        // на цель (гостю вернём null — фронт сам покажет кнопку «Подписаться»)
        const token = getBearerToken(req);
        let followCheckPromise = Promise.resolve(null);
        if (token) {
            followCheckPromise = (async () => {
                const authResult = await getUserFromRequest(req);
                if (authResult.error || !authResult.user) return null;
                if (authResult.user.id === userId) return null; // свой профиль
                const { data, error: followErr } = await supabase
                    .from('follows')
                    .select('id')
                    .eq('follower_id', authResult.user.id)
                    .eq('following_id', userId)
                    .limit(1);
                if (followErr) return null;
                return !!(data && data.length > 0);
            })().catch(() => null);
        }

        const [resArticles, resLikes, resViews, resComments, profileRes, resFollowers, resFollowing, usersResult, isFollowing] = await Promise.all([
            supabase.from('articles').select('*').eq('is_approved', true).eq('user_id', userId).order('created_at', { ascending: false }),
            supabase.from('likes').select('post_id'),
            supabase.from('views').select('post_id'),
            supabase.from('comments').select('post_id'),
            supabase.from('profiles').select('username, created_at').eq('id', userId).maybeSingle(),
            supabase.from('follows').select('id', { count: 'exact', head: true }).eq('following_id', userId),
            supabase.from('follows').select('id', { count: 'exact', head: true }).eq('follower_id', userId),
            safeListUsers(1000), // 🚀 кэшированный список (5 минут)
            followCheckPromise
        ]);

        if (resArticles.error) throw resArticles.error;
        if (profileRes.error) throw profileRes.error;

        const articles = resArticles.data || [];
        const allLikes = resLikes.data || [];
        const allViews = resViews.data || [];
        const allComments = resComments.data || [];
        const allUsersList = usersResult.users || [];

        const posts = articles.map(post => {
            const authorAccount = allUsersList.find(u => u.id === post.user_id);

            let beautifulName = "Аноним";
            if (authorAccount) {
                beautifulName = authorAccount.user_metadata?.display_name ||
                                authorAccount.user_metadata?.name ||
                                (authorAccount.email || '').split('@')[0];
            } else {
                const rawDbName = post.author_name || "Аноним";
                beautifulName = rawDbName.charAt(0).toUpperCase() + rawDbName.slice(1);
            }

            return {
                ...post,
                author_name: beautifulName,
                real_likes: allLikes.filter(l => l.post_id === post.id).length,
                viewCount: allViews.filter(v => v.post_id === post.id).length,
                commentCount: allComments.filter(c => c.post_id === post.id).length
            };
        });

        const profile = profileRes.data
            ? { id: userId, username: profileRes.data.username, created_at: profileRes.data.created_at }
            : null;

        return res.json({
            profile,
            followers: resFollowers.count || 0,
            following: resFollowing.count || 0,
            isFollowing, // true/false или null для гостя/ошибки
            posts
        });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 МОЯ СТАТИСТИКА (шапка профиля: «Подписчиков: N · В закладках: M»)
// =========================================================================
app.get('/api/me/stats', async (req, res) => {
    const authResult = await getUserFromRequest(req);
    if (authResult.error) {
        return res.status(authResult.error.status).json({ error: authResult.error.message });
    }

    try {
        const me = authResult.user.id;

        // 🚀 УСКОРЕНИЕ: статистика шапки профиля кэшируется на 30 секунд —
        // вкладки и счётчики переключаются мгновенно. Кэш сбрасывается
        // при переключении закладок и подписок.
        const statsCacheKey = `mestats:${me}`;
        const cachedStats = cacheGet(statsCacheKey);
        if (cachedStats) return res.json(cachedStats);

        // 💬 Счётчик собственных комментариев пользователя: раньше карточка
        // профиля показывала «Комменты: 0» у всех, кто пишет под чужими
        // постами, — считались только комменты ПОД его постами.
        // Теперь считаем по таблице comments (user_id = я) параллельно
        // с подписчиками и закладками.
        const [resFollowers, resBookmarks, resMyComments] = await Promise.all([
            supabase.from('follows').select('id', { count: 'exact', head: true }).eq('following_id', me),
            supabase.from('bookmarks').select('id', { count: 'exact', head: true }).eq('user_id', me),
            supabase.from('comments').select('id', { count: 'exact', head: true }).eq('user_id', me)
        ]);
        if (resFollowers.error) throw resFollowers.error;
        if (resBookmarks.error) throw resBookmarks.error;

        const statsPayload = {
            followers: resFollowers.count || 0,
            bookmarks: resBookmarks.count || 0,
            comments_written: resMyComments.count || 0
        };
        cacheSet(statsCacheKey, statsPayload, 30 * 1000);

        return res.json(statsPayload);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// =========================================================================
// 🦫 УДАЛЕНИЕ СТАТЕЙ И КОММЕНТАРИЕВ (вместо прямых запросов к Supabase)
// =========================================================================

// Удалить статью: автор удаляет свою, админ (SYSTEM/фаундер/назначенный —
// строго посимвольно) — любую
app.post('/api/posts/delete', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    try {
        const { postId } = req.body || {};
        if (!isUuid(postId)) return res.status(400).json({ error: 'postId обязателен (UUID)' });

        const { data: article, error: selError } = await supabase
            .from('articles')
            .select('id, user_id')
            .eq('id', postId)
            .maybeSingle();
        if (selError) throw selError;
        if (!article) return res.status(404).json({ error: 'Статья не найдена' });

        const isOwner = article.user_id === adminResult.user.id;
        if (!isOwner && !adminResult.admin) {
            return res.status(403).json({ error: 'Удалять можно только свои статьи' });
        }

        const { error: delError } = await supabase.from('articles').delete().eq('id', postId);
        if (delError) throw delError;

        // 🚀 Статьи больше нет — обновляем кэши ленты, самой статьи, профиля
        // и комментов этой статьи (комментарии удаляются каскадом в базе)
        cacheInvalidate('posts:all');
        cacheInvalidate(`article:${postId}`);
        cacheInvalidate('myart:');
        cacheInvalidate(`comments:${postId}`);

        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// Удалить комментарий: автор удаляет свой, админ (SYSTEM/фаундер/
// назначенный — строго посимвольно) — любой
// (ответы на него сотрёт каскад в базе)
app.post('/api/comments/delete', async (req, res) => {
    const adminResult = await getAdminFromRequest(req);
    if (adminResult.error) {
        return res.status(adminResult.error.status).json({ error: adminResult.error.message });
    }

    try {
        const { commentId } = req.body || {};
        if (!isNumericId(commentId)) return res.status(400).json({ error: 'commentId обязателен (число)' });

        const { data: comment, error: selError } = await supabase
            .from('comments')
            .select('id, user_id, post_id')
            .eq('id', commentId)
            .maybeSingle();
        if (selError) throw selError;
        if (!comment) return res.status(404).json({ error: 'Комментарий не найден' });

        const isOwner = comment.user_id === adminResult.user.id;
        if (!isOwner && !adminResult.admin) {
            return res.status(403).json({ error: 'Удалять можно только свои комментарии' });
        }

        const { error: delError } = await supabase.from('comments').delete().eq('id', commentId);
        if (delError) throw delError;

        // 🚀 Сбрасываем кэш комментариев именно этой статьи
        if (comment && comment.post_id) cacheInvalidate(`comments:${comment.post_id}`);

        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});


const PORT = process.env.PORT || 10000; // Render любит 10000 или PORT
server.listen(PORT, () => {
    console.log(`🚀 Сервер запущен на порту ${PORT}`);
});
