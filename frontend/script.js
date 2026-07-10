"use strict";

/* ==========================================================================
   DraftingBoard — Client Application
   Handles: landing/join flow, WebSocket lifecycle + reconnection, canvas
   drawing (pen/eraser), stroke history replay, undo/redo, presence,
   live remote cursors, room code sharing, and PNG export.
   ========================================================================== */


/* ----------------------------- Configuration ----------------------------- */
// Force the frontend to connect directly to your local Python backend
const API_BASE = "http://127.0.0.1:8000"; // 
const WS_BASE = "ws://127.0.0.1:8000";   // 

const CURSOR_THROTTLE_MS = 40;
const TOAST_DURATION_MS = 3200;
const MAX_RECONNECT_DELAY_MS = 15000;
const PING_INTERVAL_MS = 25000;



/* --------------------------------- State ---------------------------------- */

const state = {
  ws: null,
  clientId: null,
  username: null,
  color: null,
  roomId: null,

  tool: "pen",
  strokeColor: "#1c1d21",
  strokeWidth: 4,

  isDrawing: false,
  currentStroke: null,

  boardStrokes: [],
  strokeIdSet: new Set(),

  myStrokeIds: [],
  myRedoStack: [],

  users: new Map(), // userId -> { userId, username, color }
  remoteCursorEls: new Map(), // userId -> DOM element

  connectionState: "disconnected", // 'connecting' | 'connected' | 'disconnected'
  reconnectAttempts: 0,
  reconnectTimer: null,
  pingTimer: null,
  intentionalClose: false,
  hadDisconnected: false,

  canvasCssWidth: 0,
  canvasCssHeight: 0,
  resizeRaf: null,
};

/* -------------------------------- DOM refs -------------------------------- */

const landingScreen = document.getElementById("landing-screen");
const joinForm = document.getElementById("join-form");
const usernameInput = document.getElementById("username-input");
const joinRoomField = document.getElementById("join-room-field");
const roomCodeInput = document.getElementById("room-code-input");
const joinTabs = Array.from(document.querySelectorAll(".join-tab"));
const joinSubmit = document.getElementById("join-submit");
const joinSubmitLabel = document.getElementById("join-submit-label");
const joinSpinner = document.getElementById("join-spinner");
const landingError = document.getElementById("landing-error");

const boardScreen = document.getElementById("board-screen");
const roomCodeBtn = document.getElementById("room-code-btn");
const roomCodeText = document.getElementById("room-code-text");
const connectionDot = document.getElementById("connection-dot");
const connectionText = document.getElementById("connection-text");
const presenceStack = document.getElementById("presence-stack");
const presenceToggle = document.getElementById("presence-toggle");
const exportBtn = document.getElementById("export-btn");

const toolGroup = document.querySelector(".tool-group");
const toolIndicator = document.getElementById("tool-indicator");
const toolButtons = Array.from(document.querySelectorAll(".tool-btn"));
const colorGroup = document.querySelector(".color-group");
const colorSwatches = Array.from(document.querySelectorAll(".color-swatch[data-color]"));
const customColorInput = document.getElementById("custom-color-input");
const widthSlider = document.getElementById("width-slider");
const widthValue = document.getElementById("width-value");
const undoBtn = document.getElementById("undo-btn");
const redoBtn = document.getElementById("redo-btn");
const clearBtn = document.getElementById("clear-btn");

const canvasWrap = document.querySelector(".canvas-wrap");
const canvas = document.getElementById("board-canvas");
const ctx = canvas.getContext("2d");
const cursorLayer = document.getElementById("cursor-layer");
const emptyHint = document.getElementById("empty-hint");
const toastEl = document.getElementById("toast");

const presencePanel = document.getElementById("presence-panel");
const presenceClose = document.getElementById("presence-close");
const presenceList = document.getElementById("presence-list");

/* -------------------------------- Utilities -------------------------------- */

function generateId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getInitials(name) {
  const trimmed = (name || "").trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

let toastTimer = null;
function showToast(message, isError = false) {
  toastEl.textContent = message;
  toastEl.classList.remove("hidden");
  toastEl.style.background = isError ? "var(--rose)" : "var(--ink)";
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.add("hidden");
  }, TOAST_DURATION_MS);
}

