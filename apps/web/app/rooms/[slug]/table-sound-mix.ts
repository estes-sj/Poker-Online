export type SoundGroup = "game" | "alerts" | "chat";
export type SoundMix = Record<SoundGroup, number>;

const STORAGE_KEY = "river-club-sound-mix";
export const DEFAULT_SOUND_MIX: SoundMix = { game: 1, alerts: 1, chat: 0.7 };

let mix: SoundMix | null = null;

/** Volume of each kind of sound, from 0 to 1, as last set in this browser. */
export function getSoundMix(): SoundMix {
    if (!mix) {
        try {
            mix = parseSoundMix(window.localStorage.getItem(STORAGE_KEY));
        } catch {
            mix = DEFAULT_SOUND_MIX;
        }
    }

    return mix;
}

export function setSoundMix(next: SoundMix) {
    mix = next;

    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
        // Without storage the setting lasts until the page closes.
    }
}

export function parseSoundMix(stored: string | null): SoundMix {
    let saved: Partial<Record<SoundGroup, unknown>> | null = null;

    try {
        saved = JSON.parse(stored ?? "null");
    } catch {
        // A damaged setting falls back to the defaults.
    }

    const level = (group: SoundGroup) => {
        const value = saved?.[group];
        return typeof value === "number" && value >= 0 && value <= 1 ? value : DEFAULT_SOUND_MIX[group];
    };

    return { game: level("game"), alerts: level("alerts"), chat: level("chat") };
}
