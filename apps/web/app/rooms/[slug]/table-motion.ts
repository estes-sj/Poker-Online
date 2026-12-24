"use client";

import { useEffect, useLayoutEffect, useRef } from "react";

import type { RoomSnapshot } from "./room-types";

const CHIPS = ".table-seat__chips, .table-seat__bubble--default, .table-seat__bubble--live:not(.table-seat__bubble--fold):not(.table-seat__bubble--check)";

interface TableBefore {
    street: string;
    handId: string | null;
    completedHandId: string | null;
    chips: Array<{ label: string; rect: DOMRect }>;
}

function slideChips(label: string, from: DOMRect, to: DOMRect, options: { delay?: number; duration?: number } = {}) {
    const chip = document.createElement("div");
    chip.className = "chip-slide";
    chip.setAttribute("aria-hidden", "true");
    chip.textContent = label.replace(/[^\d,]/g, "");
    chip.style.left = `${from.left + from.width / 2}px`;
    chip.style.top = `${from.top + from.height / 2}px`;
    document.body.append(chip);
    const x = to.left + to.width / 2 - from.left - from.width / 2;
    const y = to.top + to.height / 2 - from.top - from.height / 2;
    chip.animate([
        { transform: "translate(-50%, -50%)", opacity: 1 },
        { transform: `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) scale(0.8)`, opacity: 0.9 },
    ], { delay: options.delay ?? 0, duration: options.duration ?? 380, easing: "cubic-bezier(0.3, 0.7, 0.3, 1)", fill: "both" }).onfinish = () => chip.remove();
}

function dealCards(pot: DOMRect) {
    const seatCount = document.querySelectorAll(".table-seat__cards").length;

    document.querySelectorAll<HTMLElement>(".table-seat__cards .playing-card__motion").forEach((card, index) => {
        const rect = card.getBoundingClientRect();
        const turn = (index % 2) * seatCount + Math.floor(index / 2);
        card.animate([
            { transform: `translate(${pot.left + pot.width / 2 - rect.left}px, ${pot.top - rect.top}px) rotate(-25deg) scale(0.7)`, opacity: 0 },
            { opacity: 1, offset: 0.3 },
            { transform: "none", opacity: 1 },
        ], { delay: turn * 40, duration: 300, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)", fill: "backwards" });
    });
}

/** Slides bets into the pot and the pot to the winner, deals cards from the middle, and buzzes the phone on your turn. */
export function useTableMotion(snapshot: RoomSnapshot | null) {
    const beforeRef = useRef<TableBefore | null>(null);
    const hand = snapshot?.currentHand ?? null;
    const street = `${hand?.id}:${hand?.street}`;
    const completedHandId = snapshot?.lastCompletedHand?.handId ?? null;

    // Runs after every render, because the bets leave the page in the same render that ends the street.
    useLayoutEffect(() => {
        const before = beforeRef.current;
        const pot = document.querySelector(".table-center__pot");
        const isStill = document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches;

        if (before && pot && !isStill && before.street !== street) {
            const potRect = pot.getBoundingClientRect();
            before.chips.forEach(({ label, rect }, index) => slideChips(label, rect, potRect, { delay: index * 25 }));

            if (completedHandId !== before.completedHandId) {
                // The bets reach the pot first.
                window.setTimeout(() => {
                    document.querySelectorAll(".table-seat--winner .table-seat__media").forEach((seat) => {
                        slideChips(pot.textContent ?? "", potRect, seat.getBoundingClientRect(), { duration: 620 });
                    });
                }, before.chips.length ? 420 : 0);
            }

            if (hand && hand.id !== before.handId) {
                dealCards(potRect);
            }
        }

        beforeRef.current = {
            street,
            handId: hand?.id ?? null,
            completedHandId,
            chips: [...document.querySelectorAll(CHIPS)]
                .filter((chip) => /\d/.test(chip.textContent ?? ""))
                .map((chip) => ({ label: chip.textContent ?? "", rect: chip.getBoundingClientRect() })),
        };
    });

    const isMyTurn = Boolean(hand?.heroActionState?.canAct);

    useEffect(() => {
        // Browsers refuse, and log an error, before the first tap on the page.
        if (isMyTurn && navigator.userActivation?.hasBeenActive) {
            navigator.vibrate?.(60);
        }
    }, [isMyTurn]);
}
