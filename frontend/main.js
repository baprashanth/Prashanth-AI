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

if (new URLSearchParams(location.search).get("protected") === "1") {
  $("protectedWarning").hidden = false;
}

const SpeechRecognitionClass =
  window.SpeechRecognition || window.webkitSpeechRecognition;

const PROVIDER_LABELS = {
  groq: "Groq",
  gemini: "Gemini",
};

/*
  When a heard question is sent, in milliseconds.

  quiet      — no new words for this long: the speaker has stopped, so the
               question goes out with the words heard so far. This does not
               wait for the browser to finalize the sentence, which alone
               can take a second or more.
  afterFinal — the browser itself marked the sentence as finished.

  On a call people pause mid-question, so meeting mode waits a little longer
  than the microphone, where you are the one asking.
*/
const SEND_AFTER_MS = {
  mic: { quiet: 700, afterFinal: 250 },
  meeting: { quiet: 1500, afterFinal: 1200 },
};

// Delay before listening again after the recognizer was reset on purpose.
const QUICK_RESTART_MS = 100;
const RESTART_MS = 300;

/*
  Finding speech in the recorded audio (used when the backend does the
  speech-to-text). Levels are 0..1, where 1 is the loudest possible sound.
*/
const SPEECH_RATE = 16000;          // samples per second sent for transcription
const VOICE_MIN_LEVEL = 0.012;      // quieter than this is never speech
const VOICE_OVER_NOISE = 3;         // speech is this many times the room noise
const VOICE_START_MS = 90;          // this much continuous sound starts a question
const VOICE_MIN_MS = 300;           // clips with less speech than this are dropped
const CLIP_LEAD_MS = 400;           // audio kept from before the first word
const CLIP_TAIL_MS = 250;           // silence kept after the last word
const CLIP_MAX_MS = 60000;          // a question is cut and sent at this length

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

/*
  Who turns speech into text:

  "server"  — the page records each spoken question and the backend sends it
              to the speech-to-text model set in .env. Quick, and good with
              technical words.
  "browser" — the browser's own speech recognition; used when the backend
              has no speech-to-text configured, or when it fails.
*/
let speechEngine = "browser";

// Audio capture and speech detection for the "server" engine.
let listener = null;

// Bumped when a session starts or stops, so late results are discarded.
let sessionGeneration = 0;

// Recorded questions are transcribed one after another, in order.
let transcribeChain = Promise.resolve();
let transcribeFailures = 0;

let started = false;
let speakEnabled = false;

// Speech heard so far that has not been sent as a question yet.
let heardText = "";
let heardTimer = null;

// Words of the sentence in progress that the browser has not finalized yet.
let interimText = "";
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

  agentBubble.rawText = (agentBubble.rawText || "") + text;

  agentBubble.querySelector("p").textContent =
    tidyAnswer(agentBubble.rawText);

  txEl.scrollTop = txEl.scrollHeight;
}

/*
  The panel shows plain text, so Markdown markup a model adds anyway
  (bold stars, code backticks, heading hashes) is taken out.
*/
function tidyAnswer(text) {
  return text
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/^#{1,6}\s+/gm, "");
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

const protectedBrowser = $("protectedBrowser");
if (protectedBrowser) {
  protectedBrowser.addEventListener("click", async () => {
    protectedBrowser.disabled = true;
    try {
      const response = await fetch("/api/protected-browser", { method: "POST" });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.error || "Could not open protected Chrome.");
      }
      addActivity({
        title: "Protected Chrome",
        summary: "A separate window was opened. This browser window is not protected. Test the new window before sharing.",
      });
    } catch (error) {
      reportError("Protected Chrome", error.message || String(error));
    } finally {
      protectedBrowser.disabled = false;
    }
  });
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
  if (!started || speechBlocked) {
    return false;
  }

  if (speechEngine === "browser" && !SpeechRecognitionClass) {
    return false;
  }

  if (canSpeak() && (ttsPending > 0 || pendingTurns > 0)) {
    return false;
  }

  return true;
}

