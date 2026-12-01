const $ = (id) => document.getElementById(id);

const orb = $("orb");
const statusEl = $("status");
const txEl = $("transcript");
const activityEl = $("activity");
const connBadge = $("connBadge");
const talkBtn = $("talk");
const sourceSelect = $("sourceMode");
const providerSelect = $("provider");
const speakToggle = $("speakToggle");
const askForm = $("askForm");
const askInput = $("askInput");

if (new URLSearchParams(location.search).get("desktop") === "1") {
  $("desktopWarning").hidden = false;
}

const SpeechRecognitionClass =
  window.SpeechRecognition || window.webkitSpeechRecognition;

const PROVIDER_LABELS = {
  claude: "Claude Haiku",
  copilot: "GitHub Copilot",
};

/*
  A heard question is sent once the speaker has been silent this long.
  People pause for a second or two in the middle of a question, so a short
  wait answers half a question. The slider in the UI sets it (1-10 seconds).
*/
const DEFAULT_PAUSE_SECONDS = 3;

let speechPauseMs = DEFAULT_PAUSE_SECONDS * 1000;

// Speech-service errors in a row before listening gives up.
const MAX_SPEECH_FAILURES = 3;

// First Chromium version able to transcribe a MediaStreamTrack (a shared tab).
const MIN_CHROMIUM_FOR_TAB_SPEECH = 133;

/*
  Capture mode:

  "meeting" — transcribe the audio of a shared Chrome tab (Google Meet / Teams).
              Only the remote participants are in that stream, so the local
              user's own voice is never captured. Answers are displayed as
              text and nothing is played into the call.

  "mic"     — transcribe the microphone; answers can also be read aloud.

  In both modes the browser turns speech into text. Only text is sent to the
  backend, which answers with the AI model picked in the UI.
*/
let captureMode = "meeting";

let ws = null;
let socketReady = null;

let captureStream = null;
let recognition = null;

let started = false;
let speakEnabled = false;

// Speech heard so far that has not been sent as a question yet.
let heardText = "";
let heardTimer = null;
let interimPending = false;
let speechFailures = 0;
let speechBlocked = false;

// Bubble receiving the answer that is streaming right now.
let agentBubble = null;
let pendingTurns = 0;

// Read-aloud queue.
let ttsBuffer = "";
let ttsPending = 0;
let ttsGeneration = 0;
const ttsUtterances = new Set();


/* -------------------------------------------------------
   UI HELPERS
------------------------------------------------------- */

function setOrb(state) {
  orb.className = "orb " + state;
}

function setStatus(text) {
  statusEl.textContent = text;
}

function setConnection(connected) {
  connBadge.textContent = connected
    ? "● Connected"
    : "● Not connected";

  connBadge.className = connected
    ? "badge live"
    : "badge";
}

function clearEmptyState(container) {
  const empty = container.querySelector(".empty");

  if (empty) {
    empty.remove();
  }
}

