---
name: soviet-post-punk
description: Kino and Molchat Doma late-80s post-punk - hypnotic chorus-drenched melodic bass lead, steady LinnDrum beat, sparse single-string clean guitar with chorus and slapback echo, moody minor loops.
triggers: [post-punk, post punk, postpunk, kino, tsoi, viktor tsoi, molchat doma, joy division, the cure, coldwave, cold wave, darkwave, soviet, ussr, 80s russian, кино, цой, виктор цой, молчат дома, пост-панк, постпанк, советский, ссср, восьмидесятые, группа крови, звезда по имени солнце, кукушка, хочу перемен]
---
# Soviet post-punk (Kino / Molchat Doma)

## Sound
Cold, hypnotic, nostalgic. The bass is the lead instrument, high on the neck, through chorus. Drums are a steady machine. Guitar plays sparse single-note melodies with chorus and slapback echo. A cold synth pad sits far back. Tempo 110 to 140 BPM, minor keys (A minor, E minor, D minor).

## Harmony
- Loops of 2 to 4 chords, mostly minor: i - VI - III - VII (Am - F - C - G), i - iv (Am - Dm), i - VII - VI - VII.
- Stay on one loop through verse and chorus; the change of energy comes from arrangement, not harmony.
- No 7ths or extensions. Power-chord or open-fifth guitar when it strums at all.

## Parts
- Bass: melodic eighth notes in the 45 to 60 MIDI range, root-fifth-octave patterns plus a stepwise hook. It carries the riff.
- Drums: kick on 1 and 3 (or four on the floor), snare on 2 and 4, straight closed hat 8ths, no swing, very few fills. LinnDrum feel.
- Guitar: one string, one note at a time, 4 to 8 note motif that repeats with small changes. Long sustains.
- Pad: whole-note chords above MIDI 60, low volume.

## Arrangement arc
Intro 45 (bass alone or bass plus drums) -> Verse 64 -> Bridge 54 (drop the guitar) -> Outro 82 (everything, guitar motif an octave up).

## Fast ops
```
{"op":"generate_bassline","layerId":"bass","chords":["Am","F","C","G"],"style":"post_punk","energy":70}
{"op":"generate_drum_groove","layerId":"drums","style":"post_punk","energy":65}
{"op":"apply_chord_progression","layerId":"pad","chords":["Am","F","C","G"],"voicing":"pad","octave":4,"energy":40}
{"op":"set_layer_fx","layerId":"bass","chorus":70,"drive":15}
{"op":"set_layer_fx","layerId":"gtr","chorus":80,"reverb":45,"pan":-20}
```
Bus: `{"op":"set_bus","warmth":55,"space":50,"glue":55,"sidechain":0}`. Keep `apply_groove` swing at 0.

## Production rules
- Bass up front, guitar slightly behind and to one side, vocal dry and close.
- Do not fill space. Silence between guitar notes is the style.
- Instruments: bass as `bass` with chorus, guitar `eguitar`, drums kit `synthwave` or a dry 80s kit.

## Studio render prompt recipe
"late 80s Soviet post-punk, Kino style, melodic chorus bass lead, steady LinnDrum drum machine, sparse clean electric guitar with chorus and slapback echo, cold analog synth pad, deadpan baritone vocal, 1987 tape recording, 120 BPM, A minor"
