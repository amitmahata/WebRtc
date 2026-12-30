/* ═══════════════════════════════════════════════════════════════════════════
   UI — Pieces shared by the presenter and viewer pages:
   toasts, icons, the chat panel and the live quality readout.
   ═══════════════════════════════════════════════════════════════════════════ */

window.InstaUI = (() => {
  'use strict';

  // ── Toast ────────────────────────────────────────────────────────────────
  function toast(message) {
    const el = document.getElementById('toast');
    el.querySelector('.toast-body').textContent = message;
    bootstrap.Toast.getOrCreateInstance(el, { delay: 4000 }).show();
  }

  // ── Icons (symbols live in /img/icons.svg) ───────────────────────────────
  function setIcon(button, name) {
    button.querySelector('.icon use').setAttribute('href', `/img/icons.svg#${name}`);
  }

  // ── Chat panel ───────────────────────────────────────────────────────────
  // getRoomId: used in the transcript. senderName: what others see.
  function createChat({ socket, senderName, getRoomId }) {
    const drawerEl   = document.getElementById('chat-drawer');
    const toggleBtn  = document.getElementById('chat-toggle-btn');
    const form       = document.getElementById('chat-form');
    const input      = document.getElementById('chat-input');
    const messagesEl = document.getElementById('chat-messages');
    const unreadEl   = document.getElementById('chat-unread');
    const emptyEl    = messagesEl.querySelector('.chat-empty');
    const drawer     = bootstrap.Offcanvas.getOrCreateInstance(drawerEl);

    let history = [];
    let unread = 0;
    let isOpen = false;

    function setUnread(count) {
      unread = count;
      unreadEl.textContent = count;
      unreadEl.classList.toggle('hidden', count === 0);
    }

    drawerEl.addEventListener('show.bs.offcanvas', () => {
      isOpen = true;
      document.body.classList.add('chat-open');
      toggleBtn.setAttribute('aria-expanded', 'true');
      setUnread(0);
    });

    drawerEl.addEventListener('shown.bs.offcanvas', () => {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      // On touch devices this would pop the keyboard over the conversation
      if (window.matchMedia('(pointer: fine)').matches) input.focus();
    });

    drawerEl.addEventListener('hide.bs.offcanvas', () => {
      isOpen = false;
      document.body.classList.remove('chat-open');
      toggleBtn.setAttribute('aria-expanded', 'false');
    });

    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.addEventListener('click', () => drawer.toggle());

    function span(className, text) {
      const el = document.createElement('span');
      el.className = className;
      el.textContent = text;
      return el;
    }

    // The server stamps messages in its own timezone, so format locally
    function localTime(msg) {
      return new Date(msg.isoTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    socket.on('chat-message', (msg) => {
      history.push(msg);
      emptyEl.remove();

      const isHost = msg.role === 'presenter';
      const isSelf = msg.senderId === socket.id;

      const item = document.createElement('div');
      item.className = isHost ? 'msg msg-host' : 'msg';
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      const name = isHost ? 'Presenter' : (msg.senderName || 'Viewer');
      meta.append(span('msg-sender', isSelf ? `${name} (you)` : name), span('msg-time', localTime(msg)));
      const text = document.createElement('div');
      text.className = 'msg-text';
      text.textContent = msg.message;
      item.append(meta, text);
      messagesEl.append(item);
      messagesEl.scrollTop = messagesEl.scrollHeight;

      if (!isOpen) setUnread(unread + 1);
    });

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const message = input.value.trim();
      if (!message) return;
      if (!socket.connected) {
        toast('You are offline. Your message was not sent.');
        return;
      }
      socket.emit('send-chat', { message, senderName });
      input.value = '';
      input.focus();
    });

    function saveTranscript() {
      if (history.length === 0) {
        toast('There are no messages to save yet.');
        return;
      }
      const roomId = getRoomId() || 'session';
      const lines = history.map((msg) => {
        const sender = msg.role === 'presenter' ? 'Presenter' : msg.senderName;
        return `[${localTime(msg)}] ${sender}: ${msg.message}`;
      });
      const content = [
        'InstaScreen chat transcript',
        `Session: ${roomId}`,
        `Saved: ${new Date().toLocaleString()}`,
        '',
        ...lines,
        ''
      ].join('\n');

      const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `instascreen-transcript-${roomId}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }

    document.getElementById('download-transcript-btn').addEventListener('click', saveTranscript);

    return {
      saveTranscript,
      close: () => drawer.hide(),
      hasMessages: () => history.length > 0,
      // Start empty for a new session on the same page
      reset() {
        history = [];
        setUnread(0);
        messagesEl.replaceChildren(emptyEl);
      }
    };
  }

  // ── Live quality readout ─────────────────────────────────────────────────
  // Reports the real frame size of the playing video, plus frames per second
  // counted over the last interval. A still screen sends few or no new frames,
  // so the rate is left out when nothing moved.
  function watchQuality(video, el) {
    const INTERVAL = 2000;
    let lastFrames = null;
    let lastTime = 0;

    function update() {
      const { videoWidth: w, videoHeight: h } = video;
      if (!video.srcObject || !w) {
        el.textContent = '';
        lastFrames = null;
        return;
      }
      let text = `${w} × ${h}`;
      if (video.getVideoPlaybackQuality) {
        const frames = video.getVideoPlaybackQuality().totalVideoFrames;
        const now = performance.now();
        if (lastFrames !== null && frames > lastFrames) {
          const fps = Math.round((frames - lastFrames) * 1000 / (now - lastTime));
          if (fps > 0) text += ` at ${fps} fps`;
        }
        lastFrames = frames;
        lastTime = now;
      }
      el.textContent = text;
    }

    setInterval(update, INTERVAL);
    video.addEventListener('loadedmetadata', update);
    video.addEventListener('emptied', update);
  }

  return { toast, setIcon, createChat, watchQuality };
})();
