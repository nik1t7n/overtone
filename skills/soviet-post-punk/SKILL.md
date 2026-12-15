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
{"op":"set_layer_fx","layerId":"bass","chorus":42,"drive":8}
{"op":"set_layer_fx","layerId":"gtr","drive":0,"chorus":62,"delay":34,"reverb":36,"sustain":82,"tone":58,"pan":-18}
```
Bus: `{"op":"set_bus","warmth":24,"space":42,"glue":40,"sidechain":0}`. Keep `apply_groove` swing at 0 and keep `drive: 0` on clean post-punk guitar so it stays crystal-clear like a Roland JC-120 (only raise `drive` when the user asks for overdrive/crunch).

## Production rules
- Bass up front, guitar singing through Roland JC-120 stereo chorus + warm analog tape echo, vocal dry and close.
- Guitar melodies MUST use connected, singing legato note durations (1 to 2 beats per note, MIDI 52..74, never choppy 1/16th blips) so strings ring and flow like Yuri Kasparyan in "Spokoynaya Noch".
- Instruments: bass as `rockbass` with chorus, guitar `postpunk_guitar` (or `jazz_guitar` for warmer ballads), drums kit `rock` or `synthwave`.

## Studio render prompt recipe
"late 80s Soviet post-punk, Kino style, melodic chorus bass lead, steady LinnDrum drum machine, sparse clean electric guitar with chorus and slapback echo, cold analog synth pad, deadpan baritone vocal, 1987 tape recording, 120 BPM, A minor"
