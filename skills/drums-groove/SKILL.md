---
name: drums-groove
description: Studio drum programming playbook - picking one of the 12 sampled kits, mixing kits per piece with set_drum_piece, ghost snares, ride lifts, hat ratchet rolls and subtle sculpting so drums breathe instead of hammering.
triggers: [drum kit, drum groove, drum fill, drum sound, ghost note, ghost snare, hi-hat, hihat, hi hat, hat roll, snare roll, ratchet, ride cymbal, gated snare, linndrum, 909 kick, step sequencer, барабанн, ударн, хай-хэт, хэт, сбивк, малый барабан, рабочий барабан, бочк, тарелк, райд]
---
# Drums that groove

## Pick the kit first
The kit is the record's era. Choose it before writing a single hit (`set_instrument` with `drumKit`, or `drumKit` on a new layer).
- `indie`: Kino, Bi-2, Molchat Doma, post-punk. Dry tight snare, short room.
- `rock`: J-rock, arena, stadium choruses. Big snare, open toms.
- `acoustic`: studio pop and ballads. Natural and polite.
- `jazz`: brushes, feathered kick, ride carries time.
- `house`: TR-909, four on the floor, offbeat open hats.
- `trap808`: booming 808, crisp claps, rolling hats. `phonk` for the Memphis cowbell version.
- `synthwave`: LinnDrum, 80s gated snare.
- `lofi`, `dnb`, `metal`: what they say. `orchestral`: cinematic toms, timpani-like booms, epic hits.

## Mix and match per piece
One kit rarely fits every piece. Borrow single voices with `set_drum_piece`:
```
{"op":"set_drum_piece","layerId":"drums","voice":"kick","kit":"house","punch":0.3}
{"op":"set_drum_piece","layerId":"drums","voice":"snare","kit":"rock","tune":-1,"room":0.35}
{"op":"set_drum_piece","layerId":"drums","voice":"clap","kit":"synthwave","decay":1.4,"room":0.6}
```
That is a 909 kick, an acoustic snare and a gated 80s clap on one layer. `reset: true` puts a voice back on the layer kit.

## Never hammer on the head
Machine-gun 100-velocity grids are the number one sign of a robot. Write dynamics into every hit:
- Ghost snares at vel 35 to 55 on off-beat 16ths (the "e" and "a"), backbeats at 100 to 118, beat 4 a hair harder than beat 2.
- Hats accent the beat (vel 80) and drop on the "and" (vel 45 to 60). Never one flat velocity across a bar.
- Kick: downbeat strongest, pickups and syncopations 10 to 20 softer.
- Chorus lift: switch the closed hat to `ride` 8ths (or a half-open `oh` wash for post-punk), crash on the downbeat.
- Rolls: `ratchet` 2, 3 or 4 on a hat step splits it into a fast roll. Use it on the last beat of every other bar in trap and DnB, and on snare build-ups before a drop. Not in every bar.
- `offset` (-0.45 to 0.45 steps) drags a snare late for a lazy pocket, or pushes hats early for urgency. Small values: 0.05 to 0.15.
- Fills live on the last two beats of a section and rise in velocity. The crash belongs to the next section's downbeat.

`generate_drum_groove` already does ghosts, lifts, rolls and fills for 12 styles: `pop`, `jrock`, `post_punk`, `stadium_90s`, `lofi`, `boom_bap`, `house`, `trap`, `dnb`, `metal`, `jazz`, `cinematic`. Set section `energy` (82 and up lifts the cymbal) and let it work, then hand-edit the hook moments.

## Sculpt, do not smother
- Piece level: `punch` 0.2 to 0.4 on kick and snare for attack, `decay` below 1 to tighten a boomy kick, `tune` -1 to -3 for a fatter snare, `room` only on snare and toms.
- Channel level (`set_layer_fx`): `eqLow` +2 to +3 for weight, `eqHigh` +1 to +2 for air, `comp` 0.3 to 0.5 for glue, `reverbType` `gated` for 80s, `room` for indie, `lofi` 0.3 for dusty beats.
- Leave space: if bass and kick fight, cut `eqLow` on one of them rather than turning both down.
