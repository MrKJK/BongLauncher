const { app, BrowserWindow, ipcMain, shell, safeStorage, dialog } = require("electron");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const http = require("http");
const os = require("os");
const { autoUpdater } = require("electron-updater");
const { Agent, fetch: undiciFetch, interceptors } = require("undici");
const { formatServerAddress, updateServerResourcePackFile } = require("./server-list.cjs");
const {
  applyRuntimeExecutablePermissions,
  fetchMojangJavaRuntimeManifest,
  findRuntimeJava,
  installTemurinRuntime,
  probeJava,
  runtimeFingerprint
} = require("./java-runtime.cjs");

const RUNTIME_INTEGRITY_REVISION = 2;
const MINECRAFT_ASSET_HOSTS = [
  "https://resources.download.minecraft.net",
  "https://bmclapi2.bangbang93.com/assets"
];

const platformAppData = process.platform === "darwin"
  ? path.join(os.homedir(), "Library", "Application Support")
  : process.platform === "win32"
    ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const startupLogFile = path.join(platformAppData, "BongLauncher", "logs", "launcher.log");

function appendLauncherLog(level, message, error) {
  try {
    fs.mkdirSync(path.dirname(startupLogFile), { recursive: true });
    if (fs.existsSync(startupLogFile) && fs.statSync(startupLogFile).size > 1024 * 1024) {
      const previous = path.join(path.dirname(startupLogFile), "launcher.previous.log");
      fs.rmSync(previous, { force: true });
      fs.renameSync(startupLogFile, previous);
    }
    const detail = error ? `\n${error.stack || error.message || String(error)}` : "";
    fs.appendFileSync(
      startupLogFile,
      `[${new Date().toISOString()}] [${level}] ${message}${detail}\n`,
      "utf8"
    );
  } catch {
    // Startup diagnostics must never prevent the launcher from opening.
  }
}

function reportFatalStartupError(title, error) {
  appendLauncherLog("FATAL", title, error);
  try {
    dialog.showErrorBox(
      title,
      `${describeError(error)}\n\n진단 로그: ${startupLogFile}`
    );
  } catch {}
}

if (process.platform === "win32") app.disableHardwareAcceleration();
appendLauncherLog(
  "INFO",
  `Launcher bootstrap version=${app.getVersion()} platform=${process.platform} arch=${process.arch}`
);

process.on("uncaughtException", (error) => {
  reportFatalStartupError("BongLauncher 치명적 오류", error);
  app.exit(1);
});
process.on("unhandledRejection", (error) => {
  appendLauncherLog("ERROR", "Unhandled promise rejection", error);
});

let mainWindow;
let config;
let paths;
let account;
let currentManifest;
let gameStarting = false;
let gameProcess;
const preservedGameFiles = new Set(["server.dat"]);

function configPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "launcher-config.json")
    : path.join(__dirname, "..", "launcher-config.json");
}

function sendProgress(message, percent = 0, detail = "") {
  mainWindow?.webContents.send("progress", { message, percent, detail });
}

function isGameActive() {
  return gameStarting || Boolean(gameProcess && gameProcess.exitCode === null);
}

function sendGameState(running, message = "") {
  mainWindow?.webContents.send("game-state", { running, message });
}

function describeError(error) {
  const messages = [];
  const seen = new Set();
  const visit = (value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    const message = typeof value.message === "string" ? value.message.trim() : "";
    if (message && message.toLowerCase() !== "aggregateerror") messages.push(message);
    if (Array.isArray(value.errors)) value.errors.forEach(visit);
    if (value.cause) visit(value.cause);
  };
  visit(error);
  return [...new Set(messages)].slice(0, 5).join(" | ")
    || error?.message
    || error?.name
    || "알 수 없는 오류";
}

function describeLoginError(error) {
  const detail = describeError(error);
  if (/invalid app registration/i.test(detail)) {
    return "Microsoft의 Minecraft API 앱 등록이 아직 승인되지 않았거나 등록 정보가 유효하지 않습니다.";
  }
  if (/does not own|소유하지 않았습니다/i.test(detail)) {
    return "이 Microsoft 계정은 Minecraft Java Edition을 소유하지 않았습니다.";
  }
  if (/timeout|timed out|시간이 만료/i.test(detail)) {
    return "Microsoft 로그인 서버 연결 시간이 초과되었습니다. 네트워크를 확인한 뒤 다시 시도해 주세요.";
  }
  return detail;
}

function requiresInteractiveLogin(error) {
  return /invalid_grant|interaction[_ ]required|sign in again|grant has expired|AADSTS(?:50173|70000|70008|700082|700084)/i
    .test(describeError(error));
}

function tailText(value, maxLines = 160) {
  return String(value || "")
    .split(/\r?\n/)
    .slice(-maxLines)
    .join("\n")
    .trim();
}

