import Link from "next/link";

import { LocalTime } from "../components/local-time";
import { MyResult, MyRoomsProvider, RoomAction, SeatDots } from "../components/my-rooms";
import { PageHeader, SiteHeader } from "../components/site-header";
import { fetchRooms, type PublicRoomSummary } from "../lib/rooms";

export const dynamic = "force-dynamic";

export default async function RoomsPage() {
    const rooms = await fetchRooms();
    const liveRooms = rooms.filter((room) => room.status !== "archived");
    const archivedRooms = rooms.filter((room) => room.status === "archived");

    return (
        <div className="site">
            <SiteHeader current="rooms" />
            <main className="site-main">
                <PageHeader
                    title="Tables"
                    description="Join a live table, or open an archived session to review its ledger and replay hands."
                />

                <MyRoomsProvider>
                    <section className="page-section">
                        <div className="section-header">
                            <h2>Live</h2>
                            <span className="count">{liveRooms.length}</span>
                        </div>
                        {liveRooms.length ? (
                            <ul className="row-list">
                                {liveRooms.map((room) => (
                                    <RoomRow key={room.roomId} room={room} />
                                ))}
                            </ul>
                        ) : (
                            <p className="empty-state">No live tables right now.</p>
                        )}
                    </section>

                    <section className="page-section">
                        <div className="section-header">
                            <h2>Archived</h2>
                            <span className="count">{archivedRooms.length}</span>
                        </div>
                        {archivedRooms.length ? (
                            <ul className="row-list">
                                {archivedRooms.map((room) => (
                                    <RoomRow key={room.roomId} room={room} />
                                ))}
                            </ul>
                        ) : (
                            <p className="empty-state">Archived sessions appear here after the host archives a table.</p>
                        )}
                    </section>
                </MyRoomsProvider>
            </main>
        </div>
    );
}

function RoomRow({ room }: { room: PublicRoomSummary }) {
    const isArchived = room.status === "archived";
    const access = room.passwordProtected ? "Password" : room.visibility === "club" ? "Club" : "Open";

    return (
        <li className="row-list__item">
            <div className="row-list__main">
                <div className="row-list__title">
                    <Link className="row-list__link" href={`/rooms/${room.slug}`}>{room.name}</Link>
                    {isArchived ? null : <StatusBadge status={room.status} />}
                </div>
                <div className="row-list__meta">
                    <span>Host {room.adminUsername}</span>
                    {room.clubName ? <span>{room.clubName}</span> : null}
                    <span>{access}</span>
                    {room.guestsAllowed && !isArchived ? <span>Guests welcome</span> : null}
                    <span>
                        {isArchived ? "Archived " : "Active "}
                        <LocalTime value={(isArchived && room.archivedAt) || room.lastActivityAt} dateStyle="medium" timeStyle="short" />
                    </span>
                </div>
            </div>
            <dl className="row-list__stats">
                {isArchived ? <MyResult slug={room.slug} /> : (
                    <div className="seat-stat">
                        <dt>Seated</dt>
                        <dd>{room.seatedPlayerCount}/{room.maxPlayers}</dd>
                        <dd><SeatDots taken={room.seatedPlayerCount} seats={room.maxPlayers} /></dd>
                    </div>
                )}
                <div>
                    <dt>Hands</dt>
                    <dd>{room.handCount}</dd>
                </div>
            </dl>
            <div className="row-list__action">
                <RoomAction room={room} />
            </div>
        </li>
    );
}

function StatusBadge({ status }: { status: string }) {
    const label = formatRoomStatus(status);

    return <span className={`status-badge status-badge--${label.toLowerCase()}`}>{label}</span>;
}

function formatRoomStatus(status: string): string {
    if (status === "archived") {
        return "Archived";
    }

    if (status === "active") {
        return "Active";
    }

    if (status === "paused") {
        return "Paused";
    }

    return "Waiting";
}
