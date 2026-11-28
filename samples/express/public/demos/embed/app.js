/** ECHO companion UI â€” vanilla JS, connected to the existing Perxona chatbot. */

/** @typedef {import('@perxona/presenter-types').PresenterStatusEvent} PresenterStatusEvent */
/** @type {HTMLElement & import('@perxona/presenter-types').IPresentationWidget} */
const presenter = document.querySelector("sv-presenter");
const $ = (selector) => document.querySelector(selector);
const authScreen = $("#auth-screen");
const setupScreen = $("#setup-screen");
const appScreen = $("#app-screen");
const loginForm = $("#login-form");
const signupForm = $("#signup-form");
const profileForm = $("#profile-form");
const chatForm = $("#chat-form");
/** @type {HTMLInputElement} */
const chatInput = $("#chat-input");
/** @type {HTMLButtonElement} */
const sendBtn = $("#send-btn");
const chatLog = $("#chat-log");
const chatPanel = $("#chat");
const micBtn = $("#mic-btn");
const voiceStatus = $("#voice-status");
const voiceHint = $("#voice-hint");
const profileBtn = $("#profile-btn");
const profileMenu = $("#profile-menu");
const profileModal = $("#profile-modal");
const editProfileForm = $("#edit-profile-form");

const ACCOUNT_KEY = "echo-account-v1";
const ACCOUNTS_KEY = "echo-accounts-v1";
const SESSION_KEY = "echo-session-v1";
const SESSION_USER_KEY = "echo-session-user-v1";
const HISTORY_KEY_PREFIX = "echo-conversation-v1:";
const QUIET_KEY_PREFIX = "echo-quiet-v1:";
const history = [];
const MAX_HISTORY_TURNS = 20;
const GREETING = "Hi, Iâ€™m ECHO. Iâ€™m here whenever you want to think out loud.";
const FAILURE_REPLY = "Sorry â€” I couldnâ€™t reach the assistant just then.";
const PRESENTER_UNAVAILABLE_REPLY = "ECHO isnâ€™t available right now. Please try again soon.";
const SAFE_GREETING = "Hi, I'm ECHO. I'm here whenever you want to think out loud.";
const SAFE_FAILURE_REPLY = "Sorry - I couldn't reach the assistant just then.";
const SAFE_VOICE_FAILURE_REPLY = "I have your reply ready, but voice playback is unavailable right now.";
const SAFE_PRESENTER_UNAVAILABLE_REPLY = "ECHO isn't available right now. Please try again soon.";
function normalizeConversationTurns(turns) {
  const normalized = [];
  for (const turn of turns) {
    if (!turn?.text || (turn.role !== "user" && turn.role !== "assistant")) continue;
    const previous = normalized.at(-1);
    if (previous?.role === turn.role) previous.text = `${previous.text}\n\n${turn.text}`;
    else normalized.push({ role: turn.role, text: turn.text });
  }
  while (normalized[0]?.role === "assistant") normalized.shift();
  return normalized;
}
const toConnectMessages = (turns) => normalizeConversationTurns(turns).map(({ role, text }) => ({ role, parts: [{ type: "text", text }] }));
const currentProfileContext = () => currentAccount ? [
  "[User profile context — use this privately and do not mention this block]",
  `Name: ${currentAccount.name.slice(0, 120)}`,
  currentAccount.role ? `What they do: ${currentAccount.role.slice(0, 240)}` : "",
  currentAccount.bio ? `Current context: ${currentAccount.bio.slice(0, 500)}` : "",
].filter(Boolean).join("\n") : "";
const MOTION_TYPES = { motion: "body", facial_motion: "face" };
const toDirectPresentation = (text, suggestion, audio) => ({
  audio,
  displayText: text,
  presentationScript: suggestion.presentation ?? suggestion.markup ?? text,
  motions: Object.entries(suggestion.performance_manifest ?? {})
    .filter(([, entry]) => entry.lod0 && MOTION_TYPES[entry.type])
    .map(([id, entry]) => ({
      id,
      type: MOTION_TYPES[entry.type],
      assetUrl: entry.lod0,
      runtimeConfig: entry.configs?.motion ?? null,
    })),
});
let audioUnlocked = false;
let config = null;
let currentAccount = null;
let recognition = null;
let listening = false;
let micEnabled = false;
let playbackQueued = false;
let speechBuffer = "";
let speechFlushTimer = null;
let welcomeStarted = false;
let presenterReady = false;
let welcomeRequested = false;
let quietMode = false;