async function readTextTail(file, maxLines = 160) {
  try {
    return tailText(await fsp.readFile(file, "utf8"), maxLines);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

async function readRecentTextTail(file, startedAt, maxLines = 160) {
  try {
    const stat = await fsp.stat(file);
    if (stat.mtimeMs < startedAt - 60_000) return "";
    return readTextTail(file, maxLines);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

async function newestDiagnosticFile(directory, pattern, startedAt) {
  try {
    const entries = await fsp.readdir(directory, { withFileTypes: true });
    const candidates = await Promise.all(entries
      .filter((entry) => entry.isFile() && pattern.test(entry.name))
      .map(async (entry) => {
        const file = path.join(directory, entry.name);
        return { file, stat: await fsp.stat(file) };
      }));
    return candidates
      .filter(({ stat }) => stat.mtimeMs >= startedAt - 60_000)
      .sort((left, right) => right.stat.mtimeMs - left.stat.mtimeMs)[0]?.file;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function createResilientDownloadDispatcher() {
  return new Agent({
    connections: 8,
    connectTimeout: 45_000,
    headersTimeout: 90_000,
    bodyTimeout: 120_000,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 1_000
  }).compose(
    interceptors.retry({
      maxRetries: 4,
      minTimeout: 1_000,
      maxTimeout: 10_000,
      timeoutFactor: 2,
      errorCodes: [
        "UND_ERR_CONNECT_TIMEOUT",
        "UND_ERR_HEADERS_TIMEOUT",
        "UND_ERR_BODY_TIMEOUT",
        "UND_ERR_SOCKET",
        "ECONNRESET",
        "ECONNREFUSED",
        "ENOTFOUND",
        "ENETDOWN",
        "ENETUNREACH",
        "EHOSTUNREACH",
        "ETIMEDOUT",
        "EPIPE"
      ]
    }),
    interceptors.redirect({ maxRedirections: 5 })
  );
}

function createGameDownloadOptions(dispatcher) {
  return {
    dispatcher,
    assetsHost: MINECRAFT_ASSET_HOSTS,
    assetsDownloadConcurrency: 8,
    librariesDownloadConcurrency: 8,
    throwErrorImmediately: false,
    fetch: (url, options = {}) => undiciFetch(url, { ...options, dispatcher })
  };
}

async function removeEmptyFiles(directory) {
  let entries;
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await Promise.all(entries.map(async (entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await removeEmptyFiles(absolute);
    } else if (entry.isFile() && (await fsp.stat(absolute)).size === 0) {
      await fsp.rm(absolute, { force: true });
    }
  }));
}

function summarizeGameFailure(text) {
  const normalized = String(text || "");
  const rules = [
    {
      pattern: /(?:ExceptionInInitializerError[\s\S]{0,2000}EOFException|EOFException[\s\S]{0,2000}(?:ZoneInfoFile|tzdb))/i,
      message: "Java 런타임 파일이 손상되었습니다. 최신 런처가 다음 실행에서 Java를 자동 복구합니다."
    },
    {
      pattern: /OutOfMemoryError|Could not reserve enough space|Could not allocate|insufficient memory/i,
      message: "메모리가 부족합니다. 런처 설정에서 램 할당량을 낮추고 다른 프로그램을 종료해 주세요."
    },
    {
      pattern: /GLFW error|OpenGL|Failed to create window|Pixel format|Unsupported GPU|driver does not appear to support/i,
      message: "그래픽 초기화에 실패했습니다. 그래픽 드라이버를 업데이트하고 셰이더를 끈 뒤 다시 실행해 주세요."
    },
    {
      pattern: /Incompatible mod|Mod resolution encountered|Could not find required mod|Mixin transformation|Mixin apply failed/i,
      message: "모드 호환성 오류가 발생했습니다. 런처를 다시 실행해 파일을 동기화해 주세요."
    },
    {
      pattern: /UnsupportedClassVersionError|class file version/i,
      message: "Java 버전이 맞지 않습니다. 런처의 자동 설치 Java를 다시 설치해야 합니다."
    }
  ];
  const matched = rules.find((rule) => rule.pattern.test(normalized));
  if (matched) return matched.message;

  const useful = normalized
    .split(/\r?\n/)
    .filter((line) => /(?:ERROR|FATAL|Exception|Caused by:)/i.test(line))
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" | ")
    .replace(/\s+/g, " ");
  return useful ? useful.slice(0, 260) : "종료 원인을 진단 로그에 기록했습니다.";
}

async function collectGameFailure(startedAt, processOutput) {
  const latestLog = await readRecentTextTail(
    path.join(paths.game, "logs", "latest.log"),
    startedAt,
    240
  );
  const crashReport = await newestDiagnosticFile(
    path.join(paths.game, "crash-reports"),
    /\.txt$/i,
    startedAt
  );
  const javaCrash = await newestDiagnosticFile(paths.game, /^hs_err_pid\d+\.log$/i, startedAt);
  const reportText = crashReport ? await readTextTail(crashReport, 240) : "";
  const javaCrashText = javaCrash ? await readTextTail(javaCrash, 240) : "";
  const combined = [processOutput, latestLog, reportText, javaCrashText].filter(Boolean).join("\n");
  return {
    summary: summarizeGameFailure(combined),
    diagnostic: tailText(combined, 360),
    crashReport,
    javaCrash
  };
}

async function retryOperation(label, operation, percent, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      sendProgress(
        `${label}에 실패해 다시 시도합니다. (${attempt + 1}/${attempts})`,
        percent,
        describeError(error)
      );
      await new Promise((resolve) => setTimeout(resolve, attempt * 1200));
    }
  }
  throw new Error(`${label} 실패: ${describeError(lastError)}`, { cause: lastError });
}

async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function updateLauncherState(patch) {
  const current = await readJson(paths.state, {});
  const next = mergeObject(current || {}, patch);
  await writeJson(paths.state, next);
  return next;
}

function memoryLimitMb() {
  return Math.floor(os.totalmem() / (1024 * 1024));
}

function applyLauncherState(state = {}) {
  if (typeof state.autoConnect === "boolean") config.server.autoConnect = state.autoConnect;
  if (typeof state.server?.acceptResourcePacks === "boolean") {
    config.server.acceptResourcePacks = state.server.acceptResourcePacks;
  }
  const limitMb = memoryLimitMb();
  config.minecraft.minMemoryMb = Math.min(config.minecraft.minMemoryMb, limitMb);
  const configuredMemoryMb = Number(config.minecraft.maxMemoryMb);
  const savedMemoryMb = Number(state.memory?.maxMemoryMb);
  const requestedMemoryMb = Number.isFinite(savedMemoryMb) ? savedMemoryMb : configuredMemoryMb;
  config.minecraft.maxMemoryMb = Math.max(
    config.minecraft.minMemoryMb,
    Math.min(limitMb, Math.round(requestedMemoryMb))
  );
}

function setupPaths() {
  const root = path.join(app.getPath("appData"), config.launcherName);
  paths = {
    root,
    game: path.join(root, "game"),
    runtime: path.join(root, "runtime"),
    runtimeState: path.join(root, "runtime-state.json"),
    state: path.join(root, "launcher-state.json"),
    account: path.join(root, "account.bin"),
    manifest: path.join(root, "manifest.json"),
    remoteConfig: path.join(root, "remote-config.json"),
    gameOptionsState: path.join(root, "game-options-state.json"),
    onceFilesState: path.join(root, "once-files-state.json"),
    session: path.join(root, "game", ".launcher", "session.json")
  };
}

function mergeObject(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) return base;
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      value
      && typeof value === "object"
      && !Array.isArray(value)
      && base?.[key]
      && typeof base[key] === "object"
      && !Array.isArray(base[key])
    ) {
      result[key] = mergeObject(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function applyRemoteConfig(base, remote) {
  const allowed = ["notice", "server", "minecraft", "distribution", "gameOptions", "security"];
  const sanitized = {};
  for (const key of allowed) {
    if (remote?.[key] && typeof remote[key] === "object") sanitized[key] = remote[key];
  }
  return mergeObject(base, sanitized);
}

async function fetchWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchJson(url, { cache: "no-store", signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function loadRuntimeConfig() {
  const local = await readJson(configPath());
  const url = local.updates?.remoteConfigUrl;
  if (!url) return local;
  try {
    const remote = await fetchWithTimeout(url);
    if (local.distribution.packId && remote?.distribution?.packId !== local.distribution.packId) {
      appendLauncherLog("INFO", "Using bundled pack because the remote pack ID differs");
      return local;
    }
    await writeJson(paths.remoteConfig, remote);
    return applyRemoteConfig(local, remote);
  } catch (error) {
    appendLauncherLog("WARN", "Remote config unavailable", error);
    try {
      const cached = await readJson(paths.remoteConfig);
      if (cached && (!local.distribution.packId || cached.distribution?.packId === local.distribution.packId)) {
        return applyRemoteConfig(local, cached);
      }
    } catch (cacheError) {
      appendLauncherLog("WARN", "Corrupted cached config was removed", cacheError);
      await fsp.rm(paths.remoteConfig, { force: true }).catch(() => {});
    }
    return local;
  }
}

function configureAutoUpdater() {
  if (!app.isPackaged || !config.updates?.enabled || !config.updates?.checkOnStart) return;
  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    sendProgress("포터블 버전은 자동 설치를 지원하지 않습니다.", 0);
    return;
  }
  const provider = config.updates.provider || "generic";
  const owner = config.updates.owner;
  const repo = config.updates.repo;
  const feedUrl = config.updates.feedUrl;
  if (provider === "github") {
    if (!owner || owner.includes("YOUR_") || !repo) {
      appendLauncherLog("WARN", "GitHub auto update owner/repo is not configured");
      return;
    }
  } else if (!feedUrl) {
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.setFeedURL(
    provider === "github"
      ? { provider: "github", owner, repo }
      : { provider: "generic", url: feedUrl }
  );
  autoUpdater.on("checking-for-update", () => {
    sendProgress("런처 업데이트를 확인하고 있습니다.", 0);
  });
  autoUpdater.on("update-available", (info) => {
    sendProgress(`런처 ${info.version} 업데이트를 다운로드합니다.`, 0);
  });
  autoUpdater.on("download-progress", (progress) => {
    sendProgress(
      `런처 업데이트 다운로드 중 ${Math.round(progress.percent)}%`,
      Math.round(progress.percent)
    );
  });
  autoUpdater.on("update-not-available", () => {
    sendProgress("최신 런처 버전입니다.", 0);
  });
  autoUpdater.on("error", (error) => {
    appendLauncherLog("WARN", "Auto update failed", error);
    sendProgress("런처 업데이트 확인에 실패했습니다. 현재 버전으로 계속합니다.", 0);
  });
  autoUpdater.on("update-downloaded", async (info) => {
    sendProgress(`런처 ${info.version} 업데이트 준비 완료`, 100);
    const result = await dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "BongLauncher 업데이트",
      message: `BongLauncher ${info.version} 업데이트가 준비되었습니다.`,
      detail: "설치 화면 없이 업데이트를 적용한 뒤 런처를 다시 엽니다.",
      buttons: ["지금 업데이트", "종료할 때 업데이트"],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });
    if (result.response === 0) autoUpdater.quitAndInstall(true, true);
  });
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((error) => {
      appendLauncherLog("WARN", "Update check failed", error);
    });
  }, 1500);
}

async function loadAccount() {
  try {
    const encrypted = await fsp.readFile(paths.account);
    if (!safeStorage.isEncryptionAvailable()) return null;
    return JSON.parse(safeStorage.decryptString(encrypted));
  } catch {
    return null;
  }
}

async function saveAccount(value) {
  account = value;
  if (!value) {
    await fsp.rm(paths.account, { force: true });
    return;
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error("Windows 보안 저장소를 사용할 수 없습니다.");
  }
  await fsp.mkdir(paths.root, { recursive: true });
  await fsp.writeFile(paths.account, safeStorage.encryptString(JSON.stringify(value)));
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${body.slice(0, 300)}`);
  }
  return response.json();
}

function formBody(values) {
  return new URLSearchParams(values).toString();
}

function validateMicrosoftClientId() {
  const clientId = config.microsoft.clientId;
  if (!clientId || clientId.includes("YOUR_")) {
    throw new Error("launcher-config.json에 Microsoft Entra clientId를 먼저 설정해야 합니다.");
  }
  return clientId;
}

function base64Url(buffer) {
  return buffer
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function loginWithBrowser() {
  const clientId = validateMicrosoftClientId();
  const verifier = base64Url(crypto.randomBytes(48));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  const state = base64Url(crypto.randomBytes(24));
  const scope = "XboxLive.signin offline_access";

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      server.close();
      if (error) reject(error);
      else resolve(value);
    };

    const server = http.createServer(async (request, response) => {
      try {
        const callback = new URL(request.url, "http://localhost");
        if (callback.pathname !== "/") {
          response.writeHead(404).end();
          return;
        }
        if (callback.searchParams.get("state") !== state) {
          throw new Error("Microsoft 로그인 상태 검증에 실패했습니다.");
        }
        const oauthError = callback.searchParams.get("error");
        if (oauthError) {
          throw new Error(callback.searchParams.get("error_description") || oauthError);
        }
        const code = callback.searchParams.get("code");
        if (!code) throw new Error("Microsoft 인증 코드가 반환되지 않았습니다.");

        const address = server.address();
        const redirectUri = `http://localhost:${address.port}`;
        const oauth = await fetchJson("https://login.microsoftonline.com/consumers/oauth2/v2.0/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: formBody({
            client_id: clientId,
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
            scope
          })
        });
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store"
        });
        response.end(`<!doctype html>
<html lang="ko">
<head><meta charset="utf-8"><title>로그인 완료</title></head>
<body style="font-family:Segoe UI,Malgun Gothic,sans-serif;background:#07110e;color:#fff;display:grid;place-items:center;height:100vh;margin:0">
  <main style="text-align:center"><h1>로그인이 완료되었습니다</h1><p>이 창을 닫고 런처로 돌아가세요.</p></main>
</body>
</html>`);
        finish(null, oauth);
      } catch (error) {
        response.writeHead(400, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store"
        });
        response.end("<h1>로그인에 실패했습니다.</h1><p>런처로 돌아가 다시 시도해 주세요.</p>");
        finish(error);
      }
    });

    server.on("error", (error) => finish(error));
    server.listen(0, "127.0.0.1", async () => {
      try {
        const address = server.address();
        const redirectUri = `http://localhost:${address.port}`;
        const authorize = new URL("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize");
        authorize.search = new URLSearchParams({
          client_id: clientId,
          response_type: "code",
          redirect_uri: redirectUri,
          response_mode: "query",
          scope,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
          prompt: "select_account"
        }).toString();
        sendProgress("브라우저에서 Microsoft 계정을 선택해 주세요.", 0);
        await shell.openExternal(authorize.toString());
      } catch (error) {
        finish(error);
      }
    });

    const timeout = setTimeout(() => {
      finish(new Error("Microsoft 로그인 시간이 만료되었습니다."));
    }, 5 * 60 * 1000);
  });
}

