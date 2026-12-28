import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { BackLink } from "@/components/back-link";
import { PageMeta } from "@/components/page-meta";
import { gamePages } from "@/pages/game-pages";
import "@/styles/poster.css";

import { loadHighscore } from "./game/highscore";
import { runPing, type Round } from "./game/run";
import "./ping.css";

export default function PingPage() {
    const canvas = useRef<HTMLCanvasElement>(null);
    const words = useRef<HTMLElement>(null);
    const navigate = useNavigate();
    const [{ phase, score, best }, setRound] = useState<Round>(() => ({ phase: "ready", score: 0, best: loadHighscore() }));

    useEffect(
        () => runPing({ canvas: canvas.current!, words: words.current!, onRound: setRound, onBack: () => navigate("/") }),
        [navigate],
    );

    const record = phase === "over" && score > 0 && score === best;

    return (
        <div className="poster ping" data-phase={phase}>
            <PageMeta
                title={gamePages.ping.title}
                description={gamePages.ping.description}
                image={gamePages.ping.image}
            />
            <BackLink to="/" className="ping-home">
                Home
            </BackLink>
            <main ref={words}>
                <h1>Ping</h1>
                <p className="ping-score" aria-label={`Score ${score}`}>
                    {score}
                </p>
                {best > 0 && (
                    <p className="ping-best">
                        {record ? "New best" : "Best"} {best}
                    </p>
                )}
                {/* Both lines share one spot, so the page doesn't move when they change. */}
                <div className="ping-hint">
                    <p data-on={phase === "ready" || undefined}>
                        Tap, click or press space to jump. Hit the paddles and stay off the floor.
                    </p>
                    <p data-on={phase === "over" || undefined}>Tap, click or press space to go again.</p>
                </div>
            </main>
            <canvas ref={canvas} aria-hidden />
            <p role="status" className="sr-only">
                {phase === "over" && `Missed. You scored ${score}, and your best is ${best}.`}
            </p>
        </div>
    );
}