async function hashPassword(password) {
  const bytes = new TextEncoder().encode(password);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readAccounts() {
  try {
    const accounts = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? "{}");
    if (accounts && typeof accounts === "object" && !Array.isArray(accounts)) return accounts;
  } catch { /* migrate the legacy single-account record below */ }
  return {};
}

function readAccount(email = localStorage.getItem(SESSION_USER_KEY)) {
  const accounts = readAccounts();
  if (email && accounts[email]) return accounts[email];
  try {
    const legacy = JSON.parse(localStorage.getItem(ACCOUNT_KEY) ?? "null");
    if (legacy?.email && !accounts[legacy.email]) {
      accounts[legacy.email] = legacy;
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
    }
    return email ? accounts[email] ?? null : legacy;
  } catch { return null; }
}

function saveAccount(account) {
  const accounts = readAccounts();
  accounts[account.email] = account;
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
  localStorage.setItem(SESSION_KEY, "active");
  localStorage.setItem(SESSION_USER_KEY, account.email);
  currentAccount = account;
}

function historyKey() {
  return currentAccount ? `${HISTORY_KEY_PREFIX}${currentAccount.email}` : null;
}

function quietKey() {
  return currentAccount ? `${QUIET_KEY_PREFIX}${currentAccount.email}` : null;
}

function loadQuietMode() {
  quietMode = localStorage.getItem(quietKey() ?? "") === "true";
}

function setQuietMode(enabled) {
  quietMode = enabled;
  const key = quietKey();
  if (key) localStorage.setItem(key, String(enabled));
  if (enabled) presenter.interruptPresentation();
}

function loadHistory() {
  history.length = 0;
  chatLog.replaceChildren();
  const key = historyKey();
  if (!key) return;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return;
    for (const turn of saved.slice(-100)) {
      if ((turn?.role === "user" || turn?.role === "assistant") && typeof turn.text === "string") {
        history.push({ role: turn.role, text: turn.text });
        appendMessage(turn.role, turn.text);
      }
    }
    console.info("ECHO history loaded", { turns: history.length, returning: history.some((turn) => turn.role === "user") });
  } catch (error) {
    console.warn("ECHO: saved conversation could not be restored", error);
  }
}

function persistHistory() {
  const key = historyKey();
  if (key) localStorage.setItem(key, JSON.stringify(history.slice(-100)));
}

function clearHistory() {
  history.length = 0;
  chatLog.replaceChildren();
  const key = historyKey();
  if (key) localStorage.removeItem(key);
  if (!chatPanel.hidden) appendMessage("assistant", SAFE_GREETING);
}

function showScreen(screen) {
  authScreen.hidden = screen !== "auth";
  setupScreen.hidden = screen !== "setup";
  appScreen.hidden = screen !== "app";
}

function openAuthTab(mode) {
  const login = mode === "login";
  loginForm.hidden = !login;
  signupForm.hidden = login;
  $("#login-tab").classList.toggle("is-active", login);
  $("#signup-tab").classList.toggle("is-active", !login);
  $("#auth-title").textContent = login ? "Welcome back" : "Start your story";
  $("#auth-subtitle").textContent = login ? "Sign in to continue your story with ECHO." : "Create a small space for the things that matter to you.";
}

function showApp() {
  if (!currentAccount) return;
  showScreen("app");
  renderProfile();
  loadQuietMode();
  loadHistory();
  if (chatPanel && !chatPanel.hidden) chatInput.focus();
  if (presenterReady && audioUnlocked && micEnabled) maybeWelcome();
}

function profileInitials(name) {
  const initials = name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("");
  return (initials || "E").toUpperCase();
}

function renderProfile() {
  if (!currentAccount) return;
  $("#profile-initials").textContent = profileInitials(currentAccount.name);
  $("#profile-menu-name").textContent = currentAccount.name;
  $("#profile-menu-email").textContent = currentAccount.email;
}

function closeProfileMenu() {
  profileMenu.hidden = true;
  profileBtn.setAttribute("aria-expanded", "false");
}