async function exchangeMinecraftAccount(oauth) {
  const { MicrosoftAuthenticator, MojangClient } = require("@xmcl/user");
  const authenticator = new MicrosoftAuthenticator({});
  const xbox = await authenticator.acquireXBoxToken(oauth.access_token);
  const claim = xbox.minecraftXstsResponse.DisplayClaims.xui[0];
  const liveClaim = xbox.liveXstsResponse.DisplayClaims.xui[0];
  const xuid = liveClaim?.xid || claim?.xid;
  if (!xuid) throw new Error("Xbox 사용자 식별자(XUID)를 가져오지 못했습니다.");
  const minecraftAuth = await authenticator.loginMinecraftWithXBox(
    claim.uhs,
    xbox.minecraftXstsResponse.Token
  );
  const mojang = new MojangClient();
  const ownership = await mojang.checkGameOwnership(minecraftAuth.access_token);
  if (!ownership.items?.length) throw new Error("이 Microsoft 계정은 Minecraft Java Edition을 소유하지 않았습니다.");
  const profile = await mojang.getProfile(minecraftAuth.access_token);
  return {
    id: profile.id,
    name: profile.name,
    xuid,
    accessToken: minecraftAuth.access_token,
    minecraftExpiresAt: Date.now() + minecraftAuth.expires_in * 1000,
    refreshToken: oauth.refresh_token,
    oauthExpiresAt: Date.now() + oauth.expires_in * 1000
  };
}