/* ============================================================================
   LANDING SCREEN
   ============================================================================ */

let landingMode = "create"; // 'create' | 'join'

joinTabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    landingMode = tab.dataset.mode;
    joinTabs.forEach((t) => {
      t.classList.toggle("active", t === tab);
      t.setAttribute("aria-selected", t === tab ? "true" : "false");
    });
    joinRoomField.classList.toggle("hidden", landingMode !== "join");
    joinSubmitLabel.textContent = landingMode === "join" ? "Join board" : "Start drawing";
    landingError.classList.add("hidden");
  });
});

function setLandingLoading(isLoading) {
  joinSubmit.disabled = isLoading;
  joinSpinner.classList.toggle("hidden", !isLoading);
  joinSubmitLabel.classList.toggle("hidden", isLoading);
}

function showLandingError(message) {
  landingError.textContent = message;
  landingError.classList.remove("hidden");
}

joinForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  landingError.classList.add("hidden");

  const username = usernameInput.value.trim().slice(0, 24);

  if (landingMode === "create") {
    setLandingLoading(true);
    try {
      const response = await fetch(`${API_BASE}/api/rooms`, { method: "POST" });
      if (!response.ok) throw new Error(`Server responded with ${response.status}`);
      const data = await response.json();
      enterBoard(data.room_id, username);
    } catch (err) {
      setLandingLoading(false);
      showLandingError(
        "Couldn't reach the server. Make sure the backend is running at " + API_BASE
      );
    }
  } else {
    const roomCode = roomCodeInput.value.trim();
    if (!roomCode) {
      showLandingError("Enter a board code to join.");
      return;
    }
    setLandingLoading(true);
    enterBoard(roomCode, username);
  }
});

function enterBoard(roomId, username) {
  state.roomId = roomId;
  state.username = username;

  landingScreen.classList.add("hidden");
  boardScreen.classList.remove("hidden");

  roomCodeText.textContent = roomId;

  requestAnimationFrame(() => {
    initBoardUI();
    connectWebSocket(roomId, username);
  });
}

// Prefill "join" mode if the page was opened with ?room=CODE
(function prefillFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const roomParam = params.get("room");
  if (roomParam) {
    const joinTabBtn = joinTabs.find((t) => t.dataset.mode === "join");
    if (joinTabBtn) joinTabBtn.click();
    roomCodeInput.value = roomParam;
    usernameInput.focus();
  }
})();

/* ============================================================================
   BOARD UI INITIALIZATION
   ============================================================================ */

let boardInitialized = false;

function initBoardUI() {
  if (boardInitialized) return;
  boardInitialized = true;

  setupCanvasEvents();
  setupToolbarEvents();
  setupPresencePanelEvents();
  setupRoomCodeCopy();
  setupExport();
  setupKeyboardShortcuts();

  const resizeObserver = new ResizeObserver(() => {
    if (state.resizeRaf) cancelAnimationFrame(state.resizeRaf);
    state.resizeRaf = requestAnimationFrame(resizeCanvas);
  });
  resizeObserver.observe(canvasWrap);

  window.addEventListener("resize", () => {
    updateToolIndicator();
  });

  window.addEventListener("beforeunload", () => {
    state.intentionalClose = true;
    if (state.ws) state.ws.close();
  });

  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      state.ws &&
      state.ws.readyState === WebSocket.CLOSED &&
      !state.intentionalClose
    ) {
      connectWebSocket(state.roomId, state.username);
    }
  });

  resizeCanvas();
  requestAnimationFrame(updateToolIndicator);
}

/* ============================================================================
   WEBSOCKET LIFECYCLE
   ============================================================================ */