function timestamp() {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function startLabel() {
  return captureMode === "meeting"
    ? "🖥 Share meeting tab"
    : "🎙 Start Live Session";
}

function showIdle() {
  if (!started) {
    setOrb("idle");
    setStatus("Ready. Type another question or start a session.");
    return;
  }

  if (speechBlocked) {
    setOrb("idle");
    setStatus("Not listening. Type your question below.");
    return;
  }

  setOrb("listening");

  if (captureMode === "meeting") {
    setStatus("Listening to the shared meeting tab...");
  } else {
    setStatus("Listening for your next question...");
  }
}


/* -------------------------------------------------------
   TRANSCRIPT
------------------------------------------------------- */

function addBubble(role, speaker, text) {
  clearEmptyState(txEl);

  const wrap = document.createElement("div");

  wrap.className = `bubble ${role}`;

  wrap.innerHTML = `
    <div class="meta">
      <span>${escapeHtml(speaker)}</span>

      <span>${timestamp()}</span>
    </div>

    <p></p>
  `;

  wrap.querySelector("p").textContent = text;

  txEl.appendChild(wrap);

  txEl.scrollTop = txEl.scrollHeight;

  return wrap;
}

/*
  The answer arrives as a stream of small text pieces.
  They all go into ONE bubble, exactly as received.
*/
function appendAnswer(text, provider) {
  if (!agentBubble) {
    const label = PROVIDER_LABELS[provider];

    agentBubble = addBubble(
      "agent",
      label ? `DevOps Assistant · ${label}` : "DevOps Assistant",
      ""
    );
  }

  agentBubble.querySelector("p").append(text);

  txEl.scrollTop = txEl.scrollHeight;
}


/* -------------------------------------------------------
   TOOL ACTIVITY
------------------------------------------------------- */

function addActivity(item) {
  clearEmptyState(activityEl);

  const card = document.createElement("div");

  const ok = item.ok !== false;

  card.className = "activity-card";

  const cmd = item.command
    ? `<div class="command">
         ${escapeHtml(item.command)}
       </div>`
    : "";

  const details = item.details
    ? `
      <div
        class="footer-note"
        style="margin-top:10px;"
      >
        ${escapeHtml(item.details)}
      </div>
    `
    : "";

  card.innerHTML = `
    <div class="meta">
      <span>
        ${escapeHtml(
          item.title ||
          item.name ||
          "Tool execution"
        )}
      </span>

      <span>${timestamp()}</span>
    </div>

    <div class="activity-status ${ok ? "" : "error"}">
      ${
        ok
          ? "Read-only tool completed"
          : "Returned an error"
      }
    </div>

    <p style="margin-top:10px;">
      ${escapeHtml(
        item.summary || "Completed"
      )}
    </p>

    ${cmd}

    ${details}
  `;

  activityEl.appendChild(card);

  activityEl.scrollTop =
    activityEl.scrollHeight;
}

function reportError(title, message) {
  addActivity({
    title,
    ok: false,
    summary: message,
  });

  addBubble("agent", "VoiceOps", `⚠ ${message}`);
}


/* -------------------------------------------------------
   READ ANSWERS ALOUD (browser speech synthesis)
------------------------------------------------------- */

function canSpeak() {
  return (
    captureMode !== "meeting" &&
    speakEnabled &&
    "speechSynthesis" in window
  );
}

function speak(text) {
  const clean = text
    .replace(/[*_#`>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!clean) {
    return;
  }

  const generation = ttsGeneration;

  const utterance = new SpeechSynthesisUtterance(clean);

  const done = () => {
    ttsUtterances.delete(utterance);

    /* Ignore callbacks from speech that stopVoice() cancelled. */
    if (generation !== ttsGeneration) {
      return;
    }

    ttsPending = Math.max(0, ttsPending - 1);

    settle();
  };

  utterance.onend = done;
  utterance.onerror = done;

  /* Chrome can drop the callbacks of an utterance nobody references. */
  ttsUtterances.add(utterance);

  ttsPending += 1;

  speechSynthesis.speak(utterance);
}

/*
  Speak sentence by sentence while the answer is still streaming,
  instead of waiting for the whole answer.
*/
function speakAnswer(delta) {
  if (!canSpeak()) {
    return;
  }

  ttsBuffer += delta;

  const cut = Math.max(
    ttsBuffer.lastIndexOf(". "),
    ttsBuffer.lastIndexOf("? "),
    ttsBuffer.lastIndexOf("! "),
    ttsBuffer.lastIndexOf("\n")
  );

  if (cut < 0) {
    return;
  }

  speak(ttsBuffer.slice(0, cut + 1));

  ttsBuffer = ttsBuffer.slice(cut + 1);
}

function flushSpeech() {
  if (canSpeak()) {
    speak(ttsBuffer);
  }

  ttsBuffer = "";
}

function stopVoice() {
  ttsGeneration += 1;
  ttsPending = 0;
  ttsBuffer = "";
  ttsUtterances.clear();

  if ("speechSynthesis" in window) {
    speechSynthesis.cancel();
  }
}


/* -------------------------------------------------------
   SPEECH RECOGNITION (browser speech-to-text)
------------------------------------------------------- */

/*
  While an answer is being read aloud the microphone would hear the
  assistant's own voice and treat it as the next question, so listening
  pauses until the answer has been spoken.
*/
function shouldListen() {
  if (!started || speechBlocked || !SpeechRecognitionClass) {
    return false;
  }

  if (canSpeak() && (ttsPending > 0 || pendingTurns > 0)) {
    return false;
  }

  return true;
}

function syncListening() {
  if (shouldListen()) {
    if (!recognition) {
      startRecognition();
    }
  } else if (recognition) {
    stopRecognition();
  }
}

function settle() {
  syncListening();

  if (pendingTurns === 0 && ttsPending === 0) {
    showIdle();
  }
}

function startRecognition() {
  const rec = new SpeechRecognitionClass();

  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = navigator.language || "en-US";

  rec.onresult = (event) => {
    speechFailures = 0;

    let interim = "";

    for (
      let i = event.resultIndex;
      i < event.results.length;
      i++
    ) {
      const result = event.results[i];
      const text = result[0].transcript.trim();

      if (result.isFinal) {
        heardText += (heardText && text ? " " : "") + text;
      } else {
        interim += " " + text;
      }
    }

    interim = interim.trim();

    interimPending = Boolean(interim);

    if (interimPending && pendingTurns === 0) {
      setStatus(`Hearing: ${interim.slice(-90)}`);
    }

    armHeardTimer();
  };

  rec.onerror = (event) => {
    onSpeechError(event.error);
  };

  /*
    The browser ends recognition by itself now and then, sometimes in the
    middle of a question. Start listening again and let the pause timer
    decide when the question is complete.
  */
  rec.onend = () => {
    if (recognition !== rec) {
      return;
    }

    recognition = null;
    interimPending = false;

    if (heardText) {
      armHeardTimer();
    }

    setTimeout(syncListening, 300);
  };

  recognition = rec;

  try {
    if (captureMode === "meeting") {
      rec.start(captureStream.getAudioTracks()[0]);
    } else {
      rec.start();
    }
  } catch (err) {
    recognition = null;

    blockSpeech(
      `Speech recognition could not start: ${err.message || err}`
    );
  }
}

function stopRecognition() {
  const rec = recognition;

  recognition = null;

  if (!rec) {
    return;
  }

  rec.onresult = null;
  rec.onerror = null;
  rec.onend = null;

  try {
    rec.abort();
  } catch {}
}

function armHeardTimer() {
  clearTimeout(heardTimer);

  heardTimer = setTimeout(() => {

    /* Still mid-sentence: wait for the browser to finalize it. */
    if (interimPending && recognition) {
      armHeardTimer();
      return;
    }

    flushHeard();

  }, speechPauseMs);
}

function flushHeard() {
  clearTimeout(heardTimer);

  const text = heardText.trim();

  heardText = "";

  if (text.length < 3) {
    return;
  }

  sendQuestion(
    text,
    captureMode,
    captureMode === "meeting" ? "Meeting participant" : "You"
  );
}

function onSpeechError(code) {

  /* Silence, or our own stop: recognition simply restarts. */
  if (code === "no-speech" || code === "aborted") {
    return;
  }

  if (code === "not-allowed" || code === "service-not-allowed") {
    blockSpeech(
      captureMode === "meeting"
        ? "The browser blocked speech recognition for the shared tab."
        : "Microphone permission was denied."
    );
    return;
  }

  if (code === "audio-capture") {
    blockSpeech(
      captureMode === "meeting"
        ? "The shared tab has no audio to listen to."
        : "No microphone was detected."
    );
    return;
  }

  if (code === "language-not-supported") {
    blockSpeech(
      `The browser cannot recognize speech in ${navigator.language}.`
    );
    return;
  }

  speechFailures += 1;

  if (speechFailures >= MAX_SPEECH_FAILURES) {
    blockSpeech(
      code === "network"
        ? "The browser's speech service cannot be reached from this network. Microsoft Edge uses a different speech service and may work."
        : `Speech recognition keeps failing (${code}).`
    );
  }
}

function blockSpeech(reason) {
  speechBlocked = true;

  stopRecognition();

  addActivity({
    title: "Speech recognition",
    ok: false,
    summary: `${reason} You can still type questions in the box under the conversation.`,
  });

  showIdle();
}


/* -------------------------------------------------------
   WEBSOCKET CONNECTION
------------------------------------------------------- */

function ensureSocket() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }

  if (socketReady) {
    return socketReady;
  }

  socketReady = new Promise((resolve, reject) => {
    const proto =
      location.protocol === "https:"
        ? "wss"
        : "ws";

    const socket = new WebSocket(
      `${proto}://${location.host}/ws`
    );

    let opened = false;

    ws = socket;

    socket.onopen = () => {
      opened = true;
      socketReady = null;

      setConnection(true);

      resolve();
    };

    socket.onmessage = onServerMessage;

    socket.onerror = (error) => {
      console.error("WebSocket error:", error);
    };

    socket.onclose = () => {
      if (ws !== socket) {
        return;
      }

      ws = null;
      socketReady = null;
      pendingTurns = 0;
      agentBubble = null;

      setConnection(false);

      if (!opened) {
        reject(
          new Error("Could not connect to the VoiceOps server.")
        );
        return;
      }

      if (started) {
        stopSession(
          "Connection dropped. Start the session again to reconnect."
        );
      } else {
        setStatus("Connection dropped.");
        setOrb("idle");
      }
    };
  });

  return socketReady;
}

