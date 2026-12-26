import { useEffect, useState } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

export function collabDebug(...args: unknown[]) {
    if (typeof window !== 'undefined' && localStorage.getItem('debug-collab') === 'true') {
        console.debug('[collab]', ...args);
    }
}

// None of them close to the site's red, which is always your own cursor.
const CURSOR_COLORS = [
    '#22d3ee', // cyan
    '#3b82f6', // blue
    '#22c55e', // green
    '#f59e0b', // amber
    '#a855f7', // purple
    '#ec4899', // pink
    '#14b8a6', // teal
    '#fda4af', // rose
    '#6366f1', // indigo
    '#84cc16', // lime
];

const ANONYMOUS_NAMES = [
    'Curious Fox', 'Brave Owl', 'Swift Falcon', 'Gentle Deer',
    'Clever Otter', 'Bold Eagle', 'Calm Turtle', 'Quick Hare',
    'Wise Raven', 'Kind Dolphin',
];

function randomFrom<T>(arr: T[]): T {
    return arr[Math.floor(Math.random() * arr.length)];
}

const ASK_EVERY = 10_000;
const CHECK_EVERY = 5_000;

type Connection = Pick<WebsocketProvider, 'shouldConnect' | 'wsconnected' | 'wsconnecting' | 'wsLastMessageReceived' | 'connect' | 'disconnect'>;

function reconnect(provider: Connection) {
    // Not after leaving the page.
    if (!provider.shouldConnect) return;
    provider.disconnect();
    provider.connect();
}

/**
 * Notices a connection that died without a word, like when the Wi-Fi goes away. Run it every CHECK_EVERY: three in a row
 * without an answer is too many. It counts and doesn't look at the clock because browsers slow hidden tabs down.
 */
export function silenceCheck(provider: Connection): () => void {
    let heard = provider.wsLastMessageReceived;
    let quiet = 0;
    return () => {
        const waiting = provider.wsconnected || provider.wsconnecting;
        quiet = waiting && provider.wsLastMessageReceived === heard ? quiet + 1 : 0;
        heard = provider.wsLastMessageReceived;
        if (quiet < 3) return;
        quiet = 0;
        reconnect(provider);
    };
}

/** Something nobody else has, if someone who goes first has yours and there's anything left. */
export function redraw(own: string, first: unknown[], taken: unknown[], all: string[]): string {
    if (!first.includes(own)) return own;
    const free = all.filter((option) => option !== own && !taken.includes(option));
    return free.length ? randomFrom(free) : own;
}

function buildWsUrl(): string {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/api/editor/ws`;
}

export interface CollaborativeEditor {
    ydoc: Y.Doc;
    provider: WebsocketProvider;
    ytext: Y.Text;
    awareness: WebsocketProvider['awareness'];
    status: 'connecting' | 'connected' | 'disconnected';
}

export function useCollaborativeEditor(docId: string | null): CollaborativeEditor | null {
    const [result, setResult] = useState<CollaborativeEditor | null>(null);
    const [status, setStatus] = useState<CollaborativeEditor['status']>('connecting');

    useEffect(() => {
        if (!docId) return;

        setStatus('connecting');

        const ydoc = new Y.Doc();
        const wsUrl = buildWsUrl();
        // The server says nothing while you're alone and not typing, so ask it for something now and then.
        const provider = new WebsocketProvider(wsUrl, docId, ydoc, { resyncInterval: ASK_EVERY });
        // Its own check hangs up after 30 quiet seconds, also when a hidden tab was just too slow to ask.
        clearInterval(provider._checkInterval);
        const checks = window.setInterval(silenceCheck(provider), CHECK_EVERY);
        const wentOffline = () => reconnect(provider);
        const cameOnline = () => {
            if (!provider.wsconnected) reconnect(provider);
        };
        window.addEventListener('offline', wentOffline);
        window.addEventListener('online', cameOnline);
        const ytext = ydoc.getText('content');

        collabDebug('Y.Doc created', { docId, clientID: ydoc.clientID });

        let color = randomFrom(CURSOR_COLORS);
        let name = randomFrom(ANONYMOUS_NAMES);

        provider.on('status', ({ status: s }: { status: string }) => {
            collabDebug('provider status', { docId, status: s });
            setStatus(s as CollaborativeEditor['status']);
            if (s === 'connected') {
                // Defer awareness update so it never fires during a Y.js model
                // content change, which would trigger MonacoBinding._rerenderDecorations
                // recursively inside deltaDecorations and throw.
                queueMicrotask(() => {
                    provider.awareness.setLocalStateField('user', { name, color });
                });
            }
        });

        provider.on('sync', (synced: boolean) => {
            collabDebug('provider sync', { docId, synced });
        });

        provider.on('connection-close', (event: CloseEvent | null) => {
            collabDebug('provider connection-close', { docId, code: event?.code, reason: event?.reason });
        });

        provider.on('connection-error', (event: Event) => {
            collabDebug('provider connection-error', { docId, event });
        });

        // Set awareness state immediately too in case already connected
        provider.awareness.setLocalStateField('user', { name, color });
        collabDebug('awareness local state set', { docId, name, color });

        setResult({ ydoc, provider, ytext, awareness: provider.awareness, status: 'connecting' });

        // Two people can draw the same name or color. The one with the higher number draws again.
        const avoidDoubles = () => {
            const others = [...provider.awareness.getStates()].filter(([id]) => id !== ydoc.clientID);
            const first = others.filter(([id]) => id < ydoc.clientID).map(([, state]) => state.user);
            const newName = redraw(name, first.map((user) => user?.name), others.map(([, state]) => state.user?.name), ANONYMOUS_NAMES);
            const newColor = redraw(color, first.map((user) => user?.color), others.map(([, state]) => state.user?.color), CURSOR_COLORS);
            if (newName === name && newColor === color) return;
            name = newName;
            color = newColor;
            // Not in the middle of someone's change, for the same reason as above.
            queueMicrotask(() => provider.awareness.setLocalStateField('user', { name, color }));
        };
        provider.awareness.on('change', avoidDoubles);

        // Browsers can keep a page you left asleep, connection and all, and everyone else would still see you in the document.
        const leave = () => provider.disconnect();
        const comeBack = (event: PageTransitionEvent) => {
            if (event.persisted) provider.connect();
        };
        window.addEventListener('pagehide', leave);
        window.addEventListener('pageshow', comeBack);

        return () => {
            collabDebug('Y.Doc destroying', { docId, clientID: ydoc.clientID });
            window.clearInterval(checks);
            window.removeEventListener('offline', wentOffline);
            window.removeEventListener('online', cameOnline);
            window.removeEventListener('pagehide', leave);
            window.removeEventListener('pageshow', comeBack);
            provider.destroy();
            ydoc.destroy();
            setResult(null);
        };
    }, [docId]);

    // Mutate in place so the returned object is referentially stable.
    // Components that need status read it from the hook's
    // separate state; the binding effect only depends on ytext/awareness.
    if (result) {
        result.status = status;
    }

    return result;
}
