#!/usr/bin/env node
// zbt-remote-relay —— 远程控制板块的「中继 + 集合点」服务。
//
// 对标 rustdesk 的 hbbs/hbbr 自立一个中间服务：客户端（file 仓「远程控制」板块）连上来后
//   1) 被控端发送 register 注册自己的 ID + 密码（在线可被连接）；
//   2) 控制端发送 connect（目标 ID + 密码）→ 密码正确则服务端把两条连接配对；
//   3) 配对后服务端对该连接收到的任何消息（屏幕帧 / 输入事件 / 剪贴板）**原样转发**给对端，
//      自己不理解内容 —— 协议演进全在客户端两侧，中继保持哑管道。
//
// 依赖只有 `ws`。只监听 127.0.0.1，公网由 nginx 在 wss://relay.zopc.top 终结 TLS。

"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8090);
const MAX_PAYLOAD = Number(process.env.MAX_PAYLOAD || 16 * 1024 * 1024);
// 同一 IP 每分钟允许的连接尝试（含错密码）—— 六位密码可猜，必须限速
const CONNECT_LIMIT = Number(process.env.CONNECT_LIMIT || 30);
const CONNECT_WINDOW_MS = Number(process.env.CONNECT_WINDOW_MS || 60_000);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,19}$/;
const MIN_PW = 4;
const MAX_PW = 64;

const startedAt = Date.now();
let totalConnections = 0;

/** id -> { id, name, os, passwordHash, ws, ip, at } */
const devices = new Map();
/** sessionId -> { sessionId, host: ws, controller: ws, hostId, controllerId, createdAt, by } */
const sessions = new Map();
/** ws -> { id, name, os, ip, paired: sessionId|null } */
const clients = new Map();
/** ip -> { count, resetAt } */
const attemptBuckets = new Map();

function log(level, msg, extra) {
  const row = { ts: new Date().toISOString(), level, msg, ...extra };
  process.stdout.write(JSON.stringify(row) + "\n");
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
    } catch (e) {
      log("warn", "send failed", { err: String(e) });
    }
  }
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

/** 常量时间比较两个 hex 摘要（长度不同直接 false） */
function sameHash(a, b) {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function clientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.length) return xff.split(",")[0].trim();
  const raw = req.socket.remoteAddress || "";
  return String(raw).replace(/^::ffff:/, "");
}

/** 限速闸门：返回 null 表示放行，否则返回需要等待的毫秒数 */
function takeAttempt(ip, now = Date.now()) {
  let b = attemptBuckets.get(ip);
  if (!b || now >= b.resetAt) {
    b = { count: 0, resetAt: now + CONNECT_WINDOW_MS };
    attemptBuckets.set(ip, b);
  }
  b.count += 1;
  if (attemptBuckets.size > 4096) {
    for (const [k, v] of attemptBuckets) if (now >= v.resetAt) attemptBuckets.delete(k);
  }
  return b.count > CONNECT_LIMIT ? b.resetAt - now : null;
}

function newSessionId() {
  return "s-" + crypto.randomBytes(8).toString("hex");
}

/** 解除配对（任意一方离开 / 断线 / 主动断开），通知对端并清掉会话 */
function dropSession(sessionId, reason, exceptWs) {
  const s = sessions.get(sessionId);
  if (!s) return;
  sessions.delete(sessionId);
  const pair = [s.host, s.controller];
  for (const ws of pair) {
    const meta = clients.get(ws);
    if (meta) meta.paired = null;
    if (ws !== exceptWs) send(ws, { type: "peer-disconnected", sessionId, reason: reason || "对端已断开" });
  }
  log("info", "session closed", { sessionId, reason: reason || "" });
}

function unregisterDevice(ws) {
  const meta = clients.get(ws);
  if (!meta || !meta.id) return;
  const d = devices.get(meta.id);
  if (d && d.ws === ws) {
    devices.delete(meta.id);
    log("info", "device unregistered", { id: meta.id });
  }
}

function presenceSnapshot() {
  return [...devices.values()].map((d) => ({ id: d.id, name: d.name || d.id }));
}

// ---------- HTTP（仅健康检查） ----------

const server = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/healthz" || url === "/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "zbt-remote-relay",
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        online: clients.size,
        devices: devices.size,
        sessions: sessions.size,
        totalConnections,
      })
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("zbt-remote-relay\nWS: register / unregister / connect / disconnect\n");
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

