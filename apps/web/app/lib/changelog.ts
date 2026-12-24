// Player-facing change log shown in the "What's changed" panel on the home page.
// Newest day first, one entry per day (the commit date in US Eastern time). Write for players:
// short sentences, no internal names. Plain text, except [words](https://...) becomes a link.
// The panel shows the newest MAX_ITEMS items at most.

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
        day: "2026-12-23",
        items: [
            feature("The table shows one clear turn signal: the active player's nameplate turns white and holds the clock."),
            feature("Bets slide into the pot, the pot slides to the winner, and cards are dealt from the middle."),
            feature("Raise buttons for half pot, three quarters, pot and all in. Fold, Call and Raise always stay in the same place."),
            feature("A Sound menu with a volume for cards and chips, your turn, and chat. Other players' moves are quieter."),
            feature("Phones get bigger cards and buttons, and turning the phone sideways moves the buttons to the right edge."),
            feature("Seat and rebuy requests show at the top of the table instead of covering the game."),
            feature("The home page starts with the live table. Guests can type a name and play."),
            feature("The tables page shows free seats and what you won or lost, and club pages show each player's last games."),
        ],
    },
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
    {
        day: "2026-11-14",
        items: [
            fix("Final calls are now counted in each hand's results."),
            fix("Chat, reactions and bets no longer overwrite each other when they arrive at the same moment."),
            fix("All-in hands are now recorded in the hand results."),
            fix("Chip counts and a few betting edge cases at the table are now correct."),
        ],
    },
    {
        day: "2026-10-20",
        items: [
            feature("Turn your mic or camera on with one tap."),
            feature("A queued move now waits a moment before it fires, so you can still change your mind."),
            feature("Open seats look tidier on phones."),
        ],
    },
    {
        day: "2026-10-19",
        items: [
            feature("Guest accounts: join a table without signing up."),
            feature("A cleaner phone layout for the table."),
            feature("A calmer, more consistent look for the home, tables, clubs and admin pages."),
        ],
    },
    {
        day: "2026-08-21",
        items: [
            feature("Each poker room can have its own name."),
            feature("House rules can be set in one place by the host."),
            feature("Better raise and action controls, and an easier game setup."),
            fix("Camera and mic connections are more reliable."),
            fix("When two people start a hand at once, everyone now sees the same winning hand."),
        ],
    },
    {
        day: "2026-05-15",
        items: [
            feature("Better room unlocking, raise controls and reactions."),
            feature("Hands can start by themselves."),
        ],
    },
    {
        day: "2026-05-14",
        items: [
            feature("Suggested reactions fly across the table."),
        ],
    },
    {
        day: "2026-05-12",
        items: [
            feature("A refreshed look, and easier club management."),
            feature("Better voice and video, and a more reliable connection to the table."),
        ],
    },
    {
        day: "2026-05-11",
        items: [
            feature("Chat and leaderboard visibility updates."),
            feature("Folded players' cameras fade out."),
        ],
    },
    {
        day: "2026-05-10",
        items: [
            fix("Chat messages are spaced more neatly."),
        ],
    },
    {
        day: "2026-05-08",
        items: [
            feature("More emoji, and better table reactions."),
            feature("A rebuilt phone layout."),
        ],
    },
    {
        day: "2026-05-07",
        items: [
            feature("A refined desktop table with better player controls."),
            fix("Starting a game at the same moment as someone else no longer deals two hands."),
        ],
    },
    {
        day: "2026-05-05",
        items: [
            fix("The blind schedule now works correctly."),
            feature("Better phone styling and table sizing."),
        ],
    },
    {
        day: "2026-05-04",
        items: [
            feature("Clubs, leaderboards and player standings."),
            feature("Hand names are shown at showdown."),
            feature("Default blinds, showdown updates and smoother table interactions."),
            feature("Archived games, better seat requests and private rooms."),
        ],
    },
    {
        day: "2026-04-30",
        items: [
            feature("Run it twice."),
            feature("Archived tables with hand replays."),
            fix("Several gameplay issues and table behaviours."),
        ],
    },
    {
        day: "2026-04-29",
        items: [
            feature("Bot players can fill empty seats."),
        ],
    },
    {
        day: "2026-04-28",
        items: [
            feature("Sound effects at the table."),
            fix("Raise rules now follow standard poker rules."),
        ],
    },
    {
        day: "2026-04-26",
        items: [
            feature("The game ledger is saved between sessions."),
        ],
    },
    {
        day: "2026-04-25",
        items: [
            feature("Equity indicators during all-in showdowns."),
            fix("The room list is in the right order."),
        ],
    },
];

export const MAX_ITEMS = 200;
