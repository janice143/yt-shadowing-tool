const express = require("express");
const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");
const { XMLParser } = require("fast-xml-parser");
const { HttpProxyAgent } = require("http-proxy-agent");
const { HttpsProxyAgent } = require("https-proxy-agent");
const YtDlpWrap = require("yt-dlp-wrap").default;
const he = require("he");

const app = express();
const port = process.env.PORT || 3000;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "text"
});

const ytDlpPath = path.join(
  __dirname,
  "bin",
  process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp"
);
const ytDlp = new YtDlpWrap(ytDlpPath);

async function ensureYtDlpBinary() {
  if (fs.existsSync(ytDlpPath)) return;

  await fs.promises.mkdir(path.dirname(ytDlpPath), { recursive: true });
  await YtDlpWrap.downloadFromGithub(ytDlpPath);
  if (process.platform !== "win32") {
    await fs.promises.chmod(ytDlpPath, 0o755);
  }
}

const CAPTION_BASES = [
  "https://video.google.com/timedtext",
  "https://www.youtube.com/api/timedtext"
];

const CAPTION_TIMEOUT_MS = 8000;
const CAPTION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CAPTION_CACHE_FILE = path.join(__dirname, "cache", "captions.json");
const CAPTION_429_COOLDOWN_MS = 10 * 60 * 1000;

const captionCache = new Map();
const captionInflight = new Map();
const captionCooldown = new Map();
let cachePersistTimer;

function getCacheKey(videoId, lang) {
  return `${videoId}:${lang}`;
}

function loadCacheFromDisk() {
  try {
    if (!fs.existsSync(CAPTION_CACHE_FILE)) return;
    const raw = fs.readFileSync(CAPTION_CACHE_FILE, "utf-8");
    if (!raw.trim()) return;
    const data = JSON.parse(raw);

    Object.entries(data).forEach(([key, value]) => {
      if (!value || !value.lines || !value.timestamp) return;
      if (Date.now() - value.timestamp > CAPTION_CACHE_TTL_MS) return;
      captionCache.set(key, value);
    });
  } catch (error) {
    console.warn("Caption cache load failed:", error.message);
  }
}

function scheduleCachePersist() {
  if (cachePersistTimer) {
    clearTimeout(cachePersistTimer);
  }

  cachePersistTimer = setTimeout(async () => {
    try {
      await fs.promises.mkdir(path.dirname(CAPTION_CACHE_FILE), {
        recursive: true
      });
      const data = Object.fromEntries(captionCache.entries());
      await fs.promises.writeFile(
        CAPTION_CACHE_FILE,
        JSON.stringify(data),
        "utf-8"
      );
    } catch (error) {
      console.warn("Caption cache save failed:", error.message);
    }
  }, 400);
}

function getCachedLines(cacheKey) {
  const cached = captionCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.timestamp > CAPTION_CACHE_TTL_MS) {
    captionCache.delete(cacheKey);
    return null;
  }
  return cached.lines;
}

function setCachedLines(cacheKey, lines) {
  if (!lines || !lines.length) return;
  captionCache.set(cacheKey, { lines, timestamp: Date.now() });
  scheduleCachePersist();
}

function isRateLimited(cacheKey) {
  const until = captionCooldown.get(cacheKey);
  if (!until) return false;
  if (Date.now() >= until) {
    captionCooldown.delete(cacheKey);
    return false;
  }
  return true;
}

function setRateLimitCooldown(cacheKey) {
  captionCooldown.set(cacheKey, Date.now() + CAPTION_429_COOLDOWN_MS);
}

loadCacheFromDisk();

function buildCaptionUrl(base, params) {
  const url = new URL(base);
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === "") return;
    url.searchParams.set(key, value);
  });
  return url.toString();
}

function normalizeProxyUrl(proxyUrl) {
  if (!proxyUrl) return "";
  try {
    const parsed = new URL(proxyUrl);
    if (!parsed.protocol || !parsed.hostname) return "";
    return parsed.toString();
  } catch (error) {
    return "";
  }
}

function getProxyAgent(proxyUrl, targetUrl) {
  if (!proxyUrl) return undefined;
  const targetProtocol = targetUrl.startsWith("https") ? "https" : "http";
  return targetProtocol === "https"
    ? new HttpsProxyAgent(proxyUrl)
    : new HttpProxyAgent(proxyUrl);
}

