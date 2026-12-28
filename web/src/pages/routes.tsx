import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router";

import { PageNotFound } from "@/pages/404/page";

// Loaded one at a time. The editor brings in code from another server, which has no business on the other pages.
const HomePage = lazy(() => import("@/pages/home/page"));
const PingPage = lazy(() => import("@/pages/ping/page"));
const HegemonPage = lazy(() => import("@/pages/hegemon/page"));
const BlogRouter = lazy(() => import("@/pages/blog/router"));
const SecretRouter = lazy(() => import("@/pages/secret/router"));
const EditRouter = lazy(() => import("@/pages/edit/router"));
const ShareRouter = lazy(() => import("@/pages/share/router"));

/** Every page on the site. */
export function AppRoutes() {
    return (
        <Suspense>
            <Routes>
                <Route path="/" element={<HomePage />} />
                <Route path="/ping" element={<PingPage />} />
                <Route path="/hegemon" element={<HegemonPage />} />
                <Route path="/blog/*" element={<BlogRouter />} />
                <Route path="/secret/*" element={<SecretRouter />} />
                <Route path="/edit/*" element={<EditRouter />} />
                <Route path="/share/*" element={<ShareRouter />} />
                <Route path="*" element={<PageNotFound />} />
            </Routes>
        </Suspense>
    );
}