function closeSocket() {
  const socket = ws;

  ws = null;
  socketReady = null;
  pendingTurns = 0;
  agentBubble = null;

  if (socket) {

    /*
      Detach handlers first so the close does not report
      itself as a dropped connection.
    */

    socket.onclose = null;
    socket.onmessage = null;
    socket.onerror = null;

    try {
      socket.close();
    } catch {}
  }

  setConnection(false);
}

function onServerMessage(evt) {
  if (typeof evt.data !== "string") {
    return;
  }

  let m;

  try {
    m = JSON.parse(evt.data);
  } catch (error) {
    console.error("Invalid WebSocket message:", evt.data);
    return;
  }


  /* A piece of the streamed answer */

  if (m.type === "transcript") {

    if (!agentBubble) {
      setOrb("speaking");

      setStatus(
        canSpeak()
          ? "Assistant is responding. Untick \"Speak answers\" to silence it."
          : "Answer is appearing below."
      );
    }

    appendAnswer(m.text, m.provider);

    speakAnswer(m.text);

    return;
  }


  /*
    Answer finished. Close the current bubble so the next
    question and answer start fresh ones.
  */

  if (m.type === "turn_complete") {

    agentBubble = null;

    pendingTurns = Math.max(0, pendingTurns - 1);

    flushSpeech();

    settle();

    return;
  }


  /* Tool result */

  if (m.type === "tool_result") {
    addActivity(m);
    return;
  }


  /* Error */

  if (m.type === "error") {
    reportError(
      "Application error",
      m.message || "Unknown application error"
    );
  }
}