async function refreshAccount() {
  if (!account?.refreshToken) throw new Error("Microsoft 로그인이 필요합니다.");
  if (account.minecraftExpiresAt > Date.now() + 60_000 && account.xuid) return account;
  let oauth;
  let previousRefreshToken = account.refreshToken;
  try {
    oauth = await fetchJson("https://login.microsoftonline.com/consumers/oauth2/v2.0/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formBody({
        client_id: config.microsoft.clientId,
        grant_type: "refresh_token",
        refresh_token: previousRefreshToken,
        scope: "XboxLive.signin offline_access"
      })
    });
  } catch (error) {
    if (!requiresInteractiveLogin(error)) throw error;
    appendLauncherLog(
      "WARN",
      `Microsoft refresh token requires interactive login: ${describeError(error)}`
    );
    sendProgress("Microsoft 로그인 세션이 만료되었습니다. 브라우저에서 다시 로그인해 주세요.", 0);
    oauth = await loginWithBrowser();
    previousRefreshToken = "";
  }

  const refreshed = await exchangeMinecraftAccount(oauth);
  if (!refreshed.refreshToken) refreshed.refreshToken = previousRefreshToken;
  await saveAccount(refreshed);
  mainWindow?.webContents.send("account-updated", { id: refreshed.id, name: refreshed.name });
  return refreshed;
}

function textComponentToString(value) {
  if (typeof value === "string") return value.replace(/§[0-9A-FK-OR]/gi, "");
  if (!value) return "";
  const own = value.text || value.translate || "";
  const extra = Array.isArray(value.extra) ? value.extra.map(textComponentToString).join("") : "";
  return `${own}${extra}`.replace(/§[0-9A-FK-OR]/gi, "");
}

