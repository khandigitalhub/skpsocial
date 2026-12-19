// Socket.IO singleton for the SKP client. Authenticates via the session cookie.
import { io } from 'socket.io-client';

let socket = null;

export function connectSocket() {
  if (socket) return socket;
  socket = io({ withCredentials: true, transports: ['websocket', 'polling'], autoConnect: true });
  return socket;
}

export function getSocket() {
  return connectSocket();
}

export function disconnectSocket() {
  if (socket) {
    try { socket.disconnect(); } catch {}
    socket = null;
  }
}