function syncListening() {
  if (speechEngine === "server") {
    if (listener) {
      setListenerPaused(!shouldListen());
    }

    return;
  }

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

    if (!heardText && !interimText) {
      warmBackend();
    }

    let interim = "";
    let gotFinal = false;

    for (
      let i = event.resultIndex;
      i < event.results.length;
      i++
    ) {
      const result = event.results[i];
      const text = result[0].transcript.trim();

      if (result.isFinal) {
        heardText += (heardText && text ? " " : "") + text;
        gotFinal = gotFinal || Boolean(text);
      } else {
        interim += " " + text;
      }
    }

    interimText = interim.trim();

    if (interimText && pendingTurns === 0) {
      setStatus(`Hearing: ${interimText.slice(-90)}`);
    }

    const wait = SEND_AFTER_MS[captureMode];

    armHeardTimer(
      gotFinal && !interimText ? wait.afterFinal : wait.quiet
    );
  };

  rec.onerror = (event) => {
    onSpeechError(event.error);
  };

  /*
    The browser ends recognition by itself now and then, sometimes in the
    middle of a question. Keep the words heard so far, start listening
    again and let the timer decide when the question is complete.
  */
  rec.onend = () => {
    if (recognition !== rec) {
      return;
    }

    recognition = null;

    if (interimText) {
      heardText += (heardText ? " " : "") + interimText;
      interimText = "";
    }

    if (heardText) {
      armHeardTimer(SEND_AFTER_MS[captureMode].quiet);
    }

    setTimeout(
      syncListening,
      rec.wasReset ? QUICK_RESTART_MS : RESTART_MS
    );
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

/*
  Throw away the sentence the recognizer is still working on. Its words
  have just been sent, and without this the browser would deliver the same
  sentence again a moment later as a "final" result. Listening restarts
  from onend.
*/
function resetRecognition() {
  const rec = recognition;

  if (!rec) {
    return;
  }

  rec.onresult = null;
  rec.wasReset = true;

  try {
    rec.abort();
  } catch {}
}

function armHeardTimer(delayMs) {
  clearTimeout(heardTimer);

  heardTimer = setTimeout(flushHeard, delayMs);
}

function flushHeard() {
  clearTimeout(heardTimer);

  const usedInterim = Boolean(interimText);

  const text = fixTechTerms(
    `${heardText} ${interimText}`.replace(/\s+/g, " ").trim()
  );

  heardText = "";
  interimText = "";

  if (usedInterim) {
    resetRecognition();
  }

  if (text.length < 3) {
    return;
  }

  sendQuestion(
    text,
    captureMode,
    captureMode === "meeting" ? "Meeting participant" : "You"
  );
}


/* -------------------------------------------------------
   RECORDED SPEECH (backend speech-to-text)
------------------------------------------------------- */

/*
  Tell the backend a question is on its way, so it opens its connections
  to the AI services while the question is still being spoken.
*/
function warmBackend() {
  fetch("/api/warm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: providerSelect ? providerSelect.value : "groq",
    }),
  }).catch(() => {});
}

/*
  Ask the backend whether it has a speech-to-text model. Without one the
  browser's own speech recognition does the job.
*/
async function pickSpeechEngine() {
  if (!window.AudioWorkletNode || !navigator.mediaDevices) {
    return "browser";
  }

  try {
    const response = await fetch("/api/health", { cache: "no-store" });
    const health = await response.json();

    return health.speech && health.speech.configured
      ? "server"
      : "browser";
  } catch {
    return "browser";
  }
}

/*
  Start capturing audio: the microphone, or in meeting mode the audio of
  the shared tab. Nothing is played back; the audio only feeds the speech
  detector below.
*/
async function startListener() {
  let stream = null;
  let ownsStream = false;

  if (captureMode === "meeting") {
    stream = new MediaStream(captureStream.getAudioTracks());
  } else {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    ownsStream = true;
  }

  let context = null;

  try {
    try {
      context = new AudioContext({ sampleRate: SPEECH_RATE });
    } catch {
      context = new AudioContext();
    }

    await context.audioWorklet.addModule("/pcm-processor.js");

    const source = context.createMediaStreamSource(stream);

    const node = new AudioWorkletNode(context, "pcm-processor", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });

    /* The graph must end at the speakers to run, so it ends muted. */
    const mute = context.createGain();

    mute.gain.value = 0;

    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);

    const created = {
      context,
      stream,
      ownsStream,
      nodes: [source, node, mute],
      rate: context.sampleRate,
      paused: true,
      noise: VOICE_MIN_LEVEL / VOICE_OVER_NOISE,
      inSpeech: false,
      loudMs: 0,
      voicedMs: 0,
      quietMs: 0,
      lead: [],
      leadMs: 0,
      clip: [],
      clipMs: 0,
    };

    node.port.onmessage = (event) => {
      if (listener === created) {
        onAudioBlock(created, event.data);
      }
    };

    listener = created;

    await context.resume();
  } catch (err) {
    listener = null;

    if (ownsStream) {
      stream.getTracks().forEach((track) => track.stop());
    }

    if (context) {
      context.close().catch(() => {});
    }

    throw err;
  }
}