function encodeVarInt(value) {
  const bytes = [];
  let current = value >>> 0;
  do {
    let byte = current & 0x7f;
    current >>>= 7;
    if (current !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (current !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buffer, offset = 0) {
  let value = 0;
  let position = 0;
  let cursor = offset;
  while (cursor < buffer.length) {
    const byte = buffer[cursor++];
    value |= (byte & 0x7f) << position;
    if ((byte & 0x80) === 0) return { value, bytes: cursor - offset };
    position += 7;
    if (position >= 35) throw new Error("잘못된 Minecraft VarInt");
  }
  return null;
}

function minecraftString(value) {
  const content = Buffer.from(value, "utf8");
  return Buffer.concat([encodeVarInt(content.length), content]);
}

function packet(payload) {
  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

async function queryMinecraftStatus(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const started = Date.now();
    let received = Buffer.alloc(0);
    const timeout = setTimeout(() => socket.destroy(new Error("서버 응답 시간 초과")), 5000);

    socket.on("connect", () => {
      const portBuffer = Buffer.alloc(2);
      portBuffer.writeUInt16BE(port);
      const handshake = Buffer.concat([
        encodeVarInt(0),
        encodeVarInt(-1),
        minecraftString(host),
        portBuffer,
        encodeVarInt(1)
      ]);
      socket.write(packet(handshake));
      socket.write(packet(encodeVarInt(0)));
    });
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      const packetLength = decodeVarInt(received);
      if (!packetLength || received.length < packetLength.bytes + packetLength.value) return;
      let cursor = packetLength.bytes;
      const packetId = decodeVarInt(received, cursor);
      if (!packetId || packetId.value !== 0) return;
      cursor += packetId.bytes;
      const stringLength = decodeVarInt(received, cursor);
      if (!stringLength || received.length < cursor + stringLength.bytes + stringLength.value) return;
      cursor += stringLength.bytes;
      try {
        const status = JSON.parse(received.subarray(cursor, cursor + stringLength.value).toString("utf8"));
        clearTimeout(timeout);
        socket.end();
        resolve({ ...status, ping: Date.now() - started });
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function queryServer() {
  try {
    const status = await queryMinecraftStatus(config.server.host, config.server.port);
    return {
      online: true,
      name: config.server.name,
      motd: textComponentToString(status.description),
      players: status.players,
      ping: Math.round(status.ping),
      version: status.version
    };
  } catch (error) {
    return { online: false, name: config.server.name, error: error.message };
  }
}

async function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function normalizeRelative(value) {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("../") || path.isAbsolute(normalized)) {
    throw new Error(`허용되지 않는 파일 경로: ${value}`);
  }
  return normalized;
}

function wildcardToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*\*|\*/g, token => token === "**" ? ".*" : "[^/]*")}$`, "i");
}

function isIgnored(relative) {
  const normalized = relative.replaceAll("\\", "/").toLowerCase();
  if (preservedGameFiles.has(normalized)) return true;
  return config.distribution.ignoredFiles.some((pattern) => wildcardToRegExp(pattern).test(relative));
}

function isOnceFile(relative) {
  const patterns = Array.isArray(config.distribution.onceFiles) ? config.distribution.onceFiles : [];
  return patterns.some((pattern) => wildcardToRegExp(pattern).test(relative));
}

function onceFileFingerprint(item) {
  return item.sha256?.toLowerCase() || crypto
    .createHash("sha256")
    .update(JSON.stringify({
      path: normalizeRelative(item.path),
      url: item.url,
      size: item.size
    }))
    .digest("hex");
}

async function walkFiles(directory, root = directory) {
  const result = [];
  let entries = [];
  try {
    entries = await fsp.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await walkFiles(absolute, root));
    if (entry.isFile()) result.push(path.relative(root, absolute).replaceAll("\\", "/"));
  }
  return result;
}

async function getManifest(forceRemote = false) {
  if (!forceRemote && currentManifest) return currentManifest;
  const { manifestUrl: url, packId } = config.distribution;
  let manifest;
  if (url && !url.includes("example.com")) {
    manifest = await fetchJson(url, { cache: "no-store" });
  } else if (packId) {
    const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, "..", "out");
    manifest = await readJson(path.join(root, "pack-manifest.json"));
  } else {
    manifest = await readJson(paths.manifest);
  }
  if (!Array.isArray(manifest?.files) || (packId && (manifest.packId !== packId || !manifest.files.length))) {
    throw new Error("배포 파일 목록이 없거나 현재 모드팩과 일치하지 않습니다.");
  }
  currentManifest = manifest;
  await writeJson(paths.manifest, currentManifest);
  return currentManifest;
}

async function verifyFiles(manifest) {
  manifest = manifest || await getManifest();
  const problems = [];
  const expected = new Map();
  for (const item of manifest.files) {
    const relative = normalizeRelative(item.path);
    expected.set(relative.toLowerCase(), item);
    const applyOnce = isOnceFile(relative);
    if (isIgnored(relative) && !applyOnce) continue;
    const absolute = path.join(paths.game, relative);
    try {
      const stat = await fsp.stat(absolute);
      if (!stat.isFile()) throw new Error("not-file");
      if (applyOnce) continue;
      if (item.size != null && stat.size !== item.size) {
        problems.push(`${relative}: 크기 불일치`);
      } else if (item.sha256 && await sha256(absolute) !== item.sha256.toLowerCase()) {
        problems.push(`${relative}: 해시 불일치`);
      }
    } catch {
      if (item.required !== false) problems.push(`${relative}: 없음`);
    }
  }
  if (config.distribution.strictMode) {
    for (const directory of config.distribution.watchDirectories) {
      const absoluteDirectory = path.join(paths.game, normalizeRelative(directory));
      for (const child of await walkFiles(absoluteDirectory, paths.game)) {
        const relative = child.replaceAll("\\", "/");
        if (!expected.has(relative.toLowerCase()) && !isIgnored(relative)) {
          problems.push(`${relative}: 허용되지 않은 파일`);
        }
      }
    }
  }
  return { valid: problems.length === 0, problems };
}

async function getPendingOnceFiles(manifest) {
  const state = await readJson(paths.onceFilesState, { files: {} });
  const files = state.files || {};
  const pending = [];
  for (const item of manifest.files) {
    const relative = normalizeRelative(item.path);
    if (!isOnceFile(relative)) continue;
    const key = relative.toLowerCase();
    const absolute = path.join(paths.game, relative);
    const fingerprint = onceFileFingerprint(item);
    let exists = false;
    try {
      exists = (await fsp.stat(absolute)).isFile();
    } catch {}
    if (!exists || files[key]?.fingerprint !== fingerprint) {
      pending.push(item);
    }
  }
  return pending;
}

async function recordOnceFiles(items) {
  const applied = items.filter((item) => isOnceFile(normalizeRelative(item.path)));
  if (applied.length === 0) return;
  const state = await readJson(paths.onceFilesState, { files: {} });
  const files = state.files || {};
  for (const item of applied) {
    const relative = normalizeRelative(item.path);
    files[relative.toLowerCase()] = {
      fingerprint: onceFileFingerprint(item),
      appliedAt: new Date().toISOString()
    };
  }
  await writeJson(paths.onceFilesState, { files });
}

async function downloadFile(item, index, total) {
  const relative = normalizeRelative(item.path);
  const destination = path.join(paths.game, relative);
  const temporary = `${destination}.download`;
  sendProgress("서버 파일을 설치하고 있습니다.", 20 + Math.round((index / total) * 45), relative);
  let bytes;
  if (config.distribution.packId && !config.distribution.manifestUrl) {
    const local = path.join(path.dirname(configPath()), "pack", relative);
    try {
      bytes = await fsp.readFile(local);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!bytes) {
    const response = await fetch(item.url);
    if (!response.ok) throw new Error(`${relative} 다운로드 실패: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (item.size != null && bytes.length !== item.size) throw new Error(`${relative} 다운로드 크기가 다릅니다.`);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (item.sha256 && digest !== item.sha256.toLowerCase()) throw new Error(`${relative} SHA-256 검증 실패`);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.writeFile(temporary, bytes);
  await fsp.rename(temporary, destination);
}

async function syncDistribution() {
  const manifest = await getManifest(true);
  const pendingOnceFiles = await getPendingOnceFiles(manifest);
  const verification = await verifyFiles(manifest);
  const badPaths = new Set(verification.problems.map((problem) => problem.split(":")[0].toLowerCase()));
  const downloadsByPath = new Map();
  for (const item of pendingOnceFiles) {
    downloadsByPath.set(normalizeRelative(item.path).toLowerCase(), item);
  }
  for (const item of manifest.files) {
    const key = normalizeRelative(item.path).toLowerCase();
    if (badPaths.has(key)) downloadsByPath.set(key, item);
  }
  const downloads = [...downloadsByPath.values()];
  if (verification.valid && downloads.length === 0) return manifest;
  for (let index = 0; index < downloads.length; index += 1) {
    await downloadFile(downloads[index], index, Math.max(downloads.length, 1));
  }
  await recordOnceFiles(downloads);
  if (config.distribution.strictMode) {
    const expected = new Set(manifest.files.map((item) => normalizeRelative(item.path).toLowerCase()));
    for (const directory of config.distribution.watchDirectories) {
      for (const relative of await walkFiles(path.join(paths.game, directory), paths.game)) {
        if (!expected.has(relative.toLowerCase()) && !isIgnored(relative)) {
          await fsp.rm(path.join(paths.game, relative), { force: true });
        }
      }
    }
  }
  const finalCheck = await verifyFiles(manifest);
  if (!finalCheck.valid) throw new Error(`파일 무결성 복구 실패: ${finalCheck.problems.join(", ")}`);
  return manifest;
}

async function findOrInstallJava() {
  const { installJavaRuntimeTask } = require("@xmcl/installer");
  const bundled = await findRuntimeJava({
    root: paths.runtime,
    platform: process.platform,
    majorVersion: config.minecraft.javaMajor,
    resolveJava: probeJava
  });
  const runtimeState = await readJson(paths.runtimeState, {});
  if (bundled) {
    try {
      const fingerprint = await runtimeFingerprint(bundled);
      const stateMatches = runtimeState.revision === RUNTIME_INTEGRITY_REVISION
        && runtimeState.javaMajor === config.minecraft.javaMajor
        && runtimeState.platform === process.platform
        && runtimeState.arch === process.arch
        && runtimeState.fingerprint === fingerprint;
      if (stateMatches) return bundled;
      appendLauncherLog("WARN", "Java runtime integrity state is missing or outdated; reinstalling");
    } catch (error) {
      appendLauncherLog("WARN", "Java runtime integrity check failed; reinstalling", error);
    }
  }

  sendProgress(`Java ${config.minecraft.javaMajor} 파일을 복구하고 있습니다.`, 5);
  await fsp.rm(paths.runtimeState, { force: true });
  let mojangFailure;
  const javaDispatcher = createResilientDownloadDispatcher();
  try {
    const manifest = await fetchMojangJavaRuntimeManifest({
      majorVersion: config.minecraft.javaMajor,
      platform: process.platform,
      arch: process.arch,
      dispatcher: javaDispatcher
    });
    await fsp.rm(paths.runtime, { recursive: true, force: true });
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const task = installJavaRuntimeTask({
        destination: paths.runtime,
        manifest,
        dispatcher: javaDispatcher
      });
      try {
        await task.startAndWait({
          onUpdate() {
            const percent = task.total > 0 ? Math.round((task.progress / task.total) * 15) : 8;
            sendProgress(
              `Mojang Java ${config.minecraft.javaMajor} 설치 중 (${attempt}/3)`,
              percent
            );
          }
        });
        break;
      } catch (error) {
        appendLauncherLog("WARN", `Mojang Java installation attempt ${attempt} failed`, error);
        await removeEmptyFiles(paths.runtime);
        if (attempt === 3) throw error;
        sendProgress(
          `Java 다운로드에 실패해 다시 시도합니다. (${attempt + 1}/3)`,
          5,
          describeError(error)
        );
        await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
      }
    }
    await applyRuntimeExecutablePermissions(paths.runtime, process.platform, manifest);
    const installed = await findRuntimeJava({
      root: paths.runtime,
      platform: process.platform,
      majorVersion: config.minecraft.javaMajor,
      resolveJava: probeJava,
      manifest
    });
    if (!installed) throw new Error("Mojang Java 설치 후 실행 검증에 실패했습니다.");
    await writeJson(paths.runtimeState, {
      revision: RUNTIME_INTEGRITY_REVISION,
      javaMajor: config.minecraft.javaMajor,
      platform: process.platform,
      arch: process.arch,
      source: "mojang",
      fingerprint: await runtimeFingerprint(installed),
      installedAt: new Date().toISOString()
    });
    return installed;
  } catch (error) {
    mojangFailure = error;
  } finally {
    await javaDispatcher.close().catch(() => {});
  }

  if (process.platform !== "darwin") throw mojangFailure;
  try {
    sendProgress(`Temurin Java ${config.minecraft.javaMajor} 대체 설치를 시작합니다.`, 5);
    await installTemurinRuntime({
      root: paths.runtime,
      majorVersion: config.minecraft.javaMajor,
      arch: process.arch,
      onProgress(percent) {
        sendProgress(
          `Temurin Java ${config.minecraft.javaMajor} 설치 중`,
          5 + Math.round(percent * 0.15)
        );
      }
    });
    const installed = await findRuntimeJava({
      root: paths.runtime,
      platform: process.platform,
      majorVersion: config.minecraft.javaMajor,
      resolveJava: probeJava
    });
    if (!installed) throw new Error("Temurin Java 설치 후 실행 검증에 실패했습니다.");
    await writeJson(paths.runtimeState, {
      revision: RUNTIME_INTEGRITY_REVISION,
      javaMajor: config.minecraft.javaMajor,
      platform: process.platform,
      arch: process.arch,
      source: "temurin",
      fingerprint: await runtimeFingerprint(installed),
      installedAt: new Date().toISOString()
    });
    return installed;
  } catch (temurinFailure) {
    throw new Error(
      `macOS Java 자동 설치 실패 - Mojang: ${describeError(mojangFailure)} / Temurin: ${describeError(temurinFailure)}`
    );
  }
}

async function installGame(javaPath) {
  const dispatcher = createResilientDownloadDispatcher();
  try {
    return await installGameWithDispatcher(javaPath, dispatcher);
  } finally {
    await dispatcher.close().catch(() => {});
  }
}

async function installGameWithDispatcher(javaPath, dispatcher) {
  const installer = require("@xmcl/installer");
  const minecraft = paths.game;
  const version = config.minecraft.version;
  const downloadOptions = createGameDownloadOptions(dispatcher);
  const versions = await retryOperation(
    "Minecraft 버전 정보 확인",
    () => installer.getVersionList({ fetch: downloadOptions.fetch }),
    18
  );
  const metadata = versions.versions.find((item) => item.id === version);
  if (!metadata) throw new Error(`Minecraft ${version} 버전을 찾을 수 없습니다.`);

  sendProgress(`Minecraft ${version} 설치 상태 확인 중`, 20);
  await retryOperation(
    `Minecraft ${version} 설치`,
    async () => {
      await removeEmptyFiles(path.join(minecraft, "assets"));
      await removeEmptyFiles(path.join(minecraft, "libraries"));
      return installer.install(metadata, minecraft, downloadOptions);
    },
    20
  );
  let launchVersion = version;
  const loader = config.minecraft.loader.toLowerCase();
  if (loader === "fabric") {
    const loaders = await retryOperation(
      "Fabric Loader 정보 확인",
      () => installer.getLoaderArtifactListFor(version, { fetch: downloadOptions.fetch }),
      76
    );
    const selected = config.minecraft.loaderVersion
      ? loaders.find((item) => item.loader.version === config.minecraft.loaderVersion)
      : loaders.find((item) => item.loader.stable) || loaders[0];
    if (!selected) throw new Error(`Minecraft ${version}용 Fabric Loader를 찾지 못했습니다.`);
    launchVersion = await retryOperation(
      `Fabric Loader ${selected.loader.version} 설치`,
      () => installer.installFabric({
        minecraftVersion: version,
        version: selected.loader.version,
        minecraft,
        fetch: downloadOptions.fetch
      }),
      78
    );
  } else if (loader === "forge") {
    const list = await retryOperation(
      "Forge 버전 정보 확인",
      () => installer.getForgeVersionList({ minecraft: version }),
      76
    );
    const selected = config.minecraft.loaderVersion
      ? list.versions.find((item) => item.version === config.minecraft.loaderVersion)
      : list.versions.find((item) => item.type === "recommended")
        || list.versions.find((item) => item.type === "latest")
        || list.versions[0];
    if (!selected) throw new Error(`Minecraft ${version}용 Forge를 찾지 못했습니다.`);
    launchVersion = await retryOperation(
      `Forge ${selected.version} 설치`,
      () => installer.installForge(selected, minecraft, { java: javaPath }),
      78
    );
  } else if (loader === "quilt") {
    const loaders = await retryOperation(
      "Quilt Loader 정보 확인",
      () => installer.getQuiltLoaderVersionsByMinecraft({ minecraftVersion: version }),
      76
    );
    const selected = config.minecraft.loaderVersion
      ? loaders.find((item) => item.loader.version === config.minecraft.loaderVersion)
      : loaders[0];
    if (!selected) throw new Error(`Minecraft ${version}용 Quilt Loader를 찾지 못했습니다.`);
    launchVersion = await retryOperation(
      `Quilt Loader ${selected.loader.version} 설치`,
      () => installer.installQuiltVersion({
        minecraftVersion: version,
        version: selected.loader.version,
        minecraft
      }),
      78
    );
  } else if (loader === "neoforge") {
    if (!config.minecraft.loaderVersion) throw new Error("NeoForge는 launcher-config.json의 loaderVersion이 필요합니다.");
    launchVersion = await retryOperation(
      `NeoForge ${config.minecraft.loaderVersion} 설치`,
      () => installer.installNeoForged(
        "neoforge",
        config.minecraft.loaderVersion,
        minecraft,
        { ...downloadOptions, java: javaPath }
      ),
      78
    );
  } else if (loader !== "vanilla") {
    throw new Error(`지원하지 않는 모드 로더: ${config.minecraft.loader}`);
  }
  await writeJson(path.join(paths.root, "installed-profile.json"), {
    minecraftVersion: version,
    loader,
    loaderVersion: config.minecraft.loaderVersion,
    launchVersion
  });
  return launchVersion;
}

async function ensureLaunchDependencies(launchVersion) {
  const installer = require("@xmcl/installer");
  const { Version } = require("@xmcl/core");
  sendProgress("Minecraft 필수 파일을 확인하고 있습니다.", 82);
  const resolvedVersion = await Version.parse(paths.game, launchVersion);
  const dispatcher = createResilientDownloadDispatcher();
  const downloadOptions = createGameDownloadOptions(dispatcher);
  try {
    await retryOperation(
      "Minecraft 필수 파일 설치",
      async () => {
        await removeEmptyFiles(path.join(paths.game, "assets"));
        await removeEmptyFiles(path.join(paths.game, "libraries"));
        await Promise.all([
          installer.installAssets(resolvedVersion, {
            ...downloadOptions,
            prevalidSizeOnly: true
          }),
          installer.installLibraries(resolvedVersion, downloadOptions)
        ]);
      },
      82
    );
    return resolvedVersion;
  } finally {
    await dispatcher.close().catch(() => {});
  }
}

async function applyGameOptions() {
  const options = config.gameOptions || {};
  const applyMode = options.applyMode || "once";
  if (applyMode === "never") return false;

  const managedOptions = {
    lang: options.lang,
    resourcePacks: options.resourcePacks,
    incompatibleResourcePacks: options.incompatibleResourcePacks,
    keyBindings: options.keyBindings
  };
  const fingerprint = options.revision || crypto
    .createHash("sha256")
    .update(JSON.stringify(managedOptions))
    .digest("hex");
  const appliedState = await readJson(paths.gameOptionsState, {});
  if (applyMode === "once" && appliedState.fingerprint === fingerprint) return false;

  const file = path.join(paths.game, "options.txt");
  let lines = [];
  try {
    lines = (await fsp.readFile(file, "utf8")).split(/\r?\n/).filter(Boolean);
  } catch {}
  const values = new Map(lines.map((line) => {
    const split = line.indexOf(":");
    return split === -1 ? [line, ""] : [line.slice(0, split), line.slice(split + 1)];
  }));
  if (options.lang) values.set("lang", options.lang);
  if (Array.isArray(options.resourcePacks)) values.set("resourcePacks", JSON.stringify(options.resourcePacks));
  if (Array.isArray(options.incompatibleResourcePacks)) {
    values.set("incompatibleResourcePacks", JSON.stringify(options.incompatibleResourcePacks));
  }
  for (const [key, value] of Object.entries(options.keyBindings || {})) {
    values.set(key.startsWith("key_") ? key : `key_${key}`, value);
  }
  await fsp.mkdir(paths.game, { recursive: true });
  await fsp.writeFile(file, [...values].map(([key, value]) => `${key}:${value}`).join("\n") + "\n", "utf8");
  await writeJson(paths.gameOptionsState, {
    fingerprint,
    appliedAt: new Date().toISOString()
  });
  return true;
}

async function applyServerResourcePackPolicy() {
  if (config.server.acceptResourcePacks === false) return false;
  try {
    return await updateServerResourcePackFile(
      path.join(paths.game, "servers.dat"),
      config.server
    );
  } catch (error) {
    throw new Error(`servers.dat 갱신 실패: ${describeError(error)}`, { cause: error });
  }
}

function manifestDigest(manifest) {
  const normalized = [...manifest.files]
    .map((item) => `${normalizeRelative(item.path)}:${item.sha256 || ""}`)
    .sort()
    .join("\n");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function supportsQuickPlay(version) {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 20);
}

async function createLaunchSession(manifest) {
  const session = {
    uuid: account.id,
    playerName: account.name,
    manifestVersion: manifest.version,
    manifestSha256: manifestDigest(manifest),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + config.security.tokenTtlSeconds * 1000).toISOString()
  };
  if (config.security.launcherHandshakeUrl) {
    const response = await fetchJson(config.security.launcherHandshakeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${account.accessToken}`
      },
      body: JSON.stringify(session)
    });
    Object.assign(session, response);
  }
  await writeJson(paths.session, session);
  return session;
}

async function launchGame() {
  if (isGameActive()) throw new Error("Minecraft가 이미 실행 중입니다.");
  gameStarting = true;
  sendGameState(true, "게임 실행 중");

  let child;
  let createMinecraftProcessWatcher;
  const launchStartedAt = Date.now();
  const processOutput = [];
  try {
    await refreshAccount();
    const javaPath = await findOrInstallJava();
    appendLauncherLog(
      "INFO",
      `Minecraft launch requested java=${javaPath} memory=${config.minecraft.minMemoryMb}-${config.minecraft.maxMemoryMb}MB`
    );
    const manifest = await syncDistribution();
    const verification = await verifyFiles(manifest);
    if (!verification.valid) throw new Error(`서버 접속 차단: ${verification.problems.join(", ")}`);
    const optionsApplied = await applyGameOptions();
    try {
      const resets = await require("./map-reset.cjs").applyMapResets(
        paths.game, config.distribution?.mapResets, account, (m) => appendLauncherLog("INFO", m));
      if (resets.length) appendLauncherLog("INFO", `지도 초기화 적용: ${resets.join(", ")}`);
    } catch (error) {
      // 지도 초기화에 실패해도 게임은 켠다. 완료 표시가 없으니 다음 실행 때 다시 시도한다
      appendLauncherLog("WARN", `지도 초기화 실패: ${error.message}`, error);
    }
    sendProgress(
      optionsApplied ? "새 게임 설정을 한 번 적용했습니다." : "사용자 게임 설정을 유지합니다.",
      72
    );
    const installed = await readJson(path.join(paths.root, "installed-profile.json"));
    const expectedProfile = installed
      && installed.minecraftVersion === config.minecraft.version
      && installed.loader === config.minecraft.loader.toLowerCase()
      && installed.loaderVersion === config.minecraft.loaderVersion
      && (installed.loader !== "fabric"
        || (typeof installed.launchVersion === "string"
          && installed.launchVersion.startsWith(`${config.minecraft.version}-fabric`)));
    const launchVersion = expectedProfile ? installed.launchVersion : await installGame(javaPath);
    const resolvedVersion = await ensureLaunchDependencies(launchVersion);
    sendProgress("서버 리소스팩 설정을 확인하고 있습니다.", 88);
    await applyServerResourcePackPolicy();
    await createLaunchSession(manifest);

    const core = require("@xmcl/core");
    createMinecraftProcessWatcher = core.createMinecraftProcessWatcher;
    sendProgress("Minecraft를 실행합니다.", 95);
    const server = formatServerAddress(config.server.host, config.server.port);
    child = await core.launch({
      gameProfile: { name: account.name, id: account.id },
      accessToken: account.accessToken,
      launcherName: config.launcherName,
      launcherBrand: config.launcherName,
      features: {
        bongLauncherAuth: {
          clientid: config.microsoft.clientId,
          auth_xuid: account.xuid
        }
      },
      version: resolvedVersion,
      gamePath: paths.game,
      resourcePath: paths.game,
      javaPath,
      minMemory: config.minecraft.minMemoryMb,
      maxMemory: config.minecraft.maxMemoryMb,
      quickPlayMultiplayer: config.server.autoConnect && supportsQuickPlay(config.minecraft.version)
        ? server
        : undefined,
      server: config.server.autoConnect && !supportsQuickPlay(config.minecraft.version)
        ? { ip: config.server.host, port: config.server.port }
        : undefined,
      extraJVMArgs: [`-Dservercraft.session=${paths.session}`]
    });
  } catch (error) {
    gameStarting = false;
    const detail = describeError(error);
    appendLauncherLog("ERROR", `Minecraft launch preparation failed: ${detail}`, error);
    sendGameState(false, `실행 실패: ${detail}`);
    throw new Error(detail, { cause: error });
  }

  gameStarting = false;
  gameProcess = child;
  const captureOutput = (data) => {
    const line = data.toString().trim();
    if (!line) return;
    processOutput.push(line);
    while (processOutput.length > 240) processOutput.shift();
    mainWindow?.webContents.send("game-log", line);
  };
  child.stdout?.on("data", captureOutput);
  child.stderr?.on("data", captureOutput);
  const finishGame = (code) => {
    if (gameProcess !== child) return;
    gameProcess = undefined;
    if (code === 0) {
      const message = "Minecraft가 종료되었습니다.";
      appendLauncherLog("INFO", message);
      sendProgress(message, 0);
      sendGameState(false, message);
      return;
    }
    void collectGameFailure(launchStartedAt, processOutput.join("\n"))
      .then((failure) => {
        const message = `Minecraft 실행 실패 (코드 ${code ?? "-"}): ${failure.summary}`;
        const source = failure.crashReport || failure.javaCrash || path.join(paths.game, "logs", "latest.log");
        appendLauncherLog("ERROR", `${message}\n원본 로그: ${source}\n${failure.diagnostic}`);
        sendProgress(message, 0, `진단 로그: ${startupLogFile}`);
        sendGameState(false, message);
      })
      .catch((error) => {
        const message = `Minecraft가 비정상 종료되었습니다. (코드 ${code ?? "-"})`;
        appendLauncherLog("ERROR", "Minecraft exit diagnosis failed", error);
        sendProgress(message, 0, `진단 로그: ${startupLogFile}`);
        sendGameState(false, message);
      });
  };
  child.once("error", (error) => {
    appendLauncherLog("ERROR", "Minecraft process error", error);
    captureOutput(error.stack || error.message);
  });
  child.once("exit", (code) => finishGame(code));
  try {
    const watcher = createMinecraftProcessWatcher(child);
    watcher.on("minecraft-window-ready", () => sendProgress("Minecraft 창이 열렸습니다.", 100));
    watcher.on("minecraft-exit", ({ code }) => finishGame(code));
  } catch (error) {
    console.warn(`Minecraft process watcher failed: ${error.message}`);
  }
  if (child.exitCode === null) {
    sendGameState(true, "게임 실행 중");
  } else {
    finishGame(child.exitCode);
  }
  return { pid: child.pid };
}

function registerIpc() {
  ipcMain.handle("launcher:initialize", async () => {
    await fsp.mkdir(paths.game, { recursive: true });
    const state = await readJson(paths.state, {});
    applyLauncherState(state);
    account = await loadAccount();
    return {
      config,
      appVersion: app.getVersion(),
      gameDir: paths.game,
      gameRunning: isGameActive(),
      autoConnect: config.server.autoConnect,
      settings: {
        maxMemoryMb: config.minecraft.maxMemoryMb,
        minMemoryMb: config.minecraft.minMemoryMb,
        memoryLimitMb: memoryLimitMb(),
        acceptServerResourcePacks: config.server.acceptResourcePacks !== false
      },
      account: account && { id: account.id, name: account.name },
      server: await queryServer()
    };
  });
  ipcMain.handle("server:refresh", queryServer);
  ipcMain.handle("auth:login", async () => {
    let phase = "Microsoft 브라우저 인증";
    try {
      const oauth = await loginWithBrowser();
      phase = "Xbox 및 Minecraft 계정 확인";
      sendProgress("Minecraft 계정 정보를 확인하고 있습니다.", 0);
      const result = await exchangeMinecraftAccount(oauth);
      phase = "계정 정보 저장";
      await saveAccount(result);
      appendLauncherLog("INFO", `Microsoft login completed account=${result.name}`);
      return { id: result.id, name: result.name };
    } catch (error) {
      const detail = describeError(error);
      appendLauncherLog("ERROR", `Microsoft login failed phase=${phase}: ${detail}`, error);
      throw new Error(`${describeLoginError(error)} (단계: ${phase})`);
    }
  });
  ipcMain.handle("auth:logout", async () => {
    await saveAccount(null);
    return null;
  });
  ipcMain.handle("game:install", async () => {
    const javaPath = await findOrInstallJava();
    const launchVersion = await installGame(javaPath);
    await syncDistribution();
    await applyGameOptions();
    return { launchVersion };
  });
  ipcMain.handle("game:verify", async () => verifyFiles(await getManifest(true)));
  ipcMain.handle("game:launch", launchGame);
  ipcMain.handle("folder:game", () => shell.openPath(paths.game));
  ipcMain.handle("folder:config", () => shell.showItemInFolder(configPath()));
  ipcMain.handle("settings:auto-connect", async (_, enabled) => {
    config.server.autoConnect = Boolean(enabled);
    await updateLauncherState({ autoConnect: config.server.autoConnect });
    return config.server.autoConnect;
  });
  ipcMain.handle("settings:save", async (_, settings = {}) => {
    const maxMemoryMb = Math.round(Number(settings.maxMemoryMb));
    if (!Number.isFinite(maxMemoryMb)) throw new Error("램 할당량이 올바르지 않습니다.");
    const clamped = Math.max(config.minecraft.minMemoryMb, Math.min(memoryLimitMb(), maxMemoryMb));
    const acceptServerResourcePacks = typeof settings.acceptServerResourcePacks === "boolean"
      ? settings.acceptServerResourcePacks
      : config.server.acceptResourcePacks !== false;
    config.minecraft.maxMemoryMb = clamped;
    config.server.acceptResourcePacks = acceptServerResourcePacks;
    await updateLauncherState({
      memory: { maxMemoryMb: clamped },
      server: { acceptResourcePacks: acceptServerResourcePacks }
    });
    return {
      maxMemoryMb: clamped,
      minMemoryMb: config.minecraft.minMemoryMb,
      memoryLimitMb: memoryLimitMb(),
      acceptServerResourcePacks
    };
  });
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 650,
    title: "ServerCraft Launcher",
    backgroundColor: "#07110e",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.removeMenu();
  mainWindow.webContents.on("did-fail-load", (_, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    appendLauncherLog(
      "ERROR",
      `Renderer failed to load code=${errorCode} url=${validatedURL}`,
      new Error(errorDescription)
    );
  });
  mainWindow.webContents.on("render-process-gone", (_, details) => {
    appendLauncherLog(
      "ERROR",
      `Renderer process ended reason=${details.reason} exitCode=${details.exitCode}`
    );
  });
  mainWindow.on("unresponsive", () => appendLauncherLog("WARN", "Launcher window became unresponsive"));
  mainWindow.on("closed", () => {
    mainWindow = undefined;
  });
  await mainWindow.loadFile(path.join(__dirname, "index.html"));
  appendLauncherLog("INFO", "Launcher window loaded");
}

async function startApplication() {
  config = await readJson(configPath());
  if (!config?.launcherName) throw new Error("launcher-config.json이 올바르지 않습니다.");
  setupPaths();
  config = await loadRuntimeConfig();
  registerIpc();
  await createWindow();
  configureAutoUpdater();
  appendLauncherLog("INFO", "Launcher startup completed");
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  appendLauncherLog("INFO", "A second launcher instance was closed");
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on("child-process-gone", (_, details) => {
    appendLauncherLog(
      "ERROR",
      `Electron child process ended type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`
    );
  });
  app.whenReady()
    .then(startApplication)
    .catch((error) => {
      reportFatalStartupError("BongLauncher 시작 실패", error);
      app.exit(1);
    });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && config) {
      createWindow().catch((error) => reportFatalStartupError("BongLauncher 창 생성 실패", error));
    }
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
