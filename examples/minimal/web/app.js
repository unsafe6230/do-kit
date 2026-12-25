const statusEl = document.getElementById("status");
const peersEl = document.getElementById("peers");
const messagesEl = document.getElementById("messages");
const nameInput = document.getElementById("name");
const form = document.getElementById("form");
const textInput = document.getElementById("text");
const sendButton = document.getElementById("send");

const colors = ["#2563eb", "#db2777", "#059669", "#d97706", "#7c3aed", "#0891b2"];
const name = "guest-" + Math.random().toString(36).slice(2, 6);
const color = colors[Math.floor(Math.random() * colors.length)];
nameInput.value = name;

let ws = null;
let selfId = null;
let messages = [];
let lastSeq = 0;
const peers = new Map();

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = "pill" + (cls ? " " + cls : "");
}

function send(payload) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function setPresence() {
  send({
    op: "state.set",
    reqId: "state",
    data: { name: nameInput.value.trim() || "guest", color },
  });
}

function addMessage(seq, data) {
  if (!data || typeof data.text !== "string") return;
  if (seq != null) {
    if (messages.some((m) => m.seq === seq)) return;
    lastSeq = Math.max(lastSeq, seq);
  }
  messages.push({
    seq,
    name: String(data.name || "guest"),
    text: data.text,
    at: Number(data.at) || Date.now(),
  });
  if (seq != null) messages.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  if (messages.length > 100) messages = messages.slice(-100);
}

function renderMessages() {
  if (messages.length === 0) {
    messagesEl.innerHTML = '<p class="empty">No messages yet. Say hello.</p>';
    return;
  }
  messagesEl.innerHTML = "";
  for (const m of messages) {
    const item = document.createElement("article");
    item.className = "msg";
    const meta = document.createElement("div");
    meta.className = "meta";
    const author = document.createElement("span");
    author.className = "author";
    author.textContent = m.name;
    const time = document.createElement("span");
    time.textContent = new Date(m.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    meta.append(author, time);
    const body = document.createElement("div");
    body.className = "body";
    body.textContent = m.text;
    item.append(meta, body);
    messagesEl.append(item);
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderPeers() {
  peersEl.innerHTML = "";
  if (peers.size === 0) {
    const none = document.createElement("span");
    none.className = "pill";
    none.textContent = "just you";
    peersEl.append(none);
    return;
  }
  for (const peer of peers.values()) {
    const chip = document.createElement("span");
    chip.className = "peer";
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.background = peer.color || "#677283";
    chip.append(dot, document.createTextNode(String(peer.name || "guest")));
    peersEl.append(chip);
  }
}

function handle(msg) {
  switch (msg.type) {
    case "hello":
      send({ op: "sub", channel: "chat", reqId: "sub" });
      setPresence();
      break;
    case "peers":
      peers.clear();
      for (const peer of msg.peers || []) {
        if (peer.id !== selfId && peer.state) peers.set(peer.id, peer.state);
      }
      renderPeers();
      break;
    case "res":
      if (msg.reqId === "state" && msg.ok) {
        selfId = msg.data?.id || selfId;
        renderPeers();
      }
      break;
    case "log":
      if (msg.channel !== "chat") break;
      messages = [];
      lastSeq = 0;
      for (const m of msg.snapshot?.messages || []) addMessage(m.seq, m);
      for (const entry of msg.entries || []) addMessage(entry.seq, entry.data);
      lastSeq = Math.max(lastSeq, msg.lastSeq || 0);
      renderMessages();
      break;
    case "event":
      if (msg.channel === "chat") {
        addMessage(msg.seq, msg.data);
        renderMessages();
      }
      break;
    case "state":
      if (msg.id !== selfId) peers.set(msg.id, msg.data);
      renderPeers();
      break;
    case "state-leave":
      peers.delete(msg.id);
      renderPeers();
      break;
    case "stream.compact-request":
      if (msg.channel === "chat" && lastSeq > 0) {
        send({
          op: "stream.snapshot",
          channel: "chat",
          data: { messages: messages.slice(-20) },
          upTo: lastSeq,
        });
      }
      break;
  }
}

function connect() {
  setStatus("connecting…");
  sendButton.disabled = true;
  fetch("/api/ticket")
    .then((res) => {
      if (!res.ok) throw new Error("ticket request failed");
      return res.json();
    })
    .then(({ wsUrl }) => {
      ws = new WebSocket(wsUrl);
      ws.onmessage = (event) => handle(JSON.parse(event.data));
      ws.onopen = () => {
        setStatus("connected", "ok");
        sendButton.disabled = false;
      };
      ws.onclose = () => {
        setStatus("disconnected", "bad");
        sendButton.disabled = true;
        setTimeout(connect, 1500);
      };
      ws.onerror = () => ws.close();
    })
    .catch(() => {
      setStatus("offline", "bad");
      setTimeout(connect, 2000);
    });
}

nameInput.addEventListener("change", setPresence);

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = textInput.value.trim();
  if (!text || ws?.readyState !== WebSocket.OPEN) return;
  send({
    op: "pub",
    channel: "chat",
    persist: true,
    data: { name: nameInput.value.trim() || "guest", text, at: Date.now() },
  });
  textInput.value = "";
});

renderPeers();
connect();
