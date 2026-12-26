import { Route, Routes } from "react-router";

import { PageNotFound } from "@/pages/404/page";

import { EditPage } from "./page";

export default function EditRouter() {
    return (
        <Routes>
            <Route path="/" element={<EditPage />} />
            <Route path="*" element={<PageNotFound section="/edit" />} />
        </Routes>
    );
}
