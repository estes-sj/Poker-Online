export interface PublicRoomSummary {
    roomId: string;
    slug: string;
    name: string;
    clubName: string | null;
    adminUsername: string;
    visibility: "private" | "club";
    status: string;
    passwordProtected: boolean;
    maxPlayers: number;
    seatedPlayerCount: number;
    handCount: number;
    createdAt: string;
    lastActivityAt: string;
    archivedAt: string | null;
    guestsAllowed?: boolean;
}

export async function fetchRooms(): Promise<PublicRoomSummary[]> {
    const baseUrl = process.env.GAME_INTERNAL_BASE_URL ?? process.env.NEXT_PUBLIC_GAME_HTTP_URL ?? "http://localhost:4200";

    try {
        const response = await fetch(new URL("/v1/rooms", baseUrl), {
            cache: "no-store",
        });

        if (!response.ok) {
            return [];
        }

        const payload = (await response.json()) as PublicRoomSummary[];
        return Array.isArray(payload) ? payload : [];
    } catch {
        return [];
    }
}