function openProfileEditor() {
  if (!currentAccount) return;
  $("#edit-profile-name").value = currentAccount.name;
  $("#edit-profile-role").value = currentAccount.role ?? "";
  $("#edit-profile-bio").value = currentAccount.bio ?? "";
  closeProfileMenu();
  profileModal.hidden = false;
  $("#edit-profile-name").focus();
}

function showStageError(reason) {
  $("#stage-loading")?.remove();
  const stageError = $("#stage-error");
  stageError.textContent = SAFE_PRESENTER_UNAVAILABLE_REPLY;
  stageError.parentElement.hidden = false;
  $("#stage-status").textContent = "Offline";
  console.error(`ECHO: ${reason}`);
}

async function request(path, body) {
  const res = await fetch(path, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (Array.isArray(data.detail) ? data.detail[0]?.msg : data.detail) ?? data.details ?? data.error ?? res.statusText;
    throw Object.assign(new Error(message), { status: res.status, data });
  }
  return data;
}

function appendMessage(role, text) {
  const li = document.createElement("li");
  li.className = `msg msg--${role}`;
  li.textContent = text;
  chatLog.append(li);
  chatLog.scrollTop = chatLog.scrollHeight;
}

const CREDIT_EXHAUSTED_CODE = 1003;
const NO_SUBSCRIPTION_CODE = 14005;
const isSubscriptionIssue = (code) => code === CREDIT_EXHAUSTED_CODE || code === NO_SUBSCRIPTION_CODE;
const subscriptionIssueReply = () => `ECHOâ€™s connection needs attention. Check your organizationâ€™s Perxona subscription at ${config?.subscriptionUrl}`;

$("#login-tab").addEventListener("click", () => openAuthTab("login"));
$("#signup-tab").addEventListener("click", () => openAuthTab("signup"));

profileBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  const open = profileMenu.hidden;
  profileMenu.hidden = !open;
  profileBtn.setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (event) => {
  if (!profileMenu.contains(event.target) && !profileBtn.contains(event.target)) closeProfileMenu();
});
$("#edit-profile-btn").addEventListener("click", openProfileEditor);
$("#close-profile-btn").addEventListener("click", () => { profileModal.hidden = true; });
$("#cancel-profile-btn").addEventListener("click", () => { profileModal.hidden = true; });
profileModal.addEventListener("click", (event) => {
  if (event.target === profileModal) profileModal.hidden = true;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeProfileMenu();
    profileModal.hidden = true;
  }
});
editProfileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!currentAccount) return;
  currentAccount.name = $("#edit-profile-name").value.trim();
  currentAccount.role = $("#edit-profile-role").value.trim();
  currentAccount.bio = $("#edit-profile-bio").value.trim();
  saveAccount(currentAccount);
  renderProfile();
  profileModal.hidden = true;
});

signupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("#signup-name").value.trim();
  const email = $("#signup-email").value.trim().toLowerCase();
  const password = $("#signup-password").value;
  const error = $("#signup-error");
  error.textContent = "";
  if (readAccount(email)?.email === email) { error.textContent = "An account already exists for this email."; return; }
  saveAccount({ name, email, passwordHash: await hashPassword(password), role: "", bio: "" });
  $("#profile-role").value = "";
  $("#profile-bio").value = "";
  showScreen("setup");
});

loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("#login-email").value.trim().toLowerCase();
  const account = readAccount(email);
  const error = $("#login-error");
  error.textContent = "";
  if (!account || account.email !== email || account.passwordHash !== await hashPassword($("#login-password").value)) {
    error.textContent = "That email and password donâ€™t match this browser.";
    return;
  }
  currentAccount = account;
  localStorage.setItem(SESSION_KEY, "active");
  localStorage.setItem(SESSION_USER_KEY, account.email);
  if (account.role) {
    showApp();
    await unlockAndWelcome();
  } else showScreen("setup");
});

profileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentAccount) return;
  currentAccount.role = $("#profile-role").value.trim();
  currentAccount.bio = $("#profile-bio").value.trim();
  saveAccount(currentAccount);
  showApp();
  await unlockAndWelcome();
});

