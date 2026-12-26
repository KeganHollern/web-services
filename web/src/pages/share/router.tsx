import { Route, Routes } from "react-router";

import { PageNotFound } from "@/pages/404/page";

import { SharePage } from "./page";

export default function ShareRouter() {
    return (
        <Routes>
            <Route path="/" element={<SharePage />} />
            <Route path="*" element={<PageNotFound section="/share" />} />
        </Routes>
    );
}
