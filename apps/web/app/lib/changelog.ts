// Player-facing change log shown in the "What's changed" panel on the home page.
// Newest day first, one entry per day (the commit date in US Eastern time). Write for players:
// short sentences, no internal names. Plain text, except [words](https://...) becomes a link.

export type ChangeKind = "fix" | "feature";

export interface ChangeItem {
    kind: ChangeKind;
    text: string;
}

export interface ChangeDay {
    day: string;
    items: ChangeItem[];
}

const fix = (text: string): ChangeItem => ({ kind: "fix", text });
const feature = (text: string): ChangeItem => ({ kind: "feature", text });

export const CHANGES: ChangeDay[] = [
    {
        day: "2026-11-21",
        items: [
            feature("Hosts can wash a stuck hand from the admin menu. Everyone gets back exactly what they put in, and the next hand starts."),
            feature("This \"What's changed\" panel."),
            fix("Folding when you could have checked behind a short all-in no longer loses the extra chips you had put in."),
            fix("A hand where everyone is all-in from the blinds and antes now plays out instead of freezing."),
            fix("When the big blind is all-in for less than a full blind, everyone else still pays the full big blind to play."),
            fix("After a short all-in, players who already acted can only call or fold, as in standard rules."),
            fix("A double tap or a slow connection can no longer make your action count for a later decision."),
            fix("The quick Bet button bets exactly the amount it shows."),
            fix("Players who only got their own uncalled chips back are no longer shown as winners."),
            fix("Long sessions no longer get slower hand after hand, and the table uses far less mobile data."),
            fix("After a server restart, the table carries on by itself, and players who left in the meantime are no longer dealt in."),
            fix("The host's table settings no longer reset while they are being edited."),
        ],
    },
];
