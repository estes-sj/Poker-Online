import { expect, it } from "vitest";

import { DEFAULT_SOUND_MIX, parseSoundMix } from "./table-sound-mix";

it("keeps saved levels and replaces anything unusable", () => {
    expect(parseSoundMix('{"game":0,"alerts":0.5,"chat":1}')).toEqual({ game: 0, alerts: 0.5, chat: 1 });
    expect(parseSoundMix('{"game":7,"alerts":"loud"}')).toEqual(DEFAULT_SOUND_MIX);
    expect(parseSoundMix(null)).toEqual(DEFAULT_SOUND_MIX);
    expect(parseSoundMix("{broken")).toEqual(DEFAULT_SOUND_MIX);
});