function connectWebSocket(roomId, username) {
  updateConnectionState("connecting");

  const url = `${WS_BASE}/ws/${encodeURIComponent(roomId)}?username=${encodeURIComponent(
    username || ""
  )}`;
  const ws = new WebSocket(url);
  state.ws = ws;
  state.intentionalClose = false;

  ws.addEventListener("open", () => {
    state.reconnectAttempts = 0;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    startPingLoop();
  });

  ws.addEventListener("message", (evt) => {
    let msg;
    try {
      msg = JSON.parse(evt.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  ws.addEventListener("close", () => {
    updateConnectionState("disconnected");
    stopPingLoop();
    if (!state.intentionalClose) {
      state.hadDisconnected = true;
      scheduleReconnect(roomId, username);
    }
  });

  ws.addEventListener("error", () => {
    // The 'close' event fires right after; reconnection is handled there.
  });
}

function scheduleReconnect(roomId, username) {
  state.reconnectAttempts += 1;
  const delay = Math.min(1000 * 2 ** state.reconnectAttempts, MAX_RECONNECT_DELAY_MS);
  if (state.reconnectAttempts === 1) {
    showToast("Connection lost. Reconnecting…", true);
  }
  state.reconnectTimer = setTimeout(() => {
    connectWebSocket(roomId, username);
  }, delay);
}

function startPingLoop() {
  stopPingLoop();
  state.pingTimer = setInterval(() => {
    sendMessage({ type: "ping" });
  }, PING_INTERVAL_MS);
}

function stopPingLoop() {
  if (state.pingTimer) {
    clearInterval(state.pingTimer);
    state.pingTimer = null;
  }
}

function sendMessage(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(msg));
  }
}

function updateConnectionState(newState) {
  state.connectionState = newState;
  connectionDot.classList.remove("connecting", "connected", "disconnected");
  connectionDot.classList.add(newState);

  const labels = {
    connecting: "Connecting…",
    connected: "Live",
    disconnected: "Offline",
  };
  connectionText.textContent = labels[newState] || newState;

  const interactive = newState === "connected";
  undoBtn.disabled = !interactive || state.myStrokeIds.length === 0;
  redoBtn.disabled = !interactive || state.myRedoStack.length === 0;
  clearBtn.disabled = !interactive;
}

/* ============================================================================
   SERVER MESSAGE HANDLING
   ============================================================================ */

function handleServerMessage(msg) {
  switch (msg.type) {
    case "init":
      handleInit(msg.payload);
      break;
    case "stroke":
      registerStroke(msg.payload, true);
      break;
    case "cursor":
      handleRemoteCursor(msg.payload);
      break;
    case "clear":
      handleClear(msg.payload);
      break;
    case "undo":
      handleUndo(msg.payload);
      break;
    case "redo":
      registerStroke(msg.payload, true);
      handleRedoOwnership(msg.payload);
      break;
    case "user_joined":
      handleUserJoined(msg.payload);
      break;
    case "user_left":
      handleUserLeft(msg.payload);
      break;
    case "error":
      showToast(msg.payload?.message || "Something went wrong", true);
      break;
    case "pong":
      break;
    default:
      break;
  }
}

function handleInit(payload) {
  state.clientId = payload.clientId;
  state.username = payload.username;
  state.color = payload.color;

  state.users.clear();
  (payload.users || []).forEach((u) => state.users.set(u.userId, u));
  renderPresence();

  state.boardStrokes = [];
  state.strokeIdSet.clear();
  (payload.strokes || []).forEach((stroke) => {
    state.strokeIdSet.add(stroke.strokeId);
    state.boardStrokes.push(stroke);
  });

  state.myStrokeIds = (payload.strokes || [])
    .filter((s) => s.userId === state.clientId)
    .map((s) => s.strokeId);
  state.myRedoStack = [];

  updateEmptyHint();
  resizeCanvas(); // triggers a full redraw with the freshly loaded history

  updateConnectionState("connected");
  updateUndoRedoButtons();

  if (state.hadDisconnected) {
    showToast("Back online");
    state.hadDisconnected = false;
  }
}

function handleUserJoined(payload) {
  state.users.set(payload.userId, payload);
  renderPresence();
  showToast(`${payload.username} joined the board`);
}

function handleUserLeft(payload) {
  state.users.delete(payload.userId);
  removeRemoteCursor(payload.userId);
  renderPresence();
  showToast(`${payload.username} left the board`);
}

function handleClear(payload) {
  state.boardStrokes = [];
  state.strokeIdSet.clear();
  state.myStrokeIds = [];
  state.myRedoStack = [];
  redrawAll();
  updateEmptyHint();
  updateUndoRedoButtons();
  if (payload && payload.username && payload.username !== "system") {
    showToast(`${payload.username} cleared the board`);
  }
}

function handleUndo(payload) {
  const strokeIndex = state.boardStrokes.findIndex((s) => s.strokeId === payload.strokeId);
  let removedStroke = null;
  if (strokeIndex !== -1) {
    removedStroke = state.boardStrokes[strokeIndex];
    state.boardStrokes.splice(strokeIndex, 1);
    state.strokeIdSet.delete(payload.strokeId);
  }
  redrawAll();
  updateEmptyHint();

  if (payload.userId === state.clientId) {
    const idIndex = state.myStrokeIds.lastIndexOf(payload.strokeId);
    if (idIndex !== -1) state.myStrokeIds.splice(idIndex, 1);
    if (removedStroke) state.myRedoStack.push(removedStroke);
  }
  updateUndoRedoButtons();
}

function handleRedoOwnership(stroke) {
  if (stroke.userId === state.clientId) {
    state.myRedoStack.pop();
    state.myStrokeIds.push(stroke.strokeId);
  }
  updateUndoRedoButtons();
}

function registerStroke(stroke, draw) {
  if (state.strokeIdSet.has(stroke.strokeId)) return false;
  state.strokeIdSet.add(stroke.strokeId);
  state.boardStrokes.push(stroke);
  if (draw) drawStroke(stroke);
  updateEmptyHint();
  return true;
}

/* ============================================================================
   CANVAS SIZING & RENDERING
   ============================================================================ */

function resizeCanvas() {
  const rect = canvasWrap.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;

  state.canvasCssWidth = rect.width;
  state.canvasCssHeight = rect.height;

  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  canvas.style.width = `${rect.width}px`;
  canvas.style.height = `${rect.height}px`;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redrawAll();
}

function redrawAll() {
  ctx.clearRect(0, 0, state.canvasCssWidth, state.canvasCssHeight);
  for (const stroke of state.boardStrokes) {
    drawStroke(stroke);
  }
}

function drawStroke(stroke) {
  const pts = stroke.points;
  if (!pts || pts.length === 0) return;

  ctx.save();
  ctx.globalCompositeOperation = stroke.tool === "eraser" ? "destination-out" : "source-over";
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  if (pts.length === 1) {
    ctx.lineTo(pts[0].x + 0.01, pts[0].y + 0.01);
  } else {
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x, pts[i].y);
    }
  }
  ctx.stroke();
  ctx.restore();
}