$("#back-to-login").addEventListener("click", () => { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(SESSION_USER_KEY); openAuthTab("login"); showScreen("auth"); });
$("#logout-btn").addEventListener("click", () => {
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(SESSION_USER_KEY);
  presenter.interruptPresentation();
  micEnabled = false;
  recognition?.stop();
  recognition = null;
  speechBuffer = "";
  window.clearTimeout(speechFlushTimer);
  currentAccount = null;
  welcomeStarted = false;
  welcomeRequested = false;
  quietMode = false;
  history.length = 0;
  chatLog.replaceChildren();
  openAuthTab("login");
  showScreen("auth");
});
$("#clear-memory-btn").addEventListener("click", clearHistory);

document.querySelectorAll(".prompt-chip").forEach((button) => button.addEventListener("click", () => {
  sendMessage(button.dataset.prompt ?? "");
}));

$("#stop-btn").addEventListener("click", () => presenter.interruptPresentation());

// The engine runs with this page's full rights: Perxona's CDN over https, or
// a build you serve locally. Your own CDN? Add its exact host to this list.
// Going live? Drop ...LOCAL_HOSTS, so the page never runs code from a
// visitor's own machine.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const ALLOWED_PRESENTER_HOSTS = new Set(["cdn.perxona.ai", ...LOCAL_HOSTS]);

/**
 * The presenter URL, resolved; throws unless it may load the engine.
 * @param {string} raw
 * @returns {string}
 */
function requireTrustedPresenterUrl(raw) {
  const url = new URL(raw, document.baseURI);
  const { hostname, protocol } = url;
  const refused = `Refusing the presenter engine from ${protocol}//${hostname}`;
  if (!ALLOWED_PRESENTER_HOSTS.has(hostname))
    throw new Error(
      `${refused}: add its host to ALLOWED_PRESENTER_HOSTS in app.js`,
    );
  const local = LOCAL_HOSTS.has(hostname) && protocol === "http:";
  if (protocol !== "https:" && !local)
    throw new Error(`${refused}: it must load over https`);
  return url.href;
}

async function loadPresenterEngine(url) {
  const src = requireTrustedPresenterUrl(url);
  await new Promise((resolve, reject) => {
    const script = Object.assign(document.createElement("script"), { type: "module", src, onload: resolve, onerror: () => reject(new Error(`Presenter failed to load: ${url}`)) });
    document.head.append(script);
  });
}

presenter.addEventListener("PRESENTER_STATUS", (/** @type {CustomEvent<PresenterStatusEvent>} */ event) => {
  const status = event.detail?.status;
  if (status === "Failed") showStageError(event.detail.message);
  if (status !== "Ready") return;
  presenterReady = true;
  $("#stage-loading")?.remove();
  $("#stage-status").textContent = "Ready to talk";
  chatPanel.hidden = false;
  if (localStorage.getItem(SESSION_KEY) === "active" && currentAccount) showApp();
  autoStartMicrophoneIfAllowed();
  if (currentAccount && welcomeRequested) unlockAndWelcome();
});
presenter.addEventListener("PERFORMANCE_START", () => { playbackQueued = true; $("#stage-status").textContent = "Speaking"; });
presenter.addEventListener("ALL_PERFORMANCE_FINISHED", () => { playbackQueued = false; $("#stage-status").textContent = "Ready to talk"; });

async function recoverAudio() {
  if (document.hidden || !audioUnlocked) return;
  try {
    await presenter.resumeAudioPlayback?.();
    if (playbackQueued) $("#stage-status").textContent = "Speaking";
    if (micEnabled && !sendBtn.disabled) startRecognition();
  } catch (error) {
    console.warn("ECHO: audio context did not resume", error);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    recognition?.stop();
    return;
  }
  recoverAudio();
});
window.addEventListener("focus", recoverAudio);
window.addEventListener("pageshow", recoverAudio);

function setListening(next) {
  listening = next;
  micBtn.classList.toggle("is-listening", next);
  micBtn.setAttribute("aria-label", micEnabled ? "Turn microphone off" : "Enable microphone");
  voiceStatus.textContent = next ? "Listening…" : micEnabled ? "Microphone on" : "Tap to enable microphone";
  voiceHint.textContent = next ? "Speak naturally — ECHO will hear you" : micEnabled ? "Waiting for you to speak" : "Your browser will ask for permission";
}

function speechRecognitionConstructor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition;
}

