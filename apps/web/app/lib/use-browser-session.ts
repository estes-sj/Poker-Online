"use client";

import { useEffect, useState } from "react";

import { readStoredBrowserSession, SESSION_STORAGE_EVENT, type BrowserSessionState } from "./browser-session";

/** The signed-in session, kept up to date when any part of the page signs in or out. Null until the page has loaded. */
export function useBrowserSession(): BrowserSessionState | null {
    const [session, setSession] = useState<BrowserSessionState | null>(null);

    useEffect(() => {
        const sync = () => setSession(readStoredBrowserSession());
        sync();
        window.addEventListener(SESSION_STORAGE_EVENT, sync);
        return () => window.removeEventListener(SESSION_STORAGE_EVENT, sync);
    }, []);

    return session;
}
