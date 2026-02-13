let player;
let captions = [];
let currentLineIndex = -1;
let pauseLock = false;
let monitorTimer;
let currentVideoId = "";

const elements = {
  youtubeUrl: document.getElementById("youtubeUrl"),
  lang: document.getElementById("lang"),
  loadBtn: document.getElementById("loadBtn"),
  captionsList: document.getElementById("captionsList"),
  captionCount: document.getElementById("captionCount"),
  currentLine: document.getElementById("currentLine"),
  autoPause: document.getElementById("autoPause"),
  proxyUrl: document.getElementById("proxyUrl"),
  replayLine: document.getElementById("replayLine"),
  togglePlay: document.getElementById("togglePlay")
};

function extractVideoId(url) {
  if (!url) return "";
  const idMatch = url.match(
    /(?:v=|\/)([0-9A-Za-z_-]{11})(?:\?|&|$)/
  );
  return idMatch ? idMatch[1] : "";
}

function renderCaptions() {
  elements.captionsList.innerHTML = "";
  captions.forEach((line, index) => {
    const row = document.createElement("div");
    row.className = "caption-line";
    row.dataset.index = String(index);

    const number = document.createElement("span");
    number.textContent = String(index + 1).padStart(2, "0");

    const text = document.createElement("p");
    text.textContent = line.text;

    row.appendChild(number);
    row.appendChild(text);
    row.addEventListener("click", () => {
      seekToLine(index);
      playVideo();
    });

    elements.captionsList.appendChild(row);
  });

  elements.captionCount.textContent = `${captions.length} 行`;
}

function setActiveLine(index) {
  if (index === currentLineIndex) return;
  const previous = elements.captionsList.querySelector(".caption-line.active");
  if (previous) previous.classList.remove("active");

  const next = elements.captionsList.querySelector(
    `.caption-line[data-index='${index}']`
  );
  if (next) {
    next.classList.add("active");
    next.scrollIntoView({ block: "nearest" });
  }

  currentLineIndex = index;
  elements.currentLine.textContent =
    captions[index] && captions[index].text
      ? captions[index].text
      : "尚未加载字幕";
}

function seekToLine(index) {
  if (!player || !captions[index]) return;
  pauseLock = false;
  player.seekTo(captions[index].start, true);
  setActiveLine(index);
}

function monitorPlayback() {
  if (!player || !captions.length) return;

  const time = player.getCurrentTime();
  const index = captions.findIndex(
    (line) => time >= line.start && time < line.end
  );

  if (index !== -1) {
    setActiveLine(index);
  }

  if (!elements.autoPause.checked || pauseLock) return;
  if (index === -1) return;

  const line = captions[index];
  if (time >= line.end - 0.05) {
    pauseLock = true;
    player.pauseVideo();
  }
}

function playVideo() {
  if (player) player.playVideo();
}

function togglePlay() {
  if (!player) return;
  const state = player.getPlayerState();
  if (state === YT.PlayerState.PLAYING) {
    player.pauseVideo();
  } else {
    player.playVideo();
  }
}

function onPlayerReady() {
  clearInterval(monitorTimer);
  monitorTimer = setInterval(monitorPlayback, 120);
}

function onPlayerStateChange(event) {
  if (event.data === YT.PlayerState.PLAYING) {
    pauseLock = false;
  }

  if (event.data === YT.PlayerState.ENDED) {
    pauseLock = false;
  }
}

window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player("player", {
    height: "360",
    width: "640",
    videoId: "",
    playerVars: {
      cc_load_policy: 0,
      modestbranding: 1,
      rel: 0
    },
    events: {
      onReady: onPlayerReady,
      onStateChange: onPlayerStateChange
    }
  });
};

async function loadCaptions() {
  const urlValue = elements.youtubeUrl.value.trim();
  const lang = elements.lang.value.trim() || "en";
  const proxy = elements.proxyUrl.value.trim();
  const videoId = extractVideoId(urlValue);

  if (!videoId) {
    elements.currentLine.textContent = "无法解析视频链接";
    return;
  }

  currentVideoId = videoId;
  if (player && player.loadVideoById) {
    player.loadVideoById(videoId);
  }

  elements.currentLine.textContent = "字幕加载中...";
  elements.captionsList.innerHTML = "";

  try {
    const params = new URLSearchParams({ v: videoId, lang });
    if (proxy) {
      params.set("proxy", proxy);
    }
    const response = await fetch(`/api/captions?${params.toString()}`);
    const result = await response.json();

    if (!response.ok) {
      elements.currentLine.textContent = result.error || "字幕加载失败";
      captions = [];
      renderCaptions();
      return;
    }

    captions = (result.lines || []).map((line, index, list) => {
      const start = Number(line.start || 0);
      let end = Number(line.end || 0);

      if (!Number.isFinite(end) || end <= start) {
        const next = list[index + 1];
        const nextStart = next ? Number(next.start || 0) : 0;
        end = nextStart > start ? nextStart : start + 2;
      }

      return {
        ...line,
        start,
        end,
        dur: Math.max(0, end - start)
      };
    });
    currentLineIndex = -1;
    renderCaptions();
    elements.currentLine.textContent =
      captions[0] && captions[0].text ? captions[0].text : "字幕已加载";
    seekToLine(0);
  } catch (error) {
    elements.currentLine.textContent = "字幕加载失败，请稍后重试";
  }
}

function replayCurrentLine() {
  if (currentLineIndex < 0) return;
  seekToLine(currentLineIndex);
  playVideo();
}

elements.loadBtn.addEventListener("click", loadCaptions);
elements.replayLine.addEventListener("click", replayCurrentLine);
elements.togglePlay.addEventListener("click", togglePlay);

document.addEventListener("keydown", (event) => {
  if (event.code !== "Space") return;
  const target = event.target;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
    return;
  }
  event.preventDefault();
  togglePlay();
});