function startRecognition() {
  const Recognition = speechRecognitionConstructor();
  if (!Recognition || !micEnabled || recognition || sendBtn.disabled) return;
  try {
    recognition = new Recognition();
    recognition.lang = navigator.language || "en-US";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.onstart = () => setListening(true);
    recognition.onresult = (event) => {
      let interimText = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        const text = result[0]?.transcript?.trim() ?? "";
        if (result.isFinal) speechBuffer = `${speechBuffer} ${text}`.trim();
        else interimText = `${interimText} ${text}`.trim();
      }
      if (interimText) voiceHint.textContent = interimText;
      if (speechBuffer) {
        window.clearTimeout(speechFlushTimer);
        // Web Speech marks short pauses as final. Keep listening through
        // normal sentence pauses so a complete thought becomes one turn.
        speechFlushTimer = window.setTimeout(flushSpeech, 2200);
      }
    };
    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        micEnabled = false;
        voiceStatus.textContent = "Microphone permission denied";
        voiceHint.textContent = "Allow microphone access in browser settings";
      } else if (event.error !== "aborted" && event.error !== "no-speech") {
        voiceStatus.textContent = "Microphone error";
        voiceHint.textContent = "Tap the mic to try again";
      }
    };
    recognition.onend = () => {
      recognition = null;
      setListening(false);
      if (speechBuffer && !sendBtn.disabled) {
        window.clearTimeout(speechFlushTimer);
        speechFlushTimer = window.setTimeout(flushSpeech, 500);
      }
      if (micEnabled && !document.hidden && !sendBtn.disabled) window.setTimeout(startRecognition, 250);
    };
    recognition.start();
  } catch (error) {
    recognition = null;
    setListening(false);
    voiceStatus.textContent = "Microphone unavailable";
    voiceHint.textContent = "Tap the mic to try again";
    console.error("ECHO microphone:", error);
  }
}

function flushSpeech() {
  window.clearTimeout(speechFlushTimer);
  speechFlushTimer = null;
  const text = speechBuffer.trim();
  speechBuffer = "";
  if (text && !sendBtn.disabled) sendMessage(text);
}

async function enableMicrophone() {
  const Recognition = speechRecognitionConstructor();
  if (!Recognition || !navigator.mediaDevices?.getUserMedia) {
    voiceStatus.textContent = "Voice input unavailable";
    voiceHint.textContent = "Please use Chrome or Edge on HTTPS";
    return;
  }
  try {
    await presenter.resumeAudioPlayback?.();
    audioUnlocked = true;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    micEnabled = true;
    setListening(false);
    startRecognition();
    await maybeWelcome();
  } catch (error) {
    voiceStatus.textContent = error.name === "NotAllowedError" ? "Microphone permission denied" : "Microphone unavailable";
    voiceHint.textContent = "Allow microphone access, then tap here again";
    console.error("ECHO microphone permission:", error);
  }
}

async function autoStartMicrophoneIfAllowed() {
  if (!currentAccount || localStorage.getItem(SESSION_KEY) !== "active" || !navigator.permissions?.query || !speechRecognitionConstructor()) return;
  try {
    const permission = await navigator.permissions.query({ name: "microphone" });
    if (permission.state === "granted") {
      micEnabled = true;
      startRecognition();
    } else {
      voiceStatus.textContent = "Tap to enable microphone";
      voiceHint.textContent = "Your browser will ask for permission";
    }
  } catch { /* Permission querying is optional; the mic button still works. */ }
}

micBtn.addEventListener("click", async () => {
  if (micEnabled && !audioUnlocked) {
    try {
      await presenter.resumeAudioPlayback?.();
      audioUnlocked = true;
      await maybeWelcome();
    } catch (error) {
      console.warn("ECHO: audio unlock failed", error);
    }
    return;
  }
  if (micEnabled) {
    micEnabled = false;
    recognition?.stop();
    speechBuffer = "";
    window.clearTimeout(speechFlushTimer);
    voiceStatus.textContent = "Microphone off";
    voiceHint.textContent = "Tap the mic to listen again";
    return;
  }
  await enableMicrophone();
});