/* -------------------------------------------------------
   ASK A QUESTION
------------------------------------------------------- */

/*
  `mode` picks the answer style on the backend:
  "meeting" for questions heard on a call, "mic" for the user's own.
*/
async function sendQuestion(text, mode, speaker) {
  addBubble("you", speaker, text);

  /* A new question cuts off anything still being read out. */
  stopVoice();

  try {
    await ensureSocket();
  } catch (err) {
    reportError("Connection error", err.message || String(err));
    return;
  }

  pendingTurns += 1;

  ws.send(
    JSON.stringify({
      type: "user_text",
      text,
      mode,
      provider: providerSelect ? providerSelect.value : "claude",
    })
  );

  setOrb("thinking");

  setStatus(
    mode === "meeting"
      ? "Question heard. Preparing an answer..."
      : "Processing your request..."
  );

  syncListening();
}


/* -------------------------------------------------------
   MEETING TAB CAPTURE
------------------------------------------------------- */

function chromiumMajor() {
  const brands = navigator.userAgentData?.brands || [];

  const chromium = brands.find(
    (item) => item.brand === "Chromium"
  );

  return chromium ? Number(chromium.version) : null;
}

/*
  Capture the audio of a shared browser tab.

  In Chrome the user must pick the "Chrome Tab" option in the picker and
  switch on "Also share tab audio". The resulting stream contains exactly
  what the tab plays — i.e. the remote Meet/Teams participants. The local
  microphone is not part of it, and this function never asks for the
  microphone, so the local user's own voice is never captured.
*/

