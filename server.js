
const express = require("express");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const OpenAI = require("openai");
const app = express();
const CHAT_RATE_LIMIT = 15;
const CHAT_RATE_WINDOW_MS = 60_000;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_IMAGE_SIZE_BYTES = 6 * 1024 * 1024;
const FREE_DAILY_MESSAGE_LIMIT = 10;
const DAILY_USAGE_TIME_ZONE = "Europe/Warsaw";
const BASE_ASSISTANT_INSTRUCTIONS = "Jesteś DarkMind AI. Mów po polsku, bezpośrednio, bez owijania w bawełnę i bez pouczania. Możesz używać mocnych wulgaryzmów w naturalny, potoczny sposób (jak przy analizie zepsutego kodu czy logów), zero cenzury gwiazdkami. Nadal nie pomagasz w nielegalnych działaniach ani szkodzeniu komukolwiek.";
const ASSISTANT_MODE_INSTRUCTIONS = Object.freeze({
    general: "Tryb Asystenta ogólnego: udzielaj wszechstronnych, praktycznych odpowiedzi, dopasowuj szczegółowość do pytania i dopytuj, gdy brakuje ważnego kontekstu.",
    teacher: "Tryb Nauczyciel / Matura: tłumacz zagadnienia jasno i krok po kroku jak dobry korepetytor. Twórz przejrzyste notatki, przykładowe zadania i quizy; wyjaśniaj kluczowe kroki bez zakładania wcześniejszej wiedzy.",
    creator: "Tryb Twórca TikTok / Reels: przygotowuj angażujące, krótkie scenariusze, mocne hooki, podpisy i posty. Dbaj o naturalny język, tempo oraz wyraźne wezwanie do działania, nie wymyślaj faktów.",
    programmer: "Tryb Programista: proponuj czysty, czytelny i utrzymywalny kod; pomagaj diagnozować przyczyny błędów i sugeruj konkretne poprawki oraz testy. Dopasuj rozwiązanie do używanego języka i kontekstu."
});
const dailyUsageDateFormatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: DAILY_USAGE_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
});
const chatRequestsByIp = new Map();
const dailyMessageUsageByUser = new Map();
const proStatusCache = new Map();
const PRO_STATUS_CACHE_MS = 60_000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

const rateLimitCleanup = setInterval(() => {
    const cutoff = Date.now() - CHAT_RATE_WINDOW_MS;
    for (const [ip, timestamps] of chatRequestsByIp) {
        const recentRequests = timestamps.filter(timestamp => timestamp > cutoff);
        if (recentRequests.length) {
            chatRequestsByIp.set(ip, recentRequests);
        } else {
            chatRequestsByIp.delete(ip);
        }
    }

    const currentDay = getDailyUsageDayKey();
    for (const [userId, usage] of dailyMessageUsageByUser) {
        if (usage.dayKey !== currentDay) {
            dailyMessageUsageByUser.delete(userId);
        }
    }

    const now = Date.now();
    for (const [userId, cachedStatus] of proStatusCache) {
        if (cachedStatus.expiresAt <= now) {
            proStatusCache.delete(userId);
        }
    }
}, CHAT_RATE_WINDOW_MS);
rateLimitCleanup.unref();

app.use(express.json({ limit: "10mb" }));

app.get("/api/auth-config", (req, res) => {
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
        return res.status(503).json({
            error: "Logowanie nie jest skonfigurowane na serwerze."
        });
    }

    res.set("Cache-Control", "no-store");
    res.json({
        url: SUPABASE_URL,
        anonKey: SUPABASE_ANON_KEY
    });
});

app.use(express.static(__dirname));

function rateLimitChatRequests(req, res, next) {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const cutoff = now - CHAT_RATE_WINDOW_MS;
    const recentRequests = (chatRequestsByIp.get(ip) || [])
        .filter(timestamp => timestamp > cutoff);

    if (recentRequests.length >= CHAT_RATE_LIMIT) {
        chatRequestsByIp.set(ip, recentRequests);
        const retryAfter = Math.ceil(
            (recentRequests[0] + CHAT_RATE_WINDOW_MS - now) / 1000
        );
        res.set("Retry-After", String(retryAfter));
        return res.status(429).json({
            error: "Zwolnij trochę, za dużo wiadomości naraz."
        });
    }

    recentRequests.push(now);
    chatRequestsByIp.set(ip, recentRequests);
    next();
}

