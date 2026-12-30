const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingTimeout: 30000,
  pingInterval: 10000
});

const PORT = process.env.PORT || 3000;

const PUBLIC_DIR = path.resolve(__dirname, 'public');

// Health check endpoint for Render / cloud load balancers
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

// Optional TURN relay for peers behind strict NATs / firewalls (used by screen
// share and voice). Configure via env, e.g.
//   TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
//   TURN_USERNAME=...  TURN_CREDENTIAL=...
app.get('/api/ice-servers', (req, res) => {
  const urls = (process.env.TURN_URLS || '').split(',').map(u => u.trim()).filter(Boolean);
  const iceServers = urls.length
    ? [{ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }]
    : [];
  res.set('Cache-Control', 'no-store').json({ iceServers });
});

// Third-party UI assets, served from their npm packages
const VENDOR_CACHE = { maxAge: '7d' };
app.use('/vendor/bootstrap', express.static(path.resolve(__dirname, 'node_modules/bootstrap/dist'), VENDOR_CACHE));
app.use('/vendor/font', express.static(path.resolve(__dirname, 'node_modules/@fontsource-variable/schibsted-grotesk'), VENDOR_CACHE));

// Serve static assets
app.use(express.static(PUBLIC_DIR));
app.use('/css', express.static(path.resolve(PUBLIC_DIR, 'css')));
app.use('/js', express.static(path.resolve(PUBLIC_DIR, 'js')));

// Presenter homepage
app.get('/', (req, res) => {
  res.sendFile(path.resolve(PUBLIC_DIR, 'index.html'));
});

// Route for viewer page — serves view.html for any /view/:roomId URL
app.get('/view/:roomId', (req, res) => {
  // Session links are private and short-lived: keep them out of search results
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.resolve(PUBLIC_DIR, 'view.html'));
});

// ─── Room Management ───────────────────────────────────────────────────────────

const rooms = new Map();
// rooms: Map<roomId, { presenterId, viewers: Set<socketId> }>

io.on('connection', (socket) => {
  console.log(`✦ Client connected: ${socket.id}`);

  // ── Presenter creates a new room ──────────────────────────────────────────
  socket.on('create-room', (callback) => {
    const roomId = uuidv4().split('-')[0]; // Short 8-char ID
    rooms.set(roomId, {
      presenterId: socket.id,
      viewers: new Set()
    });
    socket.join(roomId);
    socket.roomId = roomId;
    socket.role = 'presenter';
    console.log(`📺 Room created: ${roomId} by presenter ${socket.id}`);
    callback({ roomId });
  });

  // ── Viewer joins an existing room ─────────────────────────────────────────
  socket.on('join-room', (roomId, callback) => {
    const room = rooms.get(roomId);
    if (!room) {
      callback({ error: 'Room not found. The sharing session may have ended.' });
      return;
    }
    room.viewers.add(socket.id);
    socket.join(roomId);
    socket.roomId = roomId;
    socket.role = 'viewer';

    // Tell the presenter a new viewer arrived so it can create a peer connection
    io.to(room.presenterId).emit('viewer-joined', {
      viewerId: socket.id,
      viewerCount: room.viewers.size
    });

    console.log(`👁 Viewer ${socket.id} joined room ${roomId} (${room.viewers.size} viewers)`);

    // Everyone already in the room — the newcomer opens a voice connection to each
    const peers = [room.presenterId, ...room.viewers].filter(id => id !== socket.id);
    callback({ success: true, peers });
  });

  // ── WebRTC Signaling Relay ────────────────────────────────────────────────

  socket.on('offer', ({ targetId, offer }) => {
    io.to(targetId).emit('offer', { senderId: socket.id, offer });
  });

  socket.on('answer', ({ targetId, answer }) => {
    io.to(targetId).emit('answer', { senderId: socket.id, answer });
  });

  socket.on('ice-candidate', ({ targetId, candidate }) => {
    io.to(targetId).emit('ice-candidate', { senderId: socket.id, candidate });
  });

  // ── Voice Signaling Relay (audio mesh, only between members of one room) ──
  function inSameRoom(targetId) {
    const room = rooms.get(socket.roomId);
    return !!room && (room.presenterId === targetId || room.viewers.has(targetId));
  }

  socket.on('voice-offer', ({ targetId, offer }) => {
    if (inSameRoom(targetId)) io.to(targetId).emit('voice-offer', { senderId: socket.id, offer });
  });

  socket.on('voice-answer', ({ targetId, answer }) => {
    if (inSameRoom(targetId)) io.to(targetId).emit('voice-answer', { senderId: socket.id, answer });
  });

  socket.on('voice-ice', ({ targetId, candidate }) => {
    if (inSameRoom(targetId)) io.to(targetId).emit('voice-ice', { senderId: socket.id, candidate });
  });

  // ── Real-Time Chat Relay ──────────────────────────────────────────────────
  socket.on('send-chat', ({ message, senderName }) => {
    const roomId = socket.roomId;
    if (!roomId || !message || typeof message !== 'string') return;

    const trimmedMsg = message.trim();
    if (!trimmedMsg) return;

    const chatPayload = {
      id: uuidv4(),
      senderId: socket.id,
      senderName: senderName || (socket.role === 'presenter' ? 'Host (Presenter)' : 'Viewer'),
      role: socket.role || 'viewer',
      message: trimmedMsg.substring(0, 500),
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      isoTime: new Date().toISOString()
    };

    io.to(roomId).emit('chat-message', chatPayload);
  });

  // ── Presenter stops sharing ───────────────────────────────────────────────
  socket.on('stop-sharing', () => {
    const roomId = socket.roomId;
    if (roomId && rooms.has(roomId)) {
      io.to(roomId).emit('sharing-stopped');
      rooms.delete(roomId);
      console.log(`🛑 Room ${roomId} closed by presenter`);
    }
  });

  // ── Handle disconnects ────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const roomId = socket.roomId;
    if (!roomId || !rooms.has(roomId)) {
      console.log(`✦ Client disconnected: ${socket.id}`);
      return;
    }

    const room = rooms.get(roomId);

    if (socket.role === 'presenter') {
      // Presenter left — notify all viewers and destroy the room
      io.to(roomId).emit('sharing-stopped');
      rooms.delete(roomId);
      console.log(`📺 Presenter disconnected → room ${roomId} destroyed`);
    } else if (socket.role === 'viewer') {
      room.viewers.delete(socket.id);
      // Tell presenter about the updated count
      io.to(room.presenterId).emit('viewer-left', {
        viewerId: socket.id,
        viewerCount: room.viewers.size
      });
      // Everyone else tears down their voice connection to this viewer
      socket.to(roomId).emit('participant-left', { participantId: socket.id });
      console.log(`👁 Viewer left room ${roomId} (${room.viewers.size} remaining)`);
    }
  });
});

// ─── Start Server ──────────────────────────────────────────────────────────────

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║   🖥  Screen Share Server is running         ║');
  console.log(`║   🌐  http://localhost:${PORT}                  ║`);
  console.log('║   📺  Share your screen & send the link!     ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');
});
