import Link from "next/link";

import { PageHeader, SiteHeader } from "../components/site-header";
import { fetchClub, fetchClubs, formatProfit, profitClass } from "../lib/clubs";

export const dynamic = "force-dynamic";

export default async function ClubsPage() {
    // shortcut: loads every club in full for its top three. Add them to the list reply if clubs ever number in the dozens.
    const clubs = await Promise.all((await fetchClubs()).map(async (club) => ({
        ...club,
        topThree: (await fetchClub(club.slug))?.leaderboard.slice(0, 3) ?? [],
    })));

    return (
        <div className="site">
            <SiteHeader current="clubs" />
            <main className="site-main">
                <PageHeader
                    title="Clubs"
                    description="Clubs track results across recurring games. Winnings from every linked table add up on the club leaderboard."
                />

                <section className="page-section">
                    {clubs.length ? (
                        <ul className="row-list">
                            {clubs.map((club) => (
                                <li key={club.clubId} className="row-list__item">
                                    <div className="row-list__main">
                                        <div className="row-list__title">
                                            <Link className="row-list__link" href={`/clubs/${club.slug}`}>{club.name}</Link>
                                        </div>
                                        <div className="row-list__meta">
                                            <span>Run by {club.ownerUsername}</span>
                                            <span>Updated {formatTimestamp(club.updatedAt)}</span>
                                        </div>
                                        {club.topThree.length ? (
                                            <ol className="top-three" aria-label="Top players">
                                                {club.topThree.map((entry, index) => (
                                                    <li key={entry.entryKey}>
                                                        <b>{index + 1}</b> {entry.displayName ?? entry.username}{" "}
                                                        <span className={profitClass(entry.totalProfit)}>{formatProfit(entry.totalProfit)}</span>
                                                    </li>
                                                ))}
                                            </ol>
                                        ) : null}
                                    </div>
                                    <dl className="row-list__stats">
                                        <div>
                                            <dt>Members</dt>
                                            <dd>{club.memberCount}</dd>
                                        </div>
                                        <div>
                                            <dt>Tables</dt>
                                            <dd>{club.linkedRoomCount}</dd>
                                        </div>
                                    </dl>
                                    <div className="row-list__action">
                                        <Link className="button button--secondary button--small" href={`/clubs/${club.slug}`}>
                                            Leaderboard
                                        </Link>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="empty-state">No clubs yet.</p>
                    )}
                </section>
            </main>
        </div>
    );
}

function formatTimestamp(value: string): string {
    try {
        return new Intl.DateTimeFormat(undefined, {
            month: "short",
            day: "numeric",
            year: "numeric",
        }).format(new Date(value));
    } catch {
        return value;
    }
}