async function getMeetingStream() {

  if (
    !navigator.mediaDevices?.getDisplayMedia ||
    !SpeechRecognitionClass
  ) {
    throw new Error(
      "This browser cannot listen to a shared tab. Use Chrome or Edge on desktop."
    );
  }

  /*
    Older browsers ignore the tab track and would silently listen to the
    microphone instead, which meeting mode must never do.
  */

  const major = chromiumMajor();

  if (major !== null && major < MIN_CHROMIUM_FOR_TAB_SPEECH) {
    throw new Error(
      "This browser version cannot transcribe a shared tab. Update Chrome or Edge."
    );
  }


  const stream =
    await navigator.mediaDevices.getDisplayMedia({

      /*
        Chrome only offers the "share tab audio" checkbox when video
        is requested too. The video track is never rendered or sent.
      */
      video: true,

      audio: {

        /*
          The tab stream is already clean, processed call audio.
          Browser voice processing would only degrade it.
        */
        echoCancellation: false,

        noiseSuppression: false,

        autoGainControl: false,

      },

    });


  if (!stream.getAudioTracks().length) {

    stream
      .getTracks()
      .forEach((t) => t.stop());

    throw new Error(
      "No tab audio was shared. Re-run and pick the Google Meet / Teams tab " +
      "under \"Chrome Tab\", then turn on \"Also share tab audio\"."
    );
  }


  /*
    The user can end sharing from Chrome's own bar.
  */

  stream
    .getTracks()
    .forEach((track) => {

      track.addEventListener(
        "ended",
        () => stopSession("Tab sharing ended.")
      );

    });


  return stream;
}

function releaseCapture() {
  if (!captureStream) {
    return;
  }

  captureStream
    .getTracks()
    .forEach((track) => {

      try {
        track.stop();
      } catch {}

    });

  captureStream = null;
}


/* -------------------------------------------------------
   START LIVE SESSION
------------------------------------------------------- */

async function go() {

  if (started) {
    stopSession();
    return;
  }

  captureMode =
    sourceSelect && sourceSelect.value === "mic"
      ? "mic"
      : "meeting";

  talkBtn.disabled = true;

  if (sourceSelect) {
    sourceSelect.disabled = true;
  }

  talkBtn.textContent =
    "Initializing...";

  setStatus(
    captureMode === "meeting"
      ? "Pick the Google Meet / Teams tab and enable \"Also share tab audio\"..."
      : "Starting the session..."
  );

  setOrb("thinking");


  try {

    if (captureMode === "meeting") {
      captureStream = await getMeetingStream();
    }

    await ensureSocket();

  } catch (err) {

    releaseCapture();

    talkBtn.disabled = false;

    if (sourceSelect) {
      sourceSelect.disabled = false;
    }

    talkBtn.textContent = startLabel();

    setOrb("idle");

    setStatus(
      err.name === "NotAllowedError"
        ? "Tab sharing was cancelled or denied."
        : "Could not start the live session. Check tool activity below."
    );

    addActivity({
      title: "Startup error",
      ok: false,
      summary: err.message || String(err),
    });

    console.error("Startup error:", err);

    return;
  }


  started = true;
  speechBlocked = false;
  speechFailures = 0;
  heardText = "";

  talkBtn.disabled = false;
  talkBtn.textContent = "⏹ Stop session";

  if (sourceSelect) {
    sourceSelect.disabled = false;
  }

  if (!SpeechRecognitionClass) {
    blockSpeech(
      "This browser has no speech recognition. Use Chrome or Edge to talk to the assistant."
    );
    return;
  }

  syncListening();

  showIdle();
}


