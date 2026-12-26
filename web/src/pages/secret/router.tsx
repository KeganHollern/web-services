import { Route, Routes } from "react-router";

import { PageNotFound } from "@/pages/404/page";

import { SecretEditorPage } from "./editor";
import { SecretViewerPage } from "./viewer";

export default function SecretRouter() {
    return (
        <Routes>
            <Route path="/" element={<SecretEditorPage />} />
            <Route path="/s/:id" element={<SecretViewerPage />} />
            <Route path="*" element={<PageNotFound section="/secret" />} />
        </Routes>
    );
}
