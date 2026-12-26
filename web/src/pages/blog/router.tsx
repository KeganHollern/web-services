import { lazy } from "react";
import { Route, Routes } from "react-router";

import { PageNotFound } from "@/pages/404/page";

import { BrowsePage } from "./browse";
import { Post } from "./post";
import { Modules } from "./posts";
import TestPage from "./typeography.mdx";

const posts = Modules.map(({ metadata, importFn }) => ({ ...metadata, Content: lazy(importFn) }));

export default function BlogRouter() {
    return (
        <Routes>
            <Route path="/" element={<BrowsePage />} />

            {/* Shows everything a post can contain, only while developing. */}
            {import.meta.env.DEV && (
                <Route
                    path="/test"
                    element={
                        <Post title="test">
                            <TestPage />
                        </Post>
                    }
                />
            )}

            {/* The optional date is for old WordPress addresses that other sites and search engines still link to. */}
            {posts.map(({ slug, title, description, image, date, tags, Content }) => (
                <Route
                    key={slug}
                    path={`:year?/:month?/:day?/${slug}`}
                    element={
                        <Post title={title} description={description} image={image} date={date} tags={tags}>
                            <Content />
                        </Post>
                    }
                />
            ))}

            <Route path="*" element={<PageNotFound section="/blog" />} />
        </Routes>
    );
}
