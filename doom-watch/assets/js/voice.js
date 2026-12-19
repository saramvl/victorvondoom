const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

/**
 * Small WebRTC mesh for four-person rooms. Signalling stays on the same
 * authenticated Socket.IO connection; audio never passes through the server.
 */
export class VoiceRoom {
  constructor(socket, { onStatus = () => {} } = {}) {
    this.socket = socket;
    this.onStatus = onStatus;
    this.peers = new Map();
    this.memberIds = new Set();
    this.localStream = null;
    this.turnConfig = null;
    this.destroyed = false;
    this.handleSignal = this.handleSignal.bind(this);
    this.socket.on('voice:signal', this.handleSignal);
  }

  setTurnConfig(config) {
    this.turnConfig = config;
  }

  iceServers() {
    if (!this.turnConfig) return DEFAULT_ICE_SERVERS;
    return [...DEFAULT_ICE_SERVERS, {
      urls: this.turnConfig.urls,
      username: this.turnConfig.username,
      credential: this.turnConfig.credential,
    }];
  }

  updateMembers(members) {
    this.memberIds = new Set(
      members
        .map((member) => member.socketId)
        .filter((id) => id && id !== this.socket.id),
    );
    for (const id of [...this.peers.keys()]) {
      if (!this.memberIds.has(id)) this.closePeer(id);
    }
    for (const id of this.memberIds) this.ensurePeer(id);
  }

  ensurePeer(peerId) {
    if (this.destroyed || !peerId || peerId === this.socket.id) return null;
    if (this.peers.has(peerId)) return this.peers.get(peerId);
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('مرورگر از WebRTC پشتیبانی نمی‌کند.');
    }

    const pc = new RTCPeerConnection({ iceServers: this.iceServers() });
    const peer = {
      pc,
      peerId,
      polite: this.socket.id < peerId,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      audio: null,
    };
    this.peers.set(peerId, peer);

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      if (!peer.audio) {
        peer.audio = document.createElement('audio');
        peer.audio.autoplay = true;
        peer.audio.dataset.peer = peerId;
        document.getElementById('remoteAudio')?.append(peer.audio);
      }
      peer.audio.srcObject = stream;
      peer.audio.play().catch(() => {
        this.onStatus('برای شنیدن صدا، دوباره میکروفون را فعال کنید.');
      });
    };

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.socket.emit('voice:signal', {
        to: peerId,
        data: { candidate: event.candidate },
      });
    };

    pc.onnegotiationneeded = async () => {
      if (this.destroyed) return;
      try {
        peer.makingOffer = true;
        await pc.setLocalDescription();
        this.socket.emit('voice:signal', {
          to: peerId,
          data: { description: pc.localDescription },
        });
      } catch (error) {
        this.onStatus(error.message || 'ارتباط صوتی برقرار نشد.');
      } finally {
        peer.makingOffer = false;
      }
    };

    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) this.closePeer(peerId);
    };

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }
    return peer;
  }

  async enable() {
    if (this.localStream) return this.localStream;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('دسترسی به میکروفون در این مرورگر فعال نیست.');
    }
    this.localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    for (const id of this.memberIds) {
      const peer = this.ensurePeer(id);
      if (!peer) continue;
      for (const track of this.localStream.getTracks()) {
        if (!peer.pc.getSenders().some((sender) => sender.track === track)) {
          peer.pc.addTrack(track, this.localStream);
        }
      }
    }
    return this.localStream;
  }

  disable() {
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    for (const peer of this.peers.values()) {
      for (const sender of peer.pc.getSenders()) {
        if (sender.track?.kind === 'audio') peer.pc.removeTrack(sender);
      }
    }
  }

  async handleSignal({ from, data }) {
    if (this.destroyed || !from || !data) return;
    let peer;
    try {
      peer = this.ensurePeer(from);
      if (!peer) return;
      if (data.description) {
        const description = data.description;
        const offerCollision = description.type === 'offer' &&
          (peer.makingOffer || peer.pc.signalingState !== 'stable');
        peer.ignoreOffer = !peer.polite && offerCollision;
        if (peer.ignoreOffer) return;
        peer.isSettingRemoteAnswerPending = description.type === 'answer';
        await peer.pc.setRemoteDescription(description);
        peer.isSettingRemoteAnswerPending = false;
        if (description.type === 'offer') {
          await peer.pc.setLocalDescription();
          this.socket.emit('voice:signal', {
            to: from,
            data: { description: peer.pc.localDescription },
          });
        }
      } else if (data.candidate) {
        try {
          await peer.pc.addIceCandidate(data.candidate);
        } catch (error) {
          if (!peer.ignoreOffer) throw error;
        }
      }
    } catch (error) {
      this.onStatus(error.message || 'خطا در برقراری ارتباط صوتی.');
    }
  }

  closePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.pc.close();
    peer.audio?.remove();
    this.peers.delete(peerId);
  }

  destroy() {
    this.destroyed = true;
    this.disable();
    for (const id of [...this.peers.keys()]) this.closePeer(id);
    this.socket.off('voice:signal', this.handleSignal);
    this.memberIds.clear();
  }
}
