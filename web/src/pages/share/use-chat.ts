import { useEffect, useRef, useState } from "react";

import type { DataChannelHandle } from "@/lib/share/rtc";

/** What fits in one message. */
export const LONGEST = 4000;

export type Message = { id: number; you: boolean; text: string };

/** Goes straight to the other person like the picture does, and is gone when it's over. */
export function useChat(channel: DataChannelHandle | null) {
    const [messages, setMessages] = useState<Message[]>([]);
    const [seen, setSeen] = useState(0);
    const [open, setOpen] = useState(false);
    const ids = useRef(0);

    useEffect(() => {
        if (!channel) return;
        channel.onMessage((data) => {
            if (typeof data !== "string" || !data) return;
            setMessages((before) => [...before, { id: ids.current++, you: false, text: data.slice(0, LONGEST) }]);
        });
        return () => {
            setMessages([]);
            setSeen(0);
            setOpen(false);
        };
    }, [channel]);

    if (open && seen !== messages.length) setSeen(messages.length);

    /** Whether it went out. */
    const send = (text: string) => {
        try {
            channel?.send(text);
        } catch {
            return false;
        }
        setMessages((before) => [...before, { id: ids.current++, you: true, text }]);
        return true;
    };

    return { ready: !!channel, messages, unread: messages.length - seen, open, setOpen, send };
}

export type ChatState = ReturnType<typeof useChat>;
