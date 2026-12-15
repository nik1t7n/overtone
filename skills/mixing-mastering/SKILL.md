---
name: mixing-mastering
description: Mix and arrangement hygiene - frequency separation, low-end carving, stereo spread, section energy arcs, bus warmth, space, glue and sidechain, and when to use render_to_stems versus add_audio_layer.
triggers: [mix, mixing, master, mastering, muddy, mud, low end, low-end, bass, kick, eq, panning, stereo, loud, louder, clipping, reverb, compress, sidechain, energy, chorus, drop, punch, clarity, сведени, свести, мастеринг, мастер, мутн, грязн, бас, низ, панорам, стерео, громк, клиппинг, ревер, компресс, сайдчейн, энерги, припев, дроп, плотн, чище, прозрачн]
---
# Mixing and mastering

## Frequency separation
- One owner per register. Bass and kick own MIDI 28 to 47. Chords live from 48 (C3) up to 76. Lead melody 60 to 88. Pads above 55.
- Never voice 3 or more notes below MIDI 48 at once: it turns to mud. Move chord voicings up an octave or drop the bass note from the chord.
- Lead and chords in the same octave fight: move the chord voicing down to 52 to 64 under a lead at 67 plus, or invert it.
- A bass note a semitone against the melody (minor 9th) sounds like a wrong note; change the bass to the chord root or fifth.

## Stereo
- Center: kick, snare, bass, lead vocal or lead melody.
- Spread: guitars 20 to 35 left, keys or second guitar 20 to 35 right, pads wide, hats 10 right.
- `{"op":"set_layer_fx","layerId":"gtr","pan":-25}` (pan -100..100).

## Section energy arc
Intro 30 to 45 -> Verse 60 -> Pre 75 -> Chorus 95 -> Bridge 50 to 65 -> Final chorus 100.
- `{"op":"set_section_energy","sectionId":"chorus","energy":95,"scaleVelocity":true}`
- Energy comes from density (more layers, 16ths instead of 8ths), register (octave up), and velocity, in that order. Volume alone is the weakest lever.
- Remove something before the chorus (one drum bar, a stop) so the lift feels bigger.

## Bus (0..100)
- warmth: tape saturation and high roll-off. 30 to 45 pop, 50 to 60 rock, 70 to 85 lo-fi.
- space: shared reverb. 25 to 35 tight funk, 40 to 55 rock and lo-fi, 60 plus ambient.
- glue: bus compression. 50 to 65 natural, 70 to 80 punchy pop.
- sidechain: kick ducks bass and pads. 0 rock, 20 to 30 pop, 50 to 60 lo-fi and house.
`{"op":"set_bus","warmth":50,"space":40,"glue":60,"sidechain":20}`

## Gain staging
Keep layer volumes around 0.6 to 0.85; many layers near 1.0 clip the bus. Pull the loudest layer down before pushing others up.

## Which engine
- `render_to_stems`: the user has notes and wants a real band. One render, every instrument locked, 6 stems. Default for "make it sound real".
- `add_audio_layer` (Lego): exactly ONE extra live part on top of an existing studio mix (stems already present). Never stack several over bare MIDI.
- Note ops (`apply_chord_progression`, `generate_bassline`, `generate_drum_groove`): fast editable drafts, instant playback, no GPU.

## Quick fixes from the critic
- mud -> `apply_chord_progression` with `octave` 4, or `transpose` the chord layer +12.
- clash -> regenerate the bass with `generate_bassline` on the real chords.
- flat arc -> `set_section_energy` per section along the arc above.
- clipping -> `set_layer` volume down on the two loudest layers.