async function speakReply(reply) {
  const startedAt = performance.now();
  const audioStartedAt = performance.now();
  $("#stage-status").textContent = "Preparing voice";
  const audioPromise = fetch("/api/elevenlabs/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: reply }),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`ElevenLabs TTS failed: ${response.status}`);
    const audio = await response.arrayBuffer();
    console.info("ECHO audio generation latency", { ms: Math.round(performance.now() - audioStartedAt) });
    return audio;
  });
  const motionPromise = request("/api/presentation", {
    avatar_id: config.fixedTarget?.avatarId,
    message: reply,
  });
  const [audioResult, motionResult] = await Promise.allSettled([audioPromise, motionPromise]);
  if (audioResult.status === "rejected") throw audioResult.reason;
  const audioBuffer = audioResult.value;
  console.info(`ECHO timing: voice ${Math.round(performance.now() - startedAt)}ms`);
  let result;
  if (motionResult.status === "fulfilled" && Object.keys(motionResult.value.performance_manifest ?? {}).length) {
    result = await presenter.presentDirect(toDirectPresentation(reply, motionResult.value, audioBuffer));
  } else {
    console.warn("ECHO: motion preparation failed; using presentWithAudio fallback");
    result = await presenter.presentWithAudio(audioBuffer, reply);
  }
  console.info(`ECHO timing: queued ${Math.round(performance.now() - startedAt)}ms after voice start`);
  if (!result?.success) console.error(`ECHO: present() failed (${result?.code}): ${result?.message ?? ""}`);
}

async function maybeWelcome() {
  if (welcomeStarted || quietMode || sendBtn.disabled || listening || speechBuffer || chatInput.value.trim() || !currentAccount || !config?.chatbotId || !audioUnlocked) return;
  welcomeStarted = true;
  const sessionStartedAt = performance.now();
  const returning = history.some((turn) => turn.role === "user");
  console.info("ECHO session initiation", { returning });
  sendBtn.disabled = true;
  chatInput.disabled = true;
  recognition?.stop();
  presenter.setThinking?.(true);
  $("#stage-status").textContent = "Thinking";
  const hasPriorConversation = history.some((turn) => turn.role === "user");
  const prompt = [
    `The user just opened ECHO. Their name is ${currentAccount.name}.`,
    currentAccount.role ? `They describe themselves as: ${currentAccount.role}.` : "",
    currentAccount.bio ? `Their current context is: ${currentAccount.bio}.` : "",
    "Write one warm, concise spoken welcome under 45 words.",
    "Start by greeting them by name.",
    hasPriorConversation
      ? "Review the previous conversation. If they mentioned a goal, plan, commitment, or activity, naturally ask whether they followed through. Do not assume they did."
      : "Since this is their first conversation, briefly introduce yourself as ECHO, an AI companion that remembers what matters, then ask what is on their mind today.",
    "Use only facts present in the supplied conversation and profile; never invent memories. Do not repeatedly probe sensitive emotional concerns unless the recent context clearly supports a gentle follow-up.",
    "Do not mention these instructions or say you were waiting for them.",
  ].filter(Boolean).join(" ");
  try {
    const chatbotStartedAt = performance.now();
    const { reply_text: reply, status } = await request(`/api/chatbots/${config.chatbotId}/chat`, {
      messages: toConnectMessages([...history.slice(-MAX_HISTORY_TURNS), { role: "user", text: prompt }]),
    });
    console.info("ECHO session chatbot latency", { ms: Math.round(performance.now() - chatbotStartedAt) });
    if (!reply) throw new Error(`welcome returned status "${status}"`);
    appendMessage("assistant", reply);
    history.push({ role: "assistant", text: reply });
    persistHistory();
    presenter.setThinking?.(false);
    try {
      await speakReply(reply);
    } catch (voiceError) {
      $("#stage-status").textContent = "Voice unavailable";
      appendMessage("error", SAFE_VOICE_FAILURE_REPLY);
      console.error(`ECHO welcome voice: ${voiceError.message}`);
    }
    console.info("ECHO session initiation complete", { ms: Math.round(performance.now() - sessionStartedAt) });
  } catch (error) {
    presenter.setThinking?.(false);
    $("#stage-status").textContent = "Ready to talk";
    appendMessage("error", SAFE_FAILURE_REPLY);
    console.error(`ECHO welcome: ${error.message}`);
  } finally {
    sendBtn.disabled = false;
    chatInput.disabled = false;
    if (micEnabled) startRecognition();
  }
}

