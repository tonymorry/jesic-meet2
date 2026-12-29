/**
 * JESic Meet - Real-time WebSocket Client & Hooks
 * Gestione WebSocket bidirezionale in tempo reale (Chat, Nuovi Membri, Presenza, Eventi, Ruoli)
 * con rilevamento connessioni fantasma (pong watchdog), riconnessione immediata al rientro
 * in primo piano/rete e backoff esponenziale.
 */

import { useEffect, useState, useRef } from 'react';

type EventCallback = (payload: any) => void;

class RealtimeClient {
  private ws: WebSocket | null = null;
  private listeners = new Map<string, Set<EventCallback>>();
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private pingInterval: ReturnType<typeof setInterval> | null = null;
  private pongTimeout: ReturnType<typeof setTimeout> | null = null;
  private currentUserId: string | null = null;
  private currentUserName: string | null = null;
  private isConnecting = false;
  private hasConnectedOnce = false;
  private reconnectAttempts = 0;
  public isConnected = false;
  public onlineUserIds: string[] = [];

  constructor() {
    if (typeof window !== 'undefined') {
      this.connect();
      this.attachLifecycleListeners();
    }
  }

  private attachLifecycleListeners() {
    const handleWakeUp = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      this.ensureAliveOrReconnect();
    };

    window.addEventListener('online', () => {
      this.reconnectAttempts = 0;
      this.ensureAliveOrReconnect();
    });
    window.addEventListener('focus', handleWakeUp);
    window.addEventListener('pageshow', handleWakeUp);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.ensureAliveOrReconnect();
        }
      });
    }
  }

  private clearTimers() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private sendPingProbe(timeoutMs: number = 5000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify({ event: 'ping', ts: Date.now() }));
      if (this.pongTimeout) clearTimeout(this.pongTimeout);
      this.pongTimeout = setTimeout(() => {
        // Connessione half-open / fantasma (tipica su mobile/iOS/proxy): chiudi e riconnetti subito
        if (this.ws) {
          try {
            this.ws.close();
          } catch {}
        }
      }, timeoutMs);
    } catch {
      this.forceReconnect();
    }
  }

  public ensureAliveOrReconnect() {
    if (typeof window === 'undefined') return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.reconnectAttempts = 0;
      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = null;
      }
      this.connect();
      return;
    }

    if (this.ws.readyState === WebSocket.OPEN) {
      // Verifica attiva in max 3 secondi che il socket non sia congelato dal sistema operativo
      this.sendPingProbe(3000);
    }
  }

  private forceReconnect() {
    this.clearTimers();
    this.isConnecting = false;
    this.isConnected = false;
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onclose = null;
        oldWs.onerror = null;
        oldWs.close();
      } catch {}
    }
    this.emitLocal('connection_status', { connected: false });
    this.scheduleReconnect();
  }

  public connect() {
    if (
      this.isConnecting ||
      (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING))
    ) {
      return;
    }

    this.isConnecting = true;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;

    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.isConnecting = false;
        this.isConnected = true;
        this.reconnectAttempts = 0;
        this.emitLocal('connection_status', { connected: true });
        if (isReconnect) {
          this.emitLocal('realtime:reconnected', { timestamp: Date.now() });
        } else {
          this.emitLocal('realtime:connected', { timestamp: Date.now() });
        }

        // Identifica l'utente se già loggato
        if (this.currentUserId) {
          this.identify(this.currentUserId, this.currentUserName || undefined);
        }

        // Avvia heartbeat periodico con rilevamento pong
        this.clearTimers();
        this.pingInterval = setInterval(() => {
          this.sendPingProbe(5000);
        }, 18000);
      };

      socket.onmessage = (event) => {
        if (this.ws !== socket) return;
        // Qualsiasi traffico dal server conferma che la connessione è viva
        if (this.pongTimeout) {
          clearTimeout(this.pongTimeout);
          this.pongTimeout = null;
        }
        try {
          const data = JSON.parse(event.data);
          if (data.event === 'pong') return;

          if (data.event === 'presence:sync' && Array.isArray(data.payload?.onlineUserIds)) {
            this.onlineUserIds = data.payload.onlineUserIds;
          }

          if (data.event) {
            this.emitLocal(data.event, data.payload);
          }
        } catch (err) {
          console.warn('[RealtimeClient] Errore parsing messaggio WS:', err);
        }
      };

      socket.onclose = () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.isConnecting = false;
        this.isConnected = false;
        this.clearTimers();
        this.emitLocal('connection_status', { connected: false });
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        if (this.ws !== socket) return;
        this.isConnecting = false;
        try {
          socket.close();
        } catch {}
      };
    } catch {
      this.isConnecting = false;
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout);
    const delay = Math.min(4000, 500 * Math.pow(2, Math.min(this.reconnectAttempts, 3)));
    this.reconnectAttempts += 1;
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connect();
    }, delay);
  }

  public identify(userId: string, userName?: string) {
    this.currentUserId = userId;
    this.currentUserName = userName || null;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          event: 'identify',
          payload: { userId, userName },
        })
      );
    }
  }

  public on(event: string, callback: EventCallback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback);
    return () => this.off(event, callback);
  }

  public off(event: string, callback: EventCallback) {
    const set = this.listeners.get(event);
    if (set) {
      set.delete(callback);
      if (set.size === 0) {
        this.listeners.delete(event);
      }
    }
  }

  private emitLocal(event: string, payload: any) {
    const set = this.listeners.get(event);
    if (set) {
      set.forEach((cb) => {
        try {
          cb(payload);
        } catch (err) {
          console.error(`[RealtimeClient] Errore nel listener per ${event}:`, err);
        }
      });
    }
  }

  public send(event: string, payload: any) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ event, payload }));
    }
  }
}

export const realtimeClient = new RealtimeClient();

/**
 * Hook React per sottoscriversi a eventi WebSocket con cleanup automatico
 */
export function useRealtimeSubscription(event: string, callback: EventCallback) {
  const cbRef = useRef(callback);
  cbRef.current = callback;

  useEffect(() => {
    const handler = (payload: any) => {
      cbRef.current(payload);
    };
    const unsubscribe = realtimeClient.on(event, handler);
    return () => {
      unsubscribe();
    };
  }, [event]);
}

/**
 * Hook React per monitorare la lista degli utenti attualmente online in tempo reale
 */
export function useRealtimePresence() {
  const [onlineUsers, setOnlineUsers] = useState<string[]>(realtimeClient.onlineUserIds);

  useEffect(() => {
    const handleSync = (payload: { onlineUserIds: string[] }) => {
      if (Array.isArray(payload?.onlineUserIds)) {
        setOnlineUsers(payload.onlineUserIds);
      }
    };
    const unsubscribe = realtimeClient.on('presence:sync', handleSync);
    return () => {
      unsubscribe();
    };
  }, []);

  return onlineUsers;
}
