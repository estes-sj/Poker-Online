"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { createGuestSession } from "../lib/guest-auth";
import type { PublicRoomSummary } from "../lib/rooms";
import { submitForm } from "../lib/submit-form";
import { useBrowserSession } from "../lib/use-browser-session";
import { RecoveryCodeNotice } from "./account-card";
import { SeatDots, useMyRooms } from "./my-rooms";

/** The running table, first on the home page. Your own table wins over the others. */
export function LiveTable({ rooms }: { rooms: PublicRoomSummary[] }) {
    const router = useRouter();
    const session = useBrowserSession();
    const myRooms = useMyRooms();
    const [error, setError] = useState<string | null>(null);
    const [isJoining, setIsJoining] = useState(false);
    const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
    const stackAt = (room: PublicRoomSummary) => myRooms.get(room.slug)?.stack ?? null;
    const room = rooms.find((entry) => stackAt(entry) !== null) ?? rooms[0];

    if (!room) {
        return null;
    }

    const stack = stackAt(room);
    const href = `/rooms/${room.slug}`;

    async function joinAsGuest(formData: FormData) {
        setIsJoining(true);
        setError(null);

        try {
            setRecoveryCode((await createGuestSession(String(formData.get("displayName") ?? ""), room!.slug)).recoveryCode);
        } catch (joinError) {
            setError(joinError instanceof Error ? joinError.message : "Unable to start as a guest.");
        } finally {
            setIsJoining(false);
        }
    }

    return (
        <section className="card live-table" aria-label="Live table">
            <div className="live-table__text">
                <span className="status-badge status-badge--active">Live now</span>
                <h2>{room.name}</h2>
                <p>
                    {stack !== null ? `You have ${stack.toLocaleString("en-US")} chips. ` : ""}
                    Hand {room.handCount}, {room.seatedPlayerCount} of {room.maxPlayers} seated.
                </p>
                <SeatDots taken={room.seatedPlayerCount} seats={room.maxPlayers} />
            </div>
            {recoveryCode ? (
                <RecoveryCodeNotice code={recoveryCode} onDone={() => router.push(href)} />
            ) : session || !room.guestsAllowed ? (
                <Link className="button button--primary live-table__action" href={href}>
                    {stack !== null ? "Back to table" : room.seatedPlayerCount >= room.maxPlayers ? "Watch" : "Join table"}
                </Link>
            ) : (
                <form className="live-table__guest" onSubmit={submitForm(joinAsGuest)}>
                    <label className="field__label" htmlFor="live-guest-name">Your name</label>
                    <input className="control-input" id="live-guest-name" name="displayName" autoComplete="nickname" required minLength={2} maxLength={24} />
                    <button className="button button--primary" type="submit" disabled={isJoining}>{isJoining ? "Starting..." : "Play as guest"}</button>
                    {error ? <p className="form-error">{error}</p> : null}
                </form>
            )}
        </section>
    );
}