function stopListener() {
  const current = listener;

  listener = null;

  if (!current) {
    return;
  }

  current.nodes.forEach((node) => {
    try {
      node.disconnect();
    } catch {}
  });

  /* The shared tab's tracks belong to releaseCapture(). */
  if (current.ownsStream) {
    current.stream.getTracks().forEach((track) => track.stop());
  }

  current.context.close().catch(() => {});
}

function resetSpeechState(state) {
  state.inSpeech = false;
  state.loudMs = 0;
  state.voicedMs = 0;
  state.quietMs = 0;
  state.lead = [];
  state.leadMs = 0;
  state.clip = [];
  state.clipMs = 0;
}

function setListenerPaused(paused) {
  if (!listener || listener.paused === paused) {
    return;
  }

  listener.paused = paused;

  resetSpeechState(listener);
}

/*
  Called for every small block of captured audio. Decides where a spoken
  question starts and where it ends, then sends the recording off.
*/
function onAudioBlock(state, samples) {
  if (state.paused) {
    return;
  }

  const blockMs = (samples.length / state.rate) * 1000;

  let sum = 0;

  const pcm = new Int16Array(samples.length);

  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));

    sum += value * value;
    pcm[i] = value * 32767;
  }

  const level = Math.sqrt(sum / samples.length);

  const threshold = Math.max(
    VOICE_MIN_LEVEL,
    state.noise * VOICE_OVER_NOISE
  );

  if (!state.inSpeech) {

    /* Keep a little audio from before the first word. */
    state.lead.push(pcm);
    state.leadMs += blockMs;

    while (state.leadMs - (state.lead[0].length / state.rate) * 1000 >= CLIP_LEAD_MS) {
      state.leadMs -= (state.lead.shift().length / state.rate) * 1000;
    }

    if (level > threshold) {
      state.loudMs += blockMs;
    } else {
      state.loudMs = 0;

      /* Follow the room noise while nobody is speaking. */
      state.noise = state.noise * 0.95 + level * 0.05;
    }

    if (state.loudMs >= VOICE_START_MS) {
      state.inSpeech = true;
      state.clip = state.lead;
      state.clipMs = state.leadMs;
      state.voicedMs = state.loudMs;
      state.quietMs = 0;
      state.lead = [];
      state.leadMs = 0;

      warmBackend();

      if (pendingTurns === 0) {
        setOrb("listening");

        setStatus(
          captureMode === "meeting"
            ? "Hearing the speaker..."
            : "Hearing you..."
        );
      }
    }

    return;
  }

  state.clip.push(pcm);
  state.clipMs += blockMs;

  /* Once speaking, softer sounds still count as part of the sentence. */
  if (level > threshold * 0.6) {
    state.voicedMs += blockMs;
    state.quietMs = 0;
  } else {
    state.quietMs += blockMs;
  }

  if (
    state.quietMs >= SEND_AFTER_MS[captureMode].quiet ||
    state.clipMs >= CLIP_MAX_MS
  ) {
    finishSpokenQuestion(state);
  }
}

function finishSpokenQuestion(state) {
  const blocks = state.clip;
  const voicedMs = state.voicedMs;

  /* Drop most of the silence that ended the question. */
  let extraMs = state.quietMs - CLIP_TAIL_MS;

  while (blocks.length > 1) {
    const lastMs = (blocks[blocks.length - 1].length / state.rate) * 1000;

    if (extraMs < lastMs) {
      break;
    }

    blocks.pop();
    extraMs -= lastMs;
  }

  resetSpeechState(state);

  /* A cough or a click, not a question. */
  if (voicedMs < VOICE_MIN_MS) {
    if (pendingTurns === 0) {
      showIdle();
    }

    return;
  }

  queueTranscription(
    encodeWav(blocks, state.rate),
    captureMode,
    sessionGeneration
  );
}