async function fetchWithTimeout(url, timeoutMs, proxyUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const agent = getProxyAgent(proxyUrl, url);

  try {
    return await fetch(url, { signal: controller.signal, agent });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTrackList(videoId, proxyUrl) {
  let lastError;

  for (const base of CAPTION_BASES) {
    const url = buildCaptionUrl(base, { type: "list", v: videoId });

    try {
      const response = await fetchWithTimeout(url, CAPTION_TIMEOUT_MS, proxyUrl);
      if (!response.ok) {
        lastError = new Error(`Track list request failed: ${response.status}`);
        continue;
      }

      const xml = await response.text();
      if (!xml || !xml.trim()) {
        continue;
      }

      const parsed = xmlParser.parse(xml);
      const tracks = parsed && parsed.transcript_list && parsed.transcript_list.track;

      if (!tracks) {
        return [];
      }

      const list = Array.isArray(tracks) ? tracks : [tracks];
      return list.map((track) => ({
        lang_code: track.lang_code || track.lang || "",
        name: track.name || "",
        kind: track.kind || ""
      }));
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  return [];
}

function getTrackCandidates(lang, tracks) {
  if (!lang) return [];
  const target = lang.toLowerCase();
  const matching = tracks.filter(
    (track) => (track.lang_code || "").toLowerCase() === target
  );
  const ordered = [
    ...matching.filter((track) => track.kind !== "asr"),
    ...matching.filter((track) => track.kind === "asr")
  ];
  return ordered.map((track) => ({
    lang: track.lang_code || lang,
    name: track.name,
    kind: track.kind
  }));
}

function parseTimedTextXml(xml) {
  if (!xml || !xml.trim()) return [];

  try {
    const parsed = xmlParser.parse(xml);
    const texts = parsed && parsed.transcript && parsed.transcript.text;

    if (!texts) {
      return [];
    }

    const list = Array.isArray(texts) ? texts : [texts];
    const lines = list
      .map((item) => {
        const start = Number(item.start || 0);
        const dur = Number(item.dur || 0);
        const rawText = typeof item.text === "string" ? item.text : "";
        const cleaned = he
          .decode(rawText)
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();

        return {
          start,
          dur,
          end: start + dur,
          text: cleaned
        };
      })
      .filter((line) => line.text);

    return lines.map((line, index) => {
      const next = lines[index + 1];
      const fallbackEnd = next ? next.start : line.start + 2;
      const end = line.end > line.start ? line.end : fallbackEnd;

      return {
        ...line,
        end,
        dur: Math.max(0, end - line.start)
      };
    });
  } catch (error) {
    return [];
  }
}

function parseJson3(jsonText) {
  if (!jsonText || !jsonText.trim()) return [];

  try {
    const data = JSON.parse(jsonText);
    const events = Array.isArray(data.events) ? data.events : [];

    const lines = events
      .map((event) => {
        const start = Number(event.tStartMs || 0) / 1000;
        const dur = Number(event.dDurationMs || 0) / 1000;
        const text = (event.segs || [])
          .map((seg) => seg.utf8 || "")
          .join("")
          .replace(/\u200b/g, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();

        return {
          start,
          dur,
          end: start + dur,
          text
        };
      })
      .filter((line) => line.text);

    return lines.map((line, index) => {
      const next = lines[index + 1];
      const fallbackEnd = next ? next.start : line.start + 2;
      const end = line.end > line.start ? line.end : fallbackEnd;

      return {
        ...line,
        end,
        dur: Math.max(0, end - line.start)
      };
    });
  } catch (error) {
    return [];
  }
}

function parseVttTime(raw) {
  const value = (raw || "").trim();
  if (!value) return 0;
  const parts = value.split(":").map((item) => item.trim());
  const last = parts.pop();
  const [secStr, msStr] = last.split(".");
  const seconds = Number(secStr || 0);
  const millis = Number(`0.${msStr || "0"}`) || 0;
  const minutes = Number(parts.pop() || 0);
  const hours = Number(parts.pop() || 0);

  return hours * 3600 + minutes * 60 + seconds + millis;
}

function parseVtt(vtt) {
  if (!vtt || !vtt.trim()) return [];
  const lines = vtt.replace(/\r/g, "").split("\n");
  const result = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index].trim();

    if (!line || line.startsWith("WEBVTT") || line.startsWith("NOTE")) {
      index += 1;
      continue;
    }

    const timingLine = line.includes("-->") ? line : lines[index + 1];
    if (!timingLine || !timingLine.includes("-->")) {
      index += 1;
      continue;
    }

    const [rawStart, rawEnd] = timingLine.split("-->");
    const start = parseVttTime(rawStart);
    const end = parseVttTime(rawEnd.split(" ")[0]);

    if (!line.includes("-->")) {
      index += 1;
    }

    index += 1;
    const textLines = [];
    while (index < lines.length && lines[index].trim()) {
      textLines.push(lines[index].trim());
      index += 1;
    }

    const text = he
      .decode(textLines.join(" "))
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text) {
      result.push({
        start,
        end,
        dur: Math.max(0, end - start),
        text
      });
    }

    index += 1;
  }

  return result;
}

function pickSubtitleTracks(container, lang) {
  if (!container || !lang) return null;
  if (container[lang]) return container[lang];

  const lower = lang.toLowerCase();
  const exact = Object.keys(container).find(
    (key) => key.toLowerCase() === lower
  );
  if (exact) return container[exact];

  const prefix = Object.keys(container).find((key) =>
    key.toLowerCase().startsWith(lower)
  );
  return prefix ? container[prefix] : null;
}

function pickTrackUrl(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return "";
  const preferred = tracks.find((track) => track.ext === "vtt");
  if (preferred && preferred.url) return preferred.url;

  const fallback = tracks.find((track) => track.url);
  return fallback ? fallback.url : "";
}

async function fetchCaptionsFromYtDlp(videoId, lang, proxyUrl) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const args = ["-J", "--skip-download", "--no-warnings", url];

  if (proxyUrl) {
    args.unshift("--no-check-certificate", "--proxy", proxyUrl);
  }

  try {
    await ensureYtDlpBinary();
  } catch (error) {
    console.warn("yt-dlp download failed:", error.message);
    return [];
  }

  let info;
  try {
    const stdout = await ytDlp.execPromise(args);
    info = JSON.parse(stdout);
  } catch (error) {
    console.warn("yt-dlp exec failed:", error.message);
    return [];
  }

  const subtitles = pickSubtitleTracks(info.subtitles, lang);
  const auto = pickSubtitleTracks(info.automatic_captions, lang);
  const tracks = subtitles && subtitles.length ? subtitles : auto;

  if (!tracks || !tracks.length) {
    console.warn("yt-dlp: no tracks found for", videoId, lang);
    return [];
  }

  const trackUrl = pickTrackUrl(tracks);
  if (!trackUrl) {
    console.warn("yt-dlp: no track url for", videoId, lang);
    return [];
  }

  try {
    const response = await fetchWithTimeout(trackUrl, CAPTION_TIMEOUT_MS, proxyUrl);
    if (!response.ok) {
      console.warn("yt-dlp: track fetch failed", response.status);
      return [];
    }

    const body = await response.text();
    const jsonLines = parseJson3(body);
    if (jsonLines.length) {
      return jsonLines;
    }

    const vttLines = parseVtt(body);
    if (vttLines.length) {
      return vttLines;
    }

    return parseTimedTextXml(body);
  } catch (error) {
    return [];
  }
}

async function fetchCaptionXml(videoId, lang, proxyUrl) {
  let lastError;
  let tracks = [];

  try {
    tracks = await fetchTrackList(videoId, proxyUrl);
  } catch (error) {
    lastError = error;
  }

  const candidates = [];
  if (tracks.length) {
    candidates.push(...getTrackCandidates(lang, tracks));
  }
  candidates.push({ lang });
  candidates.push({ lang, kind: "asr" });

  const tried = new Set();

  for (const base of CAPTION_BASES) {
    for (const candidate of candidates) {
      const url = buildCaptionUrl(base, {
        v: videoId,
        lang: candidate.lang,
        name: candidate.name,
        kind: candidate.kind
      });

      if (tried.has(url)) continue;
      tried.add(url);

      try {
        const response = await fetchWithTimeout(
          url,
          CAPTION_TIMEOUT_MS,
          proxyUrl
        );
        if (!response.ok) {
          const statusError = new Error(
            `Caption request failed: ${response.status}`
          );
          statusError.code = response.status;
          lastError = statusError;

          if (response.status === 429) {
            break;
          }
          continue;
        }

        const xml = await response.text();
        if (xml && xml.trim()) {
          return xml;
        }
      } catch (error) {
        lastError = error;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  return "";
}

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/captions", async (req, res) => {
  try {
    const videoId = (req.query.v || "").trim();
    const lang = (req.query.lang || "en").trim();
    const proxyParam = (req.query.proxy || "").trim();
    const proxyEnv = (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
    const proxyUrl = normalizeProxyUrl(proxyParam || proxyEnv);

    if (!videoId) {
      return res.status(400).json({ error: "Missing video id" });
    }

    const cacheKey = getCacheKey(videoId, lang);
    const cachedLines = getCachedLines(cacheKey);
    if (cachedLines) {
      return res.json({ videoId, lang, lines: cachedLines, cached: true });
    }

    if (captionInflight.has(cacheKey)) {
      const inflightLines = await captionInflight.get(cacheKey);
      if (inflightLines && inflightLines.length) {
        return res.json({ videoId, lang, lines: inflightLines, cached: true });
      }
      return res.status(404).json({ error: "No captions found" });
    }

    const task = (async () => {
      let xml = "";
      if (!isRateLimited(cacheKey)) {
        try {
          xml = await fetchCaptionXml(videoId, lang, proxyUrl);
        } catch (error) {
          if (Number(error.code) === 429) {
            setRateLimitCooldown(cacheKey);
            console.warn("Timedtext 429, cooldown enabled");
          } else {
            console.warn(
              "Timedtext fetch failed, fallback to yt-dlp:",
              error.message
            );
          }
        }
      }

      let lines = parseTimedTextXml(xml);

      if (!lines.length) {
        lines = await fetchCaptionsFromYtDlp(videoId, lang, proxyUrl);
      }

      if (lines.length) {
        setCachedLines(cacheKey, lines);
      }

      return lines;
    })();

    captionInflight.set(cacheKey, task);
    let lines;
    try {
      lines = await task;
    } finally {
      captionInflight.delete(cacheKey);
    }

    if (!lines.length) {
      return res.status(404).json({ error: "No captions found" });
    }

    return res.json({ videoId, lang, lines });
  } catch (error) {
    console.error("Caption fetch error:", error);
    return res.status(500).json({
      error: "Server error",
      detail: error.message || "Unknown error"
    });
  }
});

app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`);
});