function updateEmptyHint() {
  emptyHint.classList.toggle("hidden", state.boardStrokes.length > 0);
}

/* ============================================================================
   POINTER / DRAWING EVENTS
   ============================================================================ */

let activePointerId = null;
let lastCursorSentAt = 0;

function setupCanvasEvents() {
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
}

function getPoint(evt) {
  const rect = canvas.getBoundingClientRect();
  return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
}

function onPointerDown(evt) {
  if (evt.pointerType === "mouse" && evt.button !== 0) return;
  if (state.connectionState !== "connected") {
    showToast("Waiting for connection…", true);
    return;
  }

  activePointerId = evt.pointerId;
  canvas.setPointerCapture(evt.pointerId);

  const pt = getPoint(evt);
  state.currentStroke = {
    strokeId: generateId(),
    tool: state.tool,
    color: state.strokeColor,
    width: state.strokeWidth,
    points: [pt],
  };
  state.isDrawing = true;
  emptyHint.classList.add("hidden");

  drawStroke(state.currentStroke);
}

function onPointerMove(evt) {
  throttledSendCursor(getPoint(evt));

  if (!state.isDrawing || evt.pointerId !== activePointerId) return;

  const pt = getPoint(evt);
  const pts = state.currentStroke.points;
  const last = pts[pts.length - 1];

  ctx.save();
  ctx.globalCompositeOperation =
    state.currentStroke.tool === "eraser" ? "destination-out" : "source-over";
  ctx.strokeStyle = state.currentStroke.color;
  ctx.lineWidth = state.currentStroke.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(last.x, last.y);
  ctx.lineTo(pt.x, pt.y);
  ctx.stroke();
  ctx.restore();

  pts.push(pt);
}