server.on("upgrade", (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

// ---------- WS ----------

function handleMessage(ws, msg, meta, ip) {
  switch (msg.type) {
    case "ping":
      send(ws, { type: "pong", t: msg.t });
      return;

    case "register": {
      const id = typeof msg.id === "string" ? msg.id.trim() : "";
      const password = typeof msg.password === "string" ? msg.password : "";
      if (!ID_RE.test(id)) {
        send(ws, { type: "error", code: "BAD_ID", message: "设备 ID 格式不合法（6-20 位字母数字）" });
        return;
      }
      if (password.length < MIN_PW || password.length > MAX_PW) {
        send(ws, { type: "error", code: "BAD_PASSWORD", message: "密码长度需 4-64 位" });
        return;
      }
      const existing = devices.get(id);
      if (existing && existing.ws !== ws && existing.ws.readyState === existing.ws.OPEN) {
        send(ws, { type: "error", code: "ID_TAKEN", message: "该 ID 已在其他设备上线，请更换本机 ID" });
        return;
      }
      // 同一连接换 ID / 改密码：先把旧注册清掉
      if (meta.id && meta.id !== id) unregisterDevice(ws);
      meta.id = id;
      meta.name = typeof msg.name === "string" ? msg.name.slice(0, 64) : id;
      meta.os = typeof msg.os === "string" ? msg.os.slice(0, 24) : "";
      devices.set(id, { id, name: meta.name, os: meta.os, passwordHash: sha256(password), ws, ip, at: Date.now() });
      send(ws, { type: "registered", id, online: devices.size });
      log("info", "device registered", { id, name: meta.name, ip });
      return;
    }

    case "unregister": {
      unregisterDevice(ws);
      send(ws, { type: "unregistered" });
      return;
    }

    case "connect": {
      if (meta.paired) {
        send(ws, { type: "connect-result", ok: false, code: "BUSY", message: "本机正在会话中，请先断开" });
        return;
      }
      const wait = takeAttempt(ip);
      if (wait !== null) {
        send(ws, { type: "connect-result", ok: false, code: "RATE_LIMITED", message: "尝试过于频繁，请稍后再试" });
        return;
      }
      const id = typeof msg.id === "string" ? msg.id.trim() : "";
      const password = typeof msg.password === "string" ? msg.password : "";
      const target = devices.get(id);
      if (!target || target.ws.readyState !== target.ws.OPEN) {
        send(ws, { type: "connect-result", ok: false, code: "OFFLINE", message: "目标设备不在线（请确认对方已开启「允许被控」）" });
        return;
      }
      const targetMeta = clients.get(target.ws);
      if (!targetMeta) return;
      if (targetMeta.paired) {
        send(ws, { type: "connect-result", ok: false, code: "BUSY", message: "目标设备正在被其他会话占用" });
        return;
      }
      if (!sameHash(sha256(password), target.passwordHash)) {
        log("warn", "connect rejected: bad password", { from: meta.id || "", to: id, ip });
        send(ws, { type: "connect-result", ok: false, code: "BAD_PASSWORD", message: "密码错误" });
        return;
      }
      const sessionId = newSessionId();
      const peerForController = { id: target.id, name: target.name, os: target.os };
      const fromId = meta.id || "";
      const fromName = meta.name || fromId || "未命名设备";
      meta.paired = sessionId;
      targetMeta.paired = sessionId;
      sessions.set(sessionId, {
        sessionId,
        host: target.ws,
        controller: ws,
        hostId: target.id,
        controllerId: fromId,
        createdAt: Date.now(),
      });
      send(ws, { type: "connect-result", ok: true, sessionId, role: "controller", peer: peerForController });
      send(target.ws, {
        type: "paired",
        sessionId,
        role: "host",
        peer: { id: fromId, name: fromName, os: meta.os || "" },
      });
      log("info", "session paired", { sessionId, host: target.id, from: fromId || "(未注册)", ip });
      return;
    }

    case "disconnect": {
      if (meta.paired) {
        dropSession(meta.paired, typeof msg.reason === "string" ? msg.reason.slice(0, 120) : "对方已断开", ws);
      }
      send(ws, { type: "disconnected-ack" });
      return;
    }

    default: {
      // 配对后的业务消息：屏幕帧 / 输入 / 剪贴板 —— 原样转发给对端
      if (!meta.paired) {
        send(ws, { type: "error", code: "NOT_PAIRED", message: "尚未建立会话" });
        return;
      }
      const s = sessions.get(meta.paired);
      if (!s) return;
      const peer = s.host === ws ? s.controller : s.host;
      if (peer && peer.readyState === peer.OPEN) {
        try {
          peer.send(typeof msg === "string" ? msg : JSON.stringify(msg));
        } catch (e) {
          log("warn", "relay forward failed", { err: String(e) });
        }
      }
    }
  }
}

wss.on("connection", (ws, req) => {
  totalConnections += 1;
  const ip = clientIp(req);
  /** @type {{id:string,name:string,os:string,ip:string,paired:string|null}} */
  const meta = { id: "", name: "", os: "", ip, paired: null };
  clients.set(ws, meta);

  let alive = true;
  ws.on("pong", () => {
    alive = true;
  });
  const heartbeat = setInterval(() => {
    if (!alive) {
      try {
        ws.terminate();
      } catch {}
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {}
  }, 30_000);

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      // 二进制帧（后续优化通道）：配对后同样原样转发
      if (meta.paired) {
        const s = sessions.get(meta.paired);
        if (s) {
          const peer = s.host === ws ? s.controller : s.host;
          if (peer && peer.readyState === peer.OPEN) peer.send(raw, { binary: true });
        }
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: "error", code: "BAD_JSON", message: "消息不是合法 JSON" });
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      send(ws, { type: "error", code: "BAD_MESSAGE", message: "缺少 type 字段" });
      return;
    }
    try {
      handleMessage(ws, msg, meta, ip);
    } catch (e) {
      log("error", "handler error", { err: String(e), stack: e && e.stack });
      send(ws, { type: "error", code: "INTERNAL", message: "服务内部错误" });
    }
  });

  ws.on("close", () => {
    clearInterval(heartbeat);
    // 先退设备再删 client 记录：unregisterDevice 要靠 clients.get(ws) 取 meta，
    // 顺序颠倒会让 devices 表里残留永远不退的脏条目（实测 devices 8 / online 1）。
    if (meta.paired) dropSession(meta.paired, "对端已断开", ws);
    unregisterDevice(ws);
    clients.delete(ws);
  });

  ws.on("error", (err) => {
    log("warn", "ws error", { err: String(err), ip });
  });
});

server.listen(PORT, HOST, () => {
  log("info", "relay listening", { addr: `ws://${HOST}:${PORT}`, maxPayload: MAX_PAYLOAD });
});

function shutdown(signal) {
  log("info", "shutting down", { signal });
  for (const ws of clients.keys()) {
    try {
      ws.close(1001, "going away");
    } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (err) => log("error", "uncaughtException", { err: String(err), stack: err && err.stack }));
process.on("unhandledRejection", (r) => log("error", "unhandledRejection", { reason: String(r) }));
