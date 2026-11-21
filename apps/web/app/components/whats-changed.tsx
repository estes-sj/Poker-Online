"use client";

import { useState, type ReactNode } from "react";

import { CHANGES as ALL_CHANGES, MAX_ITEMS, type ChangeDay } from "../lib/changelog";

const DAYS_PER_PAGE = 3;

// Newest days first, cut off after MAX_ITEMS items in total.
const CHANGES: ChangeDay[] = (() => {
    const days: ChangeDay[] = [];
    let remaining = MAX_ITEMS;

    for (const entry of ALL_CHANGES) {
        if (remaining <= 0) break;
        days.push({ day: entry.day, items: entry.items.slice(0, remaining) });
        remaining -= entry.items.length;
    }

    return days;
})();

function formatDay(day: string, style: "long" | "short"): string {
    // Noon UTC keeps the calendar date the same in every time zone.
    return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", style === "long"
        ? { weekday: "long", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }
        : { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// Plain text, except [words](https://...) becomes a link.
function renderText(text: string): ReactNode[] {
    return text.split(/(\[[^\]]+\]\(https:\/\/[^)\s]+\))/g).map((part, index) => {
        const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(part);
        return link ? <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a> : part;
    });
}

export function WhatsChanged() {
    const [isOpen, setIsOpen] = useState(false);
    const [page, setPage] = useState(0);
    const pageCount = Math.ceil(CHANGES.length / DAYS_PER_PAGE);
    const days = CHANGES.slice(page * DAYS_PER_PAGE, (page + 1) * DAYS_PER_PAGE);

    if (CHANGES.length === 0) {
        return null;
    }

    return (
        <section className="whats-changed">
            <button className="wc-toggle" type="button" aria-expanded={isOpen} onClick={() => setIsOpen((open) => !open)}>
                <span>What&apos;s changed <span className="wc-toggle__date">(last update {formatDay(CHANGES[0]!.day, "short")})</span></span>
                <span className={`wc-caret${isOpen ? " wc-caret--open" : ""}`} aria-hidden="true">▾</span>
            </button>

            {isOpen ? (
                <div className="wc-body">
                    {days.map((entry) => (
                        <div key={entry.day} className="wc-day">
                            <h3 className="wc-day__heading">{formatDay(entry.day, "long")}</h3>
                            <ul className="wc-list">
                                {entry.items.map((item, index) => (
                                    <li key={index} className="wc-item">
                                        <span className={`wc-kind wc-kind--${item.kind}`}>{item.kind === "fix" ? "Fixed" : "New"}</span>
                                        <span>{renderText(item.text)}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ))}

                    {pageCount > 1 ? (
                        <div className="wc-pager">
                            <button className="button button--ghost" type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</button>
                            <span className="wc-pager__label">{page + 1} / {pageCount}</span>
                            <button className="button button--ghost" type="button" disabled={page >= pageCount - 1} onClick={() => setPage(page + 1)}>Older</button>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
