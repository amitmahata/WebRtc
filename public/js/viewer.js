/* ═══════════════════════════════════════════════════════════════════════════
   Viewer — Receive & Display Shared Screen via WebRTC
   Handles: join room, receive offer, create answer, display remote stream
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
    console.log('✅ Viewer connected to signaling server:', socket.id);
    if (roomId) {
      // Pick up TURN servers (if configured) before any peer connection is made
      window.loadIceServers(ICE_CONFIG).then(() => joinRoom(roomId));
    }
  });

  socket.on('connect_error', (err) => {
    console.warn('⚠️ Viewer socket connection error:', err);
  });

  // ── State ────────────────────────────────────────────────────────────────
  let peerConnection = null;
  let remoteStream = null;
  let hasAudio = false;
  const candidateQueue = [];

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
  const connectingEl    = document.getElementById('connecting');
  const endedEl         = document.getElementById('ended');
  const streamContainer = document.getElementById('stream-container');
  const viewerVideo     = document.getElementById('viewer-video');
  const statusText      = document.getElementById('status-text');
  const fullscreenBtn   = document.getElementById('fullscreen-btn');
  const unmuteBtn       = document.getElementById('unmute-btn');
  const muteToggleBtn   = document.getElementById('mute-toggle-btn');
  const callBar         = document.getElementById('call-bar');
  const endedSaveBtn    = document.getElementById('ended-transcript-btn');

  const { toast, setIcon, createChat, watchQuality } = window.InstaUI;

  // ── Real-Time Voice (everyone in the room can talk) ──────────────────────
  const voice = window.createVoiceChat({
    socket,
    iceConfig: ICE_CONFIG,
    micButton: document.getElementById('mic-toggle-btn'),
    onError: toast
  });

  const viewerNick = sessionStorage.getItem('instascreen_nick') || `Viewer-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
  sessionStorage.setItem('instascreen_nick', viewerNick);

  // ── Extract Room ID from URL ─────────────────────────────────────────────
  const pathParts = window.location.pathname.split('/view/');
  const roomId = pathParts.length > 1 ? pathParts[1].replace(/\//g, '') : null;

  // ── Chat & quality readout ───────────────────────────────────────────────
  const chat = createChat({ socket, senderName: viewerNick, getRoomId: () => roomId });
  endedSaveBtn.addEventListener('click', chat.saveTranscript);

  watchQuality(viewerVideo, document.getElementById('quality'));

  if (!roomId) {
    showError('Invalid link. No room ID found in the URL.');
  }

  // ── Join Room ────────────────────────────────────────────────────
  function joinRoom(id) {
    statusText.textContent = 'Joining the session';

    socket.emit('join-room', id, (response) => {
      if (response && response.error) {
        showError(response.error);
        return;
      }
      statusText.textContent = 'Joined. Waiting for the picture';
      callBar.classList.remove('hidden');

      // Open voice connections to everyone already in the room
      voice.show();
      voice.connectTo(response.peers || []);
      voice.autoJoin();
    });
  }

  // ── Receive Offer from Presenter ─────────────────────────────────────────
  socket.on('offer', async ({ senderId, offer }) => {
    try {
      peerConnection = new RTCPeerConnection(ICE_CONFIG);

      // Create a fresh MediaStream to accumulate tracks
      remoteStream = new MediaStream();
      viewerVideo.srcObject = remoteStream;

      // When remote track arrives, add it to our stream
      peerConnection.ontrack = (event) => {
        console.log(`Received track: kind=${event.track.kind}, id=${event.track.id}`);

        // Add the track to our combined stream
        remoteStream.addTrack(event.track);

        if (event.track.kind === 'audio') {
          hasAudio = true;
        }

        // Show the stream container
        connectingEl.classList.add('hidden');
        endedEl.classList.add('hidden');
        streamContainer.classList.remove('hidden');

        // Force play (video starts muted for autoplay compliance)
        viewerVideo.play().then(() => {
          console.log('Video playback started successfully');
          if (hasAudio) {
            muteToggleBtn.classList.remove('hidden');
            unmuteBtn.classList.toggle('hidden', !viewerVideo.muted);
          }
        }).catch(err => {
          console.error('Autoplay failed:', err);
          unmuteBtn.querySelector('span').textContent = 'Play';
          unmuteBtn.classList.remove('hidden');
        });

        // Update page title
        document.title = 'Live: shared screen | InstaScreen';

        event.track.onended = () => {
          console.log(`Track ended: ${event.track.kind}`);
        };
      };

      // Send ICE candidates to the presenter
      peerConnection.onicecandidate = (event) => {
        if (event.candidate) {
          socket.emit('ice-candidate', {
            targetId: senderId,
            candidate: event.candidate
          });
        }
      };

      // Log & manage connection state transitions gracefully
      let failTimer = null;

      peerConnection.onconnectionstatechange = () => {
        const state = peerConnection.connectionState;
        console.log(`📡 Peer connection state: ${state}`);

        if (state === 'connected') {
          console.log('✨ WebRTC connection established successfully!');
          if (failTimer) {
            clearTimeout(failTimer);
            failTimer = null;
          }
          // Ensure video view is shown and error/loading states are hidden
          connectingEl.classList.add('hidden');
          endedEl.classList.add('hidden');
          streamContainer.classList.remove('hidden');
        } else if (state === 'connecting') {
          if (failTimer) {
            clearTimeout(failTimer);
            failTimer = null;
          }
        } else if (state === 'failed') {
          // Give candidates a 6-second grace window to negotiate or recover
          if (!failTimer) {
            failTimer = setTimeout(() => {
              if (peerConnection && peerConnection.connectionState === 'failed') {
                showError('Connection failed across networks. Please refresh to retry.');
              }
            }, 6000);
          }
        } else if (state === 'disconnected') {
          console.log('Peer disconnected, waiting for reconnection...');
        }
      };

      // Set remote description (the offer) and create an answer
      await peerConnection.setRemoteDescription(new RTCSessionDescription(offer));

      // Process any buffered ICE candidates that arrived before the offer description was set
      while (candidateQueue.length > 0) {
        const cand = candidateQueue.shift();
        try {
          await peerConnection.addIceCandidate(new RTCIceCandidate(cand));
        } catch (e) {
          console.warn('Buffered candidate error:', e);
        }
      }

      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);

      // Send answer back to presenter
      socket.emit('answer', {
        targetId: senderId,
        answer: peerConnection.localDescription
      });

    } catch (err) {
      console.error('Error handling offer:', err);
      showError('Failed to connect to the stream. Please try refreshing the page.');
    }
  });

  // ── Receive ICE Candidate from Presenter ─────────────────────────────────
  socket.on('ice-candidate', async ({ senderId, candidate }) => {
    if (!candidate) return;

    if (peerConnection && peerConnection.remoteDescription && peerConnection.remoteDescription.type) {
      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error('ICE candidate error:', err);
      }
    } else {
      // Buffer candidate until remote description is set
      candidateQueue.push(candidate);
    }
  });

  // ── Stream Stopped ───────────────────────────────────────────────────────
  socket.on('sharing-stopped', () => {
    showEnded('The presenter stopped sharing', 'This link no longer works. Ask them for a new one if you need to see more.');
    callBar.classList.add('hidden');
    if (document.fullscreenElement) document.exitFullscreen();

    document.title = 'Sharing ended | InstaScreen';

    if (peerConnection) {
      peerConnection.close();
      peerConnection = null;
    }
    remoteStream = null;
    voice.closeAll();
  });

  // ── Sound Controls ───────────────────────────────────────────────────────
  function setMuted(muted) {
    viewerVideo.muted = muted;
    if (!muted) viewerVideo.play().catch(() => {});
    unmuteBtn.classList.add('hidden');
    setIcon(muteToggleBtn, muted ? 'volume-mute-fill' : 'volume-up-fill');
    const label = muted ? 'Turn on sound' : 'Turn off sound';
    muteToggleBtn.title = label;
    muteToggleBtn.setAttribute('aria-label', label);
  }

  unmuteBtn.addEventListener('click', () => setMuted(false));
  muteToggleBtn.addEventListener('click', () => setMuted(!viewerVideo.muted));

  // ── Fullscreen Toggle ────────────────────────────────────────────────────
  // The whole page goes full screen, so the controls and chat stay reachable
  fullscreenBtn.addEventListener('click', () => {
    const page = document.documentElement;
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (page.requestFullscreen) {
      page.requestFullscreen().catch(() => {});
    } else if (viewerVideo.webkitEnterFullscreen) {
      viewerVideo.webkitEnterFullscreen(); // iPhone: only videos can go full screen
    }
  });

  // ── Helpers ──────────────────────────────────────────────────────────────
  // Closes the chat too: on phones it would cover the message
  function showEnded(title, message) {
    connectingEl.classList.add('hidden');
    streamContainer.classList.add('hidden');
    unmuteBtn.classList.add('hidden');
    chat.close();
    endedEl.querySelector('h1').textContent = title;
    endedEl.querySelector('p').textContent = message;
    endedSaveBtn.classList.toggle('hidden', !chat.hasMessages());
    endedEl.classList.remove('hidden');
  }

  function showError(message) {
    showEnded('Unable to connect', message);
  }

})();
