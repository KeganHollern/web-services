import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";

import { BackLink } from "@/components/back-link";
import { Face } from "@/components/face";
import { PageMeta } from "@/components/page-meta";
import { useReading } from "@/hooks/use-reading";
import { formatMonth } from "@/lib/dates";
import "@/styles/poster.css";

import { cover, Modules } from "./posts";
import { Title } from "./title";
import "./browse.css";

const posts = Modules.map(({ metadata }) => metadata);
const art = (slug: string) => cover(slug, 768);
const withTag = (tag: string) => posts.filter((post) => post.tags.includes(tag));

/** Tags that more than one post has, most used first. The rest still work from the post itself. */
const tags = [...new Set(posts.flatMap((post) => post.tags))]
    .map((tag) => ({ tag, count: withTag(tag).length }))
    .filter(({ count }) => count > 1)
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .map(({ tag }) => tag);

/** All posts, with the glasses reflecting the cover of whichever one you have reached. */
export function BrowsePage() {
    const active = useSearchParams()[0].get("tag");
    const visible = useMemo(() => (active ? withTag(active) : posts), [active]);
    const main = useRef<HTMLElement>(null);
    const { art: seen, read } = useReading(main, active ?? "");
    /** The tag being pointed at. */
    const [peek, setPeek] = useState<string | null>(null);

    const newest = (peek && withTag(peek)[0]) || visible[0] || posts[0];

    return (
        <div className="poster blog">
            <PageMeta
                title="Lystic's Blog"
                description="Posts on game-cheat development, DMA hardware, low-level Windows internals, Ethereum, and other things Kegan has been building or breaking."
            />
            <div className="face-pinned">
                <BackLink to="/" className="blog-home">
                    Home
                </BackLink>
                <Face src={(!peek && seen) || art(newest.slug)} />
            </div>
            <main ref={main}>
                <div className="blog-top">
                    <h1>Blog</h1>
                    <nav aria-label="Posts by tag">
                        <Link to="/blog" aria-current={active ? undefined : "true"}>
                            All
                        </Link>
                        {(active && !tags.includes(active) ? [active, ...tags] : tags).map((tag) => (
                            <Link
                                key={tag}
                                to={tag === active ? "/blog" : `/blog?tag=${encodeURIComponent(tag)}`}
                                aria-current={tag === active ? "true" : undefined}
                                onPointerEnter={() => setPeek(tag)}
                                onPointerLeave={() => setPeek(null)}
                            >
                                {tag}
                            </Link>
                        ))}
                    </nav>
                </div>
                {visible.length === 0 && <p className="blog-empty">No posts tagged {active}.</p>}
                <ul>
                    {visible.map((post) => (
                        <li key={post.slug}>
                            <Link
                                to={`/blog/${post.slug}`}
                                className="poster-row"
                                data-art={art(post.slug)}
                                // Not onPointerEnter, which also fires when a row scrolls under a resting mouse.
                                onPointerMove={(event) => read(event.currentTarget)}
                                onFocus={(event) => read(event.currentTarget)}
                            >
                                <strong>
                                    <Title>{post.title}</Title>
                                </strong>
                                <span>{formatMonth(post.date)}</span>
                            </Link>
                        </li>
                    ))}
                </ul>
            </main>
        </div>
    );
}
