"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/** Shows a time in the viewer's time zone. The server does not know the zone, so the text is filled in by the browser. */
export function LocalTime({ value, ...format }: { value: string } & Intl.DateTimeFormatOptions) {
    const isInBrowser = useSyncExternalStore(subscribe, () => true, () => false);

    return <time dateTime={value}>{isInBrowser ? new Date(value).toLocaleString("en-US", format) : ""}</time>;
}
