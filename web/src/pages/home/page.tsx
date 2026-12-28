import { useRef } from "react";

import { Face } from "@/components/face";
import { FitLines } from "@/components/fit-lines";
import { PageMeta } from "@/components/page-meta";
import { useReading } from "@/hooks/use-reading";
import { formatMonth } from "@/lib/dates";
import "@/styles/poster.css";

import { cover, games, posts, projects, socials, story, words } from "./data";
import { useReel } from "./use-reel";
import "./home.css";

/** The glasses stay put and reflect whatever you have scrolled to, as if he's reading along. */
export default function HomePage() {
    const { at, show, next, src, quick } = useReel();
    const main = useRef<HTMLElement>(null);
    const { art } = useReading(main);

    return (
        <div className="poster home">
            <PageMeta
                title="Kegan Hollern — Software, Robot, and Cheat Engineer"
                description="Kegan Hollern (kegan.eth) makes things and breaks things. Small web tools, projects and a blog about taking software apart."
            />
            <button type="button" className="face-pinned home-face" onClick={next} aria-label="Show the next reflection">
                <Face src={art ?? src} quick={quick && !art} />
            </button>

            <main ref={main}>
                <section className="home-top" data-art="">
                    <div className="home-name-wide">
                        <FitLines as="h1" lines={["Kegan Hollern"]} />
                    </div>
                    {/* The same name in two lines for narrow screens, where the h1 is only there for screen readers. */}
                    <div className="home-name-stacked" aria-hidden>
                        <FitLines as="h2" lines={["Kegan", "Hollern"]} />
                    </div>
                    <ul className="home-words">
                        {words.map((word, index) => (
                            <li key={word.id}>
                                <a
                                    href={word.href}
                                    data-on={index === at || undefined}
                                    onPointerEnter={() => show(index)}
                                    onFocus={() => show(index)}
                                >
                                    {word.name}
                                </a>
                            </li>
                        ))}
                    </ul>
                    <p>I like to make things and break things.</p>
                </section>

                <section className="home-story" aria-label="About me">
                    <p data-art={cover(story.cheats)}>
                        I taught myself to code at 12 and was running a{" "}
                        <a href={`/blog/${story.cheats}`}>game cheats</a> business by 15.
                    </p>
                    <p data-art={cover(story.mods)}>
                        After that came years of modding, including a <a href="https://youtu.be/KUxwJuG81GY">battle royale for DayZ</a>.
                    </p>
                    <p data-art="/art/robots.webp">These days I write software for mobile robots.</p>
                </section>

                <section id="games" className="home-items" aria-labelledby="playing">
                    <h2 id="playing">For fun I make games</h2>
                    {games.map((game) => (
                        <a key={game.name} className="poster-row" href={game.href} data-art={game.art}>
                            <strong>{game.name}</strong>
                            <span>{game.line}</span>
                        </a>
                    ))}
                </section>

                <section className="home-items" aria-labelledby="making">
                    <h2 id="making">Lately I&apos;ve been making</h2>
                    {projects.map((project) => (
                        <a key={project.name} className="poster-row" href={project.href} data-art={project.art}>
                            <strong>{project.name}</strong>
                            <span>{project.line}</span>
                        </a>
                    ))}
                </section>

                <section className="home-items" aria-labelledby="breaking">
                    <h2 id="breaking">and writing about breaking</h2>
                    {posts.slice(0, 3).map((post) => (
                        <a key={post.slug} className="poster-row" href={`/blog/${post.slug}`} data-art={cover(post.slug)}>
                            <strong>{post.title}</strong>
                            <span>{formatMonth(post.date)}</span>
                        </a>
                    ))}
                    <a className="home-all" href="/blog">
                        All {posts.length} posts
                    </a>
                </section>
            </main>
            <footer className="home-foot">
                {socials.map((social) => (
                    <a key={social.label} href={social.href}>
                        {social.label}
                    </a>
                ))}
            </footer>
        </div>
    );
}