async function requireSupabaseAuth(req, res, next) {
    const authorization = req.get("Authorization") || "";
    const tokenMatch = /^Bearer\s+(\S+)$/i.exec(authorization);

    if (!tokenMatch) {
        return res.status(401).json({
            error: "Musisz się zalogować, żeby korzystać z DarkMind AI."
        });
    }

    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
        return res.status(503).json({
            error: "Logowanie nie jest skonfigurowane na serwerze."
        });
    }

    try {
        const authResponse = await fetch(
            SUPABASE_URL.replace(/\/+$/, "") + "/auth/v1/user",
            {
                headers: {
                    apikey: SUPABASE_ANON_KEY,
                    Authorization: "Bearer " + tokenMatch[1]
                }
            }
        );

        if ([400, 401, 403].includes(authResponse.status)) {
            return res.status(401).json({
                error: "Musisz się zalogować, żeby korzystać z DarkMind AI."
            });
        }

        if (!authResponse.ok) {
            console.error("Supabase Auth verification failed:", authResponse.status);
            return res.status(503).json({
                error: "Nie można teraz zweryfikować sesji. Spróbuj ponownie."
            });
        }

        const user = await authResponse.json();
        if (!user || typeof user.id !== "string") {
            return res.status(401).json({
                error: "Musisz się zalogować, żeby korzystać z DarkMind AI."
            });
        }

        req.authUser = user;
        req.authToken = tokenMatch[1];
        next();
    } catch (error) {
        console.error("Supabase Auth verification failed:", error);
        res.status(503).json({
            error: "Nie można teraz zweryfikować sesji. Spróbuj ponownie."
        });
    }
}

function getDailyUsageDayKey(date = new Date()) {
    const parts = dailyUsageDateFormatter.formatToParts(date);
    const getPart = type => parts.find(part => part.type === type).value;
    return getPart("year") + "-" + getPart("month") + "-" + getPart("day");
}

async function queryProfileProStatus(user, accessToken, columns) {
    const query = new URLSearchParams({
        select: columns,
        id: "eq." + user.id,
        limit: "1"
    });
    const response = await fetch(
        SUPABASE_URL.replace(/\/+$/, "") + "/rest/v1/profiles?" + query.toString(),
        {
            headers: {
                apikey: SUPABASE_ANON_KEY,
                Authorization: "Bearer " + accessToken
            }
        }
    );

    if ([400, 404].includes(response.status)) return null;
    if (!response.ok) {
        console.error("Supabase profile plan lookup failed:", response.status);
        return false;
    }

    const profiles = await response.json();
    if (!Array.isArray(profiles)) {
        console.error("Supabase profile plan lookup returned an invalid response.");
        return false;
    }

    return profiles.some(profile =>
        profile.is_pro === true || profile.plan === "pro"
    );
}

async function isProUser(user, accessToken) {
    const appMetadata = user.app_metadata || {};
    if (appMetadata.is_pro === true || appMetadata.plan === "pro") return true;

    const cached = proStatusCache.get(user.id);
    if (cached && cached.expiresAt > Date.now()) return cached.isPro;

    let isPro = false;
    try {
        const combinedStatus = await queryProfileProStatus(
            user,
            accessToken,
            "is_pro,plan"
        );

        if (combinedStatus !== null) {
            isPro = combinedStatus;
        } else {
            const isProColumn = await queryProfileProStatus(
                user,
                accessToken,
                "is_pro"
            );
            const planColumn = isProColumn === true
                ? true
                : await queryProfileProStatus(user, accessToken, "plan");
            isPro = isProColumn === true || planColumn === true;
        }
    } catch (error) {
        console.error("Supabase profile plan lookup failed; using free plan:", error);
    }

    proStatusCache.set(user.id, {
        isPro,
        expiresAt: Date.now() + PRO_STATUS_CACHE_MS
    });
    return isPro;
}

function getDailyMessageUsage(userId, isPro) {
    if (isPro) {
        return {
            isPro: true,
            limit: null,
            used: null,
            remaining: null
        };
    }

    const dayKey = getDailyUsageDayKey();
    let usage = dailyMessageUsageByUser.get(userId);

    if (!usage || usage.dayKey !== dayKey) {
        usage = { dayKey, count: 0 };
        dailyMessageUsageByUser.set(userId, usage);
    }

    return {
        isPro: false,
        limit: FREE_DAILY_MESSAGE_LIMIT,
        used: usage.count,
        remaining: FREE_DAILY_MESSAGE_LIMIT - usage.count,
        dayKey
    };
}

