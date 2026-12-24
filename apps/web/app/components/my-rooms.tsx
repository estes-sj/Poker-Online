"use client";

import Link from "next/link";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { buildBrowserHttpUrl, getBrowserGameHttpBaseUrl } from "../lib/public-service-urls";
import type { PublicRoomSummary } from "../lib/rooms";
import { useBrowserSession } from "../lib/use-browser-session";

/** What the signed-in player has at one table. The stack is null when they are not sitting there. */
export interface MyRoom {
    slug: string;
    stack: number | null;
    netResult: number;
}

const MyRoomsContext = createContext<ReadonlyMap<string, MyRoom>>(new Map());

export const useMyRooms = () => useContext(MyRoomsContext);

/** Loads the player's own seats and results once for every row inside. */
export function MyRoomsProvider({ children }: { children: ReactNode }) {
    const token = useBrowserSession()?.token;
    const [rooms, setRooms] = useState<ReadonlyMap<string, MyRoom>>(new Map());

    useEffect(() => {
        const controller = new AbortController();
        setRooms(new Map());

        if (token) {
            fetch(buildBrowserHttpUrl(getBrowserGameHttpBaseUrl(), "/v1/me/rooms"), {
                headers: { Authorization: `Bearer ${token}` },
                signal: controller.signal,
            })
                .then(async (response) => {
                    if (response.ok) {
                        const list = (await response.json()) as MyRoom[];
                        setRooms(new Map(list.map((room) => [room.slug, room])));
                    }
                })
                // The page works without it, only less personal.
                .catch(() => undefined);
        }

        return () => controller.abort();
    }, [token]);

    return <MyRoomsContext.Provider value={rooms}>{children}</MyRoomsContext.Provider>;
}

export function SeatDots({ taken, seats }: { taken: number; seats: number }) {
    return (
        <span className="seat-dots" aria-hidden="true">
            {Array.from({ length: seats }, (_, index) => <i key={index} className={index < taken ? "seat-dots__taken" : undefined} />)}
        </span>
    );
}

export function RoomAction({ room }: { room: PublicRoomSummary }) {
    const isSeated = typeof useMyRooms().get(room.slug)?.stack === "number";
    const isArchived = room.status === "archived";
    const label = isArchived
        ? "Review"
        : isSeated
            ? "Back to table"
            : room.seatedPlayerCount >= room.maxPlayers ? "Watch" : "Join";

    return (
        <Link className={`button ${isSeated && !isArchived ? "button--primary" : "button--secondary"} button--small`} href={`/rooms/${room.slug}`}>
            {label}
        </Link>
    );
}

export function MyResult({ slug }: { slug: string }) {
    const net = useMyRooms().get(slug)?.netResult;

    if (net === undefined) {
        return null;
    }

    return (
        <div>
            <dt>Your result</dt>
            <dd className={net > 0 ? "value--positive" : net < 0 ? "value--negative" : undefined}>{net > 0 ? "+" : ""}{net.toLocaleString("en-US")}</dd>
        </div>
    );
}

/** Marks the reader's own row in a list of players. */
export function YouTag({ accountIds }: { accountIds: string[] }) {
    const session = useBrowserSession();
    return session && accountIds.includes(session.account.id) ? <span className="tag tag--you">You</span> : null;
}
