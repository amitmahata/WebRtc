/* ═══════════════════════════════════════════════════════════════════════════
   Presenter — Screen Capture + WebRTC
   Handles: getDisplayMedia, room creation, multi-viewer peer connections
   ═══════════════════════════════════════════════════════════════════════════ */

(() => {
  'use strict';

  const socket = io({
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: 10,
    reconnectionDelay: 1000
  });

  socket.on('connect', () => {
    console.log('✅ Presenter connected to signaling server:', socket.id);
  });

  socket.on('connect_error', (err) => {
    console.warn('⚠️ Presenter socket connection error:', err);
  });

  // ── State ────────────────────────────────────────────────────────────────
  let localStream = null;
  const peerConnections = new Map(); // viewerId → RTCPeerConnection
  const candidateQueues = new Map(); // viewerId → Array<RTCIceCandidateInit>

  // STUN servers for cross-network / symmetric NAT traversal
  const ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: 'stun:stun3.l.google.com:19302' },
      { urls: 'stun:stun4.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:global.stun.twilio.com:3478' }
    ],
    iceCandidatePoolSize: 10
  };

  // ── DOM Elements ─────────────────────────────────────────────────────────
  const startBtn      = document.getElementById('start-btn');
  const stopBtn       = document.getElementById('stop-btn');
  const preShareEl    = document.getElementById('pre-share');
  const activeShareEl = document.getElementById('active-share');
  const previewVideo  = document.getElementById('preview-video');
  const shareLinkEl   = document.getElementById('share-link');
  const copyBtn       = document.getElementById('copy-btn');
  const viewerCountEl = document.getElementById('viewer-count');

  const callBar       = document.getElementById('call-bar');
  const voiceStatusEl = document.getElementById('voice-status');

  const { toast, createChat, watchQuality } = window.InstaUI;

  // ── Real-Time Voice (everyone in the room can talk) ──────────────────────
  const voice = window.createVoiceChat({
    socket,
    iceConfig: ICE_CONFIG,
    micButton: document.getElementById('mic-toggle-btn'),
    onError: toast,
    onStateChange: renderVoiceStatus
  });

  // Mirrors the mic state next to the share link
  function renderVoiceStatus(state) {
    voiceStatusEl.textContent = { off: 'Off', on: 'On', muted: 'Muted', blocked: 'Blocked' }[state];
  }

  // ── Chat & quality readout ───────────────────────────────────────────────
  let currentRoomId = null;
  const chat = createChat({
    socket,
    senderName: 'Presenter',
    getRoomId: () => currentRoomId
  });

  watchQuality(previewVideo, document.getElementById('quality'));

  // Helper to ensure socket is connected
  function ensureConnected() {
    return new Promise((resolve, reject) => {
      if (socket.connected) return resolve();
      const timeout = setTimeout(() => {
        reject(new Error('Connecting to server took too long. Please refresh and try again.'));
      }, 8000);
      socket.once('connect', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  // Helper to detect mobile/tablet (iOS, iPadOS, Android)
  function isMobileOrTablet() {
    return /iPad|iPhone|iPod|Android/i.test(navigator.userAgent) || 
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  // Multi-tier screen capture fallback for Cross-Platform compatibility (Windows, Mac, iPad, iPhone, Android)
  async function requestScreenCapture() {
    // Check if mediaDevices API is available (requires HTTPS or localhost)
    if (!navigator.mediaDevices) {
      throw new Error('Media capture requires a secure HTTPS connection or localhost.');
    }

    const isMobile = isMobileOrTablet();

    // 1. If getDisplayMedia is supported:
    if (navigator.mediaDevices.getDisplayMedia) {
      if (isMobile) {
        // Mobile / iPad Safari / Android: Do NOT pass audio or desktop-specific constraints
        try {
          return await navigator.mediaDevices.getDisplayMedia({
            video: true
          });
        } catch (mobileErr) {
          console.warn('Mobile getDisplayMedia({ video: true }) failed:', mobileErr);
          if (mobileErr.name === 'NotAllowedError' || mobileErr.name === 'AbortError') {
            throw mobileErr;
          }
        }
      } else {
        // Desktop: Try with audio and browser tab hints
        try {
          return await navigator.mediaDevices.getDisplayMedia({
            video: {
              cursor: 'always',
              displaySurface: 'browser'
            },
            audio: true
          });
        } catch (desktopErr) {
          console.warn('Desktop getDisplayMedia with audio failed, falling back to clean video:', desktopErr);
          if (desktopErr.name === 'NotAllowedError' || desktopErr.name === 'AbortError') {
            throw desktopErr;
          }
          // Fallback to video only
          try {
            return await navigator.mediaDevices.getDisplayMedia({ video: true });
          } catch (fallbackErr) {
            if (fallbackErr.name === 'NotAllowedError' || fallbackErr.name === 'AbortError') {
              throw fallbackErr;
            }
          }
        }
      }
    }

    // 2. Camera feed fallback for mobile in-app browsers / devices without getDisplayMedia
    if (navigator.mediaDevices.getUserMedia) {
      const wantCamera = confirm('Native screen sharing is not supported in this mobile browser. Would you like to share your camera feed instead?');
      if (wantCamera) {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: true
        });
      }
    }

    throw new Error('Screen sharing is not supported in this browser. Please open in Safari (iOS/iPad) or Chrome (Android).');
  }

  // ── Start Sharing ────────────────────────────────────────────────────────
  startBtn.addEventListener('click', async () => {
    try {
      // CRITICAL FOR SAFARI / IPAD / MOBILE:
      // Must request getDisplayMedia synchronously in the click call stack WITHOUT prior await
      // to preserve transient user activation gesture!
      const stream = await requestScreenCapture();
      localStream = stream;

      // Show preview with mobile inline autoplay compliance
      previewVideo.muted = true;
      previewVideo.playsInline = true;
      previewVideo.srcObject = localStream;
      previewVideo.play().catch(e => console.warn('Preview video play warning:', e));

      // Ensure socket is connected before emitting room creation
      if (!socket.connected) {
        toast('Connecting to the server…');
        await ensureConnected();
      }

      // Pick up TURN servers (if configured) before any peer connection is made
      await window.loadIceServers(ICE_CONFIG);

      // Create a room on the signaling server
      socket.emit('create-room', ({ roomId }) => {
        currentRoomId = roomId;
        const link = `${window.location.origin}/view/${roomId}`;
        shareLinkEl.value = link;

        // Switch UI to active-share state
        preShareEl.classList.add('hidden');
        activeShareEl.classList.remove('hidden');
        callBar.classList.remove('hidden');
        document.body.classList.add('is-live');
        window.scrollTo(0, 0);
        chat.reset();
        voice.show();
        voice.autoJoin();

        toast('You\'re sharing. Send the link to your viewers.');
      });

      // If user clicks the browser-native "Stop sharing" button
      const videoTrack = localStream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.addEventListener('ended', () => {
          stopSharing();
        });
      }

    } catch (err) {
      if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') {
        console.error('Screen share error:', err);
        toast(err.message || 'Could not start sharing. Please try again.');
      }
    }
  });

  // ── New Viewer Joined — Create Peer Connection ───────────────────────────
  socket.on('viewer-joined', async ({ viewerId, viewerCount }) => {
    updateViewerCount(viewerCount);

    try {
      const pc = new RTCPeerConnection(ICE_CONFIG);
      peerConnections.set(viewerId, pc);
      candidateQueues.set(viewerId, []);

      // Add all local tracks (video + audio) to this connection
      localStream.getTracks().forEach(track => {
        pc.addTrack(track, localStream);
      });

      // Send ICE candidates to the viewer
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          socket.emit('ice-candidate', {
            targetId: viewerId,
            candidate: event.candidate
          });
        }
      };

      // Log & manage connection state transitions gracefully
      let failTimer = null;

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState;
        console.log(`📡 Peer ${viewerId} connection state: ${state}`);
        if (state === 'connected') {
          console.log(`✨ Connected to viewer ${viewerId} successfully!`);
          if (failTimer) {
            clearTimeout(failTimer);
            failTimer = null;
          }
        } else if (state === 'connecting') {
          if (failTimer) {
            clearTimeout(failTimer);
            failTimer = null;
          }
        } else if (state === 'failed') {
          if (!failTimer) {
            failTimer = setTimeout(() => {
              if (pc.connectionState === 'failed') {
                console.warn(`Connection failed with ${viewerId}, closing.`);
                pc.close();
                peerConnections.delete(viewerId);
                candidateQueues.delete(viewerId);
              }
            }, 6000);
          }
        }
      };

      // Create offer and send to viewer
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      socket.emit('offer', {
        targetId: viewerId,
        offer: pc.localDescription
      });

    } catch (err) {
      console.error(`Failed to create peer connection for viewer ${viewerId}:`, err);
    }
  });

  // ── Receive Answer from Viewer ───────────────────────────────────────────
  socket.on('answer', async ({ senderId, answer }) => {
    const pc = peerConnections.get(senderId);
    if (pc && pc.signalingState === 'have-local-offer') {
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));

        // Flush any buffered ICE candidates that arrived before the answer
        const queue = candidateQueues.get(senderId) || [];
        while (queue.length > 0) {
          const candidate = queue.shift();
          try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } catch (e) {
            console.warn('Buffered candidate error:', e);
          }
        }
      } catch (err) {
        console.error(`Failed to set answer from ${senderId}:`, err);
      }
    }
  });

  // ── Receive ICE Candidate from Viewer ────────────────────────────────────
  socket.on('ice-candidate', async ({ senderId, candidate }) => {
    if (!candidate) return;
    const pc = peerConnections.get(senderId);

    if (pc && pc.remoteDescription && pc.remoteDescription.type) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error(`ICE candidate error from ${senderId}:`, err);
      }
    } else {
      // Buffer until remote answer is applied
      if (!candidateQueues.has(senderId)) {
        candidateQueues.set(senderId, []);
      }
      candidateQueues.get(senderId).push(candidate);
    }
  });

  // ── Viewer Left ──────────────────────────────────────────────────────────
  socket.on('viewer-left', ({ viewerId, viewerCount }) => {
    updateViewerCount(viewerCount);
    const pc = peerConnections.get(viewerId);
    if (pc) {
      pc.close();
      peerConnections.delete(viewerId);
    }
  });

  // ── Stop Sharing ─────────────────────────────────────────────────────────
  function stopSharing() {
    // Notify server
    socket.emit('stop-sharing');

    // Close all peer connections
    peerConnections.forEach(pc => pc.close());
    peerConnections.clear();
    voice.closeAll();

    // Stop all media tracks
    if (localStream) {
      localStream.getTracks().forEach(track => track.stop());
      localStream = null;
    }

    // Reset UI
    previewVideo.srcObject = null;
    activeShareEl.classList.add('hidden');
    preShareEl.classList.remove('hidden');
    callBar.classList.add('hidden');
    document.body.classList.remove('is-live');
    chat.close();
    updateViewerCount(0);

    toast('You stopped sharing. The link no longer works.');
  }

  stopBtn.addEventListener('click', stopSharing);

  // ── Copy Link ────────────────────────────────────────────────────────────
  copyBtn.addEventListener('click', () => {
    const link = shareLinkEl.value;
    navigator.clipboard.writeText(link).then(() => {
      toast('Link copied');
    }).catch(() => {
      // Fallback: select the input
      shareLinkEl.select();
      document.execCommand('copy');
      toast('Link copied');
    });
  });

  // ── Helpers ──────────────────────────────────────────────────────────────
  function updateViewerCount(count) {
    viewerCountEl.textContent = count;
  }

})();
