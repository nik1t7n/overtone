---
name: stadium-90s-pop
description: 90s Michael Jackson and New Jack Swing stadium funk-pop - staccato vocal phrasing, swung 16th ghost-note snares, punchy brass stabs, tight synth bass, build-to-drop energy arcs.
triggers: [michael jackson, mj, new jack swing, njs, teddy riley, janet jackson, bobby brown, funk pop, funk-pop, stadium pop, smooth criminal, billie jean, 90s pop, 90s funk, майкл джексон, джексон, нью джек свинг, фанк, фанк-поп, стадионный поп, поп 90-х, 90-х, девяностые]
---
# Stadium 90s pop (Michael Jackson / New Jack Swing)

## Sound
Tight, percussive, confident. Everything is short: staccato synth bass, clipped guitar chops, brass stabs, a vocal that hiccups between phrases. Drums swing hard on 16ths with ghost snares. Tempo 100 to 118 BPM (New Jack Swing) or 116 to 128 (dance-pop). Minor keys for drive (A minor, F# minor, Eb minor).

## Harmony
- Minor vamp: i - iv (Am - Dm) or i7 - IV7 (Am7 - D7, Dorian) for verses.
- Chorus lifts to relative major moves: VI - VII - i, or iv7 - V7sus4 - i.
- Pre-chorus: one stop-time bar (everything out except voice) before the drop.

## Parts
- Bass: staccato 16ths on the synth bass, octave jumps, rests on the snare. Keep notes short (dur 0.2 or less).
- Drums: kick on 1 and the "a" of 2, snare on 2 and 4, ghost snares at velocity 35 to 50 on 16th offbeats, swing 0.55 to 0.62.
- Brass: stabs of 2 to 4 notes on the offbeats, chord tones voiced 60 to 76.
- Keys: staccato funk chords on the upbeats, never sustained.

## Arrangement arc
Beat In 48 -> Verse 72 -> Build 86 (add brass, snare rolls, riser) -> Drop 98 (full band, brass plus gang vocal). Use one stop-time bar before the drop.

## Fast ops
```
{"op":"generate_drum_groove","layerId":"drums","style":"stadium_90s","energy":85,"fill":true}
{"op":"apply_groove","layerId":"drums","swing":0.58,"humanizeMs":6}
{"op":"generate_bassline","layerId":"bass","chords":["Am7","D7"],"style":"house","energy":80}
{"op":"apply_chord_progression","layerId":"keys","chords":["Am7","D7"],"voicing":"staccato_funk","octave":4,"energy":75}
{"op":"set_section_energy","sectionId":"drop","energy":98,"scaleVelocity":true}
```
Bus: `{"op":"set_bus","warmth":35,"space":30,"glue":75,"sidechain":25}`. Brass pan 15 right, guitar chops 30 left.

## Vocal and lyric rules
- Short words on 16ths, breath accents ("hee", "dah") between lines.
- Hooks repeat 2 to 4 words; the title lands on the downbeat of the chorus.

## Studio render prompt recipe
"1991 new jack swing funk pop, Michael Jackson Dangerous era, hard swung 16th drum machine with ghost snares, tight staccato synth bass, punchy brass stabs, clipped funk guitar, staccato male vocal with hiccups, stadium energy, 112 BPM, A minor"
