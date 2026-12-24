"use client";

import { useState } from "react";

import { previewTableSound, type TableSoundName } from "./table-sound-effects";
import { DEFAULT_SOUND_MIX, getSoundMix, setSoundMix, type SoundGroup, type SoundMix } from "./table-sound-mix";

const ROWS: Array<{ group: SoundGroup; label: string; hint: string; sample: TableSoundName }> = [
    { group: "game", label: "Cards and chips", hint: "Deals, bets, checks, folds", sample: "chipAction" },
    { group: "alerts", label: "Your turn", hint: "Turn, last seconds, seat requests", sample: "yourTurn" },
    { group: "chat", label: "Chat", hint: "New messages", sample: "chatMessage" },
];

export function TableSoundPanel() {
    const [mix, setMix] = useState(getSoundMix);
    const isMuted = Object.values(mix).every((level) => level === 0);

    function update(next: SoundMix) {
        setSoundMix(next);
        setMix(next);
    }

    return (
        <div className="table-menu-drawer__section">
            <span className="table-menu-drawer__eyebrow">Sound</span>
            {ROWS.map(({ group, label, hint, sample }) => (
                <label key={group} className="table-admin-field table-sound-row">
                    <span>{label}<small>{hint}</small></span>
                    <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={mix[group]}
                        aria-label={label}
                        onChange={(event) => update({ ...mix, [group]: Number(event.target.value) })}
                        onPointerUp={() => previewTableSound(sample)}
                        onKeyUp={() => previewTableSound(sample)}
                    />
                </label>
            ))}
            <button
                className="button button--secondary table-menu-drawer__button"
                type="button"
                onClick={() => update(isMuted ? DEFAULT_SOUND_MIX : { game: 0, alerts: 0, chat: 0 })}
            >
                {isMuted ? "Turn sound on" : "Mute all"}
            </button>
        </div>
    );
}
