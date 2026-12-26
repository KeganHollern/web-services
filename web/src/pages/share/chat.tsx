import { useEffect, useRef, useState, type FormEvent } from "react";

import { LONGEST, type ChatState } from "./use-chat";

export function Chat({ chat }: { chat: ChatState }) {
    const [text, setText] = useState("");
    const list = useRef<HTMLOListElement>(null);
    const input = useRef<HTMLInputElement>(null);

    useEffect(() => {
        input.current?.focus();
    }, []);

    useEffect(() => {
        list.current?.scrollTo({ top: list.current.scrollHeight });
    }, [chat.messages]);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (text.trim() && chat.send(text.trim())) setText("");
    };

    return (
        <section className="share-chat" aria-label="Chat">
            <ol ref={list} role="log">
                {chat.messages.length === 0 && <li className="share-note">Only the two of you can read this, and it&apos;s gone when you stop.</li>}
                {chat.messages.map((message) => (
                    <li key={message.id} data-you={message.you || undefined}>
                        <span className="sr-only">{message.you ? "You: " : "Them: "}</span>
                        {message.text}
                    </li>
                ))}
            </ol>
            <form onSubmit={submit}>
                <input ref={input} aria-label="Message" placeholder="Say something" autoComplete="off" maxLength={LONGEST} value={text} onChange={(event) => setText(event.target.value)} />
                <button className="share-quiet">Send</button>
            </form>
        </section>
    );
}
