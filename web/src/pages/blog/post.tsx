import { MDXProvider } from "@mdx-js/react";
import { Suspense, type ReactNode } from "react";
import { Link } from "react-router";

import { BackLink } from "@/components/back-link";
import { PageMeta } from "@/components/page-meta";
import { formatDay } from "@/lib/dates";
import { webpVariants } from "@/lib/utils";
import "@/styles/poster.css";

import { mdxComponents } from "./components";
import { Title } from "./title";
import "./post.css";

type BlogPostProps = {
    children?: ReactNode;
    title: string;
    description?: string;
    image?: string;
    date?: string;
    tags?: string[];
};

export function Post({ children, title, description, image, date, tags = [] }: BlogPostProps) {
    return (
        <div className="poster post">
            <PageMeta title={title} description={description} image={image} type="article" />
            <BackLink to="/blog" className="post-back">
                Blog
            </BackLink>
            <main>
                <article>
                    {image && (
                        <picture>
                            <source srcSet={webpVariants(image)?.srcSet} sizes="100vw" type="image/webp" />
                            <img src={image} alt="" width={1280} height={720} className="post-cover" fetchPriority="high" />
                        </picture>
                    )}
                    <h1>
                        <Title>{title}</Title>
                    </h1>
                    <div className="post-meta">
                        {date && <time dateTime={date}>{formatDay(date)}</time>}
                        {tags.map((tag) => (
                            <Link key={tag} to={`/blog?tag=${encodeURIComponent(tag)}`}>
                                {tag}
                            </Link>
                        ))}
                    </div>
                    <div className="post-body">
                        <Suspense>
                            <MDXProvider components={mdxComponents}>{children}</MDXProvider>
                        </Suspense>
                    </div>
                </article>
            </main>
            <footer className="post-foot">
                <Link to="/blog">All posts</Link>
                <Link to="/">Kegan Hollern</Link>
            </footer>
        </div>
    );
}