function encodeWav(blocks, rate) {
  const sampleCount = blocks.reduce(
    (total, block) => total + block.length,
    0
  );

  const view = new DataView(new ArrayBuffer(44 + sampleCount * 2));

  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeText(0, "RIFF");
  view.setUint32(4, 36 + sampleCount * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);          // size of the format block
  view.setUint16(20, 1, true);           // uncompressed PCM
  view.setUint16(22, 1, true);           // one channel
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);    // bytes per second
  view.setUint16(32, 2, true);           // bytes per sample
  view.setUint16(34, 16, true);          // bits per sample
  writeText(36, "data");
  view.setUint32(40, sampleCount * 2, true);

  let offset = 44;

  for (const block of blocks) {
    for (let i = 0; i < block.length; i++) {
      view.setInt16(offset, block[i], true);
      offset += 2;
    }
  }

  return new Blob([view], { type: "audio/wav" });
}

function queueTranscription(wav, mode, generation) {
  if (pendingTurns === 0) {
    setOrb("thinking");
    setStatus("Got it. Writing down the question...");
  }

  transcribeChain = transcribeChain
    .then(() => transcribeQuestion(wav, mode, generation))
    .catch((err) => console.error("Transcription error:", err));
}

async function transcribeQuestion(wav, mode, generation) {
  let text = "";
  let failure = "";
  let permanent = false;

  try {
    const response = await fetch("/api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wav,
    });

    const reply = await response.json();

    if (response.ok) {
      text = fixTechTerms(String(reply.text || "").trim());
    } else {
      failure = reply.error || `HTTP ${response.status}`;
      permanent = Boolean(reply.permanent);
    }
  } catch (err) {
    failure = err.message || String(err);
  }

  /* The session ended, or a new one began, while this was in flight. */
  if (generation !== sessionGeneration) {
    return;
  }

  if (failure) {
    transcribeFailures += 1;

    /* A wrong setting, or failing again and again: stop trying. */
    if (permanent || transcribeFailures >= MAX_SPEECH_FAILURES) {
      fallBackToBrowserSpeech(failure);
      return;
    }

    addActivity({
      title: "Speech recognition",
      ok: false,
      summary: `That question was not transcribed: ${failure} Please say it again.`,
    });

    if (pendingTurns === 0) {
      showIdle();
    }

    return;
  }

  transcribeFailures = 0;

  if (text.length < 3) {
    if (pendingTurns === 0) {
      showIdle();
    }

    return;
  }

  await sendQuestion(
    text,
    mode,
    mode === "meeting" ? "Meeting participant" : "You"
  );
}

/*
  The backend could not transcribe. Carry on with the browser's own speech
  recognition where it is able to do the job.
*/
function fallBackToBrowserSpeech(reason) {
  stopListener();

  speechEngine = "browser";

  const major = chromiumMajor();

  const browserCanListen =
    Boolean(SpeechRecognitionClass) &&
    (
      captureMode !== "meeting" ||
      major === null ||
      major >= MIN_CHROMIUM_FOR_TAB_SPEECH
    );

  if (!browserCanListen) {
    blockSpeech(`Speech-to-text failed: ${reason}`);
    return;
  }

  addActivity({
    title: "Speech recognition",
    ok: false,
    summary: `Speech-to-text failed: ${reason} Using the browser's speech recognition instead.`,
  });

  syncListening();

  if (pendingTurns === 0) {
    showIdle();
  }
}


/* -------------------------------------------------------
   DEVOPS VOCABULARY
------------------------------------------------------- */

/*
  General speech recognition does not know DevOps vocabulary and writes
  what the words sound like ("cube control", "engine x", "terror form").
  These rewrites put the usual mishearings right before the question is
  shown and sent. Each entry is [pattern, replacement].
*/
const plural = (word) => (match) =>
  /s$/i.test(match) ? `${word}s` : word;

