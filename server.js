const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const dns = require("node:dns").promises;
const net = require("node:net");

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_MB = Math.max(25, Number(process.env.MAX_DOWNLOAD_MB || 500));
const MAX_BYTES = MAX_MB * 1024 * 1024;

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false }));

const ALLOWED_HOSTS = [
  "youtube.com", "www.youtube.com", "youtu.be", "m.youtube.com",
  "tiktok.com", "www.tiktok.com", "vm.tiktok.com",
  "instagram.com", "www.instagram.com",
  "x.com", "www.x.com", "twitter.com", "www.twitter.com",
  "pinterest.com", "www.pinterest.com", "pin.it"
];

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split(".").map(Number);
    return p[0] === 10 || p[0] === 127 || p[0] === 0 ||
      (p[0] === 169 && p[1] === 254) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) || p[0] >= 224;
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    return s === "::1" || s === "::" || s.startsWith("fc") ||
      s.startsWith("fd") || s.startsWith("fe80:") || s.startsWith("::ffff:127.");
  }
  return true;
}

async function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("Введи корректную ссылку."); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Разрешены только HTTP и HTTPS ссылки.");
  if (u.username || u.password) throw new Error("Ссылки с логином или паролем не поддерживаются.");
  const host = u.hostname.toLowerCase();
  if (net.isIP(host) && isPrivateAddress(host)) throw new Error("Этот адрес недоступен.");
  if (!net.isIP(host)) {
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some(r => isPrivateAddress(r.address))) {
      throw new Error("Адрес назначения не прошёл проверку безопасности.");
    }
  }
  return u;
}

function hostAllowed(host) {
  return ALLOWED_HOSTS.some(h => host === h || host.endsWith("." + h));
}
function runYtDlp(args, timeoutMs = 90_000) {
  return new Promise((resolve, reject) => {
    const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => stdout += d.toString());
    child.stderr.on("data", d => stderr += d.toString());
    child.on("error", () => reject(new Error("Загрузчик не установлен на сервере. Используй Docker-развёртывание.")));
    child.on("close", code => code === 0 ? resolve(stdout.trim()) :
      reject(new Error((stderr || "Не удалось обработать ссылку.").slice(-700))));
  });
}
function cleanName(s) {
  return String(s || "mediabox-file").replace(/[\\/:*?"<>|\\x00-\\x1f]/g, "_").slice(0, 100);
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "MediaBox" }));

app.post("/api/info", async (req, res) => {
  try {
    const u = await validateUrl(req.body.url || "");
    if (!hostAllowed(u.hostname)) return res.status(400).json({
      error: "Пока поддерживаются ссылки с YouTube, TikTok, Instagram, X и Pinterest. Для Google/Яндекса нужна прямая ссылка на файл."
    });
    const raw = await runYtDlp(["--no-warnings", "--no-playlist", "--dump-single-json", "--skip-download", "--socket-timeout", "15", u.href]);
    const d = JSON.parse(raw);
    const formats = (d.formats || []).filter(f => f.vcodec !== "none" && f.height)
      .sort((a,b) => (b.height || 0) - (a.height || 0));
    const heights = [...new Set(formats.map(f => f.height))].slice(0, 12);
    res.json({
      title: cleanName(d.title),
      thumbnail: d.thumbnail || null,
      duration: d.duration || null,
      uploader: cleanName(d.uploader || d.channel || ""),
      hasVideo: formats.length > 0,
      hasAudio: (d.formats || []).some(f => f.acodec && f.acodec !== "none"),
      qualities: heights
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

async function fetchDirectImage(startUrl) {
  let current = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const u = await validateUrl(current);
    const response = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(20000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Ссылка перенаправления некорректна.");
      current = new URL(location, u).href;
      continue;
    }
    if (!response.ok) throw new Error(`Сайт вернул ошибку ${response.status}.`);
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"].includes(type)) {
      throw new Error("Это не прямая ссылка на поддерживаемое изображение. Для страниц соцсетей нужен отдельный коннектор.");
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > 30 * 1024 * 1024) throw new Error("Изображение слишком большое (лимит 30 МБ).");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > 30 * 1024 * 1024) throw new Error("Изображение слишком большое (лимит 30 МБ).");
    return { buffer, type };
  }
  throw new Error("Слишком много перенаправлений.");
}

app.post("/api/download", async (req, res) => {
  let dir;
  try {
    const u = await validateUrl(req.body.url || "");
    const mode = ["video", "audio", "image"].includes(req.body.mode) ? req.body.mode : "video";
    if (mode === "image") {
      const { buffer, type } = await fetchDirectImage(u.href);
      const ext = ({ "image/jpeg":"jpg", "image/png":"png", "image/webp":"webp", "image/gif":"gif", "image/avif":"avif" })[type];
      res.setHeader("Content-Disposition", `attachment; filename="mediabox-image.${ext}"`);
      res.setHeader("Content-Type", type);
      return res.send(buffer);
    }
    if (!hostAllowed(u.hostname)) return res.status(400).json({ error: "Эта платформа пока не поддерживается для видео/аудио." });
    const quality = Number(req.body.quality || 1080);
    if (![2160,1080,720,480,360].includes(quality)) return res.status(400).json({ error: "Неверное качество." });

    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mediabox-"));
    const output = path.join(dir, "%(title).80B-%(id)s.%(ext)s");
    const args = ["--no-warnings", "--no-playlist", "--restrict-filenames", "--max-filesize", `${MAX_MB}M`,
      "--socket-timeout", "20", "--retries", "1", "-o", output];
    if (mode === "audio") args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
    else args.push("-f", `bestvideo[height<=${quality}]+bestaudio/best[height<=${quality}]/best`, "--merge-output-format", "mp4");
    args.push(u.href);
    await runYtDlp(args, 8 * 60_000);
    const entries = await fs.promises.readdir(dir);
    const file = entries.find(n => !n.endsWith(".part") && !n.endsWith(".ytdl"));
    if (!file) throw new Error("Файл не был создан.");
    const full = path.join(dir, file);
    const stat = await fs.promises.stat(full);
    if (stat.size > MAX_BYTES) throw new Error(`Файл превышает лимит ${MAX_MB} МБ.`);
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(cleanName(file))}`);
    res.setHeader("Content-Type", mode === "audio" ? "audio/mpeg" : "application/octet-stream");
    const stream = fs.createReadStream(full);
    stream.pipe(res);
    stream.on("close", () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}));
    stream.on("error", () => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}));
  } catch (e) {
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    if (!res.headersSent) res.status(400).json({ error: e.message });
  }
});

app.listen(PORT, () => console.log(`MediaBox listening on ${PORT}`));