/* -------------------------------------------------------
   STOP SESSION
------------------------------------------------------- */

function stopSession(message = "Session stopped.") {

  if (!started) {
    return;
  }

  started = false;

  stopRecognition();

  clearTimeout(heardTimer);

  heardText = "";
  interimPending = false;

  stopVoice();

  releaseCapture();

  closeSocket();

  setOrb("idle");

  setStatus(message);

  talkBtn.disabled = false;

  talkBtn.textContent = startLabel();

  if (sourceSelect) {
    sourceSelect.disabled = false;
  }
}


/* -------------------------------------------------------
   START BUTTON
------------------------------------------------------- */

talkBtn.addEventListener(
  "click",
  () => go()
);


/* -------------------------------------------------------
   CAPTURE SOURCE SELECTOR
------------------------------------------------------- */

if (sourceSelect) {

  const applySourceLabel = () => {

    const meeting =
      sourceSelect.value !== "mic";

    captureMode = meeting
      ? "meeting"
      : "mic";

    if (speakToggle) {
      if (meeting) {
        speakToggle.checked = false;
        speakToggle.disabled = true;
      } else {
        speakToggle.disabled = false;
        speakToggle.checked = true;
      }

      speakEnabled = speakToggle.checked;
    }

    talkBtn.textContent = startLabel();

    setStatus(
      meeting
        ? "Meeting mode: only the shared tab is heard. Your microphone is never used."
        : "Microphone mode: the assistant hears you and can read answers aloud."
    );
  };

  sourceSelect.addEventListener(
    "change",
    async () => {
      const wasRunning = started;

      if (wasRunning) {
        stopSession();
      }

      applySourceLabel();

      if (wasRunning) {
        setStatus(
          "Switching source and reconnecting..."
        );

        await go();
      }
    }
  );

  applySourceLabel();
}

if (speakToggle) {
  speakToggle.addEventListener(
    "change",
    () => {
      speakEnabled = Boolean(speakToggle.checked);

      if (!speakEnabled) {
        stopVoice();

        setStatus(
          "Speak is off. Answers will be shown as text only."
        );
      }

      syncListening();
    }
  );

  speakEnabled = Boolean(speakToggle.checked);
}


/* -------------------------------------------------------
   WAIT-AFTER-SPEECH SLIDER
------------------------------------------------------- */

const pauseRange = $("pauseRange");
const pauseValue = $("pauseValue");

if (pauseRange) {

  const applyPause = () => {
    const seconds = Math.min(
      10,
      Math.max(1, Number(pauseRange.value) || DEFAULT_PAUSE_SECONDS)
    );

    speechPauseMs = seconds * 1000;

    if (pauseValue) {
      pauseValue.textContent = String(seconds);
    }
  };

  /* Remember the setting between visits. */

  try {
    const saved = localStorage.getItem("voiceops.pauseSeconds");

    if (saved) {
      pauseRange.value = saved;
    }
  } catch {}

  pauseRange.addEventListener(
    "input",
    () => {
      applyPause();

      try {
        localStorage.setItem(
          "voiceops.pauseSeconds",
          pauseRange.value
        );
      } catch {}
    }
  );

  applyPause();
}


/* -------------------------------------------------------
   AI MODEL SELECTOR
------------------------------------------------------- */

if (providerSelect) {
  providerSelect.addEventListener(
    "change",
    () => {
      setStatus(
        `${PROVIDER_LABELS[providerSelect.value]} will answer the next question.`
      );
    }
  );
}


/* -------------------------------------------------------
   TYPED QUESTIONS AND SUGGESTED PROMPTS
------------------------------------------------------- */

if (askForm) {
  askForm.addEventListener(
    "submit",
    (event) => {
      event.preventDefault();

      const text = askInput.value.trim();

      if (!text) {
        return;
      }

      askInput.value = "";

      sendQuestion(text, "mic", "You");
    }
  );
}

document
  .querySelectorAll(".chip")
  .forEach((btn) => {

    btn.addEventListener(
      "click",
      () => {
        sendQuestion(btn.dataset.prompt, "mic", "You");
      }
    );

  });