const TECH_TERMS = [

  /* Kubernetes */
  [/\b(?:cube|kube|cubes)\s*(?:control|ctl|cuddle|cuttle|c\s*t\s*l)\b/gi, "kubectl"],
  [/\b(?:cuban\s*(?:et+[ie]s|eight+ies|80'?s)|cooper\s*net+[ie]s|kuber\s*net+[ie]s|cube\s*er\s*net+[ie]s|kubernet[ie]?s|kubernete's)\b/gi, "Kubernetes"],
  [/\bk\s*8\s*s\b/gi, "Kubernetes"],
  [/\b(?:cube|kube)\s*let\b/gi, "kubelet"],
  [/\b(?:cube|kube)\s*proxy\b/gi, "kube-proxy"],
  [/\b(?:cube|kube)\s*(?:adm|a\s*d\s*m|admin)\b/gi, "kubeadm"],
  [/\b(?:cube|kube)\s*config\b/gi, "kubeconfig"],
  [/\bmini\s*(?:cube|kube)\b/gi, "Minikube"],
  [/\bcrash\s*loop\s*back\s*off\b/gi, "CrashLoopBackOff"],
  [/\bimage\s*pull\s*back\s*off\b/gi, "ImagePullBackOff"],
  [/\bo\s*o\s*m\s*killed\b/gi, "OOMKilled"],
  [/\bconfig\s*maps?\b/gi, plural("ConfigMap")],
  [/\bstateful\s*sets?\b/gi, plural("StatefulSet")],
  [/\b(?:daemon|demon)\s*sets?\b/gi, plural("DaemonSet")],
  [/\breplica\s*sets?\b/gi, plural("ReplicaSet")],
  [/\bcron\s*jobs?\b/gi, plural("CronJob")],
  [/\bname\s*spaces?\b/gi, plural("namespace")],
  [/\bnode\s*port\b/gi, "NodePort"],
  [/\bcluster\s*ip\b/gi, "ClusterIP"],
  [/\b(?:in\s*gress|ingres|in\s*grace(?!\s+period))\b/gi, "Ingress"],
  [/\b(?:e\s*t\s*c\s*d|et\s*cd|etc\s*d)\b/gi, "etcd"],
  [/\bhelm\s*charts?\b/gi, plural("Helm chart")],
  [/\bh\s*p\s*a\b/gi, "HPA"],
  [/\bp\s*v\s*c\b/gi, "PVC"],
  [/\b(?:is\s*tio|east\s*io|istio)\b/gi, "Istio"],
  [/\b(kubernetes|running|pending|failed|failing|static|multiple|init|new|old|healthy|unhealthy)\s+pots?\b/gi,
    (match, before) => `${before} ${/s$/i.test(match) ? "pods" : "pod"}`],
  [/\bpots?(?=\s+(?:is|are|status|stuck|crash|crashes|crashing|fails?|failed|failing|pending|restarts?|restarting|logs?|spec|template|eviction|evicted|scheduling|affinity|disruption)\b)/gi,
    plural("pod")],

  /* Containers */
  [/\bdoc(?:tor|ker)\s*(file|compose|hub|images?|containers?|swarm|daemon|registry|volumes?|networks?|build|engine)\b/gi, "Docker $1"],
  [/\bDocker file\b/gi, "Dockerfile"],

  /* CI/CD and delivery */
  [/\b(?:jen\s*kins|jenkin)\b/gi, "Jenkins"],
  [/\bjenkins\s*file\b/gi, "Jenkinsfile"],
  [/\bgit\s*hub\b/gi, "GitHub"],
  [/\bgit\s*lab\b/gi, "GitLab"],
  [/\bgit\s*ops\b/gi, "GitOps"],
  [/\b(?:c\s*i\s*(?:\/|and)?\s*c\s*d|see\s*i\s*see\s*d)\b/gi, "CI/CD"],
  [/\bargo\s*(?:c\s*d|city|seedy)\b/gi, "Argo CD"],
  [/\bsonar\s*(?:cube|qube|queue)\b/gi, "SonarQube"],
  [/\bblue\s*green\b/gi, "blue-green"],
  [/\bdev\s*sec\s*ops\b/gi, "DevSecOps"],
  [/\bdev\s*ops\b/gi, "DevOps"],

  /* Infrastructure as code and configuration */
  [/\b(?:terr?a|terror)\s*form\b/gi, "Terraform"],
  [/\b(?:and\s*symbol|ansi\s*ble|ansible)\b/gi, "Ansible"],
  [/\banswerable(?=\s+(?:playbooks?|roles?|inventory|tower|vault|galaxy|modules?)\b)/gi, "Ansible"],
  [/\b(?:yam+[ae]l|ya\s*ml|y\s*a\s*m\s*l)\b/gi, "YAML"],

  /* Monitoring */
  [/\b(?:pro\s*me\s*the\s*us|promethius|prometheus)\b/gi, "Prometheus"],
  [/\b(?:graph\s*an+a|gra\s*fauna|graf+ana)\b/gi, "Grafana"],

  /* Cloud */
  [/\b(?:e\s*c\s*2|ec\s*two|easy\s*(?:two|2))\b/gi, "EC2"],
  [/(?<![\w'’])s\s*(?:3|three)\b/gi, "S3"],
  [/(?<![\w'’])e\s*k\s*s\b/gi, "EKS"],
  [/\b(?:a\s+k\s+s|aks)\b/gi, "AKS"],
  [/\bg\s*k\s*e\b/gi, "GKE"],
  [/\bv\s*p\s*c\b/gi, "VPC"],
  [/\bi\s*a\s*m\s+(roles?|polic(?:y|ies))\b/gi, "IAM $1"],

  /* Linux and web servers */
  [/\b(?:lennox|line\s*ux|linux)\b/gi, "Linux"],
  [/\b(?:engine\s*x|n\s*g\s*i\s*n\s*x)\b/gi, "NGINX"],
  [/\bpseudo(?=\s+(?:access|users?|commands?|permissions?|privileges?|rights|su)\b)/gi, "sudo"],
];

function fixTechTerms(text) {
  let fixed = text;

  for (const [pattern, replacement] of TECH_TERMS) {
    fixed = fixed.replace(pattern, replacement);
  }

  return fixed;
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
  stopListener();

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
      provider: providerSelect ? providerSelect.value : "groq",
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
    (speechEngine === "browser" && !SpeechRecognitionClass)
  ) {
    throw new Error(
      "This browser cannot listen to a shared tab. Use Chrome or Edge on desktop."
    );
  }

  /*
    Browser speech recognition only: older browsers ignore the tab track
    and would silently listen to the microphone instead, which meeting
    mode must never do.
  */

  const major = chromiumMajor();

  if (
    speechEngine === "browser" &&
    major !== null &&
    major < MIN_CHROMIUM_FOR_TAB_SPEECH
  ) {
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


  sessionGeneration += 1;

  try {

    speechEngine = await pickSpeechEngine();

    if (captureMode === "meeting") {
      captureStream = await getMeetingStream();
    }

    await ensureSocket();

    if (speechEngine === "server") {
      await startListener();
    }

  } catch (err) {

    stopListener();

    releaseCapture();

    talkBtn.disabled = false;

    if (sourceSelect) {
      sourceSelect.disabled = false;
    }

    talkBtn.textContent = startLabel();

    setOrb("idle");

    let problem = "Could not start the live session. Check tool activity below.";

    if (err.name === "NotAllowedError") {
      problem = captureMode === "meeting"
        ? "Tab sharing was cancelled or denied."
        : "Microphone permission was denied.";
    } else if (err.name === "NotFoundError" && captureMode !== "meeting") {
      problem = "No microphone was detected.";
    }

    setStatus(problem);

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
  transcribeFailures = 0;
  heardText = "";

  talkBtn.disabled = false;
  talkBtn.textContent = "⏹ Stop session";

  if (sourceSelect) {
    sourceSelect.disabled = false;
  }

  if (speechEngine === "browser" && !SpeechRecognitionClass) {
    blockSpeech(
      "This browser has no speech recognition. Use Chrome or Edge to talk to the assistant."
    );
    return;
  }

  warmBackend();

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

  sessionGeneration += 1;

  stopRecognition();

  stopListener();

  clearTimeout(heardTimer);

  heardText = "";
  interimText = "";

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


/* The wait-after-speech slider is gone; drop its saved setting. */

try {
  localStorage.removeItem("voiceops.pauseSeconds");
} catch {}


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