function onPointerUp(evt) {
  if (!state.isDrawing || evt.pointerId !== activePointerId) return;

  state.isDrawing = false;
  activePointerId = null;

  const stroke = state.currentStroke;
  state.currentStroke = null;
  if (!stroke || stroke.points.length === 0) return;

  registerStroke(stroke, false); // already rendered live above
  state.myStrokeIds.push(stroke.strokeId);
  state.myRedoStack = [];
  updateUndoRedoButtons();

  sendMessage({ type: "stroke", payload: stroke });
}

function throttledSendCursor(pt) {
  const now = performance.now();
  if (now - lastCursorSentAt < CURSOR_THROTTLE_MS) return;
  lastCursorSentAt = now;
  sendMessage({ type: "cursor", payload: pt });
}

/* ============================================================================
   TOOLBAR
   ============================================================================ */

function setupToolbarEvents() {
  toolButtons.forEach((btn) => {
    btn.addEventListener("click", () => selectTool(btn.dataset.tool));
  });

  colorSwatches.forEach((swatch) => {
    swatch.addEventListener("click", () => selectColor(swatch.dataset.color, swatch));
  });

  customColorInput.addEventListener("input", (evt) => {
    selectColor(evt.target.value, customColorInput.closest(".color-swatch"));
  });

  widthSlider.addEventListener("input", () => {
    state.strokeWidth = Number(widthSlider.value);
    widthValue.textContent = `${widthSlider.value}px`;
  });

  undoBtn.addEventListener("click", triggerUndo);
  redoBtn.addEventListener("click", triggerRedo);
  clearBtn.addEventListener("click", triggerClear);
}

function selectTool(tool) {
  state.tool = tool;
  toolButtons.forEach((btn) => {
    const isActive = btn.dataset.tool === tool;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-checked", isActive ? "true" : "false");
  });
  colorGroup.style.opacity = tool === "eraser" ? "0.4" : "1";
  colorGroup.style.pointerEvents = tool === "eraser" ? "none" : "auto";
  updateToolIndicator();
}

function selectColor(color, swatchEl) {
  state.strokeColor = color;
  document.querySelectorAll(".color-swatch").forEach((el) => el.classList.remove("active"));
  if (swatchEl) swatchEl.classList.add("active");
}

function updateToolIndicator() {
  const activeBtn = toolGroup.querySelector(".tool-btn.active");
  if (!activeBtn) return;
  toolIndicator.style.transform = `translate(${activeBtn.offsetLeft}px, ${activeBtn.offsetTop}px)`;
}

function updateUndoRedoButtons() {
  const connected = state.connectionState === "connected";
  undoBtn.disabled = !connected || state.myStrokeIds.length === 0;
  redoBtn.disabled = !connected || state.myRedoStack.length === 0;
}

function triggerUndo() {
  if (undoBtn.disabled) return;
  sendMessage({ type: "undo" });
}

function triggerRedo() {
  if (redoBtn.disabled) return;
  sendMessage({ type: "redo" });
}

function triggerClear() {
  if (clearBtn.disabled) return;
  const confirmed = window.confirm("Clear the entire board for everyone? This can't be undone.");
  if (!confirmed) return;
  sendMessage({ type: "clear" });
}

/* ============================================================================
   KEYBOARD SHORTCUTS
   ============================================================================ */

