---
name: lofi-hiphop
description: Dusty nocturnal lo-fi and chillhop - extended 9th and 13th Rhodes and felt piano voicings, laid-back J Dilla swing, warm low-pass bus, kick-to-sub sidechain.
triggers: [lofi, lo-fi, lo fi, chillhop, chill hop, study beats, beats to study, jazzhop, j dilla, dilla, nujabes, boom bap, rhodes, chill, sleepy, rainy, late night, лоуфай, лоу-фай, лофай, чилхоп, чилл, расслаб, спокойн, ночь, ночн, дожд, уютн, для учёбы, для учебы, сонн]
---
# Lo-fi hip hop (chillhop)

## Sound
Warm, dusty, slightly out of focus. Rhodes or felt piano chords with rich extensions, a lazy swung kit, round sub bass ducking under the kick, vinyl crackle and tape wobble. Tempo 70 to 90 BPM, minor or Dorian keys (D minor, F minor, Bb major with ii-V motion).

## Harmony
- ii9 - V13 - Imaj9 - vi9 (in F: Gm9 - C13 - Fmaj9 - Dm9).
- Minor loop: i9 - iv9 - bVII13 - bIIImaj7 (Dm9 - Gm9 - C13 - Fmaj7).
- Voice chords between MIDI 52 and 76: drop the root to the bass, keep 3rd, 7th, 9th in the keys. Never stack 3 notes below 48.

## Groove
- Kick on 1 and the "and" of 2 (or 3), snare on 2 and 4 pushed late.
- Swing 0.55 to 0.62 on hats; snare 15 to 20 ms behind the grid (humanizeMs 8 to 12).
- Velocity 55 to 90; ghost hats around 40.
- Chords strummed slightly (strumMs 20 to 35) so they feel played.

## Parts
- Keys: `rhodes` or felt piano, whole or half-note chords with small rhythmic anticipations.
- Bass: sub or upright, roots and fifths, long notes, ducked by the kick.
- Texture: vinyl and rain via promptPhrase; no extra layers needed.

## Arrangement arc
Rain intro 28 (keys alone, low-pass) -> Loop A 54 -> Loop B 68 (add a counter-melody) -> Fade 34. Loops of 4 or 8 bars, `loopBars` keeps the JSON tiny.

## Fast ops
```
{"op":"apply_chord_progression","layerId":"keys","chords":["Gm9","C13","Fmaj9","Dm9"],"voicing":"felt","octave":4,"energy":55}
{"op":"generate_drum_groove","layerId":"drums","style":"lofi","energy":50}
{"op":"apply_groove","layerId":"drums","swing":0.6,"humanizeMs":10}
{"op":"apply_groove","layerId":"keys","strumMs":28}
{"op":"generate_bassline","layerId":"bass","chords":["Gm9","C13","Fmaj9","Dm9"],"style":"sub_duck","energy":50}
{"op":"set_bus","warmth":80,"space":55,"glue":50,"sidechain":55}
```

## Production rules
- High end rolled off on the bus (warmth 70 to 85), not on single layers.
- Space 50 to 60: a short room, never a big hall.
- Sidechain 50 to 60 so the sub breathes with the kick.

## Studio render prompt recipe
"dusty lo-fi hip hop, warm Rhodes with jazzy 9th chords, lazy swung boom bap drums with late snare, round sub bass, vinyl crackle, soft rain, tape wobble, low-pass warmth, late night study mood, 82 BPM, F major"