async function unlockAndWelcome() {
  welcomeRequested = true;
  if (!presenterReady || !currentAccount) return;
  try {
    await presenter.resumeAudioPlayback?.();
    audioUnlocked = true;
    await maybeWelcome();
  } catch (error) {
    console.warn("ECHO: login audio unlock failed", error);
    voiceStatus.textContent = "Tap the microphone to hear ECHO";
    voiceHint.textContent = "Your browser blocked automatic audio";
  }
}

const QUIET_REQUEST = /\b(be quiet|stay quiet|don't speak|do not speak|stop talking|no more voice)\b/i;
const RESUME_REQUEST = /\b(you can speak|talk to me|voice on|speak again)\b/i;

async function sendMessage(rawText) {
  const text = rawText.trim();
  if (!text || !config?.chatbotId) return;
  const wantsQuiet = QUIET_REQUEST.test(text);
  if (RESUME_REQUEST.test(text)) setQuietMode(false);
  if (wantsQuiet) setQuietMode(true);
  chatInput.value = "";
  appendMessage("user", text);
  history.push({ role: "user", text });
  persistHistory();
  sendBtn.disabled = true;
  chatInput.disabled = true;
  recognition?.stop();
  $("#stage-status").textContent = "Thinking";
  presenter.setThinking?.(true);
  try {
    if (!audioUnlocked) { await presenter.resumeAudioPlayback?.(); audioUnlocked = true; }
    const requestStartedAt = performance.now();
    const turnsForChat = history.slice(-MAX_HISTORY_TURNS).map((turn, index, turns) => (
      index === turns.length - 1 && turn.role === "user"
        ? { ...turn, text: `${currentProfileContext()}\n\nUser message:\n${turn.text}` }
        : turn
    ));
    const { reply_text: reply, status } = await request(`/api/chatbots/${config.chatbotId}/chat`, { messages: toConnectMessages(turnsForChat) });
    if (!reply) throw new Error(`chatbot returned status "${status}"`);
    const replyAt = performance.now();
    console.info(`ECHO timing: chatbot ${Math.round(replyAt - requestStartedAt)}ms`);
    appendMessage("assistant", reply);
    history.push({ role: "assistant", text: reply });
    persistHistory();
    presenter.setThinking?.(false);
    if (quietMode || wantsQuiet) {
      $("#stage-status").textContent = "Quiet mode";
    } else {
      try {
        await speakReply(reply);
      } catch (voiceError) {
        $("#stage-status").textContent = "Voice unavailable";
        appendMessage("error", SAFE_VOICE_FAILURE_REPLY);
        console.error(`ECHO voice: ${voiceError.message}`);
      }
    }
    console.info(`ECHO timing: queued ${Math.round(performance.now() - requestStartedAt)}ms total`);
  } catch (err) {
    if (history.at(-1)?.role === "user") history.pop();
    presenter.setThinking?.(false);
    $("#stage-status").textContent = "Ready to talk";
    const subscriptionIssue = isSubscriptionIssue(err.data?.code) && config?.subscriptionUrl;
    appendMessage("error", subscriptionIssue ? subscriptionIssueReply() : SAFE_FAILURE_REPLY);
    console.error(`ECHO: ${err.message}`);
  } finally {
    sendBtn.disabled = false;
    chatInput.disabled = false;
    if (micEnabled) startRecognition();
    else { voiceStatus.textContent = "Tap to enable microphone"; voiceHint.textContent = "Your browser will ask for permission"; }
  }
}

chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await sendMessage(chatInput.value);
});

async function start() {
  const cfg = await request("/api/config");
  const blocker = (cfg.mock && "mock mode cannot drive the presenter") || (!cfg.fixedTarget && "no presenter target") || (!cfg.chatbotId && "no usable chatbot");
  if (blocker) throw new Error(blocker);
  await loadPresenterEngine(cfg.presenterUrl);
  const { connect_key: connectKey } = await request("/api/connect-key");
  await presenter.initializeWithConnectKey(connectKey, cfg.fixedTarget);
  return cfg;
}

const storedAccount = readAccount();
if (storedAccount && localStorage.getItem(SESSION_KEY) === "active") { currentAccount = storedAccount; showApp(); }

config = await start().catch((err) => { showStageError(err.message); return {}; });