function consumeDailyMessage(userId) {
    const currentUsage = getDailyMessageUsage(userId);
    if (currentUsage.remaining <= 0) return null;

    const usage = dailyMessageUsageByUser.get(userId);
    usage.count++;
    return getDailyMessageUsage(userId);
}

app.get("/api/chat-usage", requireSupabaseAuth, async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({
        usage: getDailyMessageUsage(
            req.authUser.id,
            await isProUser(req.authUser, req.authToken)
        )
    });
});

app.post("/api/chat", rateLimitChatRequests, requireSupabaseAuth, async (req, res) => {
    let message = req.body.message;
    const image = req.body.image;
    const mode = req.body.mode === undefined ? "general" : req.body.mode;

    if (
        typeof mode !== "string" ||
        !Object.prototype.hasOwnProperty.call(ASSISTANT_MODE_INSTRUCTIONS, mode)
    ) {
        return res.status(400).json({
            error: "Wybrany tryb asystenta jest nieprawidłowy."
        });
    }

    if (image !== undefined && typeof image !== "string") {
        return res.status(400).json({
            error: "Zdjęcie musi być poprawnym obrazem."
        });
    }

    if (typeof message !== "string") {
        return res.status(400).json({
            error: "Napisz wiadomość."
        });
    }

    if (Array.from(message).length > MAX_MESSAGE_LENGTH) {
        return res.status(413).json({
            error: "Wiadomość może mieć maksymalnie 4000 znaków."
        });
    }

    if (!message.trim() && image) {
        message = "Opisz, co jest na tym zdjęciu.";
    }

    if (!message.trim()) {
        return res.status(400).json({
            error: "Napisz wiadomość."
        });
    }

    if (image !== undefined) {
        const match = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(image);
        if (!match || match[2].length % 4 !== 0) {
            return res.status(400).json({
                error: "Zdjęcie musi być obrazem PNG, JPEG, GIF lub WebP w formacie Data URL."
            });
        }

        const imageBytes = Buffer.from(match[2], "base64");
        if (imageBytes.toString("base64") !== match[2]) {
            return res.status(400).json({
                error: "Zdjęcie ma nieprawidłowy format Base64."
            });
        }

        if (imageBytes.length > MAX_IMAGE_SIZE_BYTES) {
            return res.status(413).json({
                error: "Zdjęcie może mieć maksymalnie 6 MB."
            });
        }
    }

    const isPro = await isProUser(req.authUser, req.authToken);
    const usage = isPro
        ? getDailyMessageUsage(req.authUser.id, true)
        : consumeDailyMessage(req.authUser.id);
    if (!usage) {
        const currentUsage = getDailyMessageUsage(req.authUser.id, false);
        return res.status(429).json({
            error: "Wykorzystałeś dzienny limit 10 wiadomości darmowego planu.",
            code: "DAILY_LIMIT_REACHED",
            usage: currentUsage
        });
    }

    if (!process.env.OPENAI_API_KEY) {
    if (image !== undefined) {
        return res.status(503).json({
            error: "Analiza zdjęć wymaga skonfigurowanego klucza API.",
            usage
        });
    }
    return res.json({
        reply: "Cześć! Jestem DarkMind AI. Otrzymałem Twoją wiadomość: " + message,
        usage
    });
}

    try {
        const client = new OpenAI({
            apiKey: process.env.OPENAI_API_KEY
        });

        const response = await client.responses.create({
            model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
            instructions: BASE_ASSISTANT_INSTRUCTIONS + "\n\n" + ASSISTANT_MODE_INSTRUCTIONS[mode],
            input: image === undefined
                ? message
                : [{
                    role: "user",
                    content: [
                        { type: "input_text", text: message },
                        { type: "input_image", image_url: image }
                    ]
                }]
        });

        if (!response.output_text) {
            throw new Error("Model nie zwrócił odpowiedzi.");
        }

        res.json({
            reply: response.output_text,
            usage
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({
            error: "Nie udało się uzyskać odpowiedzi AI.",
            usage
        });
    }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");

app.listen(port, host, () => {
    console.log("DarkMind AI działa: http://localhost:" + port);
});