function setupKeyboardShortcuts() {
  window.addEventListener("keydown", (evt) => {
    if (boardScreen.classList.contains("hidden")) return;
    const tag = (evt.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;

    const key = evt.key.toLowerCase();
    const modifier = evt.ctrlKey || evt.metaKey;

    if (modifier && !evt.shiftKey && key === "z") {
      evt.preventDefault();
      triggerUndo();
    } else if (modifier && ((evt.shiftKey && key === "z") || key === "y")) {
      evt.preventDefault();
      triggerRedo();
    } else if (key === "p") {
      selectTool("pen");
    } else if (key === "e") {
      selectTool("eraser");
    }
  });
}

/* ============================================================================
   PRESENCE (avatar stack + side panel)
   ============================================================================ */

function renderPresence() {
  const users = Array.from(state.users.values());

  presenceStack.innerHTML = "";
  const visible = users.slice(0, 4);
  visible.forEach((user) => {
    const el = document.createElement("div");
    el.className = "presence-avatar";
    el.style.background = user.color;
    el.textContent = getInitials(user.username);
    el.title = user.username;
    presenceStack.appendChild(el);
  });
  if (users.length > 4) {
    const overflow = document.createElement("div");
    overflow.className = "presence-avatar presence-overflow";
    overflow.textContent = `+${users.length - 4}`;
    presenceStack.appendChild(overflow);
  }

  presenceList.innerHTML = "";
  users.forEach((user) => {
    const li = document.createElement("li");
    li.className = "presence-list-item";

    const avatar = document.createElement("div");
    avatar.className = "presence-avatar";
    avatar.style.background = user.color;
    avatar.textContent = getInitials(user.username);

    const name = document.createElement("span");
    name.className = "presence-name";
    name.textContent = user.username;

    li.appendChild(avatar);
    li.appendChild(name);

    if (user.userId === state.clientId) {
      const you = document.createElement("span");
      you.className = "presence-you";
      you.textContent = "you";
      li.appendChild(you);
    }

    presenceList.appendChild(li);
  });
}

function setupPresencePanelEvents() {
  presenceToggle.addEventListener("click", () => {
    presencePanel.classList.remove("hidden");
  });
  presenceStack.addEventListener("click", () => {
    presencePanel.classList.remove("hidden");
  });
  presenceClose.addEventListener("click", () => {
    presencePanel.classList.add("hidden");
  });
}

/* ============================================================================
   REMOTE CURSORS
   ============================================================================ */

function handleRemoteCursor(payload) {
  if (payload.userId === state.clientId) return;

  let el = state.remoteCursorEls.get(payload.userId);
  if (!el) {
    el = document.createElement("div");
    el.className = "remote-cursor";
    el.style.setProperty("--cursor-color", payload.color);

    const dot = document.createElement("span");
    dot.className = "cursor-dot";

    const label = document.createElement("span");
    label.className = "cursor-label";
    label.textContent = payload.username;

    el.appendChild(dot);
    el.appendChild(label);
    cursorLayer.appendChild(el);
    state.remoteCursorEls.set(payload.userId, el);
  }

  el.style.transform = `translate(${payload.x}px, ${payload.y}px)`;
}

function removeRemoteCursor(userId) {
  const el = state.remoteCursorEls.get(userId);
  if (el) {
    el.remove();
    state.remoteCursorEls.delete(userId);
  }
}

/* ============================================================================
   ROOM CODE SHARING
   ============================================================================ */

function setupRoomCodeCopy() {
  roomCodeBtn.addEventListener("click", async () => {
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${state.roomId}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast("Invite link copied");
    } catch {
      showToast(`Share this link: ${shareUrl}`);
    }
  });
}

/* ============================================================================
   PNG EXPORT
   ============================================================================ */

function setupExport() {
  exportBtn.addEventListener("click", () => {
    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = canvas.width;
    exportCanvas.height = canvas.height;
    const exportCtx = exportCanvas.getContext("2d");

    exportCtx.fillStyle = "#FAF9F6";
    exportCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
    exportCtx.drawImage(canvas, 0, 0);

    const link = document.createElement("a");
    link.download = `draftingboard-${state.roomId}-${Date.now()}.png`;
    link.href = exportCanvas.toDataURL("image/png");
    link.click();

    showToast("Board exported as PNG");
  });
}